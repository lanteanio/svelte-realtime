import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeadLetterStore } from '../src/server.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const record = (failedAt, topic = 'orders') => ({
	webhookId: 'orders/failed', topic, event: 'created', data: { failedAt },
	attempts: 3, error: 'unavailable', failedAt
});
const ids = (page) => page.records.map((value) => value.id);
// A record whose payload is charged exactly `bytes`: a JSON string is its
// characters plus two quotes.
const sized = (failedAt, bytes) => ({ ...record(failedAt), data: 'x'.repeat(bytes - 2) });
// The record count of every page of a traversal. A removed record must leave
// no hole in an index: a hole costs a candidate, so a page before the last
// would come back short.
const pageSizes = (store, options) => {
	const sizes = [];
	let after = null;
	do {
		const page = store.page({ ...options, after });
		sizes.push(page.records.length);
		after = page.next;
		if (sizes.length > 10000) throw new Error('traversal did not end');
	} while (after !== null);
	return sizes;
};
const full = (count, limit) => {
	const sizes = Array.from({ length: Math.floor(count / limit) }, () => limit);
	if (count % limit) sizes.push(count % limit);
	return sizes.length ? sizes : [0];
};
const traverse = (store, options) => {
	const seen = [];
	let after = null;
	let calls = 0;
	do {
		const page = store.page({ ...options, after });
		seen.push(...ids(page));
		after = page.next;
		if (++calls > 10000) throw new Error('traversal did not end');
	} while (after !== null);
	return seen;
};

afterEach(() => { vi.restoreAllMocks(); resetRuntimeEnv(); });

describe('dead-letter pages', () => {
	it('orders by failure time and numeric record id, independently of insertion order', () => {
		const store = createDeadLetterStore();
		const oldest = store.add(record(100));
		const newest = store.add(record(300));
		const middle = store.add(record(200));
		expect(ids(store.page())).toEqual([newest, middle, oldest]);
		// `list` answers in insertion order, newest first.
		expect(store.list().map((value) => value.id)).toEqual([middle, newest, oldest]);
		store.clear();
		const equal = Array.from({ length: 12 }, () => store.add(record(400)));
		expect(ids(store.page())).toEqual(equal.reverse());
	});

	it('continues after deleting the boundary and inserting newer and backdated records', () => {
		const store = createDeadLetterStore();
		const original = [100, 200, 300, 400, 500].map((at) => store.add(record(at)));
		const first = store.page({ limit: 2 });
		expect(ids(first)).toEqual(original.slice(3).reverse());
		expect(typeof first.next).toBe('string');
		store.remove(original[3]);
		store.remove(original[1]);
		store.add(record(600));
		const backdated = store.add(record(250));
		const second = store.page({ limit: 2, after: first.next });
		expect(ids(second)).toEqual([original[2], backdated]);
		const third = store.page({ limit: 2, after: second.next });
		expect(ids(third)).toEqual([original[0]]);
		expect(third.next).toBeNull();
	});

	it('does not repeat equal-time records when a newer equal-time record arrives', () => {
		const store = createDeadLetterStore();
		const original = Array.from({ length: 15 }, () => store.add(record(500)));
		const first = store.page({ limit: 5 });
		store.remove(original[10]);
		store.add(record(500));
		const second = store.page({ after: first.next, limit: 10 });
		expect([...ids(first), ...ids(second)]).toEqual(original.reverse());
		expect(second.next).toBeNull();
	});

	it('uses the selected topic index and loads at most the requested payloads', () => {
		setRuntimeEnv({ clock: { now: () => 3000 } });
		const store = createDeadLetterStore({ max: 5000, ttlMs: 10000 });
		let payloads = 0;
		const wanted = store.add(record(1));
		for (let n = 0; n < 2000; n++) {
			const id = store.add(record(n + 2, 'other'));
			Object.defineProperty(store.get(id), 'data', { get() { throw new Error('unrelated payload read'); } });
		}
		const newer = store.add(record(3000));
		for (const id of [wanted, newer]) {
			Object.defineProperty(store.get(id), 'data', { get() { payloads++; return id; } });
		}
		const values = vi.spyOn(Map.prototype, 'values').mockImplementation(() => { throw new Error('whole store read'); });
		const entries = vi.spyOn(Map.prototype, 'entries').mockImplementation(() => { throw new Error('whole store read'); });
		const iterator = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(() => { throw new Error('whole store read'); });
		let first;
		let second;
		try {
			first = store.page({ topic: 'orders', limit: 1 });
			second = store.page({ topic: 'orders', limit: 1, after: first.next });
		} finally {
			values.mockRestore(); entries.mockRestore(); iterator.mockRestore();
		}
		expect(ids(first)).toEqual([newer]);
		expect(ids(second)).toEqual([wanted]);
		expect(payloads).toBe(2);
		expect(second.next).toBeNull();
	});

	it('allows an empty continuation when the candidate records have expired', () => {
		let wall = 1000;
		setRuntimeEnv({ clock: { now: () => wall } });
		const store = createDeadLetterStore({ ttlMs: 100 });
		[910, 920, 930, 940].forEach((at) => store.add(record(at)));
		const first = store.page({ limit: 1 });
		wall = 1100;
		const second = store.page({ limit: 1, after: first.next });
		expect(second.records).toEqual([]);
		expect(typeof second.next).toBe('string');
		const last = store.page({ limit: 100, after: second.next });
		expect(last).toEqual({ records: [], next: null });
	});

	it('keeps older records reachable after removing the boundary before their expiry', () => {
		let wall = 1000;
		setRuntimeEnv({ clock: { now: () => wall } });
		const store = createDeadLetterStore({ ttlMs: 100 });
		const older = store.add(record(950));
		const boundary = store.add(record(970));
		const first = store.page({ limit: 1 });
		store.remove(boundary);
		wall = 1040;
		expect(ids(store.page({ after: first.next }))).toEqual([older]);
	});

	it('maintains both indexes through eviction, erasure, removal and clear', () => {
		const store = createDeadLetterStore({ max: 3, forgetUserId: ({ data }) => data.author });
		store.add({ ...record(10), data: { author: 'gone' } });
		store.add({ ...record(20), data: { author: 'gone' } });
		const other = store.add(record(30, 'other'));
		const keep = store.add(record(40));
		store.purgeUser(null, 'gone');
		expect(ids(store.page())).toEqual([keep, other]);
		expect(ids(store.page({ topic: 'orders' }))).toEqual([keep]);
		store.remove(keep);
		expect(store.page({ topic: 'orders' })).toEqual({ records: [], next: null });
		store.clear();
		expect(store.page()).toEqual({ records: [], next: null });
	});

	it('continues through sustained capacity eviction and older removals on each topic', () => {
		const store = createDeadLetterStore({ max: 2500 });
		const retained = [];
		for (let n = 0; n < 12000; n++) {
			const topic = n % 2 ? 'orders' : 'other';
			const id = store.add(record(n, topic));
			if (n >= 9500) retained.push({ id, topic });
		}
		for (const value of retained.slice(0, 1100)) store.remove(value.id);
		const backdated = store.add(record(-1));
		for (const topic of [undefined, 'orders', 'other']) {
			const actual = [];
			let after = null;
			do {
				const page = store.page({ topic, after, limit: 37 });
				actual.push(...ids(page));
				after = page.next;
			} while (after);
			const expected = retained.slice(1100).filter(value => topic === undefined || value.topic === topic).map(value => value.id).reverse();
			if (topic !== 'other') expected.push(backdated);
			expect(actual).toEqual(expected);
		}
		store.clear();
		const fresh = store.add(record(1));
		expect(ids(store.page())).toEqual([fresh]);
	});

	it('returns terminal empty pages after concurrent removal of all remaining records', () => {
		const store = createDeadLetterStore();
		const firstId = store.add(record(10));
		store.add(record(20));
		const first = store.page({ limit: 1 });
		store.remove(firstId);
		expect(store.page({ after: first.next })).toEqual({ records: [], next: null });
	});

	it('keeps captured ordering fields independent of mutable records returned by get and list', () => {
		const store = createDeadLetterStore();
		const older = store.add(record(10));
		const newer = store.add(record(20));
		Object.assign(store.get(older), { id: 'changed', failedAt: 1000, topic: 'elsewhere' });
		Object.assign(store.list()[0], { id: 'changed-too', failedAt: -1000, topic: 'elsewhere' });
		const first = store.page({ topic: 'orders', limit: 1 });
		expect(first.records[0]).toMatchObject({ id: newer, failedAt: 20, topic: 'orders' });
		first.records[0].failedAt = -2000;
		store.remove(newer);
		const second = store.page({ topic: 'orders', after: first.next });
		expect(second.records[0]).toMatchObject({ id: older, failedAt: 10, topic: 'orders' });
		expect(store.page({ topic: 'elsewhere' })).toEqual({ records: [], next: null });
		store.remove(older);
		expect(store.page()).toEqual({ records: [], next: null });
	});

	it('uses the current clock for a non-finite failure time', () => {
		setRuntimeEnv({ clock: { now: () => 1234 } });
		const store = createDeadLetterStore();
		for (const value of [NaN, Infinity, -Infinity]) store.add(record(value));
		expect(store.page().records.map((value) => value.failedAt)).toEqual([1234, 1234, 1234]);
	});

	it('defaults to 100 candidates and rejects limits outside 1 to 1000', () => {
		const store = createDeadLetterStore();
		for (let n = 0; n < 101; n++) store.add(record(n));
		expect(store.page().records).toHaveLength(100);
		for (const limit of [0, -1, 1001, 1.5, Infinity, NaN, '2', null]) {
			expect(() => store.page({ limit })).toThrow(TypeError);
		}
		// A refusal is marked, so a caller can tell it from a failure of the store.
		for (const filter of [{ limit: 0 }, { maxBytes: 0 }, { topic: 7 }, { after: 'garbage' }]) {
			let refusal;
			try { store.page(filter); } catch (err) { refusal = err; }
			expect(refusal, JSON.stringify(filter)).toBeInstanceOf(TypeError);
			expect(refusal.code, JSON.stringify(filter)).toBe('INVALID_REQUEST');
		}
	});

	it('rejects malformed, cross-topic and foreign-store cursors', () => {
		const store = createDeadLetterStore();
		store.add(record(1)); store.add(record(2));
		const cursor = store.page({ topic: 'orders', limit: 1 }).next;
		expect(() => store.page({ topic: 'other', after: cursor })).toThrow(TypeError);
		expect(() => store.page({ after: cursor })).toThrow(TypeError);
		expect(() => createDeadLetterStore().page({ topic: 'orders', after: cursor })).toThrow(TypeError);
		for (const after of ['', 'garbage', '=', 'x'.repeat(4097), 7, {}, Buffer.from('{}').toString('base64url')]) {
			expect(() => store.page({ after })).toThrow(TypeError);
		}
		for (const topic of [null, 12, {}]) expect(() => store.page({ topic })).toThrow(TypeError);
	});

	it('accepts null as an initial cursor and preserves opaque cursor round trips', () => {
		const store = createDeadLetterStore();
		store.add(record(1)); store.add(record(2));
		const first = store.page({ after: null, limit: 1 });
		const after = JSON.parse(JSON.stringify(first.next));
		expect(store.page({ after, limit: 1 }).records).toHaveLength(1);
	});

	it('ends a page before the record that would pass the byte budget and resumes with it', () => {
		const store = createDeadLetterStore();
		const added = [100, 200, 300, 400, 500].map((at) => store.add(sized(at, 100)));
		const first = store.page({ maxBytes: 250 });
		expect(ids(first)).toEqual([added[4], added[3]]);
		expect(typeof first.next).toBe('string');
		const second = store.page({ maxBytes: 250, after: first.next });
		expect(ids(second)).toEqual([added[2], added[1]]);
		const third = store.page({ maxBytes: 250, after: second.next });
		expect(ids(third)).toEqual([added[0]]);
		expect(third.next).toBeNull();
		// A budget the records fill exactly is not exceeded.
		expect(ids(store.page({ maxBytes: 200 }))).toEqual([added[4], added[3]]);
		expect(ids(store.page({ maxBytes: 199 }))).toEqual([added[4]]);
	});

	it('returns a record larger than the byte budget alone and moves past it', () => {
		const store = createDeadLetterStore();
		const oldest = store.add(sized(100, 10));
		const large = store.add(sized(200, 1000));
		const newest = store.add(sized(300, 10));
		const first = store.page({ maxBytes: 50 });
		expect(ids(first)).toEqual([newest]);
		const second = store.page({ maxBytes: 50, after: first.next });
		expect(ids(second)).toEqual([large]);
		expect(typeof second.next).toBe('string');
		const third = store.page({ maxBytes: 50, after: second.next });
		expect(ids(third)).toEqual([oldest]);
		expect(third.next).toBeNull();
	});

	it('charges a payload by the UTF-8 length of its JSON text', () => {
		const store = createDeadLetterStore();
		// Ten two-byte characters and two quotes: 22 bytes each.
		const older = store.add({ ...record(100), data: 'ä'.repeat(10) });
		const newer = store.add({ ...record(200), data: 'ä'.repeat(10) });
		expect(ids(store.page({ maxBytes: 44 }))).toEqual([newer, older]);
		expect(ids(store.page({ maxBytes: 43 }))).toEqual([newer]);
		store.clear();
		// A payload with no JSON text is charged nothing.
		const bare = [100, 200, 300].map((at) => store.add({ ...record(at), data: undefined }));
		expect(ids(store.page({ maxBytes: 1 }))).toEqual(bare.reverse());
	});

	it('returns a payload whose serialization throws alone', () => {
		const store = createDeadLetterStore();
		const cyclic = {};
		cyclic.self = cyclic;
		const thrower = { toJSON() { throw new Error('no text'); } };
		const oldest = store.add(sized(100, 10));
		const unsized = store.add({ ...record(200), data: cyclic });
		const big = store.add({ ...record(300), data: 10n });
		const throwing = store.add({ ...record(350), data: thrower });
		const newest = store.add(sized(400, 10));
		const pages = [];
		let after = null;
		do {
			const page = store.page({ after });
			pages.push(page.records);
			after = page.next;
		} while (after !== null);
		expect(pages.map((records) => records.map((value) => value.id))).toEqual([[newest], [throwing], [big], [unsized], [oldest]]);
		// The page hands out the retained value itself, not a serialized copy.
		expect(pages[3][0].data).toBe(cyclic);
		expect(pages[1][0].data).toBe(thrower);
	});

	it('measures a payload when a page reads it, never at capture', () => {
		const store = createDeadLetterStore();
		const toJSON = vi.fn(() => 'payload');
		const id = store.add({ ...record(100), data: { toJSON } });
		store.list();
		store.get(id);
		store.count();
		store.summary();
		expect(toJSON).not.toHaveBeenCalled();
		store.page();
		expect(toJSON).toHaveBeenCalledTimes(1);
	});

	it('charges the size a payload has when the page reads it', () => {
		const store = createDeadLetterStore();
		const grown = { items: [] };
		const older = store.add({ ...record(100), data: grown });
		const newer = store.add(sized(200, 10));
		expect(ids(store.page({ maxBytes: 200 }))).toEqual([newer, older]);
		// The publisher still holds the payload and grows it after the capture.
		grown.items.push('y'.repeat(1000));
		const first = store.page({ maxBytes: 200 });
		expect(ids(first)).toEqual([newer]);
		expect(ids(store.page({ maxBytes: 200, after: first.next }))).toEqual([older]);
		// A payload replaced through the retained record is charged as replaced.
		store.get(older).data = 'x';
		expect(ids(store.page({ maxBytes: 200 }))).toEqual([newer, older]);
	});

	it('serializes at most the returned payloads and the one that ends the page', () => {
		const store = createDeadLetterStore();
		const counted = (failedAt, bytes) => {
			const toJSON = vi.fn(() => 'x'.repeat(bytes - 2));
			store.add({ ...record(failedAt), data: { toJSON } });
			return toJSON;
		};
		const probes = [100, 200, 300, 400, 500].map((at) => counted(at, 100));
		store.page({ maxBytes: 250 });
		// Newest two are returned, the third ends the page, the rest are untouched.
		expect(probes.map((probe) => probe.mock.calls.length)).toEqual([0, 0, 1, 1, 1]);
	});

	it('pages in order after an expiry sweep removed records from both indexes', () => {
		let clock = 1000;
		setRuntimeEnv({ clock: { now: () => clock } });
		const store = createDeadLetterStore({ ttlMs: 500 });
		// Backdated captures: insertion order differs from failure-time order.
		const stale = [520, 510, 530].map((at) => store.add({ ...record(at), topic: 'refunds' }));
		const live = [900, 880, 950].map((at) => store.add(record(at)));
		const mixed = store.add({ ...record(940), topic: 'refunds' });
		clock = 1100;
		// count() sweeps: everything that failed before 600 is dropped.
		expect(store.count()).toBe(4);
		for (const id of stale) expect(store.get(id)).toBeNull();
		expect(traverse(store, { limit: 2 })).toEqual([live[2], mixed, live[0], live[1]]);
		expect(traverse(store, { limit: 1, topic: 'refunds' })).toEqual([mixed]);
		expect(pageSizes(store, { limit: 2 })).toEqual(full(4, 2));
		expect(pageSizes(store, { limit: 1, topic: 'refunds' })).toEqual(full(1, 1));
		clock = 1500;
		// Every refund has expired now; the topic starts again from nothing.
		expect(store.count({ topic: 'refunds' })).toBe(0);
		expect(store.page({ topic: 'refunds' })).toEqual({ records: [], next: null });
		const again = store.add({ ...record(1490), topic: 'refunds' });
		expect(traverse(store, { topic: 'refunds' })).toEqual([again]);
		expect(traverse(store, {})).toEqual([again]);
	});

	it('pages in order after an erasure removed scattered records from several topics', () => {
		const store = createDeadLetterStore({ max: 500, forgetUserId: (entry) => entry.data.user });
		const kept = [];
		for (let n = 0; n < 200; n++) {
			const user = 'u' + (n % 4);
			const topic = n % 3 === 0 ? 'refunds' : n % 3 === 1 ? 'orders' : 'returns';
			const id = store.add({ ...record(1000 + (n % 25)), topic, data: { user } });
			if (user !== 'u1') kept.push({ id, topic, failedAt: 1000 + (n % 25) });
		}
		expect(store.purgeUser(null, 'u1')).toBe(50);
		const order = (topic) => kept
			.filter((value) => topic === undefined || value.topic === topic)
			.sort((a, b) => b.failedAt - a.failedAt || Number(b.id) - Number(a.id))
			.map((value) => value.id);
		expect(traverse(store, { limit: 7 })).toEqual(order(undefined));
		expect(pageSizes(store, { limit: 7 })).toEqual(full(150, 7));
		for (const topic of ['refunds', 'orders', 'returns']) {
			expect(traverse(store, { limit: 7, topic })).toEqual(order(topic));
			expect(pageSizes(store, { limit: 7, topic })).toEqual(full(order(topic).length, 7));
		}
		expect(store.count()).toBe(150);
		// An erasure that empties a topic leaves no index behind for it.
		const solo = createDeadLetterStore({ forgetUserId: (entry) => entry.data.user });
		solo.add({ ...record(1), topic: 'a', data: { user: 'x' } });
		solo.add({ ...record(2), topic: 'a', data: { user: 'x' } });
		solo.add({ ...record(3), topic: 'b', data: { user: 'y' } });
		expect(solo.purgeUser(null, 'x')).toBe(2);
		expect(solo.page({ topic: 'a' })).toEqual({ records: [], next: null });
		expect(traverse(solo, {})).toHaveLength(1);
	});

	it('reaches every record exactly once under any candidate limit and byte budget', () => {
		const store = createDeadLetterStore({ max: 500 });
		let state = 12345;
		const next = () => (state = (state * 1103515245 + 12345) % 2147483648);
		const expected = [];
		for (let n = 0; n < 300; n++) {
			const topic = next() % 3 === 0 ? 'refunds' : 'orders';
			const id = store.add({ ...sized(1000 + (next() % 40), 2 + (next() % 400)), topic });
			expected.push({ id, topic });
		}
		const order = (topic) => store.list({ topic, limit: 500 })
			.map((value) => ({ id: value.id, failedAt: value.failedAt }))
			.sort((a, b) => b.failedAt - a.failedAt || Number(b.id) - Number(a.id))
			.map((value) => value.id);
		for (const maxBytes of [1, 64, 500, 5000, 1048576]) {
			for (const limit of [1, 7, 100, 1000]) {
				expect(traverse(store, { limit, maxBytes })).toEqual(order(undefined));
				expect(traverse(store, { limit, maxBytes, topic: 'refunds' })).toEqual(order('refunds'));
			}
		}
		expect(order(undefined)).toHaveLength(expected.length);
	});

	it('leaves full pages when an erasure follows capacity evictions', () => {
		const store = createDeadLetterStore({ max: 100, forgetUserId: (entry) => entry.data.user });
		const kept = [];
		// Rising failure times: each capture past the cap evicts the oldest record.
		for (let n = 0; n < 160; n++) {
			const user = n % 2 ? 'u1' : 'u0';
			const topic = n % 4 < 2 ? 'orders' : 'refunds';
			const id = store.add({ ...record(1000 + n), topic, data: { user } });
			if (n >= 60 && user === 'u0') kept.push({ id, topic });
		}
		expect(store.count()).toBe(100);
		expect(store.purgeUser(null, 'u1')).toBe(50);
		const order = (topic) => kept.filter((value) => topic === undefined || value.topic === topic).map((value) => value.id).reverse();
		expect(traverse(store, { limit: 5 })).toEqual(order(undefined));
		expect(pageSizes(store, { limit: 5 })).toEqual(full(50, 5));
		for (const topic of ['orders', 'refunds']) {
			expect(traverse(store, { limit: 3, topic })).toEqual(order(topic));
			expect(pageSizes(store, { limit: 3, topic })).toEqual(full(order(topic).length, 3));
		}
		// Captures after the erasure take their place at the head of both indexes.
		const late = store.add({ ...record(2000), data: { user: 'u0' } });
		expect(ids(store.page({ limit: 1 }))).toEqual([late]);
		expect(ids(store.page({ limit: 1, topic: 'orders' }))).toEqual([late]);
	});

	it('continues after a byte-budget cut when records below it are removed or expire', () => {
		setRuntimeEnv({ clock: { now: () => 1000 } });
		const store = createDeadLetterStore({ ttlMs: 500 });
		const added = [600, 700, 800, 900, 1000].map((at) => store.add(sized(at, 100)));
		const first = store.page({ maxBytes: 200 });
		expect(ids(first)).toEqual([added[4], added[3]]);
		store.remove(added[3]);
		store.remove(added[2]);
		setRuntimeEnv({ clock: { now: () => 1150 } });
		// 600 has expired; 700 is the only candidate left below the boundary.
		const second = store.page({ maxBytes: 200, after: first.next });
		expect(ids(second)).toEqual([added[1]]);
		expect(second.next).toBeNull();
	});

	it('defaults to 1048576 bytes and rejects budgets outside 1 to 67108864', () => {
		const store = createDeadLetterStore();
		const added = [100, 200, 300].map((at) => store.add(sized(at, 600000)));
		const first = store.page();
		expect(ids(first)).toEqual([added[2]]);
		expect(ids(store.page({ maxBytes: 1200000 }))).toEqual([added[2], added[1]]);
		expect(ids(store.page({ maxBytes: 67108864 }))).toEqual(added.slice().reverse());
		for (const maxBytes of [0, -1, 67108865, 1.5, Infinity, NaN, '2', null]) {
			expect(() => store.page({ maxBytes })).toThrow(TypeError);
		}
	});
});
