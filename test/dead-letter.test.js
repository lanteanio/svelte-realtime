// The outbound-webhook dead-letter queue: the in-memory store, capture on a
// terminal delivery failure, replay (dry-run / confirm / unregistered), and the
// admin /dlq commands. Delivery itself is exercised without network: an
// SSRF-blocked loopback url fails the gate terminally (no socket), and a
// transform that opts out resolves a replay as "delivered" (nothing to send).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	createDeadLetterStore,
	configureWebhooks,
	getDeadLetter,
	replayDeadLetter,
	realtime,
	live,
	setOperationalEventSink
} from '../src/server.js';
import { monotonicNow, setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { _fireWebhookOut, _deadLetterCapturesSettled } from '../src/server/webhook-out.js';
import { state, _webhookOutById } from '../src/server/state.js';

const adminFor = (requires) => /** @type {any} */ (realtime({ admin: { requires } })).admin;

function reset() {
	configureWebhooks({ deadLetter: false });
	_webhookOutById.clear();
}

describe('createDeadLetterStore', () => {
	it('adds, gets, counts, lists newest-first, removes', () => {
		const s = createDeadLetterStore();
		const id1 = s.add({ webhookId: 'w1', topic: 't', event: 'e', data: { n: 1 }, attempts: 3, error: 'boom', failedAt: 100 });
		const id2 = s.add({ webhookId: 'w1', topic: 't', event: 'e', data: { n: 2 }, attempts: 3, error: 'boom', failedAt: 200 });
		expect(s.count()).toBe(2);
		expect(s.get(id1).data).toEqual({ n: 1 });
		const list = s.list();
		expect(list[0].id).toBe(id2); // newest first
		expect(s.remove(id1)).toBe(true);
		expect(s.get(id1)).toBeNull();
		expect(s.count()).toBe(1);
	});

	it('filters by topic and summarizes', () => {
		const s = createDeadLetterStore();
		s.add({ webhookId: 'w', topic: 'a', event: 'e', data: 1, attempts: 1, error: 'x', failedAt: 10 });
		s.add({ webhookId: 'w', topic: 'a', event: 'e', data: 2, attempts: 1, error: 'x', failedAt: 20 });
		s.add({ webhookId: 'w', topic: 'b', event: 'e', data: 3, attempts: 1, error: 'x', failedAt: 30 });
		expect(s.count({ topic: 'a' })).toBe(2);
		expect(s.list({ topic: 'b' })).toHaveLength(1);
		const sum = s.summary();
		expect(sum.total).toBe(3);
		expect(sum.byTopic).toEqual({ a: 2, b: 1 });
		expect(sum.oldest).toBe(10);
		expect(sum.newest).toBe(30);
	});

	it('refuses new captures at or past ttl while returning a live keyed receipt', () => {
		setRuntimeEnv({ clock: { now: () => 1000, wallEpoch: () => 1000 } });
		try {
			const s = createDeadLetterStore({ ttlMs: 100 });
			const liveId = s.add({ webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 1, error: 'x', failedAt: 901, key: 'live' });
			expect(liveId).not.toBeNull();
			expect(s.add({ webhookId: 'w', topic: 't', event: 'e', data: 2, attempts: 1, error: 'x', failedAt: 900 })).toBeNull();
			expect(s.add({ webhookId: 'w', topic: 't', event: 'e', data: 3, attempts: 1, error: 'x', failedAt: 899 })).toBeNull();
			expect(s.count()).toBe(1);
			expect(s.add({ webhookId: 'w', topic: 't', event: 'e', data: 4, attempts: 1, error: 'x', failedAt: 1, key: 'live' })).toBe(liveId);
			expect(s.count()).toBe(1);
			expect(s.add({ webhookId: 'w', topic: 't', event: 'e', data: 5, attempts: 1, error: 'x', failedAt: 901 })).not.toBeNull();
			expect(s.count()).toBe(2);
		} finally {
			resetRuntimeEnv();
		}
	});

	it('evicts the oldest beyond max', () => {
		const s = createDeadLetterStore({ max: 2 });
		s.add({ webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 1, error: 'x', failedAt: 1 });
		const keep = s.add({ webhookId: 'w', topic: 't', event: 'e', data: 2, attempts: 1, error: 'x', failedAt: 2 });
		const newest = s.add({ webhookId: 'w', topic: 't', event: 'e', data: 3, attempts: 1, error: 'x', failedAt: 3 });
		expect(s.count()).toBe(2);
		const ids = s.list().map((r) => r.id);
		expect(ids).toContain(keep);
		expect(ids).toContain(newest);
	});

	it('forget tombstone: drops a record whose delivery raced a purge; keeps a new one and other users', () => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		// live.forget(u1) runs against an empty store, setting a tombstone.
		expect(s.purgeUser(null, 'u1')).toBe(0);
		// A delivery that STARTED before the forget now fails and would be captured.
		// Its payload is the erased user's, so it must be dropped (returns null).
		const dropped = s.add({ webhookId: 'w', topic: 'orders', event: 'created', data: { author: 'u1', body: 'PII' }, attempts: 3, error: 'x', failedAt: Date.now(), startedAt: 1000 });
		expect(dropped).toBeNull();
		expect(s.count()).toBe(0);
		// A genuinely NEW u1 delivery that started AFTER the forget is retained.
		const later = Date.now() + 3600000;
		const kept = s.add({ webhookId: 'w', topic: 'orders', event: 'created', data: { author: 'u1', body: 'new' }, attempts: 3, error: 'x', failedAt: later + 1, startedAt: later });
		expect(kept).not.toBeNull();
		expect(s.count()).toBe(1);
		// A different user's in-flight delivery is unaffected by u1's tombstone.
		const other = s.add({ webhookId: 'w', topic: 'orders', event: 'created', data: { author: 'u2', body: 'x' }, attempts: 3, error: 'x', failedAt: Date.now(), startedAt: 1000 });
		expect(other).not.toBeNull();
		expect(s.count()).toBe(2);
	});

	const letter = (author, extra) => ({ webhookId: 'w', topic: 'orders', event: 'created', data: { author }, attempts: 1, error: 'x', failedAt: Date.now(), ...extra });

	it.each([[42, '42'], [42n, '42'], [0, '0'], [-1.5, '-1.5'], ['42', '42']])('forgets the user of a dead letter whose extractor returned %s', (author, userId) => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author, forgetTenantId: ({ data }) => data.tenant ?? null });
		s.add(letter(author));
		s.add(letter(author, { topic: '@s/orders' }));
		s.add(letter(author, { topic: '@s/orders', data: { author, tenant: 'acme' } }));
		s.add(letter(7));
		expect(s.purgeUser(null, userId)).toBe(2);
		expect(s.list().map(record => record.data)).toEqual([{ author: 7 }, { author, tenant: 'acme' }]);
		// A delivery that was on its way during the purge.
		expect(s.add(letter(author, { startedAt: 0 }))).toBeNull();
		expect(s.purgeUser('acme', userId)).toBe(1);
	});

	it('says once per store that an extractor returned no id, without the value', () => {
		const events = [];
		const restore = setOperationalEventSink(event => { events.push(event); });
		try {
			for (let i = 0; i < 2; i++) {
				const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
				for (const author of [null, undefined, '', { id: 'private' }, ['private'], true, NaN, Infinity]) {
					s.add(letter(author));
					expect(s.list({ limit: 1 })[0].userId).toBeNull();
				}
				expect(s.count()).toBe(8);
				expect(events).toHaveLength(i + 1);
			}
			const throwing = createDeadLetterStore({ forgetUserId: () => { throw new Error('private'); } });
			expect(throwing.add(letter('u1'))).not.toBeNull();
		} finally { restore(); }
		expect(events).toHaveLength(2);
		expect(events[0]).toMatchObject({ event: 'erasure.forget-user-id.invalid', severity: 'warn', attributes: { store: 'dead-letter' } });
		expect(JSON.stringify(events)).not.toContain('private');
	});

	it('refuses a shared dead letter whose extractor returned no id', () => {
		for (const author of [undefined, '', {}, true, NaN]) {
			const s = createDeadLetterStore({ forgetUserId: () => author, forgetTenantId: () => null });
			expect(() => s.add(letter(author, { topic: '@s/orders' }))).toThrow('Shared forgetUserId');
		}
	});

	it('forget tombstone uses MONOTONIC time: a backward wall-clock step cannot resurrect an in-flight delivery', () => {
		let mono = 1000;
		let wall = 1000; // wall and monotonic aligned at delivery start
		setRuntimeEnv({ clock: { now: () => wall, monotonic: () => mono, wallEpoch: () => wall } });
		try {
			const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
			const startedAt = monotonicNow(); // 1000 - an in-flight delivery's start
			// A backward NTP step drags WALL below the delivery's start while MONOTONIC
			// keeps advancing; live.forget(u1) runs now.
			wall = 500;   // stepped back, below the wall time the delivery started at
			mono = 2000;  // monotonic moves forward
			s.purgeUser(null, 'u1'); // monotonic tomb = 2000 (a wall tomb would be 500)
			// The in-flight delivery fails and is captured. A wall tombstone (500 >= 1000)
			// is FALSE and would RETAIN the erased user's PII; monotonic (2000 >= 1000) drops it.
			const dropped = s.add({ webhookId: 'w', topic: 'o', event: 'e', data: { author: 'u1', body: 'PII' }, attempts: 3, error: 'x', failedAt: wall, startedAt });
			expect(dropped).toBeNull();
			expect(s.count()).toBe(0);
			// A genuinely NEW u1 delivery that starts AFTER the purge (monotonic 3000) is
			// still kept - the drop is scoped to in-flight deliveries, and monotonic's
			// sub-ms precision keeps a just-after start distinct from the purge instant
			// (the ~1s-cached wall clock could otherwise collide them and over-drop it).
			mono = 3000;
			const kept = s.add({ webhookId: 'w', topic: 'o', event: 'e', data: { author: 'u1', body: 'new' }, attempts: 3, error: 'x', failedAt: wall, startedAt: monotonicNow() });
			expect(kept).not.toBeNull();
			expect(s.count()).toBe(1);
		} finally {
			resetRuntimeEnv();
		}
	});

	it('forget tombstone: without a forgetUserId extractor, records are unattributable and never tombstone-dropped', () => {
		const s = createDeadLetterStore(); // no extractor
		s.purgeUser(null, 'u1');
		const id = s.add({ webhookId: 'w', topic: 'orders', event: 'created', data: { author: 'u1' }, attempts: 1, error: 'x', failedAt: Date.now(), startedAt: 1000 });
		expect(id).not.toBeNull(); // unattributable -> retained (documented limitation)
		expect(s.count()).toBe(1);
	});
});

describe('createDeadLetterStore - tenant-scoped erasure', () => {
	const rec = (topic, author, extra = {}) => ({ webhookId: 'w', topic, event: 'e', data: { author }, attempts: 3, error: 'x', failedAt: Date.now(), ...extra });

	it('purges only records whose topic is inside the tenant scope', () => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		const a = s.add(rec('@t/a/orders', 'u1'));
		const b = s.add(rec('@t/b/orders', 'u1'));
		const plain = s.add(rec('orders', 'u1'));
		const other = s.add(rec('@t/a/orders', 'u2'));
		// A tenant id that is a prefix of another tenant's id does not reach it.
		const prefixed = s.add(rec('@t/ab/orders', 'u1'));
		expect(s.purgeUser('a', 'u1')).toBe(1);
		expect(s.get(a)).toBeNull();
		expect(s.get(b)).not.toBeNull();
		expect(s.get(plain)).not.toBeNull();
		expect(s.get(other)).not.toBeNull();
		expect(s.get(prefixed)).not.toBeNull();
		// The null scope reaches untenanted topics only.
		expect(s.purgeUser(null, 'u1')).toBe(1);
		expect(s.get(plain)).toBeNull();
		expect(s.get(b)).not.toBeNull();
		expect(s.get(prefixed)).not.toBeNull();
	});

	it('a purge tombstone suppresses late captures only inside its own tenant scope', () => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		expect(s.purgeUser('a', 'u1')).toBe(0);
		// In flight across the purge, same tenant: dropped.
		expect(s.add(rec('@t/a/orders', 'u1', { startedAt: 0 }))).toBeNull();
		// Equal userId, other tenant or untenanted: retained.
		expect(s.add(rec('@t/b/orders', 'u1', { startedAt: 0 }))).not.toBeNull();
		expect(s.add(rec('orders', 'u1', { startedAt: 0 }))).not.toBeNull();
		expect(s.count()).toBe(2);
		// A null-scope purge tombstones untenanted captures and leaves tenants alone.
		s.purgeUser(null, 'u2');
		expect(s.add(rec('orders', 'u2', { startedAt: 0 }))).toBeNull();
		expect(s.add(rec('@t/a/orders', 'u2', { startedAt: 0 }))).not.toBeNull();
	});

	it('keeps tombstones apart for user ids that contain delimiter characters', () => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		// A joined scope+user key would let tenant "a" + user "b" collide with the
		// untenanted user "a<NUL>b"; the scopes must stay separate.
		s.purgeUser('a', 'b');
		const sep = String.fromCharCode(0);
		expect(s.add(rec('orders', 'a' + sep + 'b', { startedAt: 0 }))).not.toBeNull();
		expect(s.add(rec('orders', 'a/b', { startedAt: 0 }))).not.toBeNull();
	});

	it('rejects a non-string tenant id', () => {
		const s = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		expect(() => s.purgeUser(/** @type {any} */ (5), 'u1')).toThrow();
	});
});

describe('webhook dead-letter capture', () => {
	beforeEach(reset);

	const failingEntry = { id: 'test/wh', config: { url: 'http://127.0.0.1:9/blocked' } }; // loopback -> SSRF-blocked

	it('captures an undeliverable event when a store is configured', async () => {
		configureWebhooks({ deadLetter: true });
		await _fireWebhookOut(failingEntry, 'orders', 'created', { id: 7 }, null);
		const store = getDeadLetter();
		const recs = store.list({ topic: 'orders' });
		expect(recs).toHaveLength(1);
		expect(recs[0]).toMatchObject({ webhookId: 'test/wh', topic: 'orders', event: 'created' });
		expect(recs[0].data).toEqual({ id: 7 });
		expect(typeof recs[0].error).toBe('string');
		expect(recs[0].error).toContain('SSRF');
	});

	it('does not capture when no store is configured (off by default)', async () => {
		await _fireWebhookOut(failingEntry, 'orders', 'created', { id: 7 }, null);
		expect(getDeadLetter()).toBeNull();
	});

	it('_fireWebhookOut threads the delivery start time into the store (for the forget tombstone)', async () => {
		const store = createDeadLetterStore({ forgetUserId: ({ data }) => data.author });
		let capturedRec = null;
		const origAdd = store.add.bind(store);
		store.add = (rec) => { capturedRec = rec; return origAdd(rec); };
		configureWebhooks({ deadLetter: store });
		await _fireWebhookOut(failingEntry, 'orders', 'created', { author: 'u1' }, null);
		expect(capturedRec).not.toBeNull();
		expect(typeof capturedRec.startedAt).toBe('number');
		expect(capturedRec.startedAt).toBeGreaterThan(0);
		// startedAt is a MONOTONIC stamp (the step-immune forget tombstone reads it),
		// captured at delivery start, so it is at or before the current monotonic time.
		// failedAt is a separate WALL stamp (operator-facing record age) and is NOT
		// comparable to startedAt across clock domains.
		expect(capturedRec.startedAt).toBeLessThanOrEqual(monotonicNow());
		expect(typeof capturedRec.failedAt).toBe('number');
	});

	it('accepts an explicit store instance', () => {
		const custom = createDeadLetterStore();
		configureWebhooks({ deadLetter: custom });
		expect(getDeadLetter()).toBe(custom);
	});
});

describe('replayDeadLetter', () => {
	beforeEach(reset);

	it('dry-run reports would-replay without sending or removing', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		_webhookOutById.set('w', { id: 'w', config: { url: 'http://127.0.0.1:9/x' } });
		store.add({ webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const out = await replayDeadLetter({ topic: 't', dryRun: true });
		expect(out.dryRun).toBe(true);
		expect(out.total).toBe(1);
		expect(out.replayed).toBe(0);
		expect(out.results[0].status).toBe('would-replay');
		expect(store.count()).toBe(1); // not removed
	});

	it('removes a record when replay succeeds (transform opt-out = nothing to deliver)', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		_webhookOutById.set('w', { id: 'w', config: { url: 'http://example.com/x', transform: () => null } });
		store.add({ webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const out = await replayDeadLetter({ topic: 't' });
		expect(out.replayed).toBe(1);
		expect(out.removed).toBe(1);
		expect(out.results[0].status).toBe('replayed');
		expect(store.count()).toBe(0);
	});

	it('keeps a record when replay fails again', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		_webhookOutById.set('w', { id: 'w', config: { url: 'http://127.0.0.1:9/x' } }); // SSRF-blocked again
		store.add({ webhookId: 'w', topic: 't', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const out = await replayDeadLetter({ topic: 't' });
		expect(out.replayed).toBe(0);
		expect(out.results[0].status).toBe('failed');
		expect(store.count()).toBe(1); // kept
	});

	it('reports webhook-unregistered when the webhook no longer exists', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		store.add({ webhookId: 'gone', topic: 't', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const out = await replayDeadLetter({ topic: 't' });
		expect(out.results[0].status).toBe('webhook-unregistered');
		expect(store.count()).toBe(1);
	});

	it('is a no-op when capture is off', async () => {
		const out = await replayDeadLetter({});
		expect(out).toMatchObject({ total: 0, replayed: 0, removed: 0, results: [] });
	});
});

describe('replayDeadLetter - bounded calls', () => {
	beforeEach(reset);
	const OK = 'ok';     // transform opt-out: replay "delivers" without a socket
	const BAD = 'bad';   // loopback url: SSRF-blocked, replay fails and keeps the record
	function seed(kinds) {
		configureWebhooks({ deadLetter: createDeadLetterStore({ max: 5000 }) });
		_webhookOutById.set(OK, { id: OK, config: { url: 'http://example.com/x', transform: () => null } });
		_webhookOutById.set(BAD, { id: BAD, config: { url: 'http://127.0.0.1:9/x' } });
		const store = getDeadLetter();
		return { store, ids: kinds.map((kind) => store.add({ webhookId: kind, topic: 't', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 })) };
	}

	it('replays at most 100 records by default; calling again continues with what remains', async () => {
		const { store } = seed(Array(250).fill(OK));
		const first = await replayDeadLetter({ topic: 't' });
		expect(first.total).toBe(100);
		expect(first.replayed).toBe(100);
		expect(first.results).toHaveLength(100);
		expect('next' in first).toBe(false);
		expect(store.count()).toBe(150);
		const second = await replayDeadLetter({ topic: 't', limit: 1000 });
		expect(second.replayed).toBe(150);
		expect(store.count()).toBe(0);
	});

	it('bounds a call even when the store returns more than the limit', async () => {
		const { store } = seed(Array(5).fill(OK));
		const list = store.list.bind(store);
		store.list = (filter) => list({ ...filter, limit: 1000 });
		const out = await replayDeadLetter({ topic: 't', limit: 2 });
		expect(out.total).toBe(2);
		expect(store.count()).toBe(3);
	});

	it('limits a dry run without removing anything', async () => {
		const { store } = seed([OK, OK, OK]);
		const out = await replayDeadLetter({ topic: 't', dryRun: true, limit: 2 });
		expect(out.results.map((r) => r.status)).toEqual(['would-replay', 'would-replay']);
		expect(store.count()).toBe(3);
	});

	it('replays named ids only, within the topic', async () => {
		const { store, ids } = seed([OK, OK, OK]);
		store.add({ webhookId: OK, topic: 'other', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const out = await replayDeadLetter({ topic: 't', ids: [ids[0], ids[2], 'missing'] });
		expect(out.results.map((r) => r.id).sort()).toEqual([ids[0], ids[2]].sort());
		expect(store.count()).toBe(2);
	});

	it('keeps failed records at the head; named ids reach the records behind them, ignoring limit', async () => {
		const { store, ids } = seed([OK, OK, BAD, BAD, BAD]);
		for (let call = 0; call < 2; call++) {
			const out = await replayDeadLetter({ topic: 't', limit: 3 });
			expect(out.results.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
			expect(out.replayed).toBe(0);
		}
		const out = await replayDeadLetter({ topic: 't', ids: [ids[0], ids[1]], limit: 1 });
		expect(out.replayed).toBe(2);
		expect(store.count()).toBe(3);
	});

	it('rejects an out-of-range limit, an oversized or malformed id list, and a bad initiator', async () => {
		seed([OK]);
		for (const opts of [
			{ limit: 1001 }, { limit: 0 }, { limit: 1.5 }, { limit: '10' },
			{ ids: Array.from({ length: 1001 }, (_, i) => String(i)) }, { ids: 'x' }, { ids: [1] }, { ids: [''] },
			{ initiator: '' }, { initiator: 'x'.repeat(129) }
		]) {
			await expect(replayDeadLetter(/** @type {any} */ (opts))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		}
		expect(getDeadLetter().count()).toBe(1);
	});

	it.each([
		['a dryRun that is text', { topic: 't', dryRun: 'true' }], ['a dryRun that is a number', { dryRun: 1 }], ['a dryRun of null', { dryRun: null }],
		['a misspelled dryRun', { dryrun: true }], ['an id', { id: '1' }], ['an id that is not set', { id: undefined }], ['topics', { topics: ['t'] }],
		['a topic that is no text', { topic: 5 }], ['the topic alone', 't'], ['a list of ids', ['1']], ['a number', 1], ['null', null],
		['address parameters', new URLSearchParams('dryRun=true')], ['a Map', new Map([['dryRun', true]])]
	])('sends nothing for %s', async (_name, opts) => {
		const { store } = seed([OK, OK]);
		await expect(replayDeadLetter(/** @type {any} */ (opts))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(store.count()).toBe(2);
	});

	it('sends nothing for an empty list of ids', async () => {
		const { store } = seed([OK, OK]);
		expect(await replayDeadLetter({ topic: 't', ids: [] })).toEqual({ dryRun: false, total: 0, replayed: 0, removed: 0, results: [] });
		expect(store.count()).toBe(2);
	});

	it('takes options that are not set, an object without a prototype and no argument', async () => {
		seed([OK, OK, OK]);
		expect(await replayDeadLetter({ topic: 't', ids: undefined, dryRun: undefined, limit: 1, initiator: undefined })).toMatchObject({ replayed: 1 });
		expect(await replayDeadLetter(Object.assign(Object.create(null), { limit: 1 }))).toMatchObject({ replayed: 1 });
		expect(await replayDeadLetter()).toMatchObject({ replayed: 1 });
	});

	it('admin replay sends nothing when the request is not exactly what the command takes', async () => {
		const { store, ids } = seed([OK, OK, OK]);
		const admin = adminFor(() => true);
		const post = (body, address = '') => admin(new Request('http://x/__realtime/dlq/t/replay' + address, { method: 'POST', body }));
		for (const body of ['{"dryRun":"true"}', '{"dryRun":1}', '{"dryrun":true}', '{"id":"1"}', '{"topic":"t"}', '{"initiator":"me"}', '["1","2"]', '5', '"1"', 'null', 'dryRun=true']) {
			const answer = await post(body);
			expect([body, answer.status, (await answer.json()).error]).toEqual([body, 400, 'bad request']);
		}
		for (const address of ['?dryRun=true', '?dryrun=true', '?limit=1', '?ids=1', '?dry-run=true', '?dry_run=true', '?id=1', '?ids[]=1', '?ids[0]=1', '?token=x&dryRun']) {
			const answer = await post(undefined, address);
			expect([address, answer.status]).toEqual([address, 400]);
			expect((await answer.json()).message).toContain('belongs in the JSON body');
		}
		expect(await (await post('{"ids":[]}')).json()).toMatchObject({ total: 0 });
		expect(store.count()).toBe(3);
		expect(await (await post('{"dryRun":true}', '?token=x&a=b&id2=1')).json()).toMatchObject({ dryRun: true, total: 3 });
		expect(store.count()).toBe(3);
		expect(await (await post(JSON.stringify({ ids: [ids[0]], dryRun: null, limit: null }))).json()).toMatchObject({ dryRun: false, replayed: 1 });
		expect(await (await post('{"ids":null,"limit":1}')).json()).toMatchObject({ replayed: 1 });
		expect(await (await post(undefined)).json()).toMatchObject({ replayed: 1 });
	});

	it('reports the initiator and counts as an operational event', async () => {
		seed([OK, BAD, OK]);
		const events = [];
		const restore = setOperationalEventSink((record) => { events.push(record); });
		try {
			await replayDeadLetter({ topic: 't', initiator: 'nightly-job', limit: 2 });
		} finally {
			restore();
		}
		expect(events).toContainEqual(expect.objectContaining({
			event: 'webhook.dead-letter.replayed',
			attributes: { initiator: 'nightly-job', dryRun: false, byIds: false, total: 2, replayed: 1, removed: 1, failed: 1, unregistered: 0 }
		}));
	});

	it('admin replay honours limit, audits as admin, and answers 400 on bad input', async () => {
		seed([OK, OK, OK]);
		const admin = adminFor(() => true);
		const events = [];
		const restore = setOperationalEventSink((record) => { events.push(record); });
		let first;
		try {
			const res = await admin(new Request('http://x/__realtime/dlq/t/replay', { method: 'POST', body: JSON.stringify({ limit: 2 }) }));
			expect(res.status).toBe(200);
			first = await res.json();
		} finally {
			restore();
		}
		expect(first.total).toBe(2);
		expect(events).toContainEqual(expect.objectContaining({ event: 'webhook.dead-letter.replayed', attributes: expect.objectContaining({ initiator: 'admin' }) }));
		for (const body of [{ limit: 5000 }, { ids: 'x' }, { limit: 'all' }]) {
			const bad = await admin(new Request('http://x/__realtime/dlq/t/replay', { method: 'POST', body: JSON.stringify(body) }));
			expect(bad.status).toBe(400);
		}
		expect(getDeadLetter().count()).toBe(1);
	});
});

describe('admin /dlq commands', () => {
	beforeEach(reset);

	it('GET /dlq summarizes; GET /dlq/<topic> lists; reports enabled:false when off', async () => {
		const admin = adminFor(() => true);
		// off
		const off = await admin(new Request('http://x/__realtime/dlq'));
		expect(off.status).toBe(200);
		expect(await off.json()).toMatchObject({ enabled: false, total: 0 });
		// A listing with no store ends at once for a caller that follows `next`.
		expect(await (await admin(new Request('http://x/__realtime/dlq/orders'))).json()).toEqual({ enabled: false, topic: 'orders', count: 0, records: [], next: null });
		// on, with a record
		configureWebhooks({ deadLetter: true });
		getDeadLetter().add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const sum = await admin(new Request('http://x/__realtime/dlq'));
		expect(await sum.json()).toMatchObject({ enabled: true, total: 1, byTopic: { orders: 1 } });
		const list = await admin(new Request('http://x/__realtime/dlq/orders'));
		const body = await list.json();
		expect(body.count).toBe(1);
		expect(body.records[0]).toMatchObject({ topic: 'orders', event: 'e' });
	});

	it('GET /dlq/<topic> answers bounded pages with a continuation', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		const added = [1, 2, 3, 4, 5].map((failedAt) => store.add({ webhookId: 'w', topic: 'orders', event: 'e', data: 'x'.repeat(98), attempts: 3, error: 'x', failedAt }));
		store.add({ webhookId: 'w', topic: 'refunds', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 9 });
		const admin = adminFor(() => true);
		const get = async (query) => (await admin(new Request('http://x/__realtime/dlq/orders' + query))).json();
		const first = await get('?limit=2');
		expect(first).toMatchObject({ enabled: true, topic: 'orders', count: 5 });
		expect(first.records.map((value) => value.id)).toEqual([added[4], added[3]]);
		expect(typeof first.next).toBe('string');
		const second = await get('?limit=2&after=' + encodeURIComponent(first.next));
		expect(second.records.map((value) => value.id)).toEqual([added[2], added[1]]);
		const third = await get('?limit=2&after=' + encodeURIComponent(second.next));
		expect(third.records.map((value) => value.id)).toEqual([added[0]]);
		expect(third.next).toBeNull();
		// The byte budget ends a page before the record that would pass it.
		const budgeted = await get('?maxBytes=250');
		expect(budgeted.records.map((value) => value.id)).toEqual([added[4], added[3]]);
		expect(typeof budgeted.next).toBe('string');
		// No query: the default page holds all five and ends the listing.
		const all = await get('');
		expect(all.records).toHaveLength(5);
		expect(all.next).toBeNull();
	});

	it('GET /dlq/<topic> answers 400 for a limit or byte budget out of range and for a refused cursor', async () => {
		configureWebhooks({ deadLetter: true });
		getDeadLetter().add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const admin = adminFor(() => true);
		for (const query of ['?limit=0', '?limit=1001', '?limit=abc', '?limit=', '?limit=2.5', '?limit=-1', '?limit=+5', '?limit=%205', '?limit=1000000000000000', '?limit=9999999999999999', '?maxBytes=0', '?maxBytes=67108865', '?maxBytes=1e3', '?after=', '?after=garbage']) {
			const res = await admin(new Request('http://x/__realtime/dlq/orders' + query));
			expect(res.status, query).toBe(400);
			expect(await res.json()).toMatchObject({ error: 'bad request' });
		}
		// Leading zeros spell the same integer; the first of a repeated parameter counts.
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=007'))).status).toBe(200);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=5&limit=0'))).status).toBe(200);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=0&limit=5'))).status).toBe(400);
		// A cursor belongs to its topic.
		getDeadLetter().add({ webhookId: 'w', topic: 'orders', event: 'e', data: 2, attempts: 3, error: 'x', failedAt: 2 });
		const first = await (await admin(new Request('http://x/__realtime/dlq/orders?limit=1'))).json();
		const other = await admin(new Request('http://x/__realtime/dlq/refunds?after=' + encodeURIComponent(first.next)));
		expect(other.status).toBe(400);
	});

	it('GET /dlq/<topic> lists the first records of a store without page, with no continuation', async () => {
		const inner = createDeadLetterStore();
		const { page: _page, ...unpaged } = inner;
		configureWebhooks({ deadLetter: unpaged });
		for (const failedAt of [1, 2, 3]) inner.add({ webhookId: 'w', topic: 'orders', event: 'e', data: failedAt, attempts: 3, error: 'x', failedAt });
		const admin = adminFor(() => true);
		const body = await (await admin(new Request('http://x/__realtime/dlq/orders?limit=2'))).json();
		expect(body.count).toBe(3);
		expect(body.records.map((value) => value.data)).toEqual([3, 2]);
		expect('next' in body).toBe(false);
		// On this path a limit that cannot be read means the default.
		const lenient = await (await admin(new Request('http://x/__realtime/dlq/orders?limit=abc'))).json();
		expect(lenient.records).toHaveLength(3);
	});

	it('GET /dlq/<topic> clamps excessive limit values on stores without page', async () => {
		const seenLimits = [];
		const inner = createDeadLetterStore();
		const { page: _page, ...unpaged } = inner;
		configureWebhooks({
			deadLetter: {
				...unpaged,
				list(filter) {
					seenLimits.push(filter.limit);
					return unpaged.list(filter);
				}
			}
		});
		const admin = adminFor(() => true);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=999999999'))).status).toBe(200);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=1001'))).status).toBe(200);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=25'))).status).toBe(200);
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=abc'))).status).toBe(200);
		expect(seenLimits).toEqual([1000, 1000, 25, 100]);
	});

	it('GET /dlq/<topic> pages through an asynchronous store and passes a store failure on', async () => {
		const inner = createDeadLetterStore();
		for (const failedAt of [1, 2, 3]) inner.add({ webhookId: 'w', topic: 'orders', event: 'e', data: failedAt, attempts: 3, error: 'x', failedAt });
		let fail = null;
		configureWebhooks({ deadLetter: {
			...inner,
			count: (filter) => Promise.resolve(inner.count(filter)),
			page: (filter) => fail ? Promise.reject(fail) : new Promise((resolve, reject) => {
				try { resolve(inner.page(filter)); } catch (err) { reject(err); }
			})
		} });
		const admin = adminFor(() => true);
		const first = await (await admin(new Request('http://x/__realtime/dlq/orders?limit=2'))).json();
		expect(first.records.map((value) => value.data)).toEqual([3, 2]);
		const second = await (await admin(new Request('http://x/__realtime/dlq/orders?limit=2&after=' + encodeURIComponent(first.next)))).json();
		expect(second.records.map((value) => value.data)).toEqual([1]);
		expect(second.next).toBeNull();
		expect((await admin(new Request('http://x/__realtime/dlq/orders?limit=0'))).status).toBe(400);
		// A storage failure is not a bad request.
		fail = new Error('store unavailable');
		await expect(admin(new Request('http://x/__realtime/dlq/orders'))).rejects.toThrow('store unavailable');
	});

	it('shares successful store preparation before the first page or topic count', async () => {
		const inner = createDeadLetterStore();
		const calls = [];
		const initialized = Promise.withResolvers();
		const started = Promise.withResolvers();
		configureWebhooks({ deadLetter: {
			...inner,
			ready() {
				calls.push('prepare');
				started.resolve();
				return initialized.promise;
			},
			page(filter) { calls.push('page'); return inner.page(filter); },
			count(filter) { calls.push('count'); return inner.count(filter); }
		} });
		const request = () => new Request('http://x/__realtime/dlq/orders');
		const admin = adminFor(() => true);
		expect((await adminFor(() => false)(request())).status).toBe(403);
		expect((await admin(new Request(request().url + '?limit=0'))).status).toBe(400);
		expect(calls).toEqual([]);
		const first = admin(request());
		const parallel = adminFor(() => true)(request());
		await started.promise;
		expect(calls).toEqual(['prepare']);
		initialized.resolve();
		expect((await Promise.all([first, parallel, admin(request())])).map(answer => answer.status)).toEqual([200, 200, 200]);
		expect(calls.filter(call => call === 'prepare')).toHaveLength(1);
		expect(calls.filter(call => call === 'page')).toHaveLength(3);
		expect(calls.filter(call => call === 'count')).toHaveLength(3);
	});

	it('retries a failed index preparation on the next authorized read', async () => {
		const inner = createDeadLetterStore();
		let attempts = 0;
		let pages = 0;
		configureWebhooks({ deadLetter: {
			...inner,
			ready() { if (++attempts === 1) throw new Error('index unavailable'); },
			page(filter) { pages++; return inner.page(filter); }
		} });
		const request = () => new Request('http://x/__realtime/dlq/orders');
		const admin = adminFor(() => true);
		await expect(admin(request())).rejects.toThrow('index unavailable');
		expect(pages).toBe(0);
		expect((await admin(request())).status).toBe(200);
		expect([attempts, pages]).toEqual([2, 1]);
	});

	it.each(['page', 'count'])('renews preparation when a prepared store later fails to %s', async (operation) => {
		const inner = createDeadLetterStore();
		let prepared = false;
		let preparations = 0;
		const check = name => {
			if (operation === name && !prepared) throw new Error('page index requires preparation');
		};
		configureWebhooks({ deadLetter: {
			...inner,
			ready() { prepared = true; preparations++; },
			page(filter) { check('page'); return inner.page(filter); },
			count(filter) { check('count'); return inner.count(filter); }
		} });
		const request = () => new Request('http://x/__realtime/dlq/orders');
		const admin = adminFor(() => true);
		expect((await admin(request())).status).toBe(200);
		prepared = false;
		await expect(admin(request())).rejects.toThrow('page index requires preparation');
		const answers = await Promise.all([admin(request()), admin(request())]);
		expect(answers.map(answer => answer.status)).toEqual([200, 200]);
		expect(preparations).toBe(2);
	});

	it('GET /dlq/<topic> holds the page ceilings for a store that would accept more', async () => {
		const inner = createDeadLetterStore();
		inner.add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const calls = [];
		// A store whose own page() refuses nothing.
		configureWebhooks({ deadLetter: { ...inner, page: (filter) => { calls.push(filter); return { records: inner.list(), next: null }; } } });
		const admin = adminFor(() => true);
		for (const query of ['?limit=1001', '?limit=0', '?limit=5000', '?limit=abc', '?maxBytes=0', '?maxBytes=67108865', '?maxBytes=x']) {
			const res = await admin(new Request('http://x/__realtime/dlq/orders' + query));
			expect(res.status, query).toBe(400);
			expect((await res.json()).message, query).toMatch(/must be an integer from 1 to/);
		}
		expect(calls).toEqual([]);
		const ok = await admin(new Request('http://x/__realtime/dlq/orders?limit=1000&maxBytes=67108864&after=abc'));
		expect(ok.status).toBe(200);
		expect(calls).toEqual([{ topic: 'orders', limit: 1000, maxBytes: 67108864, after: 'abc' }]);
	});

	it('GET /dlq/<topic> tells a refused argument from a failure of the store, and counts once', async () => {
		const inner = createDeadLetterStore();
		inner.add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		let outcome = null;
		let counted = 0;
		configureWebhooks({ deadLetter: {
			...inner,
			count: (filter) => { counted++; return inner.count(filter); },
			page: (filter) => { if (outcome) throw outcome; return inner.page(filter); }
		} });
		const admin = adminFor(() => true);
		expect((await admin(new Request('http://x/__realtime/dlq/orders'))).status).toBe(200);
		expect(counted).toBe(1);
		// The marked refusal is a bad request with the store's message.
		outcome = Object.assign(new TypeError('cursor of another namespace'), { code: 'INVALID_REQUEST' });
		const refused = await admin(new Request('http://x/__realtime/dlq/orders?after=abc'));
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({ error: 'bad request', message: 'cursor of another namespace' });
		// A driver's own TypeError is an outage, not the caller's mistake.
		outcome = new TypeError('fetch failed');
		await expect(admin(new Request('http://x/__realtime/dlq/orders?after=abc'))).rejects.toThrow('fetch failed');
		expect(counted).toBe(1);
	});

	it('GET /dlq/<topic> lists a record whose data has no JSON form and continues behind it', async () => {
		configureWebhooks({ deadLetter: true });
		const store = getDeadLetter();
		const cyclic = {};
		cyclic.self = cyclic;
		const oldest = store.add({ webhookId: 'w', topic: 'orders', event: 'e', data: { n: 1 }, attempts: 3, error: 'x', failedAt: 1 });
		const big = store.add({ webhookId: 'w', topic: 'orders', event: 'e', data: 10n, attempts: 3, error: 'x', failedAt: 2 });
		const loop = store.add({ webhookId: 'w', topic: 'orders', event: 'e', data: cyclic, attempts: 3, error: 'x', failedAt: 3 });
		const newest = store.add({ webhookId: 'w', topic: 'orders', event: 'e', data: { n: 4 }, attempts: 3, error: 'x', failedAt: 4 });
		const admin = adminFor(() => true);
		const seen = [];
		let after = '';
		for (let calls = 0; calls < 10; calls++) {
			const res = await admin(new Request('http://x/__realtime/dlq/orders' + after));
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body).toMatchObject({ enabled: true, topic: 'orders', count: 4 });
			seen.push(...body.records);
			if (typeof body.next !== 'string') break;
			after = '?after=' + encodeURIComponent(body.next);
		}
		expect(seen.map((value) => value.id)).toEqual([newest, loop, big, oldest]);
		expect(seen[0]).toMatchObject({ data: { n: 4 } });
		expect('unserializable' in seen[0]).toBe(false);
		expect(seen[1]).toMatchObject({ id: loop, topic: 'orders', event: 'e', data: null, unserializable: true });
		expect(seen[2]).toMatchObject({ id: big, data: null, unserializable: true });
		expect(seen[3]).toMatchObject({ data: { n: 1 } });
		// The same record through a store without page.
		const { page: _page, ...unpaged } = store;
		configureWebhooks({ deadLetter: unpaged });
		const listed = await (await admin(new Request('http://x/__realtime/dlq/orders'))).json();
		expect(listed.records.map((value) => value.id)).toEqual([newest, loop, big, oldest]);
		expect(listed.records[1]).toMatchObject({ data: null, unserializable: true });
		expect(listed.records[0]).toMatchObject({ data: { n: 4 } });
		// Listing never changes what is retained for a replay.
		expect(store.get(loop).data).toBe(cyclic);
		expect(store.get(big).data).toBe(10n);
		expect('unserializable' in store.get(loop)).toBe(false);
	});

	it('GET /dlq/<topic> answers valid JSON whatever a store hands back', async () => {
		const cyclic = {};
		cyclic.self = cyclic;
		const records = [
			{ id: '4', topic: 'orders', data: 1, traceContext: cyclic },
			{ id: '3', topic: 'orders', data: 2, toJSON() { return undefined; } },
			{ id: 3n, topic: 'orders', data: 3 },
			undefined,
			{ id: '1', topic: 'orders', data: { ok: true } }
		];
		let answer = records;
		configureWebhooks({ deadLetter: { count: () => 5, list: () => answer, summary: () => ({}) } });
		const admin = adminFor(() => true);
		const res = await admin(new Request('http://x/__realtime/dlq/orders'));
		expect(res.status).toBe(200);
		const body = JSON.parse(await res.text());
		expect(body.records).toEqual([
			{ id: '4', data: null, unserializable: true },
			{ id: '3', topic: 'orders', data: null, unserializable: true },
			{ id: null, data: null, unserializable: true },
			{ data: null, unserializable: true },
			{ id: '1', topic: 'orders', data: { ok: true } }
		]);
		// A store that answers no array lists nothing.
		answer = undefined;
		expect((await (await admin(new Request('http://x/__realtime/dlq/orders'))).json()).records).toEqual([]);
	});

	it('POST /dlq/<topic>/replay runs a dry-run', async () => {
		configureWebhooks({ deadLetter: true });
		_webhookOutById.set('w', { id: 'w', config: { url: 'http://127.0.0.1:9/x' } });
		getDeadLetter().add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });
		const admin = adminFor(() => true);
		const res = await admin(new Request('http://x/__realtime/dlq/orders/replay', {
			method: 'POST',
			body: JSON.stringify({ dryRun: true })
		}));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ dryRun: true, total: 1, results: [{ status: 'would-replay' }] });
	});

	it('rejects the wrong method (405)', async () => {
		const admin = adminFor(() => true);
		expect((await admin(new Request('http://x/__realtime/dlq', { method: 'POST' }))).status).toBe(405);
		expect((await admin(new Request('http://x/__realtime/dlq/t/replay'))).status).toBe(405); // GET on replay
	});

	it('still runs the fail-closed auth gate before any DLQ command', async () => {
		configureWebhooks({ deadLetter: true });
		const admin = adminFor(() => false);
		expect((await admin(new Request('http://x/__realtime/dlq'))).status).toBe(403);
	});

	it('is mount-prefix agnostic for DLQ paths', async () => {
		configureWebhooks({ deadLetter: true });
		const admin = adminFor(() => true);
		const res = await admin(new Request('http://x/__ops/dlq'));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ enabled: true });
	});
});

// A cluster store (Redis / Postgres) exposes the same interface but ASYNC. The
// capture, replay, and admin paths must await it. This fake async store proves
// the retrofit works without a real backend.
describe('async (cluster-shaped) dead-letter store', () => {
	beforeEach(reset);

	const asyncWrap = (s) => ({
		add: (r) => Promise.resolve(s.add(r)),
		get: (id) => Promise.resolve(s.get(id)),
		remove: (id) => Promise.resolve(s.remove(id)),
		count: (f) => Promise.resolve(s.count(f)),
		list: (f) => Promise.resolve(s.list(f)),
		summary: () => Promise.resolve(s.summary()),
		clear: () => Promise.resolve(s.clear())
	});

	it('captures through an async add (fire-and-forget)', async () => {
		const inner = createDeadLetterStore();
		configureWebhooks({ deadLetter: asyncWrap(inner) });
		await _fireWebhookOut({ id: 'w', config: { url: 'http://127.0.0.1:9/x' } }, 'orders', 'created', { id: 1 }, null);
		await new Promise((r) => setTimeout(r, 0)); // let the async add settle
		expect(inner.count()).toBe(1);
	});

	it('serves admin GET /dlq and POST replay through an async store', async () => {
		const inner = createDeadLetterStore();
		configureWebhooks({ deadLetter: asyncWrap(inner) });
		_webhookOutById.set('w', { id: 'w', config: { url: 'http://example.com/x', transform: () => null } });
		await inner.add({ webhookId: 'w', topic: 'orders', event: 'e', data: 1, attempts: 3, error: 'x', failedAt: 1 });

		const admin = adminFor(() => true);
		const sum = await admin(new Request('http://x/__realtime/dlq'));
		expect(await sum.json()).toMatchObject({ enabled: true, total: 1 });

		const replay = await admin(new Request('http://x/__realtime/dlq/orders/replay', { method: 'POST', body: '{}' }));
		expect(await replay.json()).toMatchObject({ replayed: 1, removed: 1 });
		expect(inner.count()).toBe(0);
	});
});

describe('dead-letter persistence failure', () => {
	const failingEntry = { id: 'test/wh', config: { url: 'http://127.0.0.1:9/blocked' } }; // loopback -> SSRF-blocked
	/** @type {any[]} */
	let records;
	/** @type {number} */
	let failures;

	beforeEach(() => {
		reset();
		records = [];
		failures = 0;
		setOperationalEventSink((record) => records.push(record));
		const counter = () => ({ inc() {} });
		live.metrics({
			counter: (/** @type {any} */ spec) => spec.name === 'svelte_realtime_webhook_dead_letter_failures_total'
				? { inc() { failures++; } }
				: counter(),
			histogram: () => ({ observe() {} }),
			gauge: () => ({ inc() {}, dec() {}, set() {} })
		});
	});

	afterEach(() => {
		setOperationalEventSink(null);
		state.metricsInstruments = null;
		reset();
	});

	const persistFailed = () => records.filter((r) => r.event === 'webhook.dead-letter.persist-failed');

	it('reports a store whose add throws, with the webhook id and no payload', async () => {
		const store = createDeadLetterStore();
		store.add = () => { throw new Error('store offline'); };
		configureWebhooks({ deadLetter: store });
		await _fireWebhookOut(failingEntry, 'orders', 'created', { secret: 'payload-value' }, null);
		const events = persistFailed();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			component: 'server.webhook',
			severity: 'error',
			attributes: { webhookId: 'test/wh', error: 'store offline' }
		});
		expect(JSON.stringify(events[0])).not.toContain('payload-value');
		expect(failures).toBe(1);
	});

	it('reports a store whose add rejects asynchronously', async () => {
		const store = createDeadLetterStore();
		store.add = () => Promise.reject(new Error('redis down'));
		configureWebhooks({ deadLetter: store });
		await _fireWebhookOut(failingEntry, 'orders', 'created', { id: 1 }, null);
		// The built-in store takes keyed writes, so a rejected one is repeated
		// before it is reported.
		await _deadLetterCapturesSettled();
		expect(persistFailed()).toHaveLength(1);
		expect(persistFailed()[0].attributes).toEqual({ webhookId: 'test/wh', error: 'redis down' });
		expect(failures).toBe(1);
	});

	it('stays silent when the store persists the record', async () => {
		configureWebhooks({ deadLetter: true });
		await _fireWebhookOut(failingEntry, 'orders', 'created', { id: 1 }, null);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(getDeadLetter().count()).toBe(1);
		expect(persistFailed()).toHaveLength(0);
		expect(failures).toBe(0);
		expect(records.filter((r) => r.event === 'webhook.delivery.failed')).toHaveLength(1);
	});
});
