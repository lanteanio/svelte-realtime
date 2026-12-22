import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import {
	live,
	LiveError,
	createMessage,
	realtime,
	__register,
	__registerDerived,
	_activateDerived,
	_prepareHmr,
	_resetInvalidationWatch,
	_resetStaleWatch,
	_resetLifecycle
} from '../src/server.js';
import { _markDegradedSnapshot } from '../src/server/room-instances.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

/**
 * Scale degraded/fallback retry timers (1.5s..29.9s, excluding the RPC timeouts of
 * 10s and 30s and the 30s silent-topic warning) down to fast wall-clock ms while recording
 * every requested delay so tests verify the exact backoff bounds without
 * waiting tens of seconds or prematurely firing RPC timeouts.
 */
function installAcceleratedTimers(runtimeMod = { setRuntimeEnv }) {
	/** @type {number[]} */
	const scheduledDelays = [];
	runtimeMod.setRuntimeEnv({
		timers: {
			set(cb, ms, ...args) {
				const isRetryDelay = ms >= 1500 && ms < 30000 && ms !== 10000;
				if (isRetryDelay) scheduledDelays.push(ms);
				const scaled = isRetryDelay ? Math.min(40, Math.max(15, Math.round(ms / 100))) : ms;
				return setTimeout(cb, scaled, ...args);
			},
			clear(id) { clearTimeout(id); }
		}
	});
	return scheduledDelays;
}

/**
 * Open a fresh real adapter client + realtime client module instance against `wsUrl`.
 * @param {string} wsUrl
 * @param {{ accelerate?: boolean }} [opts]
 */
async function createClient(wsUrl, opts = {}) {
	const adapterClient = await import('svelte-adapter-uws/client');
	const clientRuntime = await import('../src/client-runtime.js');
	const clientDelays = opts.accelerate ? installAcceleratedTimers(clientRuntime) : [];
	const rtClient = await import('../src/client.js');
	const conn = adapterClient.connect({ url: wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
	let currentStatus = 'connecting';
	const offStatus = rtClient.status.subscribe((s) => { currentStatus = s; });
	await until(() => currentStatus === 'open', 'client open');
	return {
		conn,
		rtClient,
		clientDelays,
		get status() { return currentStatus; },
		close() {
			offStatus();
			conn.close();
			clientRuntime.resetRuntimeEnv();
		}
	};
}

/**
 * Trip an extensions circuit breaker open using one real failing call.
 * @param {ReturnType<typeof createCircuitBreaker>} cb
 */
function tripOpen(cb) {
	while (cb.state !== 'broken') {
		try { cb.guard(); } catch { break; }
		cb.failure(new Error('db down'));
	}
	expect(cb.state).toBe('broken');
}

afterEach(() => {
	resetRuntimeEnv();
	live.silentTopicWarning(true);
	_resetInvalidationWatch();
	_resetStaleWatch();
	_prepareHmr();
	_resetLifecycle();
});

describe('stream circuit breaker fallback preserves screen state and recovers', () => {
	beforeEach(() => {
		live.silentTopicWarning(false);
	});
	it.each(['crud', 'set'])('keeps displayed state and pagination across reconnect while open, then recovers automatically (merge=%s)', async (merge) => {
		const { vi } = await import('vitest');
		vi.resetModules();
		const scheduledDelays = installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let dbDown = false;
		let rows = [{ id: '1', name: 'row-1' }, { id: '2', name: 'row-2' }];
		let setVal = { count: 2 };
		const fallback = merge === 'crud' ? [] : { count: 0 };

		const streamDecl = live.stream(
			'items-' + merge,
			live.breaker({ breaker, name: 'database', fallback }, async (ctx) => {
				if (dbDown) throw new Error('db down');
				if (merge === 'crud') {
					return ctx.cursor === 'page-2'
						? { data: [{ id: '3', name: 'row-3' }], hasMore: false, cursor: null }
						: { data: rows, hasMore: true, cursor: 'page-2' };
				}
				return setVal;
			}),
			{ merge }
		);
		__register('brk/items', streamDecl, 'brk');

		/** @type {any[]} */
		const serverSockets = [];
		const base = realtime();
		const server = await createTestServer({
			handler: {
				...base,
				open(ws, ctx) {
					serverSockets.push(ws);
					base.open(ws, ctx);
				}
			}
		});

		let client;
		let unsub;
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			const store = client.rtClient.__stream('brk/items', {});
			let latest;
			let latestStatus;
			let latestError;
			const u1 = store.subscribe((v) => { latest = v; });
			const u2 = store.status.subscribe((s) => { latestStatus = s; });
			const u3 = store.error.subscribe((e) => { latestError = e; });
			unsub = () => { u1(); u2(); u3(); };

			if (merge === 'crud') {
				await until(() => Array.isArray(latest) && latest.length === 2, 'initial crud rows');
				expect(store.hasMore).toBe(true);
			} else {
				await until(() => latest?.count === 2, 'initial set value');
			}
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();

			// Database goes down and breaker trips open.
			dbDown = true;
			tripOpen(breaker);

			// Drop the socket; client reconnects while breaker is open.
			const prevSockets = serverSockets.length;
			serverSockets.at(-1).end(1012, 'deploy');
			await until(() => serverSockets.length > prevSockets, 'reconnected socket');
			await until(() => latestStatus === 'connected', 'connected after reconnect');

			// Screen state and pagination stay intact instead of flashing to fallback.
			if (merge === 'crud') {
				expect(latest.map((r) => r.id)).toEqual(['1', '2']);
				expect(store.hasMore).toBe(true);
			} else {
				expect(latest).toEqual({ count: 2 });
			}
			expect(latestError).toBeNull();

			// The client asks again after 1.5 to 3 seconds.
			await until(() => client.clientDelays.some((d) => d >= 1500 && d <= 3000), 'degraded retry scheduled');

			// Even if a half-open probe fails while DB is still down, page stays connected and keeps retrying.
			await sleep(80);
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();
			if (merge === 'crud') expect(latest.map((r) => r.id)).toEqual(['1', '2']);
			else expect(latest).toEqual({ count: 2 });

			// Database returns with updated data; page recovers automatically with no user action.
			rows = [{ id: '1', name: 'row-1-v2' }, { id: '2', name: 'row-2' }, { id: '4', name: 'row-4' }];
			setVal = { count: 9 };
			dbDown = false;

			if (merge === 'crud') {
				await until(() => Array.isArray(latest) && latest.length === 3, 'recovered crud rows');
				expect(latest.map((r) => r.name)).toEqual(['row-1-v2', 'row-2', 'row-4']);
				expect(store.hasMore).toBe(true);
			} else {
				await until(() => latest?.count === 9, 'recovered set value');
			}
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();

			// Retries stop once real data lands.
			const countAfterRecovery = client.clientDelays.length;
			await sleep(80);
			expect(client.clientDelays.length).toBe(countAfterRecovery);
			void scheduledDelays;
		} finally {
			unsub?.();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('recovers cold visitors opened while open or probing, including with delta.version, replay + live events, and delta.fromSeq', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 120 });
		let dbDown = true;
		let version = 'v2';
		const realRows = [{ id: '1', title: 'first' }, { id: '2', title: 'second' }];
		const logEvents = [];

		// 1. Stream with delta: { version, diff } (version always returns current 'v2' even when DB is down!)
		const deltaStream = live.stream(
			'delta-items',
			live.breaker({ breaker, name: 'db-delta', fallback: [] }, async () => {
				if (dbDown) throw new Error('db down');
				return realRows;
			}),
			{
				delta: {
					version: () => version,
					diff: () => { if (dbDown) throw new Error('db down'); return null; }
				}
			}
		);

		// 2. Stream with replay: true (live event arrives while waiting for recovery)
		const replayStream = live.stream(
			'replay-items',
			live.breaker({ breaker, name: 'db-replay', fallback: [] }, async () => {
				if (dbDown) throw new Error('db down');
				return realRows;
			}),
			{ replay: true }
		);

		// 3. Stream with delta.fromSeq
		const fromSeqStream = live.stream(
			'fromseq-items',
			live.breaker({ breaker, name: 'db-fromseq', fallback: [] }, async () => {
				if (dbDown) throw new Error('db down');
				return realRows;
			}),
			{
				delta: {
					fromSeq: () => {
						if (dbDown) throw new Error('db down');
						return logEvents;
					}
				}
			}
		);

		__register('rec/delta', deltaStream, 'rec');
		__register('rec/replay', replayStream, 'rec');
		__register('rec/fromseq', fromSeqStream, 'rec');
		__register('rec/publishReplay', live((ctx, event, payload) => {
			ctx.publish('replay-items', event, payload);
			return true;
		}), 'rec');

		const server = await createTestServer({ handler: realtime() });
		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			const publishReplay = client.rtClient.__rpc('rec/publishReplay');
			// Publish a sequenced event to replay-items before subscribing so replay head is non-zero.
			await publishReplay('created', { id: '99', title: 'pre-existing' });

			// Trip open right before subscribing so resetTimeout cannot expire during client startup.
			tripOpen(breaker);
			const sDelta = client.rtClient.__stream('rec/delta', {});
			const sReplay = client.rtClient.__stream('rec/replay', {});
			const sFromSeq = client.rtClient.__stream('rec/fromseq', {});

			let vDelta, vReplay, vFromSeq;
			unsubs.push(sDelta.subscribe((v) => { vDelta = v; }));
			unsubs.push(sReplay.subscribe((v) => { vReplay = v; }));
			unsubs.push(sFromSeq.subscribe((v) => { vFromSeq = v; }));

			// All three cold streams initially display the fallback [].
			await until(() => Array.isArray(vDelta) && Array.isArray(vReplay) && Array.isArray(vFromSeq), 'cold fallbacks');
			expect(vDelta).toEqual([]);
			expect(vReplay).toEqual([]);
			expect(vFromSeq).toEqual([]);

			// A real sequenced live event arrives on replay-items while waiting for recovery
			// (advances client _lastSeq, which MUST be dropped before the recovery retry).
			await publishReplay('updated', { id: '1', title: 'live-update' });
			await sleep(20);
			// Updated event for a row not on the page is ignored; list is still [].
			expect(vReplay).toEqual([]);

			// Database returns; all three recover to the full real rows without touching the page.
			dbDown = false;
			await until(
				() => vDelta.length === 2 && vReplay.length === 2 && vFromSeq.length === 2,
				'all three streams recovered'
			);
			expect(vDelta).toEqual(realRows);
			expect(vReplay).toEqual(realRows);
			expect(vFromSeq).toEqual(realRows);

			// Also test probing contention: one stream holds the probe slot while two siblings get fallback,
			// then all three converge to real data.
			const probeBreaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
			tripOpen(probeBreaker);
			let releaseProbe;
			const probeGate = new Promise((r) => { releaseProbe = r; });
			let markProbeEntered;
			const probeEntered = new Promise((r) => { markProbeEntered = r; });
			await sleep(50); // resetTimeout (40ms) passes -> breaker enters probing on next call

			__register('rec/probe-a', live.stream('probe-a', live.breaker({ breaker: probeBreaker, fallback: [] }, async () => { markProbeEntered(); await probeGate; return [{ id: 'a' }]; })), 'rec');
			__register('rec/probe-b', live.stream('probe-b', live.breaker({ breaker: probeBreaker, fallback: [] }, async () => [{ id: 'b' }])), 'rec');
			__register('rec/probe-c', live.stream('probe-c', live.breaker({ breaker: probeBreaker, fallback: [] }, async () => [{ id: 'c' }])), 'rec');

			let va, vb, vc;
			const sa = client.rtClient.__stream('rec/probe-a', {});
			const sb = client.rtClient.__stream('rec/probe-b', {});
			const sc = client.rtClient.__stream('rec/probe-c', {});
			unsubs.push(sa.subscribe((v) => { va = v; }));
			await probeEntered; // probe-a deterministically holds the single probe slot
			unsubs.push(sb.subscribe((v) => { vb = v; }));
			unsubs.push(sc.subscribe((v) => { vc = v; }));
			await until(() => Array.isArray(vb) && Array.isArray(vc), 'probing siblings got fallback');
			expect(vb).toEqual([]);
			expect(vc).toEqual([]);
			releaseProbe();
			await until(() => va?.length === 1 && vb?.length === 1 && vc?.length === 1, 'all probing streams recovered');
			expect([va[0].id, vb[0].id, vc[0].id]).toEqual(['a', 'b', 'c']);
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('suppresses fallback broadcasts on invalidateOn, staleAfterMs, and static/dynamic derived streams and retries', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let dbDown = false;
		let invVersion = 1;
		let staleVersion = 1;
		let derivedVersion = 1;
		let dynDerivedVersion = 1;
		let invCalls = 0;
		let derivedCalls = 0;

		const invStream = live.stream(
			'inv-view',
			live.breaker({ breaker, name: 'db-inv', fallback: [] }, async () => {
				invCalls++;
				if (dbDown) throw new Error('db down');
				return [{ id: 'inv-' + invVersion }];
			}),
			{ invalidateOn: ['inv-trigger'] }
		);

		const staleStream = live.stream(
			'stale-view',
			live.breaker({ breaker, name: 'db-stale', fallback: [] }, async () => {
				if (dbDown) throw new Error('db down');
				return [{ id: 'stale-' + staleVersion }];
			}),
			{ staleAfterMs: 40 }
		);

		const derivedStream = live.breaker(
			{ breaker, name: 'db-derived', fallback: [] },
			live.derived(['der-trigger'], async () => {
				derivedCalls++;
				if (dbDown) throw new Error('db down');
				return [{ id: 'der-' + derivedVersion }];
			})
		);

		const dynDerivedStream = live.breaker(
			{ breaker, name: 'db-dyn-derived', fallback: [] },
			live.derived((key) => ['dyn-trigger:' + key], async (_ctx, key) => {
				if (dbDown) throw new Error('db down');
				return [{ id: 'dyn-' + key + '-' + dynDerivedVersion }];
			})
		);

		__register('bg/inv', invStream, 'bg');
		__register('bg/stale', staleStream, 'bg');
		__register('bg/derived', derivedStream, 'bg');
		__registerDerived('bg/derived', derivedStream);
		__register('bg/dynDerived', dynDerivedStream, 'bg');
		__registerDerived('bg/dynDerived', dynDerivedStream);
		__register('bg/trigger', live((ctx) => {
			ctx.publish('inv-trigger', 'updated', {});
			ctx.publish('der-trigger', 'updated', {});
			ctx.publish('dyn-trigger:alpha', 'updated', {});
			return true;
		}), 'bg');

		const server = await createTestServer({ handler: realtime() });
		_activateDerived(server.platform);

		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			const sInv = client.rtClient.__stream('bg/inv', {});
			const sStale = client.rtClient.__stream('bg/stale', {});
			const sDer = client.rtClient.__stream('bg/derived', {});
			const sDyn = client.rtClient.__stream('bg/dynDerived', {}, true)('alpha');

			let vInv, vStale, vDer, vDyn;
			unsubs.push(sInv.subscribe((v) => { vInv = v; }));
			unsubs.push(sStale.subscribe((v) => { vStale = v; }));
			unsubs.push(sDer.subscribe((v) => { vDer = v; }));
			unsubs.push(sDyn.subscribe((v) => { vDyn = v; }));

			await until(
				() => vInv?.[0]?.id === 'inv-1' && vStale?.[0]?.id === 'stale-1' && vDer?.[0]?.id === 'der-1' && vDyn?.[0]?.id === 'dyn-alpha-1',
				'initial bg streams'
			);

			// Open the breaker and trigger invalidation, stale tick, and derived source updates.
			dbDown = true;
			tripOpen(breaker);
			invVersion = 2;
			staleVersion = 2;
			derivedVersion = 2;
			dynDerivedVersion = 2;
			await client.rtClient.__rpc('bg/trigger')();

			// Wait past staleAfterMs and invalidation/derived runs: NONE of the open views may be emptied!
			await sleep(80);
			expect(vInv).toEqual([{ id: 'inv-1' }]);
			expect(vStale).toEqual([{ id: 'stale-1' }]);
			expect(vDer).toEqual([{ id: 'der-1' }]);
			expect(vDyn).toEqual([{ id: 'dyn-alpha-1' }]);

			// Switch DB back on: invalidateOn retry, staleAfterMs timer, and static/dynamic derived retries all deliver v2 automatically!
			dbDown = false;
			await until(
				() => vInv?.[0]?.id === 'inv-2' && vStale?.[0]?.id === 'stale-2' && vDer?.[0]?.id === 'der-2' && vDyn?.[0]?.id === 'dyn-alpha-2',
				'all background streams recovered to v2'
			);
			expect(vInv).toEqual([{ id: 'inv-2' }]);
			expect(vStale).toEqual([{ id: 'stale-2' }]);
			expect(vDer).toEqual([{ id: 'der-2' }]);
			expect(vDyn).toEqual([{ id: 'dyn-alpha-2' }]);

			// Without viewers the reload stops. A derived output can feed others,
			// so it goes on until it has a value.
			dbDown = true;
			tripOpen(breaker);
			await client.rtClient.__rpc('bg/trigger')();
			await sleep(30);
			while (unsubs.length > 0) unsubs.pop()();
			client.close();
			client = null;
			await sleep(60);
			const invAfterLeave = invCalls;
			await sleep(100);
			expect(invCalls).toBe(invAfterLeave);
			dbDown = false;
			await until(() => derivedCalls > 0 && breaker.state === 'healthy', 'derived retry closed the breaker');
			await sleep(60);
			const derivedWhenDone = derivedCalls;
			await sleep(100);
			expect(derivedCalls).toBe(derivedWhenDone);
			expect(invCalls).toBe(invAfterLeave);
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('delivers a change whose reload failed before the breaker opened, and holds one subscription after many questions', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let dbDown = false;
		let version = 1;
		let refusal = null;
		__register('first/items', live.stream(
			'first-view',
			live.breaker({ breaker, name: 'db-first', fallback: [] }, async () => {
				if (refusal) throw refusal;
				if (dbDown) throw new Error('db down');
				return [{ id: 'v' + version }];
			}),
			{ invalidateOn: ['first-trigger'] }
		), 'first');

		const server = await createTestServer({ handler: realtime() });
		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			const store = client.rtClient.__stream('first/items', {});
			let rows;
			unsubs.push(store.subscribe((v) => { rows = v; }));
			await until(() => rows?.[0]?.id === 'v1', 'first rows');
			__register('first/trigger', live((ctx) => { ctx.publish('first-trigger', 'updated', {}); }), 'first');
			const trigger = client.rtClient.__rpc('first/trigger');

			// This reload fails in the loader and opens the breaker.
			expect(breaker.state).toBe('healthy');
			dbDown = true;
			version = 2;
			await trigger();
			await until(() => breaker.state === 'broken', 'breaker opened by the reload');
			expect(rows).toEqual([{ id: 'v1' }]);
			dbDown = false;
			await until(() => rows[0].id === 'v2', 'the change after the outage');

			// A page that opens during the outage asks many times.
			tripOpen(breaker);
			dbDown = true;
			unsubs.pop()();
			await until(() => server.platform.subscribers('first-view') === 0, 'first view released');
			rows = undefined;
			unsubs.push(store.subscribe((v) => { rows = v; }));
			await until(() => client.clientDelays.length >= 4, 'several questions');
			dbDown = false;
			await until(() => rows?.[0]?.id === 'v2', 'rows after the outage');
			expect(server.platform.subscribers('first-view')).toBe(1);

			// A refusal by the application ends the questions and shows its error.
			let error;
			unsubs.push(store.error.subscribe((e) => { error = e; }));
			unsubs.shift()();
			await until(() => server.platform.subscribers('first-view') === 0, 'subscription released after recovery');
			tripOpen(breaker);
			unsubs.push(store.subscribe((v) => { rows = v; }));
			const asked = client.clientDelays.length;
			await until(() => client.clientDelays.length > asked, 'a question is due');
			refusal = new LiveError('NOT_FOUND', 'gone');
			await until(() => error?.code === 'NOT_FOUND', 'the refusal');
			const stopped = client.clientDelays.length;
			await sleep(80);
			expect(client.clientDelays.length).toBe(stopped);
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('answers a load that the breaker lets through as a test, and that fails, with the fallback', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 1 });
		const streamErrors = [];
		const serverErrors = [];
		let loads = 0;
		let dbDown = true;
		const load = async () => {
			loads++;
			if (dbDown) throw new Error('db down');
			return [{ id: 'real' }];
		};
		__register('test/items', live.stream('tested-view', live.breaker({ breaker, name: 'db-test', fallback: [] }, load), {
			onError: (err, _ctx, topic) => { streamErrors.push([err.message, topic]); }
		}), 'test');
		__register('test/call', live.breaker({ breaker, name: 'db-test-call', fallback: 'fallback' }, load), 'test');

		const server = await createTestServer({ handler: realtime({ message: createMessage({ onError: (path, err) => { serverErrors.push([path, err.message]); } }) }) });
		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			tripOpen(breaker);
			await sleep(20);
			let rows, error;
			const store = client.rtClient.__stream('test/items', {});
			unsubs.push(store.subscribe((v) => { rows = v; }));
			unsubs.push(store.error.subscribe((e) => { error = e; }));
			await until(() => rows !== undefined || error, 'an answer');
			expect(loads).toBeGreaterThan(0);
			expect(error).toBeNull();
			expect(rows).toEqual([]);
			expect(streamErrors[0]).toEqual(['db down', 'tested-view']);
			expect(serverErrors[0]).toEqual(['test/items', 'db down']);

			// A plain call that serves as the test still gets its error.
			const answers = new Set();
			for (let i = 0; i < 20 && !answers.has('INTERNAL_ERROR'); i++) {
				answers.add(await client.rtClient.__rpc('test/call')().catch((e) => e.code));
				await sleep(3);
			}
			expect(answers.has('INTERNAL_ERROR')).toBe(true);

			dbDown = false;
			await until(() => rows?.[0]?.id === 'real', 'the rows after the outage');
			expect(error).toBeNull();
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('rejects loadMore with SERVICE_UNAVAILABLE without clearing rows or hasMore, and succeeds after recovery', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let dbDown = false;
		const paged = live.stream(
			'paged-items',
			live.breaker({ breaker, name: 'db-paged', fallback: { data: [], hasMore: false, cursor: null } }, async (ctx) => {
				if (dbDown) throw new Error('db down');
				if (!ctx.cursor) return { data: [{ id: '1' }, { id: '2' }], hasMore: true, cursor: 'c2' };
				return { data: [{ id: '3' }], hasMore: false, cursor: null };
			})
		);
		__register('pg/items', paged, 'pg');

		const server = await createTestServer({ handler: realtime() });
		let client;
		let unsub;
		try {
			client = await createClient(server.wsUrl);
			const store = client.rtClient.__stream('pg/items', {});
			let latest;
			unsub = store.subscribe((v) => { latest = v; });

			await until(() => Array.isArray(latest) && latest.length === 2, 'page 1');
			expect(store.hasMore).toBe(true);

			// Trip breaker open and call loadMore -> must reject with SERVICE_UNAVAILABLE and leave rows & hasMore intact.
			dbDown = true;
			tripOpen(breaker);
			await expect(store.loadMore()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
			expect(latest.map((r) => r.id)).toEqual(['1', '2']);
			expect(store.hasMore).toBe(true);

			// Wait for resetTimeout and restore DB -> loadMore can be called again and appends page 2.
			dbDown = false;
			await sleep(60);
			await expect(store.loadMore()).resolves.toBe(false);
			expect(latest.map((r) => r.id)).toEqual(['1', '2', '3']);
			expect(store.hasMore).toBe(false);
		} finally {
			unsub?.();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('keeps rows that hydrate() puts on the page while the breaker is open, then loads the page and its cursor', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 300 });
		let rows = [{ id: '1' }];
		__register('brk/hydrated', live.stream('hydrated-items', live.breaker({ breaker, name: 'database', fallback: [] }, async (ctx) => (
			ctx.cursor === 'next' ? { data: [{ id: '9' }], hasMore: false, cursor: null } : { data: rows, hasMore: true, cursor: 'next' }
		)), { merge: 'crud' }), 'brk');
		const server = await createTestServer({ handler: realtime() });
		let client;
		let unsub;
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			const store = client.rtClient.__stream('brk/hydrated', {});
			const shown = [];
			unsub = store.subscribe((v) => { if (Array.isArray(v)) shown.push(v.map((r) => r.id).join()); });
			await until(() => shown.at(-1) === '1', 'first load');

			tripOpen(breaker);
			store.hydrate([{ id: '1' }, { id: '2' }]);
			await until(() => client.clientDelays.length >= 2, 'retries while open');
			expect(shown).not.toContain('');
			expect(shown.at(-1)).toBe('1,2');

			rows = [{ id: '1' }, { id: '2' }, { id: '3' }];
			await until(() => shown.at(-1) === '1,2,3', 'load after recovery');
			expect(store.hasMore).toBe(true);
			await store.loadMore();
			expect(shown.at(-1)).toBe('1,2,3,9');
		} finally {
			unsub?.();
			client?.close();
			await server.close();
		}
	});

	it('isolates inner body breakers, room degraded snapshots, room init breakers, no-fallback breakers, and plain RPCs', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		const scheduledDelays = installAcceleratedTimers();

		// 1. Inner breaker called inside loader body must NOT mark the stream degraded or schedule retries.
		const innerCb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		tripOpen(innerCb);
		const loadRecs = live.breaker({ breaker: innerCb, name: 'recs', fallback: [] }, async () => ['rec-1']);
		let dashLoads = 0;
		const dashboard = live.stream('dash', async (ctx) => {
			dashLoads++;
			return { orders: ['ord-1'], recommendations: await loadRecs(ctx) };
		}, { merge: 'set' });

		// 2. Room degraded snapshot (_markDegradedSnapshot) must NOT schedule client degraded retries.
		let roomDegradedLoads = 0;
		const roomSnapshot = live.stream('room-snap', async (ctx) => {
			roomDegradedLoads++;
			_markDegradedSnapshot(ctx);
			return [];
		});

		// 3. Room init wrapped in live.breaker MUST mark degraded + retry and recover.
		const roomCb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let roomDown = true;
		const room = live.room({
			topic: 'brk-room',
			init: live.breaker({ breaker: roomCb, name: 'room-db', fallback: [] }, async () => {
				if (roomDown) throw new Error('room db down');
				return [{ id: 'item-1' }];
			})
		});

		// 4. Stream breaker WITHOUT fallback still rejects with SERVICE_UNAVAILABLE.
		const noFbCb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		tripOpen(noFbCb);
		const noFbStream = live.stream('no-fb', live.breaker({ breaker: noFbCb, name: 'nofb' }, async () => [{ id: 'x' }]));

		// 5. Plain RPC with fallback still returns fallback unchanged.
		const rpcCb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		tripOpen(rpcCb);
		const fallbackRpc = live.breaker({ breaker: rpcCb, name: 'rpc', fallback: { ok: 'fallback' } }, async () => ({ ok: 'real' }));

		__register('iso/dash', dashboard, 'iso');
		__register('iso/roomSnap', roomSnapshot, 'iso');
		__register('iso/room/__data', room.__dataStream, 'iso');
		__register('iso/noFb', noFbStream, 'iso');
		__register('iso/rpc', fallbackRpc, 'iso');

		const server = await createTestServer({ handler: realtime() });
		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });

			// 1. Inner body breaker: returns fresh orders + [] recommendations, no retries.
			let dashVal;
			const sDash = client.rtClient.__stream('iso/dash', {});
			unsubs.push(sDash.subscribe((v) => { dashVal = v; }));
			await until(() => dashVal?.orders?.[0] === 'ord-1', 'dashboard loaded');
			expect(dashVal).toEqual({ orders: ['ord-1'], recommendations: [] });

			// 2. Room _markDegradedSnapshot: loads once, no degraded polling retries.
			let snapVal;
			const sSnap = client.rtClient.__stream('iso/roomSnap', {});
			unsubs.push(sSnap.subscribe((v) => { snapVal = v; }));
			await until(() => Array.isArray(snapVal), 'room snapshot loaded');

			await sleep(80);
			expect(dashLoads).toBe(1);
			expect(roomDegradedLoads).toBe(1);
			expect(client.clientDelays.filter((d) => d >= 1500 && d <= 3000)).toEqual([]);
			void scheduledDelays;

			// 3. Room init wrapped in live.breaker: starts with [], recovers to [{ id: 'item-1' }].
			tripOpen(roomCb);
			let roomVal;
			const sRoom = client.rtClient.__stream('iso/room/__data', {});
			unsubs.push(sRoom.subscribe((v) => { roomVal = v; }));
			await until(() => Array.isArray(roomVal), 'room init fallback');
			expect(roomVal).toEqual([]);
			roomDown = false;
			await until(() => roomVal?.[0]?.id === 'item-1', 'room init recovered');
			expect(roomVal).toEqual([{ id: 'item-1' }]);

			// 3b. Client degraded retry stops immediately when unsubscribing while degraded.
			tripOpen(roomCb);
			roomDown = true;
			const sStop = client.rtClient.__stream('iso/room/__data', {});
			let stopVal;
			const stopUnsub = sStop.subscribe((v) => { stopVal = v; });
			await until(() => Array.isArray(stopVal), 'degraded store for cancel check');
			await until(() => client.clientDelays.some((d) => d >= 1500 && d <= 3000), 'degraded retry armed before unsubscribe');
			stopUnsub();
			const delaysAfterUnsub = client.clientDelays.length;
			await sleep(80);
			expect(client.clientDelays.length).toBe(delaysAfterUnsub);

			// 4. Stream breaker without fallback rejects with SERVICE_UNAVAILABLE.
			let noFbErr;
			const sNoFb = client.rtClient.__stream('iso/noFb', {});
			unsubs.push(sNoFb.subscribe(() => {}));
			unsubs.push(sNoFb.error.subscribe((e) => { noFbErr = e; }));
			await until(() => noFbErr !== null && noFbErr !== undefined, 'no-fallback error');
			expect(noFbErr.code).toBe('SERVICE_UNAVAILABLE');

			// 5. Plain RPC with fallback returns fallback unchanged.
			const callRpc = client.rtClient.__rpc('iso/rpc');
			await expect(callRpc()).resolves.toEqual({ ok: 'fallback' });
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);

	it('survives a hanging half-open probe timeout during degraded retry and recovers when upstream answers', async () => {
		const { vi } = await import('vitest');
		vi.resetModules();
		installAcceleratedTimers();

		const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 40 });
		let hangProbe = true;
		let probeCalls = 0;
		const slowStream = live.stream(
			'hang-probe',
			live.breaker({ breaker, name: 'db-hang', fallback: [] }, async () => {
				probeCalls++;
				if (hangProbe) {
					await sleep(500);
					throw new Error('upstream hung');
				}
				return [{ id: 'recovered-1' }];
			})
		);
		__register('hang/items', slowStream, 'hang');

		const server = await createTestServer({ handler: realtime() });
		let client;
		const unsubs = [];
		try {
			client = await createClient(server.wsUrl, { accelerate: true });
			tripOpen(breaker);

			const store = client.rtClient.__stream('hang/items', { timeout: 60 });
			let latest;
			let latestStatus;
			let latestError;
			unsubs.push(store.subscribe((v) => { latest = v; }));
			unsubs.push(store.status.subscribe((s) => { latestStatus = s; }));
			unsubs.push(store.error.subscribe((e) => { latestError = e; }));

			// Cold fallback lands while open.
			await until(() => Array.isArray(latest), 'cold fallback');
			expect(latest).toEqual([]);
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();

			// Wait for at least one hanging probe to start and time out at 60ms.
			await until(() => probeCalls >= 1, 'hanging probe started');
			await sleep(90);
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();
			expect(latest).toEqual([]);

			// Upstream recovers; subsequent degraded retry delivers real data without user action.
			hangProbe = false;
			await until(() => latest?.[0]?.id === 'recovered-1', 'recovered after probe timeout');
			expect(latest).toEqual([{ id: 'recovered-1' }]);
			expect(latestStatus).toBe('connected');
			expect(latestError).toBeNull();
		} finally {
			for (const u of unsubs) u();
			client?.close();
			await server.close();
		}
	}, 15000);
});
