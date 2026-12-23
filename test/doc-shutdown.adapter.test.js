// What a stopping server does with the documents it has loaded: it saves them
// before anything of the app closes their storage. A server that takes part in
// cluster erasure stores nothing any more once it gave its slot back.

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	__register, _prepareHmr, _resetCrdt, configureForget, live, onShutdown, realtime, setOperationalEventSink, startForgetCluster
} from '../src/server.js';
import { _resetLifecycle } from '../src/server/lifecycle.js';
import { _setForgetClusterActive } from '../src/server/aggregate-generation.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = bytes => {
	const doc = new Y.Doc();
	if (bytes) Y.applyUpdate(doc, new Uint8Array(bytes));
	return doc.getText('body').toString();
};
let server, socket, restoreSink, events;

beforeEach(() => {
	_resetLifecycle();
	events = [];
	restoreSink = setOperationalEventSink(event => events.push(event));
});
afterEach(async () => {
	restoreSink();
	socket?.close();
	await server?.close();
	server = socket = undefined;
	_resetCrdt();
	_prepareHmr();
	_resetLifecycle();
	_setForgetClusterActive(false);
	configureForget(null);
	vi.restoreAllMocks();
});

/** Start a server with one document and type into it. Nothing saves it by itself within the test. */
async function typed(options, { crdt, handler = realtime(), during } = {}) {
	const board = live.doc({ topic: 'page', guard: () => true, debounceWait: 60_000, debounceMaxWait: 60_000, ...options });
	__register('page/page/__doc/sync', board.__docSync, 'page');
	__register('page/page/__doc/update', board.__docUpdate, 'page');
	server = await createTestServer({ handler: { ...handler } });
	if (crdt) server.platform.crdt = crdt;
	socket = new WebSocket(server.wsUrl);
	const replies = new Map();
	socket.addEventListener('message', ({ data }) => {
		const { event, data: reply } = JSON.parse(data);
		replies.get(event)?.(reply);
	});
	await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
	const call = (rpc, args) => new Promise((resolve) => {
		const id = randomUUID();
		replies.set(id, resolve);
		socket.send(JSON.stringify({ rpc: 'page/page/__doc/' + rpc, id, args }));
	});
	expect(await call('sync', [[], 1])).toMatchObject({ ok: true });
	const doc = new Y.Doc();
	doc.getText('body').insert(0, 'last words');
	const written = call('update', [Array.from(Y.encodeStateAsUpdate(doc)), 1]);
	if (!during) expect(await written).toMatchObject({ ok: true });
	else await during;
	return { call };
}

/** Storage in memory. `delay` is the time one write takes. */
function storage(delay = 0) {
	const held = { bytes: null, stores: 0 };
	held.persist = {
		load: async () => held.bytes,
		store: async (_topic, bytes) => {
			held.stores++;
			await sleep(delay);
			held.bytes = Array.from(bytes);
		}
	};
	return held;
}

const lease = (outcomes) => ({
	instanceId: 'here', onMessage() {}, relayUpdate() {}, requestSync() {}, sendSyncReply() {},
	acquirePersistDetailed: vi.fn(async () => ({ acquired: outcomes.length > 1 ? outcomes.shift() : outcomes[0], fresh: false }))
});

describe('a stopping server', () => {
	it.each(['shutdown', 'dispose'])('saves its documents before a handler of the app closes the storage (%s)', async (step) => {
		const held = storage(100);
		const hooks = realtime();
		await typed({ persist: held.persist }, { handler: hooks });
		const seen = [];
		onShutdown(() => { seen.push(text(held.bytes)); });
		const { platform } = server;
		if (step === 'dispose') {
			await hooks.shutdown({ platform, deferDispose: true });
			expect(text(held.bytes)).toBe('last words');
		}
		await hooks[step]({ platform });
		expect(seen).toEqual(['last words']);
		expect(held.stores).toBe(1);
	});

	it('waits for the lease of another worker, without reporting it', async () => {
		const held = storage();
		const onError = vi.fn();
		const crdt = lease([false, false, true]);
		await typed({ persist: held.persist, onError }, { crdt });
		await server.close();
		expect(text(held.bytes)).toBe('last words');
		expect(onError).not.toHaveBeenCalled();
		expect(events.map(({ event }) => event)).not.toContain('doc.shutdown.unsaved');
	});

	it('lets an edit finish that a shared store is still deciding', async () => {
		const committing = Promise.withResolvers();
		let stored = null;
		const admissionStore = {
			load: async () => null,
			commit: async (_topic, change) => {
				const bytes = change.snapshot();
				committing.resolve();
				await sleep(150);
				stored = bytes;
				return true;
			}
		};
		await typed({ admissionStore }, { during: committing.promise });
		const seen = [];
		onShutdown(() => { seen.push(text(stored)); });
		await server.close();
		expect(seen).toEqual(['last words']);
	});

	it('gives up after ten seconds and says how many documents are not saved, without their names', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const hooks = realtime();
		await typed({ persist: { load: async () => null, store: async () => { throw new Error('database away'); } } }, { handler: hooks });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const clock = performance.now() - Date.now();
		vi.spyOn(performance, 'now').mockImplementation(() => clock + Date.now());
		try {
			let done = false;
			const stopped = hooks.shutdown({ platform: server.platform }).then(() => { done = true; });
			await vi.advanceTimersByTimeAsync(8000);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(2000);
			await stopped;
		} finally { vi.useRealTimers(); }
		const [report, ...more] = events.filter(({ event }) => event === 'doc.shutdown.unsaved');
		expect(more).toEqual([]);
		expect(report).toMatchObject({ severity: 'error', attributes: { documents: 1 } });
		expect(JSON.stringify(report)).not.toContain('page');
	});

	it('does not wait past the signal of the adapter', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const hooks = realtime();
		await typed({ persist: { load: async () => null, store: async () => { throw new Error('database away'); } } }, { handler: hooks });
		const started = performance.now();
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.timeout(50) });
		expect(performance.now() - started).toBeLessThan(5000);
	});
});

describe('a server that leaves the roster of a cluster erasure', () => {
	/** Two slots, of which this process holds the first. The other one is confirmed. */
	function roster() {
		const jobs = new Map();
		let holder = null;
		const store = {
			workers: ['here', 'there'],
			owner: vi.fn(async () => holder),
			join: async (_worker, incarnation) => { holder = incarnation; return true; },
			leave: vi.fn(async () => { holder = null; return true; }),
			begin: async (_worker, _incarnation, intent) => { jobs.set(intent.id, { intent, status: 'pending' }); return true; },
			pending: async () => [...jobs.values()].filter(({ status }) => status !== 'completed').map(({ intent }) => structuredClone(intent)),
			record: async (_worker, incarnation, id, receipt) => { Object.assign(jobs.get(id), receipt, { incarnation }); return true; },
			get: async (id) => {
				const { intent, ...here } = jobs.get(id);
				return { id, origin: intent.origin, workers: { here, there: { status: 'completed', incarnation: randomUUID(), rowsAffected: 0, surfaces: {} } } };
			},
			/** An erasure that the other server opened. */
			open(names) {
				const id = randomUUID();
				jobs.set(id, { status: 'pending', intent: { id, origin: 'there', shared: ['durable'], run: { userId: 'ann', tenantId: null, cascade: { crdt: names } } } });
				return () => jobs.get(id).status;
			}
		};
		return store;
	}
	const join = store => startForgetCluster({ store, worker: 'here', pollIntervalMs: 20, timeoutMs: 1000 });

	it('stores nothing after the slot is free, neither when the sockets close nor for a peer', async () => {
		const held = storage(20);
		const hooks = realtime();
		const crdt = lease([true]);
		let peer;
		crdt.onMessage = handlers => { peer = handlers; };
		await typed({ persist: held.persist }, { handler: hooks, crdt });
		configureForget({ store: { purgeUser: async () => 0 } });
		const store = roster();
		await join(store);
		const seen = [];
		onShutdown(async () => {
			seen.push(await store.owner(), text(held.bytes), held.stores);
			held.bytes = null; // An erasure that no longer reaches this server.
			const doc = new Y.Doc();
			doc.getText('body').insert(0, 'from a peer');
			seen.push(peer.hasTopic('topic:page', 'page'));
			peer.onUpdate('topic:page', 'page', Array.from(Y.encodeStateAsUpdate(doc)));
		});
		await server.close();
		await sleep(100);
		expect(seen).toEqual([null, 'last words', 1, false]);
		expect(held).toMatchObject({ bytes: null, stores: 1 });
	});

	it('keeps the slot and goes on erasing while a document cannot be saved', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const hooks = realtime();
		await typed({ persist: { load: async () => null, store: async () => { throw new Error('database away'); } } }, { handler: hooks });
		const purgeUser = vi.fn(async () => 0);
		configureForget({ store: { purgeUser } });
		const store = roster();
		const cluster = await join(store);
		let status;
		onShutdown(async () => {
			await expect(cluster.close()).rejects.toThrow('Documents could not be saved');
			status = store.open(['page']);
			await expect.poll(status).toBe('completed');
			// Nothing is left to save now.
			await cluster.close();
		});
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.timeout(50) });
		expect(events.filter(({ event }) => event === 'forget-cluster.slot-kept')).toHaveLength(1);
		expect(status()).toBe('completed');
		expect(purgeUser).toHaveBeenCalledTimes(1);
		expect(store.leave).toHaveBeenCalledTimes(1);
	});

	it('confirms an erasure only when a save that was running has ended, and deletes the copy again', async () => {
		const held = storage(300);
		await typed({ persist: held.persist, debounceWait: 0, debounceMaxWait: 0 });
		const purgeUser = vi.fn(async () => { held.bytes = null; return 1; });
		configureForget({ store: { purgeUser } });
		const store = roster();
		const cluster = await join(store);
		await expect.poll(() => held.stores).toBe(1);
		const status = store.open(['page']);
		await sleep(100);
		expect(status()).toBe('pending');
		await expect.poll(status).toBe('completed');
		expect(held.bytes).toBeNull();
		expect(purgeUser).toHaveBeenCalledTimes(1);
		await cluster.close();
	});
});
