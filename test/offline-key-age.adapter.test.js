// A replay whose answer was lost goes up again under the same key, and the
// device can be gone for days in between. The server remembers a key for a
// limited time, so it has to refuse what it may have forgotten. Runs the real
// client, the installed adapter client and its test server. Each side has a clock
// of its own that a test can move, the timers run as they are.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { installLossyWebSocket, frameTopic } from './helpers/lossy-websocket.js';
import { setRuntimeEnv as setServerEnv, resetRuntimeEnv as resetServerEnv } from '../src/shared/runtime.js';
import { setRuntimeEnv as setClientEnv, resetRuntimeEnv as resetClientEnv } from '../src/client-runtime.js';

const lossy = installLossyWebSocket();
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { live, LiveError, realtime, __register, _prepareHmr, _resetLifecycle, _resetIdempotencyStore } = await import('../src/server.js');
const client = await import('../src/client.js');
const { _resetOffline } = await import('../src/client/offline.js');

const HOUR = 3600_000;
const DAY = 24 * HOUR;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
	const end = Date.now() + 5000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

/** How far each clock is ahead of the real one. A device also has one that nobody sets. */
const ahead = { server: 0, device: 0, ticks: 0 };
const clockOf = (wall, ticks = wall) => ({
	now: () => Date.now() + ahead[wall],
	wallEpoch: () => Date.now() + ahead[wall],
	monotonic: () => performance.timeOrigin + performance.now() + ahead[ticks]
});
const serverClock = clockOf('server');
/** Time passes for everybody. */
function pass(ms) { for (const name in ahead) ahead[name] += ms; }

/** A store that outlives the process, with the contract of the shared ones. */
function sharedStore() {
	const rows = new Map();
	const ttls = [];
	return {
		rows, ttls,
		async acquire(key, ttlSec) {
			ttls.push(ttlSec);
			const row = rows.get(key);
			if (row && row.expiresAt > serverClock.now()) return 'value' in row ? { result: JSON.parse(row.value) } : { pending: true };
			const mine = { expiresAt: serverClock.now() + 60_000 };
			rows.set(key, mine);
			return {
				acquired: true,
				async commit(value) { rows.set(key, { value: JSON.stringify(value), expiresAt: serverClock.now() + ttlSec * 1000 }); },
				async abort() { if (rows.get(key) === mine) rows.delete(key); }
			};
		}
	};
}

/** Queue storage that survives a page, as IndexedDB does. */
function pageStorage() {
	const rows = new Map();
	return {
		rows,
		async getAll(prefix) { return [...rows].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => ({ key, value: structuredClone(value) })); },
		async put(key, value) { rows.set(key, structuredClone(value)); },
		async delete(key) { rows.delete(key); },
		async clear(prefix) { for (const key of [...rows.keys()]) if (key.startsWith(prefix)) rows.delete(key); }
	};
}

let server, conn, runs, reports, user;

/** Lose the answers of `path`, and the connection with the first of them. */
function loseAnswers(path) {
	const ids = new Set();
	const lost = { count: 0 };
	lossy.link.inbound = (event, deliver) => {
		if (frameTopic(event) === '__rpc') {
			for (const f of lossy.link.sent) if (f.rpc === path) ids.add(f.id);
			if (ids.has(JSON.parse(event.data).event)) {
				if (lost.count++ === 0) setTimeout(() => client.simulateOffline(), 0);
				return;
			}
		}
		deliver();
	};
	return lost;
}

const sendsOf = (path) => lossy.link.sent.filter((f) => f.rpc === path);

beforeAll(async () => {
	setServerEnv({ clock: serverClock });
	setClientEnv({ clock: clockOf('device', 'ticks') });
	_resetLifecycle();
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => user ? { id: user } : {} } });
	conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
});

beforeEach(() => {
	for (const name in ahead) ahead[name] = 0;
	user = 'ann';
	runs = 0;
	reports = [];
	lossy.link.inbound = lossy.link.outbound = null;
	_resetIdempotencyStore();
	_resetOffline();
	client.configure({ offline: { queue: true, onReplayError: (call, error) => reports.push({ call, error }) } });
});

afterEach(async () => {
	lossy.link.inbound = lossy.link.outbound = null;
	client.resumeOnline();
	await until(() => client.__rpc && lossy.link.sockets.at(-1).readyState === 1, 'the connection');
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
	resetServerEnv();
	resetClientEnv();
	lossy.restore();
});

/** Lose the calls of `path` on their way to the server, and the connection with the first of them. */
function loseCalls(path) {
	const lost = { count: 0 };
	lossy.link.outbound = (data, send) => {
		if (typeof data !== 'string' || JSON.parse(data).rpc !== path) return send();
		if (lost.count++ === 0) setTimeout(() => client.simulateOffline(), 0);
	};
	return lost;
}

/** Make a call offline and lose the answer to its replay, or the call itself. */
async function loseOne(path, call = client.__rpc(path), lose = loseAnswers) {
	client.simulateOffline();
	const saved = call({ id: 1 });
	saved.catch(() => {});
	const lost = lose(path);
	client.resumeOnline();
	await until(() => lost.count === 1 && lossy.link.sockets.at(-1).readyState !== 1, 'the lost answer');
	lossy.link.inbound = lossy.link.outbound = null;
	// In an object, so that awaiting this does not wait for the call.
	return { saved };
}

describe('a queued call whose answer was lost', () => {
	it('gets its first answer after three days from a store that outlives the process', async () => {
		const store = sharedStore();
		__register('age/shared', live.idempotent({ store }, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/shared');
		expect(runs).toBe(1);
		pass(3 * DAY);
		client.resumeOnline();
		await expect(saved).resolves.toBe('added');
		expect(runs).toBe(1);
		expect(reports).toEqual([]);
	});

	it('is refused after three days when the app named a shorter time', async () => {
		const store = sharedStore();
		__register('age/named', live.idempotent({ store, ttlSeconds: 48 * 3600 }, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/named');
		pass(3 * DAY);
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
		expect(store.ttls.every((ttl) => ttl === 48 * 3600)).toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0].error.code).toBe('IDEMPOTENCY_KEY_EXPIRED');
		expect(reports[0].call).toMatchObject({ path: 'age/named', args: [{ id: 1 }] });
		expect(reports[0].call.sentAt).toBeGreaterThanOrEqual(reports[0].call.queuedAt);
	});

	it('is refused after three days by the store in memory', async () => {
		__register('age/memory', live.idempotent({}, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/memory');
		pass(3 * DAY);
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it('is refused by a store in memory that began after it was sent', async () => {
		__register('age/restart', live.idempotent({}, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/restart');
		pass(2000);
		_resetIdempotencyStore();
		pass(3000);
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	// The server decides with its own clock, whatever that of the device says.
	it.each([
		['three minutes behind', 172_860_000, 172_680_000],
		['two hours ahead', 172_860_000, 172_860_000 + 2 * HOUR],
		['set back to before the call', 172_860_000, -30 * DAY],
		['standing still', 172_860_000, 0]
	])('is refused once its result is gone with the clock of the device %s', async (_what, server, device) => {
		for (const store of [undefined, sharedStore()]) {
			__register('age/skew', live.idempotent(store ? { store, ttlSeconds: 48 * 3600 } : {}, async () => { runs++; return 'added'; }));
			runs = 0;
			reports = [];
			const { saved } = await loseOne('age/skew');
			ahead.server += server;
			ahead.device += device;
			client.resumeOnline();
			await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
			expect(runs).toBe(1);
			expect(reports.map(({ error }) => error.code)).toEqual(['IDEMPOTENCY_KEY_EXPIRED']);
		}
	});

	it('is refused when the clock of the server was corrected so far that nobody knows', async () => {
		const store = sharedStore();
		__register('age/corrected', live.idempotent({ store }, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/corrected');
		store.rows.clear();
		ahead.server -= 2 * HOUR;
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it.each([['in memory', () => undefined], ['that outlives the process', sharedStore]])('runs at last when it never reached a server with a store %s', async (_what, createStore) => {
		const store = createStore();
		__register('age/unseen', live.idempotent(store ? { store } : {}, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/unseen', undefined, loseCalls);
		expect(runs).toBe(0);
		pass(DAY);
		// The clock of the device counts for nothing here either.
		ahead.device -= 20 * DAY;
		client.resumeOnline();
		await expect(saved).resolves.toBe('added');
		expect(runs).toBe(1);
		expect(sendsOf('age/unseen').slice(-2).map(({ retry }) => 'since' in retry)).toEqual([false, true]);
	});

	it.each([['ann', 'bob', 'IDEMPOTENCY_KEY_EXPIRED'], [null, 'ann', 'IDEMPOTENCY_KEY_EXPIRED'], ['ann', null, 'UNAUTHENTICATED']])('is refused if %s sent it and %s repeats it, whose results are others', async (first, second, code) => {
		user = first;
		__register('age/whose', live.idempotent({}, async () => { runs++; return 'voted'; }));
		const { saved } = await loseOne('age/whose');
		user = second;
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code });
		expect(runs).toBe(1);
	});

	it('is refused under another name, where its first result is not found', async () => {
		let path = 'age/old-name';
		const handler = async () => { runs++; return 'added'; };
		__register('age/old-name', live.idempotent({}, handler));
		__register('age/new-name', live.idempotent({}, handler));
		client.configure({ offline: { queue: true, replay: (queue) => queue.map((entry) => ({ ...entry, path })), onReplayError: (call, error) => reports.push({ call, error }) } });
		const { saved } = await loseOne('age/old-name');
		path = 'age/new-name';
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);

		// One that was sent under the new name from the start finds it there.
		const { saved: renamed } = await loseOne('age/new-name', client.__rpc('age/old-name'));
		client.resumeOnline();
		await expect(renamed).resolves.toBe('added');
		expect(runs).toBe(2);
	});

	it('is refused once its result is gone, although the clock of the server was set back', async () => {
		__register('age/stepped', live.idempotent({ ttlSeconds: 60 }, async () => { runs++; ahead.server -= 3 * 60_000; return 'added'; }));
		// The wall clock of the server only. The other one goes on.
		setServerEnv({ clock: { ...serverClock, monotonic: () => performance.timeOrigin + performance.now() + ahead.ticks } });
		onTestFinished(() => setServerEnv({ clock: serverClock }));
		_resetIdempotencyStore();
		const { saved } = await loseOne('age/stepped');
		pass(61_000);
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it('is refused after its result was erased', async () => {
		__register('age/erased', live.idempotent({}, async () => { runs++; return 'added'; }));
		const { saved } = await loseOne('age/erased');
		pass(5000);
		await live.forget('ann', { platform: server.platform });
		pass(5000);
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it('goes by what this page knows with a server that gives no mark', async () => {
		const older = (event, deliver) => {
			const frame = frameTopic(event) === '__rpc' ? JSON.parse(event.data) : null;
			if (frame && lossy.link.sent.some((f) => f.rpc === '__offline/mark' && f.id === frame.event)) {
				frame.data = { ok: false, code: 'NOT_FOUND', error: 'Not found' };
				deliver(new MessageEvent('message', { data: JSON.stringify(frame) }));
			} else deliver();
		};
		__register('age/older', live.idempotent({}, async () => { runs++; return 'added'; }));
		const lose = (path) => {
			const lost = loseAnswers(path), inner = lossy.link.inbound;
			lossy.link.inbound = (event, deliver) => inner(event, () => older(event, deliver));
			return lost;
		};
		const { saved } = await loseOne('age/older', undefined, lose);
		expect(runs).toBe(1);
		pass(2000);
		_resetIdempotencyStore();
		pass(1000);
		// Set back meanwhile, which the other clock of the page does not hide.
		ahead.device -= DAY;
		client.resumeOnline();
		await expect(saved).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
		expect(sendsOf('age/older').at(-1).retry.age).toBeGreaterThanOrEqual(3000);
	});
});

describe('a queued call that never ran', () => {
	it('runs after five days, however short its key is remembered', async () => {
		__register('age/waiting', live.idempotent({ ttlSeconds: 60 }, async () => { runs++; return 'added'; }));
		client.simulateOffline();
		const saved = client.__rpc('age/waiting')({ id: 1 });
		pass(5 * DAY);
		_resetIdempotencyStore();
		client.resumeOnline();
		await expect(saved).resolves.toBe('added');
		expect(runs).toBe(1);
		const [{ retry }] = sendsOf('age/waiting');
		expect(retry).toEqual({ keep: expect.any(Number) });
	});

	it('runs days after the server refused it', async () => {
		let signedIn = false;
		__register('age/refused', live.idempotent({ ttlSeconds: 60 }, async () => {
			if (!signedIn) throw new LiveError('RATE_LIMITED', 'later', { retryAfter: 4 * HOUR });
			runs++;
			return 'added';
		}));
		client.simulateOffline();
		const saved = client.__rpc('age/refused')({ id: 1 });
		client.resumeOnline();
		await until(() => reports.length === 1, 'the refusal');
		expect(reports[0].call).not.toHaveProperty('sentAt');
		client.simulateOffline();
		signedIn = true;
		pass(2 * DAY);
		client.resumeOnline();
		await expect(saved).resolves.toBe('added');
		expect(runs).toBe(1);
		expect(Object.keys(sendsOf('age/refused').at(-1).retry)).toEqual(['keep']);
	});
});

describe('a stored call after the page was closed', () => {
	async function closeAndReopen(storage, options = {}) {
		_resetOffline();
		const queue = (await import('../src/client/internal-state.js'))._offlineQueue;
		queue.length = 0;
		client.configure({ offline: { queue: true, persist: storage, persistKey: 'ann', onReplayError: (call, error) => reports.push({ call, error }), ...options } });
	}

	it.each([['after three days', 3 * DAY, 3 * DAY], ['after a correction of the clock', 172_860_000, 172_680_000]])('is refused %s', async (_when, server, device) => {
		const storage = pageStorage();
		__register('age/stored', live.idempotent({ ttlSeconds: 48 * 3600 }, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await loseOne('age/stored');
		expect([...storage.rows.values()].find((row) => row.path === 'age/stored')).toMatchObject({ sentAt: expect.any(Number), since: expect.any(String) });
		ahead.server += server;
		ahead.device += device;
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => reports.length === 1, 'the report');
		expect(reports[0].error.code).toBe('IDEMPOTENCY_KEY_EXPIRED');
		expect(runs).toBe(1);
	});

	/** Queue a call, wait until it is stored, and lose its answer. */
	async function storeAndLose(storage, path) {
		client.simulateOffline();
		const outcome = client.__rpc(path)({ id: 1 }).then((value) => ({ value }), (error) => ({ code: error.code }));
		await until(() => [...storage.rows.values()].some((row) => row.path === path), 'the stored call');
		const lost = loseAnswers(path);
		client.resumeOnline();
		await until(() => lost.count === 1 && lossy.link.sockets.at(-1).readyState !== 1, 'the lost answer');
		lossy.link.inbound = null;
		return { outcome };
	}
	const full = () => Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });

	it('does not run twice when the store refuses its mark once', async () => {
		const storage = pageStorage(), { put } = storage;
		let refusals = 0;
		storage.put = async (key, value) => { if (value.sentAt !== undefined && refusals++ === 0) throw full(); return put(key, value); };
		__register('age/once', live.idempotent({}, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await storeAndLose(storage, 'age/once');
		expect(refusals).toBe(2);
		pass(3 * DAY);
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => reports.length === 1, 'the report');
		expect(reports[0]).toMatchObject({ call: { path: 'age/once', args: [{ id: 1 }] }, error: { code: 'IDEMPOTENCY_KEY_EXPIRED' } });
		expect(runs).toBe(1);
	});

	it('is not kept when the store takes no mark at all, so the next page cannot repeat it', async () => {
		const storage = pageStorage(), { put } = storage;
		storage.put = async (key, value) => { if (value.sentAt !== undefined) throw full(); return put(key, value); };
		__register('age/full', live.idempotent({}, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await storeAndLose(storage, 'age/full');
		expect(runs).toBe(1);
		expect([...storage.rows.keys()].filter((key) => key.startsWith('q:'))).toEqual([]);
		expect(client.offlinePersistence().status).toBe('degraded');
		_resetIdempotencyStore();
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => lossy.link.sockets.at(-1).readyState === 1, 'the connection');
		await client.__rpc('age/full').with({ idempotencyKey: 'after' })({ id: 2 });
		expect(runs).toBe(2);
		expect(sendsOf('age/full').filter((f) => f.args[0].id === 1)).toHaveLength(1);
	});

	it('waits for the sign-in when its session has ended, and gets its first answer then', async () => {
		const storage = pageStorage();
		__register('age/session', live.idempotent({}, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await storeAndLose(storage, 'age/session');
		user = null;
		client.resumeOnline();
		await until(() => reports.length === 1, 'the report');
		expect(reports[0]).toMatchObject({ call: { sentAt: expect.any(Number) }, error: { code: 'UNAUTHENTICATED' } });
		client.simulateOffline();
		user = 'ann';
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => ![...storage.rows.values()].some((row) => row.path === 'age/session'), 'the answer');
		expect(reports).toHaveLength(1);
		expect(runs).toBe(1);
	});

	it('is stored again as sent once the store works, when the page stays open', async () => {
		const storage = pageStorage(), { put } = storage;
		let refusals = 0;
		storage.put = async (key, value) => { if (value.sentAt !== undefined && refusals++ < 3) throw full(); return put(key, value); };
		__register('age/again', live.idempotent({}, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await storeAndLose(storage, 'age/again');
		await until(() => [...storage.rows.values()].some((row) => row.path === 'age/again'), 'the stored call');
		expect([...storage.rows.values()].find((row) => row.path === 'age/again')).toMatchObject({ since: expect.any(String) });
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => ![...storage.rows.values()].some((row) => row.path === 'age/again'), 'the answer');
		expect(runs).toBe(1);
		expect(reports).toEqual([]);
	});

	it.each([
		['is refused without a mark of the server when a store in memory began after it', 0, expect.any(Number)],
		['is refused without a mark of the server when the clock of the device was set back', -HOUR, null]
	])('%s', async (_what, device, age) => {
		const storage = pageStorage();
		__register('age/unmarked', live.idempotent({}, async () => { runs++; return 'added'; }));
		await closeAndReopen(storage);
		await storeAndLose(storage, 'age/unmarked');
		for (const row of storage.rows.values()) if (row.path === 'age/unmarked') delete row.since;
		pass(2000);
		_resetIdempotencyStore();
		pass(3000);
		ahead.device += device;
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => reports.length === 1, 'the report');
		expect(reports[0].error.code).toBe('IDEMPOTENCY_KEY_EXPIRED');
		expect(sendsOf('age/unmarked').at(-1).retry.age).toEqual(age);
		expect(runs).toBe(1);
	});

	it.each([['an hour', HOUR, 1], ['three days', 3 * DAY, 0]])('with a key of the app that never arrived, repeated by the next page after %s', async (_when, time, expected) => {
		const storage = pageStorage(), path = 'age/keyed-' + expected;
		__register(path, live.idempotent({ store: sharedStore() }, async () => { runs++; return 'paid'; }));
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => lossy.link.sockets.at(-1).readyState === 1, 'the connection');
		const pay = client.__rpc(path).with({ idempotencyKey: 'order-5' });
		const lost = loseCalls(path);
		await expect(pay(1)).rejects.toMatchObject({ code: 'DISCONNECTED' });
		expect(lost.count).toBe(1);
		lossy.link.outbound = null;
		pay(1).catch(() => {});
		await until(() => [...storage.rows.values()].some((row) => row.path === path), 'the stored call');
		pass(time);
		await closeAndReopen(storage);
		client.resumeOnline();
		await until(() => runs + reports.length === 1, 'the repeat');
		expect(runs).toBe(expected);
		expect(reports.map((r) => r.error.code)).toEqual(expected ? [] : ['IDEMPOTENCY_KEY_EXPIRED']);
	});

	it('is stored as sent before it leaves', async () => {
		const storage = pageStorage();
		const order = [];
		const put = storage.put;
		storage.put = async (key, value) => {
			await sleep(10);
			if (value.sentAt !== undefined) order.push('stored');
			return put(key, value);
		};
		__register('age/order', live.idempotent({}, async () => { order.push('ran'); return 'added'; }));
		await closeAndReopen(storage);
		client.simulateOffline();
		const saved = client.__rpc('age/order')({ id: 1 });
		await until(() => storage.rows.size > 0, 'the stored call');
		client.resumeOnline();
		await saved;
		expect(order).toEqual(['stored', 'ran']);
	});
});

describe('a call with a key of the app', () => {
	it('says how old the key is when it is queued after its answer was lost', async () => {
		__register('age/keyed', live.idempotent({}, async () => { runs++; return 'paid'; }));
		const pay = client.__rpc('age/keyed').with({ idempotencyKey: 'order-1' });
		const lost = loseAnswers('age/keyed');
		await expect(pay(1)).rejects.toMatchObject({ code: 'DISCONNECTED' });
		expect(lost.count).toBe(1);
		lossy.link.inbound = null;
		const again = pay(1);
		pass(3 * DAY);
		client.resumeOnline();
		await expect(again).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it('says it as well when it is repeated on the next connection', async () => {
		__register('age/online', live.idempotent({}, async () => { runs++; return 'paid'; }));
		const pay = client.__rpc('age/online').with({ idempotencyKey: 'order-2' });
		loseAnswers('age/online');
		await expect(pay(1)).rejects.toMatchObject({ code: 'DISCONNECTED' });
		lossy.link.inbound = null;
		pass(2000);
		_resetIdempotencyStore();
		pass(3000);
		client.resumeOnline();
		await until(() => lossy.link.sockets.at(-1).readyState === 1, 'the connection');
		await expect(pay(1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it.each(['ann', null])('is refused once newer calls pushed its result out of memory, also on the next connection (%s)', async (who) => {
		const reconnect = async () => {
			client.simulateOffline();
			client.resumeOnline();
			await until(() => lossy.link.sockets.at(-1).readyState === 1, 'the connection');
		};
		user = who;
		await reconnect();
		__register('age/pushed', live.idempotent({}, async () => { runs++; return 'paid'; }));
		__register('age/other', live.idempotent({}, async () => 'kept'));
		const pay = client.__rpc('age/pushed').with({ idempotencyKey: 'order-4', timeout: 50 });
		lossy.link.inbound = (event, deliver) => {
			const frame = frameTopic(event) === '__rpc' ? JSON.parse(event.data) : null;
			if (!frame || !sendsOf('age/pushed').some((f) => f.id === frame.event)) deliver();
		};
		await expect(pay(1)).rejects.toMatchObject({ code: 'TIMEOUT' });
		lossy.link.inbound = null;
		// One caller can hold a thousand results, and a guest is one connection.
		const other = client.__rpc('age/other');
		for (let n = 0; n < 1000; n += 50) {
			await client.batch(() => Array.from({ length: 50 }, (_, i) => other.with({ idempotencyKey: 'other-' + (n + i) })(n + i)));
		}
		await reconnect();
		await expect(pay(1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_EXPIRED' });
		expect(runs).toBe(1);
	});

	it('runs again once its key has expired, if it was answered', async () => {
		__register('age/answered', live.idempotent({ ttlSeconds: 60 }, async () => { runs++; return 'paid'; }));
		const pay = client.__rpc('age/answered').with({ idempotencyKey: 'order-3' });
		await expect(pay(1)).resolves.toBe('paid');
		pass(HOUR);
		await expect(pay(1)).resolves.toBe('paid');
		expect(runs).toBe(2);
		expect(sendsOf('age/answered').every((f) => f.retry === undefined)).toBe(true);
	});
});
