import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { mockWs } from './helpers/mock-ws.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const topic = 'board';
const mountId = 7;
const resets = [];
afterEach(() => {
	for (const reset of resets.splice(0)) reset();
	vi.restoreAllMocks();
});

function edit(key, value = true) {
	const doc = new Y.Doc();
	doc.getMap('m').set(key, value);
	const bytes = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return bytes;
}

function decode(...updates) {
	const doc = new Y.Doc();
	for (const bytes of updates) Y.applyUpdate(doc, new Uint8Array(bytes));
	const value = doc.getMap('m').toJSON();
	doc.destroy();
	return value;
}

// Hold the first writer until the second has also computed its candidate
// against the same snapshot. Nothing after the barrier awaits before commit.
// Each commit keeps the whole document it produced, read through the change.
function sharedStore({ race = false, initial = null } = {}) {
	const barrier = Promise.withResolvers();
	const log = initial ? [{ revision: 'seed.0', update: initial }] : [];
	let attempts = 0;
	const store = {
		conflicts: 0,
		loads: [],
		commits: [],
		async load(name, { since, signal }) {
			expect(name).toBe(topic);
			signal.throwIfAborted();
			store.loads.push(since);
			if (!log.length) return null;
			const from = log.findIndex(entry => entry.revision === since);
			return { revision: log.at(-1).revision, complete: from === -1, updates: log.slice(from + 1).map(entry => entry.update.slice()) };
		},
		async commit(name, { expected, revision, update, snapshot }, { signal }) {
			expect(name).toBe(topic);
			const whole = snapshot();
			if (race && ++attempts === 1) await barrier.promise;
			else barrier.resolve();
			signal.throwIfAborted();
			if ((log.at(-1)?.revision ?? null) !== expected) {
				store.conflicts++;
				return false;
			}
			log.push({ revision, update: update.slice() });
			store.commits.push(whole);
			return true;
		}
	};
	return store;
}

// Separate Realtime registries and real adapter authorities. Only the socket,
// storage and relay delivery are controlled by the test.
async function worker(user, options, clustered = true) {
	vi.resetModules();
	const api = await import('../src/server.js');
	resets.push(api._resetCrdt);
	const path = 'rooms/board/__doc/';
	function register() {
		const board = api.live.doc({ topic, guard: () => true, ...options });
		api.__register(path + 'sync', board.__docSync, 'rooms');
		api.__register(path + 'update', board.__docUpdate, 'rooms');
	}
	register();
	const platform = mockContractPlatform();
	const ws = mockWs({ id: user });
	const relay = { onMessage: vi.fn(), relayUpdate: vi.fn(), requestSync: vi.fn(), sendSyncReply: vi.fn() };
	if (clustered) platform.crdt = relay;
	let serial = 0;
	async function call(method, args) {
		const id = 'c' + ++serial;
		const frame = toArrayBuffer({ rpc: path + method, id, args });
		expect(api.handleRpc(ws, frame, platform)).toBe(true);
		const reply = () => platform.sent.find(p => p.topic === '__rpc' && p.event === id)?.data;
		await expect.poll(reply, { interval: 5 }).toBeDefined();
		return reply();
	}
	const sync = () => call('sync', [[], mountId]);
	return {
		platform, relay, sync,
		init: () => api.realtime().init({ platform }),
		reload() {
			api._prepareHmr();
			register();
		},
		syncOther() {
			const other = api.live.doc({ topic: 'other', guard: () => true });
			api.__register(path + 'other', other.__docSync, 'rooms');
			return call('other', [[], mountId]);
		},
		handlers: () => relay.onMessage.mock.calls[0][0],
		update: bytes => call('update', [Array.from(bytes), mountId]),
		async read() {
			const reply = await sync();
			expect(reply).toMatchObject({ ok: true, data: { topic } });
			return decode(Buffer.from(reply.data.diff, 'base64'));
		},
		delivered: () => decode(...platform.published.filter(p => p.event === 'crdt').map(p => p.data.bytes))
	};
}

it.each(['DOCUMENT_TOO_LARGE', 'VALIDATION'])('rechecks competing writes after a CAS conflict and refuses only the loser with %s', async code => {
	const admissionStore = sharedStore({ race: true });
	const validate = vi.fn((_ctx, doc) => doc.getMap('m').size <= 1);
	const options = code === 'VALIDATION' ? { admissionStore, validate } : { admissionStore, maxDocumentBytes: 160 };
	const a = await worker('a', options);
	expect(await a.read()).toEqual({});
	const b = await worker('b', options);
	expect(await b.read()).toEqual({});

	// Either edit fits by itself. Their union is over 200 bytes.
	const x = edit('x', 'x'.repeat(92));
	const y = edit('y', 'y'.repeat(92));
	const results = await Promise.all([a.update(x), b.update(y)]);
	expect(admissionStore.conflicts).toBe(1);
	expect(admissionStore.commits).toHaveLength(1);
	const [winner, loser, accepted, refused] = results[0].ok ? [a, b, x, 1] : [b, a, y, 0];
	expect(results[1 - refused].ok).toBe(true);
	expect(results[refused]).toMatchObject({ ok: false, code });
	expect(loser.platform.sent.find(p => p.event === 'document-refusal')?.data).toMatchObject({ topic, mountId, code });
	expect(winner.relay.relayUpdate).toHaveBeenCalledOnce();
	expect(loser.relay.relayUpdate).not.toHaveBeenCalled();
	const canonical = decode(accepted);
	expect(decode(admissionStore.commits[0])).toEqual(canonical);
	expect(winner.delivered()).toEqual(canonical);
	expect(loser.delivered()).not.toHaveProperty(refused === 0 ? 'x' : 'y');
	// Drop the winner's relay entirely. The existing mounts must still heal.
	expect(await a.read()).toEqual(canonical);
	expect(await b.read()).toEqual(canonical);
	if (code === 'VALIDATION') {
		// The loser's edit is checked again together with the stored one.
		const checked = validate.mock.calls.map(([ctx]) => ctx.user.id);
		expect(checked.filter(id => id === 'ab'[1 - refused])).toHaveLength(1);
		expect(checked.filter(id => id === 'ab'[refused]).length).toBeGreaterThan(1);
		expect(validate.mock.calls.every(([, , info]) => info.source === 'client' && info.topic === topic)).toBe(true);
	}
});

it('preserves both accepted edits on conflict and uses canonical state for a cold mount', async () => {
	const admissionStore = sharedStore({ race: true });
	const a = await worker('a', { admissionStore });
	await a.read();
	const b = await worker('b', { admissionStore });
	await b.read();
	for (const result of await Promise.all([a.update(edit('x')), b.update(edit('y'))])) {
		expect(result.ok).toBe(true);
	}
	expect(admissionStore.conflicts).toBe(1);
	expect(admissionStore.commits).toHaveLength(2);
	const both = { x: true, y: true };
	expect(decode(admissionStore.commits[1])).toEqual(both);
	expect(await a.read()).toEqual(both);
	expect(await b.read()).toEqual(both);
	const validate = vi.fn(() => false);
	const c = await worker('c', { admissionStore, validate });
	expect(await c.read()).toEqual(both);
	expect(validate).not.toHaveBeenCalled();
});

it('keeps dependent edits in order while a commit is pending and does not commit a retry twice', async () => {
	const admissionStore = sharedStore();
	const gate = Promise.withResolvers();
	const commit = admissionStore.commit;
	const firstAttempt = vi.spyOn(admissionStore, 'commit').mockImplementationOnce(async (...args) => {
		await gate.promise;
		return commit(...args);
	});
	const a = await worker('a', { admissionStore });
	await a.read();
	const doc = new Y.Doc();
	doc.getMap('m').set('first', true);
	const first = Y.encodeStateAsUpdate(doc);
	const vector = Y.encodeStateVector(doc);
	doc.getMap('m').set('second', true);
	const dependent = Y.encodeStateAsUpdate(doc, vector);
	doc.destroy();

	const pending = a.update(first);
	await expect.poll(() => firstAttempt.mock.calls.length).toBe(1);
	const next = a.update(dependent);
	// Complete one event-loop turn with both requests in flight.
	await new Promise(resolve => setImmediate(resolve));
	gate.resolve();
	expect(await pending).toMatchObject({ ok: true });
	expect(await next).toMatchObject({ ok: true });
	expect(await a.update(dependent)).toMatchObject({ ok: true });
	expect(admissionStore.commits.map(bytes => decode(bytes))).toEqual([{ first: true }, { first: true, second: true }]);
	expect(a.relay.relayUpdate).toHaveBeenCalledTimes(2);
});

it('recovers a committed edit after the store loses its reply, without announcing an unconfirmed outcome', async () => {
	const admissionStore = sharedStore();
	const commit = admissionStore.commit;
	const lost = new Error('Commit reply lost');
	const compare = vi.spyOn(admissionStore, 'commit').mockImplementationOnce(async (...args) => {
		await commit(...args);
		throw lost;
	});
	const onError = vi.fn();
	const a = await worker('a', { admissionStore, onError });
	await a.read();
	const b = await worker('b', { admissionStore });
	await b.read();

	expect(await a.update(edit('saved'))).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	expect(compare).toHaveBeenCalledOnce();
	expect(onError).toHaveBeenCalledWith(lost, { topic, op: 'store' });
	expect(a.relay.relayUpdate).not.toHaveBeenCalled();
	expect(a.delivered()).toEqual({});
	expect(await a.read()).toEqual({ saved: true });
	expect(await b.read()).toEqual({ saved: true });
	expect(admissionStore.commits).toHaveLength(1);
});

it('preserves persistence and reports local peer refusals with a fixed set of metric labels', async () => {
	const load = vi.fn(async () => null);
	const a = await worker('a', { maxDocumentBytes: 160, persist: { load } });
	const { setOperationalEventSink } = await import('../src/shared/diagnostic.js');
	const { state } = await import('../src/server/state.js');
	const inc = vi.fn();
	const events = [];
	const restore = setOperationalEventSink(event => events.push(event));
	try {
		a.init();
		expect(events).toHaveLength(0);
		await a.read();
		expect(load).toHaveBeenCalledOnce();
		expect(await a.update(edit('local', 'x'.repeat(80)))).toMatchObject({ ok: true });
		state.metricsInstruments = { docPeerRefusals: { inc } };
		const handlers = a.handlers();
		const peer = edit('remote', 'y'.repeat(80));
		handlers.onUpdate('topic:' + topic, topic, peer);
		handlers.onSyncReply('topic:' + topic, topic, peer);
		expect(inc.mock.calls).toEqual([[{ source: 'update' }], [{ source: 'sync-reply' }]]);
		const refused = events.filter(e => e.event === 'doc.cluster.peer-refused');
		expect(refused).toHaveLength(2);
		expect(JSON.stringify(refused)).not.toContain(topic);
		expect(refused[0].attributes).toMatchObject({ code: 'DOCUMENT_TOO_LARGE', source: 'update' });
		const larger = edit('remote', 'z'.repeat(300_000));
		handlers.onUpdate('topic:' + topic, topic, larger);
		handlers.onSyncReply('topic:' + topic, topic, larger);
		expect(inc).toHaveBeenCalledTimes(4);
		expect(events.at(-1).attributes).toMatchObject({ code: 'UPDATE_TOO_LARGE', source: 'sync-reply' });
	} finally {
		state.metricsInstruments = null;
		restore();
	}
	expect(await a.read()).toEqual({ local: 'x'.repeat(80) });
});

it('retains the first edit across a hot reload of an unchanged local limit', async () => {
	const a = await worker('a', { maxDocumentBytes: 160 }, false);
	await a.read();
	a.reload();
	expect(await a.update(edit('local'))).toMatchObject({ ok: true });
	expect(await a.read()).toEqual({ local: true });
});

it('preserves local limits and relays writes if the coordinator appears after mount', async () => {
	const a = await worker('a', { maxDocumentBytes: 160 }, false);
	await a.read();
	expect(await a.update(edit('local'))).toMatchObject({ ok: true });
	a.platform.crdt = a.relay;
	expect(await a.update(edit('cluster'))).toMatchObject({ ok: true });
	expect(a.relay.relayUpdate).toHaveBeenCalledOnce();
	expect(await a.syncOther()).toMatchObject({ ok: true });
	const handlers = a.handlers();
	const key = 'topic:' + topic;
	expect(handlers.hasTopic(key, topic)).toBe(true);
	handlers.onUpdate(key, topic, edit('relayed'));
	handlers.onSyncReply(key, topic, edit('reply'));
	handlers.onSyncRequest(key, topic, [], 'peer');
	expect(a.relay.sendSyncReply).toHaveBeenCalledOnce();
	delete a.platform.crdt;
	expect(await a.read()).toEqual({ local: true, cluster: true, relayed: true, reply: true });
});

it.each([{}, { maxUpdateBytes: 128 }])('keeps clustered relay for default retained limits %j', async options => {
	const a = await worker('a', options);
	await a.read();
	expect(await a.update(edit('local'))).toMatchObject({ ok: true });
	expect(a.relay.relayUpdate).toHaveBeenCalledOnce();
});

it('refuses clustered validation without a shared store before admitting the mount', async () => {
	const validate = vi.fn(() => true);
	const onError = vi.fn();
	const a = await worker('a', { validate, onError });
	expect(await a.sync()).toMatchObject({ ok: false, code: 'UNAVAILABLE', error: expect.stringContaining('board') });
	expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'UNAVAILABLE' }), { topic, op: 'load' });
	expect(validate).not.toHaveBeenCalled();
	expect(a.relay.onMessage).not.toHaveBeenCalled();
});

it('uses stale relay and sync-reply bytes only as refresh hints, without validating or echoing accepted state', async () => {
	const admissionStore = sharedStore();
	const a = await worker('a', { admissionStore });
	await a.read();
	const validate = vi.fn(() => false);
	const b = await worker('b', { admissionStore, validate });
	await b.read();
	for (const key of ['first', 'second']) expect((await a.update(edit(key))).ok).toBe(true);
	const [first, second] = a.relay.relayUpdate.mock.calls;
	const handlers = b.handlers();
	handlers.onUpdate(...second);
	await expect.poll(b.delivered).toEqual({ first: true, second: true });
	expect((await a.update(edit('third'))).ok).toBe(true);
	handlers.onUpdate(...first);
	await expect.poll(b.delivered).toEqual({ first: true, second: true, third: true });
	expect((await a.update(edit('fourth'))).ok).toBe(true);
	// A stale peer holds an edit that never committed. Its bytes cannot
	// enter this replica, even through the sync-reply route.
	handlers.onSyncReply(first[0], topic, edit('uncommitted'));
	const all = { first: true, second: true, third: true, fourth: true };
	await expect.poll(b.delivered).toEqual(all);
	expect(await b.read()).toEqual(all);
	expect(validate).not.toHaveBeenCalled();
	expect(b.relay.relayUpdate).not.toHaveBeenCalled();
	expect(admissionStore.commits).toHaveLength(4);
});

it('checks canonical loads against the document ceiling, not the client delta ceiling', async () => {
	const initial = edit('x', 'x'.repeat(92));
	const admissionStore = sharedStore({ initial });
	const a = await worker('a', { admissionStore, maxDocumentBytes: 160, maxUpdateBytes: 24 });
	expect(await a.read()).toEqual(decode(initial));
	expect(await a.update(initial)).toMatchObject({ ok: false, code: 'UPDATE_TOO_LARGE' });
	const b = await worker('b', { admissionStore, maxDocumentBytes: 80 });
	expect(await b.sync()).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
	expect(admissionStore.commits).toHaveLength(0);
});

it('validates an ordinary persistence snapshot before serving it to a cold mount', async () => {
	const validate = vi.fn((_ctx, doc) => !doc.getMap('m').has('invalid'));
	let snapshot = edit('invalid');
	const persist = { load: () => snapshot, store: vi.fn() };
	const a = await worker('a', { persist, validate }, false);
	expect(await a.sync()).toMatchObject({ ok: false, code: 'VALIDATION' });
	expect(validate.mock.calls[0][2]).toMatchObject({ topic, source: 'load' });
	expect(a.platform.published).toHaveLength(0);
	expect(persist.store).not.toHaveBeenCalled();
	snapshot = edit('corrected');
	expect(await a.read()).toEqual({ corrected: true });
});

it('isolates nested binary values from validator mutations', async () => {
	const admissionStore = sharedStore();
	const a = await worker('a', { admissionStore, validate(_ctx, candidate) {
		candidate.getMap('m').get('row').bytes[0] = 24;
		return true;
	} });
	await a.read();
	expect(await a.update(edit('row', { bytes: new Uint8Array([5, 6]) }))).toMatchObject({ ok: true });
	expect((await a.read()).row.bytes).toEqual(new Uint8Array([5, 6]));
});

it.skipIf(!process.env.REDIS_URL)('commits exactly one conflicting edit through independent Redis connections', async () => {
	const { randomUUID } = await import('node:crypto');
	const { default: Redis } = await import('ioredis');
	const { createRedisDocAdmissionStore } = await import('../src/server.js');
	const clients = [new Redis(process.env.REDIS_URL), new Redis(process.env.REDIS_URL)];
	const namespace = randomUUID();
	const [first, second] = clients.map(client => createRedisDocAdmissionStore(client, { namespace }));
	try {
		const a = await worker('a', { admissionStore: first, maxDocumentBytes: 160 });
		const b = await worker('b', { admissionStore: second, maxDocumentBytes: 160 });
		await Promise.all([a.read(), b.read()]);
		const replies = await Promise.all([a.update(edit('x', 'x'.repeat(92))), b.update(edit('y', 'y'.repeat(92)))]);
		expect(replies.filter(r => r.ok)).toHaveLength(1);
		expect(replies.find(r => !r.ok)?.code).toBe('DOCUMENT_TOO_LARGE');
		const { updates: canonical, complete } = await second.load(topic);
		expect(complete).toBe(true);
		expect(await first.seed(topic, edit('stale'))).toBe(false);
		expect(await a.read()).toEqual(decode(...canonical));
		expect(await b.read()).toEqual(decode(...canonical));
		expect(await first.load('@t/tenant/' + topic)).toBeNull();
		expect(await clients[0].ttl(first.key(topic))).toBe(-1);
	} finally {
		try { await clients[0].del(first.key(topic)); }
		finally { for (const client of clients) client.disconnect(); }
	}
});
