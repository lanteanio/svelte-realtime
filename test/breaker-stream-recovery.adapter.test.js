import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import {
	live,
	LiveError,
	__directCall,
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
			// A load that the breaker already lets through must not end the questions.
			dbDown = true;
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

	describe.each(['a list', 'a page', 'a page whose fallback is a page', 'an object', 'a list with a replay cursor'])('keeps %s when load() runs again while the breaker is open', (shape) => {
		const paged = shape.startsWith('a page'), fallback = shape === 'an object' ? { available: false } : shape === 'a page whose fallback is a page' ? { data: [], hasMore: false } : [];
		let server, client, breaker, rows, store, shown, unsub, path;
		const text = (value) => (Array.isArray(value) ? value.map((r) => r.id + (r.v ?? '')).join() : JSON.stringify(value));
		/** What the page passes to hydrate() after `.load()` ran on the server. */
		const pageData = async () => {
			const value = JSON.parse(JSON.stringify(await __directCall(path, [], server.platform, {})));
			return paged ? value.data : value;
		};
		const visit = () => { unsub = store.subscribe((value) => { shown.push(text(value)); }); };
		const waitFor = (expected) => until(() => shown.at(-1) === expected, expected + ', shown: ' + shown.join(' | '));

		beforeEach(async () => {
			const { vi } = await import('vitest');
			vi.resetModules();
			breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60_000 });
			rows = shape === 'an object' ? { available: true, n: 1 } : [{ id: '1' }, { id: '2' }];
			path = 'again/' + shape.replaceAll(' ', '');
			const load = async (ctx) => (!paged ? rows : ctx.cursor === 'next' ? { data: [{ id: '9' }], hasMore: false, cursor: null } : { data: rows, hasMore: true, cursor: 'next' });
			__register(path, live.stream(path, live.breaker({ breaker, name: 'database', fallback }, load), {
				merge: shape === 'an object' ? 'set' : 'crud', ...(shape.endsWith('cursor') && { replay: true })
			}), 'again');
			server = await createTestServer({ handler: realtime() });
			client = await createClient(server.wsUrl, { accelerate: true });
			store = client.rtClient.__stream(path, {});
			shown = [];
			visit();
			await waitFor(text(rows));
		});
		const finish = async () => { unsub?.(); client?.close(); await server.close(); };
		const real = () => (shape === 'an object' ? '{"available":true,"n":1}' : '1,2');

		it('after invalidateAll(), twice in a row, and shows the current rows after the outage', async () => {
			try {
				tripOpen(breaker);
				const { hasMore } = store;
				for (let i = 0; i < 2; i++) { store.hydrate(await pageData()); await sleep(5); }
				await waitFor(real());
				expect(store.hasMore).toBe(hasMore);
				expect(hasMore).toBe(paged);
				store.hydrate(await pageData());
				await waitFor(real());
				rows = shape === 'an object' ? { available: true, n: 2 } : [...rows, { id: '3' }];
				breaker.reset();
				await waitFor(text(rows));
				if (!paged) return;
				await store.loadMore();
				expect(shown.at(-1)).toBe('1,2,3,9');
			} finally { await finish(); }
		}, 15000);

		it('after leaving the page and coming back', async () => {
			try {
				tripOpen(breaker);
				unsub();
				await sleep(20);
				store.hydrate(await pageData());
				visit();
				await waitFor(real());
				expect(store.hasMore).toBe(paged);
			} finally { await finish(); }
		}, 15000);

		it('after a reconnect whose onConnect loads the page data again', async () => {
			try {
				let again = 0;
				client.rtClient.configure({ onConnect: async () => { store.hydrate(await pageData()); again++; } });
				tripOpen(breaker);
				client.rtClient.simulateOffline();
				client.rtClient.resumeOnline();
				await until(() => again === 1, 'onConnect');
				await waitFor(real());
				await sleep(30);
				expect(shown.at(-1)).toBe(real());
				expect(store.hasMore).toBe(paged);
			} finally { await finish(); }
		}, 15000);

		if (shape !== 'an object') it('with the events that arrived in between', async () => {
			try {
				tripOpen(breaker);
				const topic = server.platform.topic(path);
				store.hydrate(await pageData());
				topic.updated({ id: '1', v: 'b' });
				await sleep(0);
				topic.created({ id: '5' });
				await until(() => shown.at(-1)?.includes('5'), 'the event');
				expect(shown.at(-1).split(',').sort().join()).toBe('1b,2,5');
			} finally { await finish(); }
		}, 15000);
	});

	describe('puts the rows back that load() replaced during an outage', () => {
		let server, client, breaker, s, store, shown, unsub, topic;
		const text = (value) => (Array.isArray(value) ? value.map((r) => r.id + (r.v ?? '')).join() : JSON.stringify(value));
		const shows = (expected) => until(() => shown.at(-1) === expected, expected + ', shown: ' + shown.slice(-6).join(' | '));
		/** The frames sent so far have arrived: an answer on the same socket comes after them. */
		const arrived = () => client.rtClient.__rpc('replaced/ping')();
		/** The loader waits until the returned function lets it fail, which opens the breaker. */
		const hold = () => {
			let fail;
			s.gate = new Promise((_, reject) => { fail = () => { s.gate = null; reject(new Error('db down')); }; });
			s.gate.catch(() => {});
			return () => fail();
		};
		const inFlight = async (action) => {
			const before = s.asked;
			action();
			await until(() => s.asked > before, 'the reload');
		};
		async function open(options = {}, rows = [{ id: '1' }, { id: '2' }], topicOf = 'replaced/list') {
			const { vi } = await import('vitest');
			vi.resetModules();
			breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60_000 });
			s = { rows, gate: null, asked: 0, user: 'a' };
			__register('replaced/list', live.stream(topicOf, live.breaker({ breaker, name: 'database', fallback: [] }, async (ctx) => {
				s.asked++;
				if (s.gate) await s.gate;
				return typeof s.rows === 'function' ? s.rows(ctx) : s.rows;
			}), { merge: 'crud', ...options }), 'replaced');
			__register('replaced/ping', live(() => 1), 'replaced');
			// The server sends the row of a write before it answers the call.
			__register('replaced/write', live((ctx, event, row) => { topic[event](row); }), 'replaced');
			server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: s.user }) } });
			client = await createClient(server.wsUrl, { accelerate: true });
			store = client.rtClient.__stream('replaced/list', {});
			topic = server.platform.topic('replaced/list');
			shown = [];
			unsub = store.subscribe((value) => { shown.push(text(value)); });
			await shows(text(typeof rows === 'function' ? rows({ user: { id: s.user } }) : rows));
		}
		const write = (event, row) => client.rtClient.__rpc('replaced/write')(event, row);
		afterEach(async () => { vi.unstubAllGlobals(); unsub?.(); client?.close(); await server?.close(); });

		it.each([['a list', {}], ['a list with replay', { replay: true }], ['the latest rows', { merge: 'latest', max: 10 }]])('with events that came before hydrate() while a load was running: %s', async (_name, options) => {
			await open(options);
			// The page can hold on to an array that it was given.
			const first = store.current;
			let fail = hold();
			await inFlight(() => { client.rtClient.simulateOffline(); client.rtClient.resumeOnline(); });
			topic.created({ id: '5' });
			await arrived();
			store.hydrate([]);
			topic.created({ id: '6' });
			await arrived();
			fail();
			await shows('1,2,5,6');
			expect(text(first)).toBe('1,2');
			// The same between two calls: the rows of the first one count.
			breaker.reset();
			s.rows = [{ id: '1' }];
			await shows('1');
			fail = hold();
			await inFlight(() => store.hydrate([{ id: '1' }, { id: '3' }]));
			topic.created({ id: '7' });
			await arrived();
			store.hydrate([]);
			topic.created({ id: '8' });
			await arrived();
			fail();
			await shows('1,3,7,8');
		}, 15000);

		it('once, when load() returns the same fallback after a change on the page', async () => {
			await open();
			tripOpen(breaker);
			store.hydrate([]);
			await store.mutate(async () => {}, { event: 'created', data: { id: 's' } });
			store.hydrate([]);
			await shows('1,2,s');
		}, 15000);

		it.each([['a missing page', undefined, false], ['a missing page and a change', undefined, true], ['the fallback and a change', [], true]])('but not over page data that came after %s', async (_name, first, change) => {
			await open();
			const fail = hold();
			await inFlight(() => store.hydrate(first));
			// The page data can then be what the page shows by now.
			if (change) await store.mutate(async () => {}, { event: 'created', data: { id: '7' } });
			store.hydrate([{ id: '7' }]);
			await arrived();
			fail();
			await until(() => breaker.state === 'broken', 'the breaker');
			await arrived();
			await sleep(50);
			expect(shown.at(-1)).toBe('7');
		}, 15000);

		it.each([
			['many events', (n) => ({ id: '2', v: 'x' + n }), 1100, false],
			['large events', (n) => ({ id: '2', v: n, pad: 'x'.repeat(200_000) }), 25, false],
			['many events before hydrate()', (n) => ({ id: '2', v: 'x' + n }), 1100, true]
		])('but not when too much came in between: %s', async (_name, row, count, early) => {
			await open();
			const fail = hold();
			await inFlight(() => (early ? store.hydrate([{ id: '1' }]) : store.hydrate([])));
			topic.deleted({ id: '1' });
			for (let i = 0; i < count; i++) { topic.updated(row(i)); if (i % 100 === 99 || count < 100) await arrived(); }
			await arrived();
			if (early) store.hydrate([]);
			const before = shown.length;
			fail();
			await until(() => breaker.state === 'broken', 'the breaker');
			await arrived();
			await sleep(50);
			// Row 1 is deleted and row 2 has changed: the old rows must not return.
			expect(shown.slice(before).filter((value) => value !== '')).toEqual([]);
			s.rows = [{ id: '2', v: 'now' }];
			breaker.reset();
			await shows('2now');
		}, 15000);

		it('with local edits made in between, which can still be taken back', async () => {
			await open();
			tripOpen(breaker);
			store.hydrate([]);
			const undoKept = store.optimistic('created', { id: 'q' });
			const undoGone = store.optimistic('created', { id: 'r' });
			undoGone();
			await store.mutate(async () => {}, { event: 'created', data: { id: 's' } });
			await store.mutate(async () => {}, (rows) => [...rows, { id: 't' }]);
			await expect(store.mutate(async () => { throw new Error('no'); }, { event: 'created', data: { id: 'u' } })).rejects.toThrow('no');
			expect(shown.at(-1)).toBe('q,s,t');
			await until(() => shown.at(-1).startsWith('1,2'), 'the rows');
			expect(shown.at(-1).split(',').sort().join()).toBe('1,2,q,s,t');
			undoKept();
			expect(shown.at(-1).split(',').sort().join()).toBe('1,2,s,t');
		}, 15000);

		it('under the rows of the server when a mutate() from in between has settled', async () => {
			await open({}, [{ id: '1', v: 1 }, { id: '2' }]);
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			await store.mutate(() => write('updated', { id: '1', v: 5 }), { event: 'updated', data: { id: '1', v: 0 } });
			await store.mutate(() => write('created', { id: 's', v: 7 }), { event: 'created', data: { id: 's', v: 0 } });
			await store.mutate(() => write('updated', { id: '2', v: 3 }), (rows) => rows.map((row) => (row.id === '2' ? { ...row, v: 1 } : row)));
			topic.created({ id: 'o', v: 9 });
			await arrived();
			store.optimistic('created', { id: 'o', v: 0 });
			fail();
			await shows('15,23,s7,o9');
		}, 15000);

		it('under a function change that did not fit the fallback or has been confirmed since', async () => {
			await open({}, [{ id: '1', v: 1 }, { id: '2', v: 1 }]);
			const fail = hold(), finish = [];
			await inFlight(() => store.hydrate([]));
			const add = (id, n) => (rows) => {
				const at = rows.findIndex((row) => row.id === id);
				if (n > 1) rows[at] = { ...rows[at], v: rows[at].v + n };
				else return rows.map((row) => (row.id === id ? { ...row, v: row.v + n } : row));
			};
			vi.stubGlobal('reportError', () => {});
			const runs = [store.mutate(() => new Promise((resolve) => { finish.push(resolve); }), add('1', 1)), store.mutate(async () => {}, () => { throw new Error('never fits'); }).catch(() => {})];
			topic.updated({ id: '1', v: 2 });
			await arrived();
			fail();
			await shows('12,21');
			finish[0]();
			await Promise.all(runs);
			expect(shown.at(-1)).toBe('12,21');
		}, 15000);

		it('with the change of a mutate() that the fallback had no row for', async () => {
			await open({}, [{ id: '1', v: 1 }]);
			vi.stubGlobal('reportError', () => {});
			let finish;
			const running = store.mutate(() => new Promise((resolve) => { finish = resolve; }), (rows) => { rows[0] = { ...rows[0], v: rows[0].id.length + 10 }; });
			expect(shown.at(-1)).toBe('111');
			// This one lost its row long before. It has been reported and stays hidden.
			const report = vi.fn();
			vi.stubGlobal('reportError', report);
			topic.created({ id: '2' });
			await shows('111,2');
			let finishLost;
			const lost = store.mutate(() => new Promise((resolve) => { finishLost = resolve; }), (rows) => { rows[1] = { id: rows[1].id, v: 'x' }; });
			topic.deleted({ id: '2' });
			await shows('111');
			tripOpen(breaker);
			store.hydrate([]);
			await until(() => shown.includes(''), 'the fallback');
			await shows('111');
			// Once for the lost row and once for the change that the fallback had no row for.
			expect(report).toHaveBeenCalledTimes(2);
			finish();
			finishLost();
			await Promise.all([running, lost]);
			expect(shown.at(-1)).toBe('111');
			// One that throws on the rows does not end the stream.
			const fail = hold();
			breaker.reset();
			await inFlight(() => store.hydrate([]));
			await store.mutate(async () => {}, (rows) => { if (rows.length > 0) throw new Error('not empty'); return [{ id: '4' }]; });
			await store.mutate(async () => {}, { event: 'created', data: { id: '6' } });
			fail();
			await shows('111,6');
		}, 15000);

		it('with local edits from before, which can still be taken back', async () => {
			await open();
			const undoCreate = store.optimistic('created', { id: 'q' }), undoDelete = store.optimistic('deleted', { id: '1' }), undoEarly = store.optimistic('created', { id: 'r' });
			expect(shown.at(-1)).toBe('2,q,r');
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			undoEarly();
			expect(shown.at(-1)).toBe('');
			fail();
			await shows('2,q');
			undoCreate();
			undoDelete();
			expect(shown.at(-1)).toBe('1,2');
		}, 15000);

		it.each([
			['crud', (o) => [o('created', { id: 'q', v: 1 }), o('updated', { id: 'q', v: 2 }), o('created', { id: 'r' }), o('created', { id: 's' })], '1,2,q2,r,s,5,6', '1,2,q1,r,s,5,6'],
			['crud', (o) => [o('deleted', { id: '1' }), o('created', { id: '1', v: 9 })], '2,19,5,6', '2,5,6'],
			['latest', (o) => [o('push', { id: 'q' }), o('push', { id: 'r' })], '1,2,q,r,5,6', '1,2,q,5,6']
		])('with local edits in their order while events wait: %s, %#', async (merge, edits, expected, undone) => {
			await open({ merge, ...(merge === 'latest' && { max: 20 }) });
			const fail = hold();
			await inFlight(() => { client.rtClient.simulateOffline(); client.rtClient.resumeOnline(); });
			for (const id of ['5', '6']) topic.publish(merge === 'latest' ? 'push' : 'created', { id });
			await arrived();
			const undo = edits(store.optimistic);
			store.hydrate([]);
			fail();
			await shows(expected);
			undo[1]();
			expect(shown.at(-1)).toBe(undone);
		}, 15000);

		it('with a local edit of a row that an event brought before the reload started', async () => {
			await open();
			const fail = hold(), before = s.asked;
			const runtime = await import('../src/client-runtime.js');
			runtime.setRuntimeEnv({ timers: { set: (cb, ms, ...args) => setTimeout(cb, ms || 150, ...args), clear: (id) => clearTimeout(id) } });
			store.hydrate([]);
			topic.created({ id: '5' });
			await shows('5');
			const undo = store.optimistic('updated', { id: '5', v: 9 });
			expect(shown.at(-1)).toBe('59');
			expect(s.asked).toBe(before);
			await until(() => s.asked > before, 'the reload');
			fail();
			await shows('1,2,59');
			undo();
			expect(shown.at(-1)).toBe('1,2,5');
		}, 15000);

		it.each([
			['updated', { id: '5', v: 9 }, '59', '1,2,59'],
			['deleted', { id: '5' }, '', '1,2']
		])('with a local edit of a row that came with a refused reload: %s', async (event, row, page, expected) => {
			await open();
			tripOpen(breaker);
			client.rtClient.simulateOffline();
			client.rtClient.resumeOnline();
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			let refuse;
			s.gate = new Promise((_resolve, reject) => { refuse = () => reject(new LiveError('RATE_LIMITED', 'later')); });
			s.gate.catch(() => {});
			breaker.reset();
			await inFlight(() => store.hydrate([]));
			topic.created({ id: '5', v: 1 });
			await arrived();
			expect(shown.at(-1)).toBe('');
			const before = s.asked;
			refuse();
			const fail = hold();
			await shows('51');
			await until(() => s.asked > before, 'the next reload');
			const undo = store.optimistic(event, row);
			expect(shown.at(-1)).toBe(page);
			fail();
			await shows(expected);
			undo();
			expect(shown.at(-1)).toBe('1,2,51');
		}, 15000);

		it('under the row of the server when hydrate() asked again before the mutate() settled', async () => {
			await open({}, [{ id: '1', v: 1 }]);
			const fail = hold();
			await inFlight(() => { client.rtClient.simulateOffline(); client.rtClient.resumeOnline(); });
			let finish;
			const running = store.mutate(() => new Promise((resolve) => { finish = resolve; }), { event: 'updated', data: { id: '1', v: 0 } });
			topic.updated({ id: '1', v: 5 });
			await arrived();
			store.hydrate([]);
			await sleep(20);
			finish();
			await running;
			fail();
			await shows('15');
		}, 15000);

		it('when hydrate() gets the same array again after an edit', async () => {
			await open();
			tripOpen(breaker);
			const data = [];
			store.hydrate(data);
			store.optimistic('created', { id: 'q' });
			await shows('1,2,q');
			expect(data).toEqual([]);
			unsub();
			await sleep(20);
			store.hydrate(data);
			shown.length = 0;
			unsub = store.subscribe((value) => { shown.push(text(value)); });
			await shows('1,2,q');
		}, 15000);

		it('with a function change that only fits them, also when it has settled by then', async () => {
			await open({}, [{ id: '1', v: 1 }]);
			vi.stubGlobal('reportError', () => {});
			const fail = hold();
			let finish;
			const running = store.mutate(() => new Promise((resolve) => { finish = resolve; }), (rows) => { rows[0] = { id: rows[0].id, v: 7 }; });
			await inFlight(() => store.hydrate([]));
			finish();
			await running;
			fail();
			await shows('17');
		}, 15000);

		it('with a local edit on a list that was as empty as the fallback', async () => {
			await open({}, []);
			tripOpen(breaker);
			const undo = store.optimistic('created', { id: 'q' });
			unsub();
			await sleep(20);
			store.hydrate([]);
			unsub = store.subscribe((value) => { shown.push(text(value)); });
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			await shows('q');
			undo();
			expect(shown.at(-1)).toBe('');
		}, 15000);

		it('with an edit that nobody can take back any more, which then costs nothing', async () => {
			await open();
			const held = [];
			let collected;
			vi.stubGlobal('FinalizationRegistry', class { constructor(callback) { collected = callback; } register(_function, handle) { held.push(handle); } });
			tripOpen(breaker);
			store.optimistic('created', { id: 'q' });
			store.hydrate([]);
			store.optimistic('created', { id: 'r' });
			const undo = store.optimistic('created', { id: 's' });
			collected(held[0]);
			collected(held[1]);
			await shows('1,2,q,r,s');
			expect(held.map((handle) => handle.entry.fixed)).toEqual([true, true, false]);
			undo();
			expect(shown.at(-1)).toBe('1,2,q,r');
		}, 15000);

		it('but not the rows of another topic', async () => {
			await open({}, (ctx) => [{ id: 'of-' + ctx.user.id }], (ctx) => 'replaced/of-' + ctx.user.id);
			expect(shown.at(-1)).toBe('of-a');
			tripOpen(breaker);
			s.user = 'b';
			shown.length = 0;
			client.rtClient.simulateOffline();
			client.rtClient.resumeOnline();
			store.hydrate([]);
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			await sleep(50);
			expect(shown.at(-1)).toBe('');
			expect(shown.slice(shown.indexOf('')).filter(Boolean)).toEqual([]);
			breaker.reset();
			await shows('of-b');
		}, 15000);

		it.each([['waiting for the answer', false, (rows) => rows], ['shown at once', true, (rows) => rows], ['a page, shown at once', true, (data) => ({ data, hasMore: false })]])('with a list that the server replaced in between, and each later event once: %s', async (_name, early, form) => {
			await open({ merge: 'latest', max: 10 });
			const fail = hold(), before = s.asked;
			if (early) {
				// The reload starts later, so the page gets the events first.
				const runtime = await import('../src/client-runtime.js');
				runtime.setRuntimeEnv({ timers: { set: (cb, ms, ...args) => setTimeout(cb, ms || 150, ...args), clear: (id) => clearTimeout(id) } });
			}
			store.hydrate([]);
			if (!early) await until(() => s.asked > before, 'the reload');
			topic.publish('refreshed', form([{ id: '4' }]));
			topic.publish('push', { id: '5' });
			await arrived();
			if (early) await shows('4,5');
			expect(s.asked).toBe(early ? before : before + 1);
			await until(() => s.asked > before, 'the reload');
			shown.length = 0;
			fail();
			await until(() => shown.length > 0, 'the answer');
			expect(shown.at(-1)).toBe('4,5');
			topic.publish('push', { id: '6' });
			await shows('4,5,6');
		}, 15000);

		it('not after an undo() in between', async () => {
			await open();
			store.enableHistory();
			store.optimistic('created', { id: '3' });
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			store.undo();
			expect(shown.at(-1)).toBe('1,2');
			fail();
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			await sleep(30);
			expect(shown.at(-1)).toBe('1,2');
		}, 15000);

		it('not after a redo() in between', async () => {
			await open();
			store.enableHistory();
			topic.created({ id: '3' });
			await shows('1,2,3');
			store.undo();
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			store.redo();
			expect(shown.at(-1)).toBe('1,2,3');
			fail();
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			await sleep(30);
			expect(shown.at(-1)).toBe('1,2,3');
		}, 15000);

		it.each([['a paused history', 2], ['more rows than the history takes', 250]])('with nothing of the partial list to redo(): %s', async (name, count) => {
			const rows = Array.from({ length: count }, (_, i) => ({ id: String(i) }));
			await open({}, rows);
			store.enableHistory();
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			store.optimistic('created', { id: 'p' });
			if (name === 'a paused history') store.pauseHistory();
			fail();
			await shows([...rows.map((row) => row.id), 'p'].join());
			expect(store.canRedo).toBe(false);
		}, 15000);

		it('under a mutate() that is still running', async () => {
			await open();
			tripOpen(breaker);
			let finish;
			const done = store.mutate(() => new Promise((resolve) => { finish = resolve; }), { event: 'created', data: { id: 'm' } });
			store.hydrate([]);
			topic.created({ id: '5' });
			await until(() => shown.at(-1).startsWith('1,2'), 'the rows');
			expect(shown.at(-1)).toBe('1,2,5,m');
			finish();
			await done;
			expect(shown.at(-1)).toBe('1,2,5,m');
		}, 15000);

		it('without the partial list as a step of undo()', async () => {
			await open();
			store.enableHistory();
			const fail = hold();
			await inFlight(() => store.hydrate([]));
			store.optimistic('created', { id: '5' });
			expect(shown.at(-1)).toBe('5');
			fail();
			await shows('1,2,5');
			// The partial list was no step, and a further change is undone to the full one.
			store.optimistic('created', { id: '6' });
			const steps = [];
			while (store.canUndo) { store.undo(); steps.push(shown.at(-1)); }
			expect([...new Set(steps)]).toEqual(['1,2,5', '1,2']);
		}, 15000);

		it('but not after a reload that failed for good', async () => {
			await open();
			s.gate = Promise.reject(new LiveError('FORBIDDEN', 'no'));
			s.gate.catch(() => {});
			await inFlight(() => store.hydrate([]));
			await until(() => store.phase.current === 'failed', 'the failure');
			tripOpen(breaker);
			client.rtClient.simulateOffline();
			client.rtClient.resumeOnline();
			await until(() => store.phase.current === 'attached', 'the fallback answer');
			await sleep(30);
			expect(shown.at(-1)).toBe('');
		}, 15000);

		it('but not once a load has answered or the stream has ended', async () => {
			await open();
			// The page data is right: the reload confirms the empty list.
			s.rows = [];
			await inFlight(() => store.hydrate([]));
			await arrived();
			await sleep(20);
			tripOpen(breaker);
			client.rtClient.simulateOffline();
			client.rtClient.resumeOnline();
			await until(() => client.clientDelays.length > 0, 'the fallback answer');
			await sleep(30);
			expect(shown.at(-1)).toBe('');
			breaker.reset();
			s.rows = [{ id: '1' }];
			await shows('1');
			// A session that is over takes its rows with it.
			client.rtClient.configure({ resumeGraceMs: 0 });
			const fail = hold();
			store.hydrate([]);
			unsub();
			await sleep(20);
			fail();
			tripOpen(breaker);
			shown.length = 0;
			unsub = store.subscribe((value) => { shown.push(text(value)); });
			await shows('');
			await sleep(50);
			expect(shown.filter((value) => value?.includes('1'))).toEqual([]);
		}, 15000);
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
