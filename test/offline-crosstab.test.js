import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answersMark, MARK } from './helpers/retry-mark.js';

function createSharedIndexedDb(opts = {}) {
	const map = new Map();
	const stores = new Set();
	let readFails = !!opts.readFails;
	let invalidStateOnce = !!opts.invalidStateOnce;
	let openCount = 0;
	const later = (fn) => setTimeout(fn, 0);

	const db = {
		objectStoreNames: { contains: (n) => stores.has(n) },
		createObjectStore: (n) => { stores.add(n); },
		close() {},
		transaction(_name, _mode) {
			if (invalidStateOnce) {
				invalidStateOnce = false;
				const err = new Error('The database connection is closing');
				err.name = 'InvalidStateError';
				throw err;
			}
			let pending = 0;
			let aborted = false;
			const tx = {
				error: null,
				oncomplete: null,
				onabort: null,
				abort() {
					if (aborted) return;
					aborted = true;
					later(() => tx.onabort?.());
				},
				objectStore() {
					return {
						put(value, key) {
							pending++;
							const req = { onsuccess: null, onerror: null };
							later(() => {
								if (aborted) return;
								map.set(key, structuredClone(value));
								req.onsuccess?.();
								if (--pending === 0 && !aborted) tx.oncomplete?.();
							});
							return req;
						},
						delete(keyOrRange) {
							pending++;
							const req = { onsuccess: null, onerror: null };
							later(() => {
								if (aborted) return;
								if (typeof keyOrRange === 'string') map.delete(keyOrRange);
								else for (const k of [...map.keys()]) if (k >= keyOrRange.lower && k <= keyOrRange.upper) map.delete(k);
								req.onsuccess?.();
								if (--pending === 0 && !aborted) tx.oncomplete?.();
							});
							return req;
						},
						get(key) {
							pending++;
							const req = { result: undefined, error: null, onsuccess: null, onerror: null };
							later(() => {
								if (aborted) return;
								if (readFails) {
									req.error = new Error('transient read abort');
									const ev = { defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; } };
									req.onerror?.(ev);
									if (!ev.defaultPrevented) tx.abort();
									else if (--pending === 0 && !aborted) tx.oncomplete?.();
									return;
								}
								req.result = structuredClone(map.get(key));
								req.onsuccess?.();
								if (--pending === 0 && !aborted) tx.oncomplete?.();
							});
							return req;
						},
						openKeyCursor(range) { return this.openCursor(range, true); },
						getAllKeys(range) { return this.getAll(range, true); },
						getAll(range, keysOnly = false) {
							pending++;
							const req = { result: undefined, error: null, onsuccess: null, onerror: null };
							const keys = [...map.keys()].filter((k) => k >= range.lower && k <= range.upper).sort();
							later(() => {
								if (aborted) return;
								if (readFails) {
									req.error = new Error('transient read abort');
									req.onerror?.();
									tx.abort();
									return;
								}
								req.result = keysOnly ? keys : keys.map((k) => structuredClone(map.get(k)));
								req.onsuccess?.();
								if (--pending === 0 && !aborted) tx.oncomplete?.();
							});
							return req;
						},
						openCursor(range, keysOnly = false) {
							pending++;
							const req = { result: null, error: null, onsuccess: null, onerror: null };
							const keys = [...map.keys()].filter((k) => !range || (k >= range.lower && k <= range.upper)).sort();
							let idx = 0;
							const step = () => later(() => {
								if (aborted) return;
								if (readFails) {
									req.error = new Error('transient read abort');
									req.onerror?.();
									return;
								}
								const key = keys[idx++];
								if (key === undefined) {
									req.result = null;
									req.onsuccess?.();
									if (--pending === 0 && !aborted) tx.oncomplete?.();
									return;
								}
								req.result = {
									key,
									...(keysOnly ? {} : { value: structuredClone(map.get(key)) }),
									continue() { step(); }
								};
								req.onsuccess?.();
							});
							step();
							return req;
						}
					};
				}
			};
			return tx;
		}
	};

	return {
		map,
		get openCount() { return openCount; },
		setReadFails(v) { readFails = v; },
		triggerInvalidStateOnce() { invalidStateOnce = true; },
		open() {
			openCount++;
			const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
			later(() => {
				if (stores.size === 0) req.onupgradeneeded?.();
				req.onsuccess?.();
			});
			return req;
		}
	};
}

function createSharedLocks() {
	const queues = new Map();
	let activeCount = 0;
	let maxConcurrent = 0;
	const requests = [];

	return {
		get activeCount() { return activeCount; },
		get maxConcurrent() { return maxConcurrent; },
		requests,
		locks: {
			request(name, optionsOrCb, maybeCb) {
				const opts = typeof optionsOrCb === 'function' ? {} : (optionsOrCb || {});
				const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
				requests.push({ name, opts });
				const signal = opts.signal;
				if (signal?.aborted) {
					const err = new Error('The request was aborted');
					err.name = 'AbortError';
					return Promise.reject(err);
				}
				const prev = queues.get(name) || Promise.resolve();
				let releaseNext;
				const nextGate = new Promise((resolve) => { releaseNext = resolve; });
				queues.set(name, prev.then(() => nextGate));

				return new Promise((resolve, reject) => {
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						releaseNext();
						const err = new Error('The request was aborted');
						err.name = 'AbortError';
						reject(err);
					};
					signal?.addEventListener?.('abort', onAbort, { once: true });

					prev.then(async () => {
						signal?.removeEventListener?.('abort', onAbort);
						if (aborted || signal?.aborted) {
							releaseNext();
							return;
						}
						activeCount++;
						if (activeCount > maxConcurrent) maxConcurrent = activeCount;
						try {
							const res = await cb({ name });
							resolve(res);
						} catch (err) {
							reject(err);
						} finally {
							activeCount--;
							releaseNext();
						}
					});
				});
			}
		}
	};
}

function createBroadcastBus(manual = false) {
	const channels = new Map();
	const allInstances = [];
	const pending = [];
	class MockBroadcastChannel {
		constructor(name) {
			this.name = name;
			this.closed = false;
			this.onmessage = null;
			allInstances.push(this);
			if (!channels.has(name)) channels.set(name, new Set());
			channels.get(name).add(this);
		}
		postMessage(data) {
			if (this.closed) return;
			const peers = channels.get(this.name);
			if (!peers) return;
			for (const peer of peers) {
				if (peer === this || peer.closed) continue;
				const payload = structuredClone(data);
				const deliver = () => { if (!peer.closed) peer.onmessage?.({ data: payload }); };
				if (manual) pending.push(deliver);
				else setTimeout(deliver, 0);
			}
		}
		close() {
			this.closed = true;
			channels.get(this.name)?.delete(this);
		}
	}
	return {
		MockBroadcastChannel,
		allInstances,
		deliverNext() { pending.shift()?.(); },
		deliverAll() { for (const deliver of pending.splice(0)) deliver(); }
	};
}

async function spawnTab(serverSent) {
	vi.resetModules();
	const statusCallbacks = new Set();
	const topicCallbacks = new Map();
	let currentStatus = 'open';
	const wire = [];

	const statusStore = {
		subscribe(fn) {
			statusCallbacks.add(fn);
			fn(currentStatus);
			return () => statusCallbacks.delete(fn);
		}
	};
	const onFn = (topic) => ({
		subscribe(fn) {
			if (!topicCallbacks.has(topic)) topicCallbacks.set(topic, new Set());
			topicCallbacks.get(topic).add(fn);
			return () => topicCallbacks.get(topic)?.delete(fn);
		}
	});
	const failureStore = { subscribe(fn) { fn(null); return () => {}; } };
	const denialsStore = { subscribe: () => () => {} };
	const onRequest = () => () => {};
	const reply = (id, data) => { for (const cb of topicCallbacks.get('__rpc') ?? []) cb({ event: id, data }); };
	const sendFn = (msg) => {
		if (currentStatus !== 'open') return false;
		if (answersMark(msg, reply)) return true;
		wire.push(msg);
		serverSent.push({
			msg,
			reply: (data) => reply(msg.id, data)
		});
		return true;
	};

	vi.doMock('svelte-adapter-uws/client', () => ({
		connect: () => ({
			send: sendFn,
			sendQueued: sendFn,
			bufferedAmount: 0,
			on: onFn,
			status: statusStore,
			failure: failureStore,
			denials: denialsStore,
			onRequest
		}),
		on: onFn,
		onDerived: () => ({ subscribe: () => () => {} }),
		status: statusStore,
		failure: failureStore,
		denials: denialsStore,
		onRequest,
		setTopicManaged: () => {}
	}));

	const mod = await import('../src/client.js');
	const storeMod = await import('../src/client/offline-store.js');
	mod._resetOffline();
	return {
		mod,
		storeMod,
		wire,
		setStatus(next) {
			currentStatus = next;
			for (const cb of [...statusCallbacks]) cb(next);
		}
	};
}

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(cond, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !cond()) await flush(10);
}

describe('cross-tab IndexedDB offline queue isolation and coordination', () => {
	const listeners = new Map();

	beforeEach(() => {
		listeners.clear();
		vi.stubGlobal('IDBKeyRange', { bound: (lower, upper) => ({ lower, upper }) });
		vi.stubGlobal('addEventListener', (type, fn) => {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type).add(fn);
		});
		vi.stubGlobal('removeEventListener', (type, fn) => {
			listeners.get(type)?.delete(fn);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function dispatchWindowEvent(type, detail = {}) {
		for (const fn of [...(listeners.get(type) || [])]) fn(detail);
	}

	it('prevents cross-tab silent overwrite by storing tab-disambiguated keys and replays both mutations once', async () => {
		const idb = createSharedIndexedDb();
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });

		const sent = [];
		const tabA = await spawnTab(sent);
		const tabB = await spawnTab(sent);

		tabA.mod.configure({ offline: { queue: true, persist: true } });
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

		tabA.setStatus('disconnected');
		tabB.setStatus('disconnected');

		const pA = tabA.mod.__rpc('orders/create')({ tab: 'A' });
		const pB = tabB.mod.__rpc('orders/create')({ tab: 'B' });

		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 2);
		const rowKeys = [...idb.map.keys()].filter((k) => k.startsWith('q:')).sort();
		expect(rowKeys).toHaveLength(2);
		expect(rowKeys[0]).toMatch(/^q:default:000000000001:t[0-9a-f]{12}$/);
		expect(rowKeys[1]).toMatch(/^q:default:000000000001:t[0-9a-f]{12}$/);
		expect(rowKeys[0]).not.toBe(rowKeys[1]);

		// Both tabs reconnect simultaneously: navigator.locks serializes replay.
		tabA.setStatus('open');
		tabB.setStatus('open');

		await until(() => sent.length >= 1);
		expect(sent).toHaveLength(1);
		sent[0].reply({ ok: true, data: { applied: sent[0].msg.args[0].tab } });

		await until(() => sent.length >= 2);
		expect(sent).toHaveLength(2);
		sent[1].reply({ ok: true, data: { applied: sent[1].msg.args[0].tab } });

		expect(await pA).toEqual({ applied: 'A' });
		expect(await pB).toEqual({ applied: 'B' });
		expect(lockHub.maxConcurrent).toBe(1);
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 0);
		expect(sent).toHaveLength(2);
	});

	it.each(['late reply', 'disconnect'])('delivers a peer clear during concurrent replay before a %s', async (ending) => {
		const idb = createSharedIndexedDb();
		const lockHub = createSharedLocks();
		const bus = createBroadcastBus(true);
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });
		vi.stubGlobal('BroadcastChannel', bus.MockBroadcastChannel);
		const sent = [];
		const tabA = await spawnTab(sent);
		tabA.mod.configure({ offline: { queue: true, persist: true, replay: 'concurrent' } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready');
		tabA.setStatus('disconnected');
		const results = [undefined, undefined];
		const outcomes = ['A', 'B'].map((tab, index) => tabA.mod.__rpc('orders/create')({ tab }).then(
			value => { results[index] = { value }; },
			error => { results[index] = { code: error.code }; }
		));
		await until(() => [...idb.map.keys()].filter(k => k.startsWith('q:')).length === 2);
		tabA.setStatus('open');
		await until(() => sent.length === 2);
		expect(lockHub.activeCount).toBe(1);

		const tabB = await spawnTab(sent);
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tabB.mod.offlinePersistence().status === 'ready');
		try {
			await tabB.mod.clearOffline();
			bus.deliverNext();
			await flush(20);
			expect(results[0]).toEqual({ code: 'OFFLINE_CLEARED' });

			if (ending === 'late reply') sent[1].reply({ ok: true, data: { applied: 'B' } });
			else tabA.setStatus('disconnected');
			await flush(60);
			expect(results).toEqual([{ code: 'OFFLINE_CLEARED' }, { code: 'OFFLINE_CLEARED' }]);
			if (ending === 'late reply') sent[0].reply({ ok: true, data: { applied: 'A' } });
			bus.deliverAll();
			await Promise.all(outcomes);
			await until(() => lockHub.activeCount === 0);
			expect(lockHub.activeCount).toBe(0);
			await flush(60);
			expect(results).toEqual([{ code: 'OFFLINE_CLEARED' }, { code: 'OFFLINE_CLEARED' }]);
			expect(tabA.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 0, gapDetected: false });
			expect(sent).toHaveLength(2);
			expect([...idb.map.keys()].filter(k => k === 'c:default' || k.startsWith('q:default:'))).toEqual([]);
		} finally {
			bus.deliverAll();
			for (const call of sent) call.reply({ ok: true, data: { applied: call.msg.args[0].tab } });
			tabA.setStatus('disconnected');
			tabB.setStatus('disconnected');
		}
	});

	it('delivers a namespace clear to a restored-only concurrent replay', async () => {
		const idb = createSharedIndexedDb();
		for (const [seq, tab] of [[1, 'A'], [2, 'B']]) idb.map.set('q:default:' + String(seq).padStart(12, '0') + ':t' + String(seq).repeat(12), {
			seq, path: 'orders/create', args: [{ tab }], queuedAt: Date.now(), idempotencyKey: 'off-' + tab
		});
		const lockHub = createSharedLocks();
		const bus = createBroadcastBus();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });
		vi.stubGlobal('BroadcastChannel', bus.MockBroadcastChannel);
		const sent = [];
		const tabA = await spawnTab(sent);
		tabA.mod.configure({ offline: { queue: true, persist: true, replay: 'concurrent' } });
		tabA.setStatus('disconnected');
		await until(() => tabA.mod.offlinePersistence().status === 'ready');
		tabA.setStatus('open');
		await until(() => sent.length === 2);
		const tabB = await spawnTab(sent);
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		tabB.setStatus('disconnected');
		await until(() => tabB.mod.offlinePersistence().status === 'ready');
		try {
			await tabB.mod.clearOffline();
			await flush(60);
			for (const call of sent) call.reply({ ok: true, data: { applied: call.msg.args[0].tab } });
			await until(() => lockHub.activeCount === 0);
			expect(lockHub.activeCount).toBe(0);
			await flush(60);
			expect([...idb.map.keys()].filter(k => k === 'c:default' || k.startsWith('q:default:'))).toEqual([]);
		} finally {
			for (const call of sent) call.reply({ ok: true, data: { applied: call.msg.args[0].tab } });
			tabA.setStatus('disconnected');
			tabB.setStatus('disconnected');
		}
	});

	it('prevents concurrent double-replay when two tabs restore the same persisted mutation under navigator.locks', async () => {
		const idb = createSharedIndexedDb();
		idb.map.set('q:default:000000000001:t111111111111', {
			seq: 1,
			path: 'payments/charge',
			args: [{ amount: 50 }],
			queuedAt: Date.now(),
			idempotencyKey: 'off-charge-1'
		});
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });

		const sent = [];
		const tabA = await spawnTab(sent);
		const tabB = await spawnTab(sent);

		tabA.mod.configure({ offline: { queue: true, persist: true } });
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		tabA.setStatus('disconnected');
		tabB.setStatus('disconnected');
		await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

		// Both tabs reconnect at the same time; only the lock winner sends the RPC.
		tabA.setStatus('open');
		tabB.setStatus('open');

		await until(() => sent.length === 1);
		sent[0].reply({ ok: true, data: { charged: 50 } });
		await until(() => lockHub.activeCount === 0 && [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 0);
		await flush(60);

		expect(sent).toHaveLength(1);
		expect(lockHub.maxConcurrent).toBe(1);
		expect([...idb.map.keys()].filter((k) => k.startsWith('q:'))).toEqual([]);
	});

	it.each([
		['a replay', true],
		['a drain that has sent nothing yet', false]
	])('sends the call again when the connection drops during %s and is back before the lock is released', async (_name, sends) => {
		const idb = createSharedIndexedDb();
		idb.map.set('q:default:000000000001:t111111111111', {
			seq: 1,
			path: 'payments/charge',
			args: [{ amount: 50 }],
			queuedAt: Date.now(),
			idempotencyKey: 'off-charge-1'
		});
		// The browser reports the end of the request some time after the drain is done.
		let tab, done = false, release;
		const released = new Promise((resolve) => { release = resolve; });
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: { async request(_lock, _options, run) {
			if (!sends && !done) tab.setStatus('disconnected');
			await run({});
			done = true;
			await released;
		} } });

		const sent = [];
		tab = await spawnTab(sent);
		let pending, uploading;
		tab.mod.configure({ offline: { queue: true, persist: true } });
		tab.mod.pendingMutations.subscribe((n) => { pending = n; });
		tab.mod.uploading.subscribe((v) => { uploading = v; });
		tab.setStatus('disconnected');
		await until(() => tab.mod.offlinePersistence().status === 'ready' && pending === 1);

		tab.setStatus('open');
		if (sends) {
			await until(() => sent.length === 1);
			tab.setStatus('disconnected');
		}
		await until(() => done);
		expect(sent).toHaveLength(sends ? 1 : 0);
		tab.setStatus('open');
		release();
		const calls = sends ? 2 : 1;
		await until(() => sent.length === calls);

		expect(sent).toHaveLength(calls);
		expect(new Set(sent.map(({ msg }) => msg.idempotencyKey))).toEqual(new Set(['off-charge-1']));
		sent[calls - 1].reply({ ok: true, data: { charged: 50 } });
		await until(() => pending === 0 && !uploading);
		expect([pending, uploading]).toEqual([0, false]);
	});

	it('serializes concurrent replay via BroadcastChannel fallback when navigator.locks is absent', async () => {
		const idb = createSharedIndexedDb();
		idb.map.set('q:default:000000000001:t222222222222', {
			seq: 1,
			path: 'counter/inc',
			args: [1],
			queuedAt: Date.now(),
			idempotencyKey: 'off-inc-1'
		});
		const bus = createBroadcastBus();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', {});
		vi.stubGlobal('BroadcastChannel', bus.MockBroadcastChannel);

		const sent = [];
		const tabA = await spawnTab(sent);
		const tabB = await spawnTab(sent);

		tabA.mod.configure({ offline: { queue: true, persist: true } });
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		tabA.setStatus('disconnected');
		tabB.setStatus('disconnected');
		await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

		tabA.setStatus('open');
		tabB.setStatus('open');

		await until(() => sent.length === 1);
		sent[0].reply({ ok: true, data: 1 });
		await until(() => bus.allInstances.length >= 2 && bus.allInstances.every((ch) => ch.closed));
		await flush(40);

		expect(sent).toHaveLength(1);
		expect(bus.allInstances.length).toBeGreaterThanOrEqual(2);
		expect(bus.allInstances.every((ch) => ch.closed)).toBe(true);
	});

	it('releases navigator.locks immediately on pagehide so bfcache is never blocked', async () => {
		const idb = createSharedIndexedDb();
		idb.map.set('q:default:000000000001:t333333333333', {
			seq: 1,
			path: 'items/save',
			args: [{ id: 1 }],
			queuedAt: Date.now(),
			idempotencyKey: 'off-save-1'
		});
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });

		const sent = [];
		const tab = await spawnTab(sent);
		tab.mod.configure({ offline: { queue: true, persist: true } });
		tab.setStatus('disconnected');
		await until(() => tab.mod.offlinePersistence().status === 'ready');

		// Queue a second entry so we also verify pagehide stops subsequent sends.
		tab.mod.__rpc('items/save')({ id: 2 }).catch(() => {});
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 2);

		// Start replay and leave the first RPC reply pending while the lock is held.
		tab.setStatus('open');
		await until(() => sent.length === 1);
		expect(lockHub.activeCount).toBe(1);

		// Firing pagehide must release the Web Lock immediately without waiting on the RPC reply.
		dispatchWindowEvent('pagehide', { persisted: true });
		await flush(20);
		expect(lockHub.activeCount).toBe(0);

		// Even if the first call settles after pagehide, the second call is NOT sent and stays persisted.
		sent[0].reply({ ok: true, data: { saved: 1 } });
		await flush(30);
		expect(sent).toHaveLength(1);
		expect([...idb.map.keys()].filter((k) => k.startsWith('q:'))).toHaveLength(1);
	});

	it('recovers IndexedDB persistence lazily on pageshow and on next write after a transient scan failure', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const idb = createSharedIndexedDb({ readFails: true });
			idb.map.set('q:default:000000000003:t444444444444', {
				seq: 3,
				path: 'notes/save',
				args: ['existing'],
				queuedAt: Date.now(),
				idempotencyKey: 'off-existing'
			});
			const lockHub = createSharedLocks();
			vi.stubGlobal('indexedDB', idb);
			vi.stubGlobal('navigator', { locks: lockHub.locks });

			// Recovery via pageshow (bfcache / wake from OS sleep).
			const sentA = [];
			const tabA = await spawnTab(sentA);
			tabA.mod.configure({ offline: { queue: true, persist: true } });
			tabA.setStatus('disconnected');
			await until(() => tabA.mod.offlinePersistence().status === 'memory');
			expect(tabA.mod.offlinePersistence().status).toBe('memory');

			idb.setReadFails(false);
			dispatchWindowEvent('pageshow', { persisted: true });
			await until(() => tabA.mod.offlinePersistence().status === 'ready');
			expect(tabA.mod.offlinePersistence().status).toBe('ready');

			tabA.mod.__rpc('notes/save')('after-pageshow').catch(() => {});
			await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 2);
			const afterPageShowKeys = [...idb.map.keys()].filter((k) => k.startsWith('q:')).sort();
			expect(afterPageShowKeys[0]).toBe('q:default:000000000003:t444444444444');
			expect(afterPageShowKeys[1]).toMatch(/^q:default:000000000004:t[0-9a-f]{12}$/);

			// Recovery via next write without pageshow (once cooldown passes).
			idb.setReadFails(true);
			const sentB = [];
			const tabB = await spawnTab(sentB);
			tabB.mod.configure({ offline: { queue: true, persist: true } });
			tabB.setStatus('disconnected');
			await until(() => tabB.mod.offlinePersistence().status === 'memory');

			idb.setReadFails(false);
			// Advance past the 1s recovery backoff cooldown before next write.
			const realNow = Date.now;
			const future = realNow() + 2000;
			vi.spyOn(Date, 'now').mockReturnValue(future);
			tabB.mod.__rpc('notes/save')('after-next-write').catch(() => {});
			await until(() => tabB.mod.offlinePersistence().status === 'ready');
			await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 3);
			const afterWriteKeys = [...idb.map.keys()].filter((k) => k.startsWith('q:')).sort();
			expect(afterWriteKeys[2]).toMatch(/^q:default:000000000005:t[0-9a-f]{12}$/);
		} finally {
			warn.mockRestore();
		}
	});

	it('never deletes unrelated legacy rows when settling an unpersisted entry after recovery and keeps seq monotonic', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const idb = createSharedIndexedDb({ readFails: true });
			// Legacy row at seq 1 already sits in IDB.
			idb.map.set('q:default:000000000001', {
				seq: 1,
				path: 'orders/legacy',
				args: ['legacy-1'],
				queuedAt: Date.now() - 1000,
				idempotencyKey: 'off-legacy-1'
			});
			const lockHub = createSharedLocks();
			vi.stubGlobal('indexedDB', idb);
			vi.stubGlobal('navigator', { locks: lockHub.locks });

			const sent = [];
			const tab = await spawnTab(sent);
			tab.mod.configure({ offline: { queue: true, persist: true } });
			tab.setStatus('disconnected');
			// Queue an in-memory entry while the initial scan fails (gets seq 1, no rowKey).
			const memPromise = tab.mod.__rpc('orders/mem')('mem-1');
			await until(() => tab.mod.offlinePersistence().status === 'memory');

			// Recover via pageshow; legacy row 1 is restored ahead of mem-1, and mem-1 is renumbered to seq 2.
			idb.setReadFails(false);
			dispatchWindowEvent('pageshow', { persisted: true });
			await until(() => tab.mod.offlinePersistence().status === 'ready');

			// Reconnect: legacy row replays first, then mem-1; neither corrupts the other and gapDetected stays false.
			tab.setStatus('open');
			await until(() => sent.length === 1);
			expect(sent[0].msg.rpc).toBe('orders/legacy');
			sent[0].reply({ ok: true, data: 'legacy-ok' });

			await until(() => sent.length === 2);
			expect(sent[1].msg.rpc).toBe('orders/mem');
			sent[1].reply({ ok: true, data: 'mem-ok' });

			expect(await memPromise).toBe('mem-ok');
			expect(tab.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 2, gapDetected: false });
		} finally {
			warn.mockRestore();
		}
	});

	it('reopens IndexedDB once on InvalidStateError and falls back cleanly on navigator.locks SecurityError', async () => {
		const idb = createSharedIndexedDb();
		const securityLocks = {
			request() {
				const err = new Error('The operation is insecure');
				err.name = 'SecurityError';
				return Promise.reject(err);
			}
		};
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: securityLocks });
		vi.stubGlobal('BroadcastChannel', undefined);

		const sent = [];
		const tab = await spawnTab(sent);
		tab.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tab.mod.offlinePersistence().status === 'ready');
		const opensBefore = idb.openCount;

		tab.setStatus('disconnected');
		// Simulate silent IDB close after OS sleep right before write.
		idb.triggerInvalidStateOnce();
		const p = tab.mod.__rpc('notes/put')('after-sleep');
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 1);
		expect(idb.openCount).toBeGreaterThan(opensBefore);
		expect(tab.mod.offlinePersistence().failedWrites).toBe(0);

		// Simulate silent IDB close again right before drain + SecurityError on navigator.locks.
		idb.triggerInvalidStateOnce();
		tab.setStatus('open');
		await until(() => sent.length === 1);
		sent[0].reply({ ok: true, data: 'saved' });
		expect(await p).toBe('saved');
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 0);
	});

	it('merges cross-tab checkpoints monotonically so a second tab never regresses lastUploadedSeq', async () => {
		const idb = createSharedIndexedDb();
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });

		const sent = [];
		const tabA = await spawnTab(sent);
		const tabB = await spawnTab(sent);
		tabA.mod.configure({ offline: { queue: true, persist: true } });
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

		tabA.setStatus('disconnected');
		tabB.setStatus('disconnected');

		// Tab A queues 2 items (seq 1, 2); Tab B queues 1 item (seq 1).
		const pA1 = tabA.mod.__rpc('t/a')('a1');
		const pA2 = tabA.mod.__rpc('t/a')('a2');
		const pB1 = tabB.mod.__rpc('t/b')('b1');
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 3);

		// Tab A drains first -> advances stored checkpoint to lastUploadedSeq: 2.
		tabA.setStatus('open');
		await until(() => sent.length === 1);
		sent[0].reply({ ok: true, data: 'a1' });
		await until(() => sent.length === 2);
		sent[1].reply({ ok: true, data: 'a2' });
		await Promise.all([pA1, pA2]);
		await until(() => idb.map.get('c:default')?.lastUploadedSeq === 2);

		// Tab B now drains its own seq 1 -> must NOT regress stored checkpoint back to 1.
		tabB.setStatus('open');
		await until(() => sent.length === 3);
		sent[2].reply({ ok: true, data: 'b1' });
		expect(await pB1).toBe('b1');
		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 0);
		expect(idb.map.get('c:default')?.lastUploadedSeq).toBe(2);
		expect(tabB.mod.offlineCheckpoint().lastUploadedSeq).toBe(2);
	});

	it('shows the outcome of calls that another tab replayed in the checkpoint', async () => {
		const idb = createSharedIndexedDb();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: createSharedLocks().locks });
		vi.stubGlobal('BroadcastChannel', createBroadcastBus().MockBroadcastChannel);
		const sent = [];
		const tabA = await spawnTab(sent);
		tabA.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready');
		tabA.setStatus('disconnected');
		const calls = [1, 2].map((n) => tabA.mod.__rpc('orders/create')({ n }));
		const outcomes = Promise.allSettled(calls);
		await until(() => [...idb.map.keys()].filter((key) => key.startsWith('q:')).length === 2);

		const tabB = await spawnTab(sent);
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		tabB.setStatus('disconnected');
		await until(() => tabB.mod.offlinePersistence().status === 'ready');
		tabB.setStatus('open');
		await until(() => sent.length === 1);
		sent[0].reply({ ok: false, code: 'VALIDATION', error: 'no' });
		await until(() => sent.length === 2);
		sent[1].reply({ ok: true, data: 'saved' });
		expect(await outcomes).toMatchObject([{ reason: { code: 'VALIDATION' } }, { value: 'saved' }]);
		expect(tabA.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 2, gapDetected: true });
		const uploaded = async (tab) => {
			let busy = true;
			const off = tab.mod.uploading.subscribe((value) => { busy = value; });
			await until(() => !busy);
			off();
		};
		await uploaded(tabB);
		await flush();
		expect(tabB.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 2, gapDetected: true });
		expect(tabA.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 2, gapDetected: true });

		// The next upload goes up in full, so the flag goes out in both tabs: in
		// the one that uploads at its end, and with that in the one that waits.
		const third = tabA.mod.__rpc('orders/create')({ n: 3 });
		await until(() => [...idb.map.keys()].filter((key) => key.startsWith('q:')).length === 1);
		tabB.mod.configure({ offline: { queue: true, persist: true, persistKey: 'elsewhere' } });
		tabB.setStatus('disconnected');
		tabB.mod.configure({ offline: { queue: true, persist: true, persistKey: 'default' } });
		await until(() => tabB.mod.offlinePersistence().status === 'ready');
		tabB.setStatus('open');
		await until(() => sent.length === 3);
		sent[2].reply({ ok: true, data: 'saved' });
		await expect(third).resolves.toBe('saved');
		await uploaded(tabB);
		await flush();
		expect(tabB.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 3, gapDetected: false });
		expect(tabA.mod.offlineCheckpoint()).toEqual({ lastUploadedSeq: 3, gapDetected: false });
		expect([...idb.map].find(([key]) => key === 'c:default')[1]).toMatchObject({ lastUploadedSeq: 3, gapDetected: false });
	});

	it.each([['', false], [', although the checkpoint does not say that an upload was cut off', true]])('says that another tab sent a call and lost the answer%s', async (_when, checkpointLost) => {
		const idb = createSharedIndexedDb();
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });
		vi.stubGlobal('BroadcastChannel', createBroadcastBus().MockBroadcastChannel);
		const sent = [];
		const tabA = await spawnTab(sent);
		tabA.mod.configure({ offline: { queue: true, persist: true } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready');
		tabA.setStatus('disconnected');
		const calls = [1, 2].map((n) => tabA.mod.__rpc('orders/create')({ n }));
		await until(() => [...idb.map.keys()].filter((key) => key.startsWith('q:')).length === 2);

		const tabB = await spawnTab(sent);
		tabB.mod.configure({ offline: { queue: true, persist: true } });
		tabB.setStatus('disconnected');
		await until(() => tabB.mod.offlinePersistence().status === 'ready');
		tabB.setStatus('open');
		await until(() => sent.length === 1);
		expect(sent[0].msg.retry).toEqual({ keep: expect.any(Number) });
		tabB.setStatus('disconnected');
		if (checkpointLost) {
			await flush(60);
			idb.map.delete('c:default');
		}

		tabA.setStatus('open');
		await until(() => sent.length === 2);
		expect(sent[1].msg.idempotencyKey).toBe(sent[0].msg.idempotencyKey);
		expect(sent[1].msg.retry).toEqual({ keep: sent[0].msg.retry.keep, since: MARK });
		sent[1].reply({ ok: true, data: 'first' });
		await until(() => sent.length === 3);
		expect(sent[2].msg.retry).not.toHaveProperty('since');
		sent[2].reply({ ok: true, data: 'second' });
		expect(await Promise.all(calls)).toEqual(['first', 'second']);
	});

	it('preserves tab-unique keys, cross-tab locks, and health when createIndexedDbStore is decorated with object spread', async () => {
		const idb = createSharedIndexedDb();
		const lockHub = createSharedLocks();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', { locks: lockHub.locks });

		const sent = [];
		const tabA = await spawnTab(sent);
		const tabB = await spawnTab(sent);

		const decorate = (tab) => {
			const base = tab.storeMod.createIndexedDbStore();
			return {
				...base,
				async put(k, v) { return base.put(k, v); }
			};
		};
		const storeA = decorate(tabA);
		const storeB = decorate(tabB);
		expect(tabA.storeMod._isTabScopedStore(storeA)).toBe(true);
		expect(tabA.storeMod._isDurableStore(storeA)).toBe(true);
		expect(tabA.storeMod._offlineStoreHealth(storeA)).toBeDefined();
		expect(tabA.storeMod._isDurableStore({ ...tabA.storeMod.createMemoryStore() })).toBe(false);

		tabA.mod.configure({ offline: { queue: true, persist: storeA } });
		tabB.mod.configure({ offline: { queue: true, persist: storeB } });
		await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

		tabA.setStatus('disconnected');
		tabB.setStatus('disconnected');

		const pA = tabA.mod.__rpc('orders/create')({ tab: 'A' });
		const pB = tabB.mod.__rpc('orders/create')({ tab: 'B' });

		await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 2);
		const rowKeys = [...idb.map.keys()].filter((k) => k.startsWith('q:')).sort();
		expect(rowKeys).toHaveLength(2);
		expect(rowKeys[0]).not.toBe(rowKeys[1]);
		expect(rowKeys[0]).toMatch(/^q:default:000000000001:t[0-9a-f]{12}$/);
		expect(rowKeys[1]).toMatch(/^q:default:000000000001:t[0-9a-f]{12}$/);

		tabA.setStatus('open');
		tabB.setStatus('open');

		await until(() => sent.length >= 1);
		sent[0].reply({ ok: true, data: { applied: sent[0].msg.args[0].tab } });
		await until(() => sent.length >= 2);
		sent[1].reply({ ok: true, data: { applied: sent[1].msg.args[0].tab } });

		expect(await pA).toEqual({ applied: 'A' });
		expect(await pB).toEqual({ applied: 'B' });
		expect(lockHub.maxConcurrent).toBe(1);
		expect(sent).toHaveLength(2);
	});

	it('arbitrates BroadcastChannel fallback locks when Date.now returns zero', async () => {
		const idb = createSharedIndexedDb();
		idb.map.set('q:default:000000000001:t333333333333', {
			seq: 1,
			path: 'counter/inc',
			args: [1],
			queuedAt: 0,
			idempotencyKey: 'off-zero-clock-1'
		});
		const bus = createBroadcastBus();
		vi.stubGlobal('indexedDB', idb);
		vi.stubGlobal('navigator', {});
		vi.stubGlobal('BroadcastChannel', bus.MockBroadcastChannel);
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(0);
		try {
			const sent = [];
			const tabA = await spawnTab(sent);
			const tabB = await spawnTab(sent);

			tabA.mod.configure({ offline: { queue: true, persist: true } });
			tabB.mod.configure({ offline: { queue: true, persist: true } });
			tabA.setStatus('disconnected');
			tabB.setStatus('disconnected');
			await until(() => tabA.mod.offlinePersistence().status === 'ready' && tabB.mod.offlinePersistence().status === 'ready');

			tabA.setStatus('open');
			tabB.setStatus('open');

			await until(() => sent.length === 1);
			await flush(60);
			expect(sent).toHaveLength(1);
			sent[0].reply({ ok: true, data: { count: 1 } });
			await until(() => [...idb.map.keys()].filter((k) => k.startsWith('q:')).length === 0);
			await flush(60);

			expect(sent).toHaveLength(1);
		} finally {
			nowSpy.mockRestore();
		}
	});
});
