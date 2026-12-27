// What a stopping server does with the documents it has loaded: it saves them
// before anything of the app closes their storage. A server that takes part in
// cluster erasure stores nothing any more once it gave its slot back.

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	__register, _prepareHmr, _resetCrdt, configureForget, listForgetJobs, live, onShutdown, realtime, resumeForgetJobs,
	setOperationalEventSink, startForgetCluster
} from '../src/server.js';
import { _saveDocsOnShutdown } from '../src/server/crdt.js';
import { _resetLifecycle } from '../src/server/lifecycle.js';
import { _setForgetClusterActive } from '../src/server/aggregate-generation.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const typing = words => {
	const doc = new Y.Doc();
	doc.getText('body').insert(0, words);
	return Array.from(Y.encodeStateAsUpdate(doc));
};
const text = bytes => {
	const doc = new Y.Doc();
	if (bytes) Y.applyUpdate(doc, new Uint8Array(bytes));
	return doc.getText('body').toString();
};
let server, restoreSink, events;
let sockets = [];

beforeEach(() => {
	_resetLifecycle();
	events = [];
	restoreSink = setOperationalEventSink(event => events.push(event));
});
afterEach(async () => {
	restoreSink();
	for (const socket of sockets) socket.close();
	sockets = [];
	await server?.close();
	server = undefined;
	_resetCrdt();
	_prepareHmr();
	_resetLifecycle();
	_setForgetClusterActive(false);
	configureForget(null);
	vi.restoreAllMocks();
});

/** A listen socket must not be closed twice. */
async function stop() {
	const closing = server;
	server = undefined;
	await closing.close();
}

/** Start a server with one document and type into it. Nothing saves it by itself within the test. */
async function typed(options, { crdt, handler = realtime(), during, oneWay = false } = {}) {
	const board = live.doc({ topic: 'page', guard: () => true, debounceWait: 60_000, debounceMaxWait: 60_000, ...options });
	__register('page/page/__doc/sync', board.__docSync, 'page');
	__register('page/page/__doc/update', board.__docUpdate, 'page');
	server = await createTestServer({ handler: { ...handler } });
	if (crdt) server.platform.crdt = crdt;
	const call = await visit();
	expect(await call('sync', [[], 1])).toMatchObject({ ok: true });
	const written = call('update', [typing('last words'), 1], oneWay);
	if (!during) expect(await written).toMatchObject({ ok: true });
	else await during;
	return { board, written };
}

/** Open a page. Resolves the function that calls the document. */
async function visit() {
	const socket = new WebSocket(server.wsUrl);
	sockets.push(socket);
	const replies = new Map();
	socket.addEventListener('message', ({ data }) => {
		const { event, data: reply } = JSON.parse(data);
		replies.get(event)?.(reply);
	});
	await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
	return (rpc, args, volatile) => new Promise((resolve) => {
		const id = randomUUID();
		replies.set(id, resolve);
		socket.send(JSON.stringify({ rpc: 'page/page/__doc/' + rpc, args, ...(volatile ? { volatile } : { id }) }));
	});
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
		await stop();
		expect(text(held.bytes)).toBe('last words');
		expect(onError).not.toHaveBeenCalled();
		expect(events.map(({ event }) => event)).not.toContain('doc.shutdown.unsaved');
	});

	it('reports edits that still wait for the lease of another worker as a warning', async () => {
		const held = storage();
		const hooks = realtime();
		await typed({ persist: held.persist }, { crdt: lease([false]), handler: hooks });
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.abort() });
		expect(held.stores).toBe(0);
		expect(events.filter(({ event }) => event === 'doc.shutdown.unsaved')).toMatchObject([{ severity: 'warn', attributes: { documents: 1, waiting: 1 } }]);
	});

	it.each([false, true])('lets an edit finish that a shared store is still deciding (one-way: %s)', async (oneWay) => {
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
		await typed({ admissionStore }, { during: committing.promise, oneWay });
		const seen = [];
		onShutdown(() => { seen.push(text(stored)); });
		await stop();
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

	it('saves its documents although an edit elsewhere is never decided, and once more what is decided meanwhile', async () => {
		const held = storage(100), committing = Promise.withResolvers(), answered = Promise.withResolvers();
		const asked = Promise.withResolvers(), allowed = Promise.withResolvers();
		const stuck = live.doc({ topic: 'stuck', guard: () => true, admissionStore: { load: async () => null, commit: () => { committing.resolve(); return answered.promise; } } });
		__register('page/stuck/__doc/sync', stuck.__docSync, 'page');
		__register('page/stuck/__doc/update', stuck.__docUpdate, 'page');
		let guard = () => true;
		await typed({ persist: held.persist, guard: () => guard() });
		guard = () => { asked.resolve(); return allowed.promise; };
		const socket = sockets[0];
		socket.send(JSON.stringify({ rpc: 'page/page/__doc/update', id: 'late', args: [typing('decided late'), 1] }));
		await asked.promise;
		socket.send(JSON.stringify({ rpc: 'page/stuck/__doc/sync', id: 'open', args: [[], 1] }));
		await sleep(50);
		socket.send(JSON.stringify({ rpc: 'page/stuck/__doc/update', id: 'edit', args: [typing('never'), 1] }));
		await committing.promise;
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const clock = performance.now() - Date.now();
		vi.spyOn(performance, 'now').mockImplementation(() => clock + Date.now());
		try {
			let done = false;
			const saved = _saveDocsOnShutdown().then(() => { done = true; });
			await vi.advanceTimersByTimeAsync(6000);
			expect(text(held.bytes)).toBe('last words');
			// The edits have the rest of the time, all but the second of the last write.
			expect(done).toBe(false);
			allowed.resolve(true);
			await vi.advanceTimersByTimeAsync(2500);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(1400);
			expect(done).toBe(true);
			await saved;
			expect(text(held.bytes)).toContain('last words');
			expect(text(held.bytes)).toContain('decided late');
		} finally {
			vi.useRealTimers();
			answered.resolve(true);
		}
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
			seen.push(peer.hasTopic('topic:page', 'page'));
			peer.onUpdate('topic:page', 'page', typing('from a peer'));
		});
		await stop();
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

	it('gives the slot back only after a write that was given up has landed', async () => {
		const landed = [];
		let first = true;
		const store = async () => {
			const slow = first;
			first = false;
			await sleep(slow ? 400 : 5);
			landed.push(slow ? 'slow' : 'quick');
		};
		const hooks = realtime();
		await typed({ persist: { load: async () => null, store } }, { handler: hooks });
		const slots = roster();
		await join(slots);
		slots.leave.mockImplementationOnce(async () => { landed.push('slot'); return true; });
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.abort() });
		expect(landed).toEqual(['quick', 'slow', 'slot']);
	});

	it('stores nothing for an edit or a save that was waiting when the slot went', async () => {
		const held = storage();
		const crdt = lease([false]);
		const hooks = realtime();
		await typed({ persist: held.persist }, { handler: hooks, crdt });
		await join(roster());
		onShutdown(() => { crdt.acquirePersistDetailed.mockImplementation(async () => ({ acquired: true, fresh: false })); });
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.abort() });
		await stop();
		await sleep(50);
		expect(crdt.acquirePersistDetailed).toHaveBeenCalledTimes(3);
		expect(held.stores).toBe(0);
	});

	it('commits no edit whose guard answers after the slot is free, nor a later one', async () => {
		const commit = vi.fn(async () => true);
		const answer = Promise.withResolvers();
		const asked = Promise.withResolvers();
		// Asked twice by the sync, then by the edit.
		const guard = vi.fn(() => true).mockImplementationOnce(() => true).mockImplementationOnce(() => true)
			.mockImplementationOnce(() => { asked.resolve(); return answer.promise; });
		const hooks = realtime();
		const { board, written } = await typed({ admissionStore: { load: async () => null, commit }, guard }, { handler: hooks, during: asked.promise });
		const visitor = { platform: mockPlatform(), ws: mockWs({ id: 'bob' }), user: { id: 'bob' }, abortSignal: new AbortController().signal };
		await board.__docSync(visitor, [], 9);
		await join(roster());
		let late;
		onShutdown(async () => {
			answer.resolve(true);
			late = await written;
			await expect(board.__docUpdate(visitor, typing('later'), 9)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		}, { drainMs: 20 });
		await hooks.shutdown({ platform: server.platform, signal: AbortSignal.abort() });
		expect(late).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(commit).not.toHaveBeenCalled();
	});

	it('writes nothing for an erased document that nobody had open and that waited for the lease of another worker', async () => {
		const held = storage();
		const crdt = lease([false]);
		await typed({ persist: held.persist }, { crdt });
		configureForget({ store: { purgeUser: async () => 0 } });
		const store = roster();
		const cluster = await join(store);
		sockets.pop().close();
		await expect.poll(() => crdt.acquirePersistDetailed.mock.calls.length).toBe(1);
		await expect.poll(store.open(['page'])).toBe('completed');
		crdt.acquirePersistDetailed.mockImplementation(async () => ({ acquired: true, fresh: false }));
		await sleep(1500);
		expect(crdt.acquirePersistDetailed).toHaveBeenCalledTimes(1);
		expect(held.stores).toBe(0);
		await cluster.close();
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

describe('an erasure while a save is running', () => {
	const erase = () => live.forget('ann', { tenantId: null, cascade: { crdt: ['page'] } });
	const running = { debounceWait: 0, debounceMaxWait: 0 };

	it('deletes the stored copy again when it had to give up on the save', async () => {
		const held = storage(400);
		const purgeUser = vi.fn(async () => { held.bytes = null; return 1; });
		configureForget({ store: { purgeUser }, jobs: true, timeoutMs: 50 });
		await typed({ persist: held.persist, ...running });
		await expect.poll(() => held.stores).toBe(1);
		const { job } = await erase().catch(error => error);
		expect((await listForgetJobs())[0]).toMatchObject({ id: job, local: { open: ['crdtDocs', 'durable'] } });
		await resumeForgetJobs({ id: job });
		expect((await listForgetJobs())[0].local.open).toEqual(['crdtDocs', 'durable']);
		await expect.poll(() => held.bytes).not.toBeNull();
		await resumeForgetJobs({ id: job });
		expect((await listForgetJobs())[0]).toMatchObject({ status: 'completed', local: null });
		expect(held.bytes).toBeNull();
	});

	it('keeps the second purge open while the durable store is not configured', async () => {
		const held = storage(200);
		const purgeUser = vi.fn(async () => { held.bytes = null; return 1; });
		configureForget({ store: { purgeUser }, jobs: true, timeoutMs: 50 });
		await typed({ persist: held.persist, ...running });
		await expect.poll(() => held.stores).toBe(1);
		const { job } = await erase().catch(error => error);
		await expect.poll(() => held.bytes).not.toBeNull();
		configureForget({ store: null });
		await resumeForgetJobs({ id: job });
		expect((await listForgetJobs())[0].local.open).toEqual(['durable']);
		configureForget({ store: { purgeUser } });
		await resumeForgetJobs({ id: job });
		expect((await listForgetJobs())[0].local).toBeNull();
		expect(held.bytes).toBeNull();
	});

	it('keeps an idle document of the same erasure closed until all is deleted', async () => {
		const held = storage(300);
		const other = { bytes: typing('old secret') };
		const idle = live.doc({ topic: 'idle', guard: () => true, ...running, persist: {
			load: async () => other.bytes, store: async (_topic, bytes) => { other.bytes = Array.from(bytes); }
		} });
		configureForget({ store: { purgeUser: async () => { held.bytes = other.bytes = null; return 2; } } });
		await typed({ persist: held.persist, ...running });
		await expect.poll(() => held.stores).toBe(1);
		const erased = live.forget('ann', { tenantId: null, cascade: { crdt: ['page', 'idle'] } });
		await sleep(50);
		const bob = { platform: mockPlatform(), ws: mockWs({ id: 'bob' }), user: { id: 'bob' }, abortSignal: new AbortController().signal };
		expect(text(Buffer.from((await idle.__docSync(bob, [], 1)).diff, 'base64'))).toBe('');
		expect(other.bytes).toBeNull();
		await erased;
		await idle.__docUpdate(bob, typing('bob '), 1);
		await sleep(50);
		expect(text(other.bytes)).toBe('bob ');
	});

	it('opens the document only after the stored copy is gone', async () => {
		const held = storage(300);
		held.bytes = typing('old secret');
		configureForget({ store: { purgeUser: async () => { held.bytes = null; return 1; } } });
		await typed({ persist: held.persist, ...running });
		await expect.poll(() => held.stores).toBe(1);
		const erased = erase();
		await sleep(50);
		const opened = async () => text(Buffer.from((await (await visit())('sync', [[], 1])).data.diff, 'base64'));
		expect(await opened()).toBe('');
		expect(await erased).toMatchObject({ ok: true });
		expect(await opened()).toBe('');
		expect(held).toMatchObject({ bytes: null, stores: 1 });
	});
});
