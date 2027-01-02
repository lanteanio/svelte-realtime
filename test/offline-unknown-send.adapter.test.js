// A stored edit that never ran has to run later, also when the page cannot tell
// for sure that it was never sent: its copy could not be read for a moment, or it
// was sent without a mark of the server. Runs the real client, the installed
// adapter client and its test server.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { installLossyWebSocket } from './helpers/lossy-websocket.js';
import { setRuntimeEnv as setServerEnv, resetRuntimeEnv as resetServerEnv } from '../src/shared/runtime.js';
import { setRuntimeEnv as setClientEnv, resetRuntimeEnv as resetClientEnv } from '../src/client-runtime.js';

const lossy = installLossyWebSocket();
// Tabs share the store only in a browser, which the queue knows by this.
const page = new EventTarget();
const added = typeof globalThis.addEventListener !== 'function';
if (added) {
	globalThis.addEventListener = page.addEventListener.bind(page);
	globalThis.removeEventListener = page.removeEventListener.bind(page);
}
const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { live, realtime, __register, _prepareHmr, _resetLifecycle, _resetIdempotencyStore } = await import('../src/server.js');
const client = await import('../src/client.js');
const { _resetOffline } = await import('../src/client/offline.js');

const HOUR = 3600_000;
let ahead = 0;
const clock = {
	now: () => Date.now() + ahead,
	wallEpoch: () => Date.now() + ahead,
	monotonic: () => performance.timeOrigin + performance.now() + ahead
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 8000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

/** A store that outlives the process, with the contract of the shared ones. */
function sharedStore() {
	const rows = new Map();
	return {
		async acquire(key, ttlSec) {
			const row = rows.get(key);
			if (row && row.expiresAt > clock.now()) return 'value' in row ? { result: JSON.parse(row.value) } : { pending: true };
			const mine = { expiresAt: clock.now() + 60_000 };
			rows.set(key, mine);
			return {
				acquired: true,
				async commit(value) { rows.set(key, { value: JSON.stringify(value), expiresAt: clock.now() + ttlSec * 1000 }); },
				async abort() { if (rows.get(key) === mine) rows.delete(key); }
			};
		}
	};
}

/** Queue storage of an app, of which single calls can fail. */
function pageStorage(single) {
	const rows = new Map();
	const list = (prefix) => [...rows].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1);
	const storage = {
		rows,
		/** @type {null | ((op: string, key: string) => boolean)} */
		fails: null,
		async getAll(prefix) { check('getAll', prefix); return list(prefix).map(([key, value]) => ({ key, value: structuredClone(value) })); },
		async put(key, value) { check('put', key); rows.set(key, structuredClone(value)); },
		async delete(key) { check('delete', key); rows.delete(key); },
		async clear(prefix) { for (const [key] of list(prefix)) rows.delete(key); }
	};
	const check = (op, key) => { if (storage.fails?.(op, key)) throw new Error(op + ' failed'); };
	if (single) {
		storage.keys = async (prefix) => { check('keys', prefix); return list(prefix).map(([key]) => key); };
		storage.get = async (key) => { check('get', key); return structuredClone(rows.get(key)); };
	}
	return storage;
}
const queued = (storage) => [...storage.rows.keys()].filter((key) => key.startsWith('q:')).length;

let server, conn, runs, reports;
const isDown = () => lossy.link.sockets.at(-1).readyState !== 1;

/** Lose the `nth` call of `path` on its way to the server, and the connection with it. */
function loseCall(path, nth) {
	const lost = { count: 0 };
	let seen = 0;
	lossy.link.outbound = (data, send) => {
		if (typeof data !== 'string' || JSON.parse(data).rpc !== path || ++seen < nth) return send();
		if (lost.count++ === 0) setTimeout(() => client.simulateOffline(), 0);
	};
	return lost;
}

const open = (storage) => client.configure({ offline: { queue: true, persist: storage, persistKey: 'ann', onReplayError: (call, error) => reports.push(error.code) } });

beforeAll(async () => {
	setServerEnv({ clock });
	setClientEnv({ clock });
	_resetLifecycle();
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'ann' }) } });
	conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
});

beforeEach(() => {
	ahead = 0;
	runs = [];
	reports = [];
	lossy.link.outbound = null;
	_resetIdempotencyStore();
	_resetOffline();
});

afterEach(async () => {
	lossy.link.outbound = null;
	client.resumeOnline();
	await until(() => !isDown(), 'the connection');
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
	resetServerEnv();
	resetClientEnv();
	lossy.restore();
	if (added) {
		delete globalThis.addEventListener;
		delete globalThis.removeEventListener;
	}
});

describe('stored edits that were never sent', () => {
	it.each([
		['one by one', true, HOUR], ['one by one', true, 72 * HOUR],
		['all at once', false, HOUR], ['all at once', false, 72 * HOUR]
	])('run although the store could not be read for a moment after a cut upload (%s, get: %s, waited %d ms)', async (_how, single, waited) => {
		const storage = pageStorage(single);
		const path = `unknown/${single}-${waited}`;
		__register(path, live.idempotent({ store: sharedStore() }, async (ctx, n) => { runs.push(n); return 'added'; }));
		open(storage);
		client.simulateOffline();
		for (let n = 1; n <= 30; n++) client.__rpc(path)(n).catch(() => {});
		await until(() => queued(storage) === 30, 'the stored calls');
		ahead += waited;
		const lost = loseCall(path, 6);
		client.resumeOnline();
		await until(() => lost.count === 1 && isDown(), 'the lost call');
		lossy.link.outbound = null;
		await sleep(50);
		expect(runs).toHaveLength(5);

		// Once, at the next connection: the values, after the keys were read.
		let reads = 0;
		storage.fails = single
			? (op) => op === 'get' && ++reads <= 30
			: (op, key) => op === 'getAll' && key.startsWith('q:') && ++reads === 2;
		client.resumeOnline();
		await until(() => queued(storage) === 0, 'the end of the upload');
		expect(reports).toEqual([]);
		expect([...runs].sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
	}, 20_000);

	it('keep their order when the copy of one of them could not be read', async () => {
		const storage = pageStorage(true);
		__register('unknown/order', live.idempotent({ store: sharedStore() }, async (ctx, n) => { runs.push(n); return 'added'; }));
		open(storage);
		client.simulateOffline();
		for (let n = 1; n <= 12; n++) client.__rpc('unknown/order')(n).catch(() => {});
		await until(() => queued(storage) === 12, 'the stored calls');
		const lost = loseCall('unknown/order', 4);
		client.resumeOnline();
		await until(() => lost.count === 1 && isDown(), 'the lost call');
		lossy.link.outbound = null;
		await sleep(50);

		let failed = 0;
		storage.fails = (op, key) => op === 'get' && Number(key.split(':')[2]) === 8 && failed++ === 0;
		client.resumeOnline();
		await until(() => queued(storage) === 0, 'the end of the upload');
		expect(failed).toBeGreaterThan(1);
		expect(runs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		expect(client.offlineCheckpoint()).toEqual({ lastUploadedSeq: 12, gapDetected: false });
	});

	it.each([['for a moment', 2], ['any more', Infinity]])('do not run twice when another tab sent one and its copy cannot be read, nor the keys %s', async (_how, lastFailed) => {
		const storage = pageStorage(true);
		const path = 'unknown/other-tab-' + lastFailed;
		__register(path, live.idempotent({}, async (ctx, n) => { runs.push(n); return 'added'; }));
		open(storage);
		client.simulateOffline();
		for (let n = 1; n <= 3; n++) client.__rpc(path)(n).catch(() => {});
		await until(() => queued(storage) === 3, 'the stored calls');
		// The other tab sent the second one, and both it and that server are gone.
		const key = [...storage.rows.keys()].filter((k) => k.startsWith('q:')).sort()[1];
		storage.rows.set(key, { ...storage.rows.get(key), sentAt: clock.now(), since: 'mydr5q81.aaaaaaaaaaaa.2vphstzk.u19v8', keep: HOUR });
		storage.rows.set('c:ann', { lastUploadedSeq: 0, gapDetected: false, batchFailedSeq: null, batchClean: false, expiresAt: clock.now() + 100 * HOUR });
		ahead += HOUR;
		_resetIdempotencyStore();
		ahead += 60_000;

		let drains = 0;
		storage.fails = (op, k) => {
			if (!k.startsWith('q:')) return false;
			if (op === 'keys') return ++drains > 1 && drains <= lastFailed;
			return op === 'get' && drains === 1;
		};
		client.resumeOnline();
		await until(() => queued(storage) === 0, 'the end of the upload', 15_000);
		expect(runs).not.toContain(2);
		expect(reports).toContain('IDEMPOTENCY_KEY_EXPIRED');
	}, 20_000);
});

describe('an edit that was sent without a mark of the server and never arrived', () => {
	it('runs on the next page when the app made it again with its own key', async () => {
		const storage = pageStorage(true);
		__register('unknown/key', live.idempotent({ store: sharedStore() }, async (ctx, n) => { runs.push(n); return 'added'; }));
		open(storage);
		await until(() => !isDown(), 'the connection');
		await sleep(50);
		const save = client.__rpc('unknown/key').with({ idempotencyKey: 'form-1' });
		loseCall('unknown/key', 1);
		await expect(save(1)).rejects.toMatchObject({ code: 'DISCONNECTED' });
		lossy.link.outbound = null;
		save(1).catch(() => {});
		await until(() => queued(storage) === 1, 'the stored call');
		_resetOffline();
		open(storage);
		ahead += HOUR;
		client.resumeOnline();
		await until(() => queued(storage) === 0, 'the end of the upload');
		expect(reports).toEqual([]);
		expect(runs).toEqual([1]);
	});

	it('runs on the next page when the server had not answered the question for a mark', async () => {
		const storage = pageStorage(true);
		__register('unknown/mark', live.idempotent({ store: sharedStore() }, async (ctx, n) => { runs.push(n); return 'added'; }));
		open(storage);
		client.simulateOffline();
		for (let n = 1; n <= 5; n++) client.__rpc('unknown/mark')(n).catch(() => {});
		await until(() => queued(storage) === 5, 'the stored calls');
		const lost = loseCall('unknown/mark', 3);
		const lose = lossy.link.outbound;
		lossy.link.outbound = (data, send) => { if (JSON.parse(data).rpc !== '__offline/mark') lose(data, send); };
		client.resumeOnline();
		await until(() => lost.count === 1 && isDown(), 'the lost call', 10_000);
		lossy.link.outbound = null;
		_resetOffline();
		open(storage);
		ahead += HOUR;
		client.resumeOnline();
		await until(() => queued(storage) === 0, 'the end of the upload');
		expect(reports).toEqual([]);
		expect(runs).toEqual([1, 2, 3, 4, 5]);
	}, 20_000);
});
