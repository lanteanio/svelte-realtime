import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live,
	LiveError,
	realtime,
	handleRpc,
	close,
	guard,
	__register,
	__registerGuard,
	_resetReplayRouting,
	_resetInvalidationWatch,
	_resetStaleWatch,
	_resetVolatileRegistry,
	_resetCoalesceRegistry,
	_resetTransformRegistry,
	_resetRedactRegistry,
	_resetRateLimits,
	_resetSilentTopicWarning
} from '../src/server.js';
import { _buildCtx, _getCtxHelpers, _rerunCtx } from '../src/server/ctx.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { _armSilentTopicWatch } from '../src/server/dev-warnings.js';
import { createTestContext, createTestEnv } from '../src/testing.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';

describe.each([
	['stream', merge => live.stream('rows', async () => [], { merge }), 'crud'],
	['channel', merge => live.channel('rows', { merge }), 'set'],
	['derived', merge => live.derived(['rows'], () => [], { merge }), 'set'],
	['dynamic derived', merge => live.derived(() => ['rows'], () => [], { merge }), 'set'],
	['room', merge => live.room({ topic: () => 'rows', init: async () => [], merge }).__dataStream, 'crud'],
	['multiplayer', merge => live.multiplayer({ topic: () => 'rows', merge }).__dataStream, 'crud']
])('%s merge declaration', (_name, declare, fallback) => {
	it('refuses typos and non-strategies with the supported names', () => {
		for (const invalid of ['crdu', 'lates', '', false, null, {}, Symbol()]) {
			expect(() => declare(invalid)).toThrow(/merge.*crud.*latest.*set.*presence.*cursor/);
		}
	});

	it('preserves the default and every supported strategy', () => {
		expect(declare(undefined).__streamOptions.merge).toBe(fallback);
		for (const merge of ['crud', 'latest', 'set', 'presence', 'cursor']) {
			expect(declare(merge).__streamOptions.merge).toBe(merge);
		}
	});
});

let seq = 0;

function resetAll() {
	_resetReplayRouting();
	_resetInvalidationWatch();
	_resetStaleWatch();
	_resetVolatileRegistry();
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetTenantResolver();
	_resetSilentTopicWarning();
}

function makeNativePlatform(opts = {}) {
	const platform = mockPlatform();
	const nativeBatchCalls = [];
	const nativeWireBatchCalls = [];
	const order = [];
	const origPublish = platform.publish.bind(platform);
	platform.publish = (topic, event, data, options) => {
		order.push({ kind: 'publish', topic, event, data, options });
		return origPublish(topic, event, data, options);
	};
	if (opts.nativeBatch !== false) {
		platform.batch = (messages) => {
			nativeBatchCalls.push(messages);
			// Mirror adapter platform.batch: index-based loop!
			for (let i = 0; i < messages.length; i++) {
				const m = messages[i];
				order.push({ kind: 'batch', topic: m.topic, event: m.event, data: m.data, options: m.options });
				origPublish(m.topic, m.event, m.data, m.options);
			}
		};
	} else {
		delete platform.batch;
	}
	if (opts.nativeWireBatch !== false) {
		platform.publishBatched = (messages, options) => {
			nativeWireBatchCalls.push({ messages, options });
			for (let i = 0; i < messages.length; i++) {
				const m = messages[i];
				order.push({ kind: 'publishBatched', topic: m.topic, event: m.event, data: m.data, options: m.options, batchOptions: options });
				origPublish(m.topic, m.event, m.data, m.options);
			}
		};
	}
	return { platform, nativeBatchCalls, nativeWireBatchCalls, order };
}

function attachReplayBuffer(platform, order = []) {
	const buffers = new Map();
	const seqs = new Map();
	const calls = [];
	platform.replay = {
		publish(target, wireTopic, event, data) {
			const next = (seqs.get(wireTopic) || 0) + 1;
			seqs.set(wireTopic, next);
			const list = buffers.get(wireTopic) || [];
			list.push({ seq: next, event, data });
			buffers.set(wireTopic, list);
			calls.push({ topic: wireTopic, event, data, seq: next });
			order.push({ kind: 'replay', topic: wireTopic, event, data, seq: next });
			const broadcasted = target.publish(wireTopic, event, data, { seq: next });
			return { outcome: 'committed', phase: 'complete', seq: next, persisted: true, broadcasted };
		},
		seq: async (wireTopic) => seqs.get(wireTopic) || 0,
		async read(wireTopic, afterSeq, epoch) {
			const seq = seqs.get(wireTopic) || 0;
			const events = (buffers.get(wireTopic) || []).filter((e) => e.seq > afterSeq);
			return { seq, epoch: 1, events, complete: epoch === 1 && afterSeq <= seq };
		}
	};
	return { buffers, seqs, calls };
}

describe('ctx.batch and ctx.publishBatched input validation and tenant safety', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

	it.each(['batch', 'publishBatched'])('returns VALIDATION to an RPC caller for an invalid %s list', async (method) => {
		const env = createTestEnv();
		env.register('updates', { post: live((ctx, list) => { ctx[method](list); return 'ok'; }) });
		const client = env.connect({ id: 'alice' });
		try {
			await expect(client.call('updates/post', [null])).rejects.toMatchObject({ code: 'VALIDATION' });
			await expect(client.call('updates/post', [{ topic: 'board', event: 'changed' }])).resolves.toBe('ok');
		} finally {
			client.disconnect();
			env.cleanup();
		}
	});

	it.each(['batch', 'publishBatched', 'publishBatched-fallback'])(
		'refuses an array-like message list targeting another tenant or reserved topic with no redactor (%s)',
		(mode) => {
			_setTenantResolver((user) => user.org);
			const { platform, nativeBatchCalls, nativeWireBatchCalls } = makeNativePlatform({
				nativeBatch: true,
				nativeWireBatch: mode !== 'publishBatched-fallback'
			});
			const ctx = _buildCtx({ id: 'u1', org: 'a' }, null, platform, _getCtxHelpers(platform), null);
			const invoke = mode === 'batch' ? (arg) => ctx.batch(arg) : (arg) => ctx.publishBatched(arg);

			const foreignArrayLike = {
				length: 1,
				0: { topic: '@t/b/x', event: 'updated', data: { forged: true } }
			};
			const reservedArrayLike = {
				length: 1,
				0: { topic: '__signal:victim', event: 'alert', data: { forged: true } }
			};

			for (const bad of [foreignArrayLike, reservedArrayLike, null, undefined, 'abc', 42, {}]) {
				try {
					invoke(bad);
					expect.unreachable('should have thrown LiveError(VALIDATION)');
				} catch (err) {
					expect(err).toBeInstanceOf(LiveError);
					expect(err.code).toBe('VALIDATION');
				}
			}
			expect(platform.published).toEqual([]);
			expect(nativeBatchCalls).toEqual([]);
			expect(nativeWireBatchCalls).toEqual([]);
		}
	);

	it('names the calling publish surface in reserved-prefix errors', () => {
		const { platform } = makeNativePlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		expect(() => ctx.batch([{ topic: '__signal:victim', event: 'e', data: 1 }])).toThrow(/ctx\.batch\(\) refuses '__'-prefixed/);
		expect(() => ctx.publishBatched([{ topic: '__signal:victim', event: 'e', data: 1 }])).toThrow(/ctx\.publishBatched\(\) refuses '__'-prefixed/);
		expect(() => ctx.publishThrottled('__signal:victim', 'e', 1, 50)).toThrow(/ctx\.publishThrottled\(\) refuses '__'-prefixed/);
		expect(() => ctx.publishDebounced('__signal:victim', 'e', 1, 50)).toThrow(/ctx\.publishDebounced\(\) refuses '__'-prefixed/);
	});

	it.each(['batch', 'publishBatched'])(
		'refuses __ and unscoped @t/ topics atomically across arrays, Sets, and generators (%s)',
		(method) => {
			_setTenantResolver((user) => user.org ?? null);
			const { platform } = makeNativePlatform();
			const unscoped = _buildCtx({ id: 'guest', org: null }, null, platform, _getCtxHelpers(platform), null);
			const scoped = _buildCtx({ id: 'u1', org: 'acme' }, null, platform, _getCtxHelpers(platform), null);

			// Second entry is forbidden: first entry must NOT be published.
			expect(() => unscoped[method]([
				{ topic: 'ok', event: 'set', data: 1 },
				{ topic: '@t/victim/x', event: 'set', data: 2 }
			])).toThrow(/'@t\/'-prefixed/);
			expect(() => scoped[method]([
				{ topic: 'ok', event: 'set', data: 1 },
				{ topic: '__signal:victim', event: 'set', data: 2 }
			])).toThrow(/'__'-prefixed/);
			expect(platform.published).toEqual([]);

			// Valid Sets and generators succeed and map into tenant scope.
			function* gen() {
				yield { topic: 'room:1', event: 'a', data: 1 };
				yield { topic: 'room:2', event: 'b', data: 2 };
			}
			scoped[method](new Set([{ topic: 'room:0', event: 'z', data: 0 }]));
			scoped[method](gen());
			expect(platform.published.map((p) => p.topic)).toEqual([
				'@t/acme/room:0',
				'@t/acme/room:1',
				'@t/acme/room:2'
			]);
		}
	);
});

describe('ctx.batch(list) and ctx.publishBatched honor all stream declarations', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

	it.each([
		{ tenant: null, label: 'unscoped' },
		{ tenant: 'acme', label: 'tenant-scoped' }
	])('replay: publish, ctx.batch(list), and ctx.publishBatched write monotonic sequences and resume replays them ($label)', async ({ tenant }) => {
		const id = ++seq;
		const topic = 'batch-rep-' + id;
		const streamRoute = 'batch/rep-stream-' + id;
		const rpcRoute = 'batch/rep-rpc-' + id;
		__register(streamRoute, live.stream(topic, async () => [{ id: 0 }], { merge: 'crud', key: 'id', replay: true }));
		__register(rpcRoute, live(async (ctx) => {
			ctx.publish(topic, 'created', { id: 1 });
			ctx.batch([{ topic, event: 'created', data: { id: 2 } }]);
			ctx.publishBatched([{ topic, event: 'created', data: { id: 3 } }], { compress: true });
			return 'ok';
		}));

		if (tenant) realtime({ tenant: (user) => user.org });
		const { platform } = makeNativePlatform();
		const replay = attachReplayBuffer(platform);

		const writer = mockWs({ id: 'writer', org: tenant });
		handleRpc(writer, toArrayBuffer({ rpc: rpcRoute, id: 'w1', args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'w1')?.data.ok).toBe(true));

		const expectedWire = tenant ? `@t/${tenant}/${topic}` : topic;
		expect(replay.calls).toEqual([
			{ topic: expectedWire, event: 'created', data: { id: 1 }, seq: 1 },
			{ topic: expectedWire, event: 'created', data: { id: 2 }, seq: 2 },
			{ topic: expectedWire, event: 'created', data: { id: 3 }, seq: 3 }
		]);

		// Resume from seq 1: both the ctx.batch(list) (seq 2) and ctx.publishBatched (seq 3) events replay.
		const reader = mockWs({ id: 'reader', org: tenant });
		handleRpc(reader, toArrayBuffer({ rpc: streamRoute, id: 'r1', args: [], stream: true, seq: 1, epoch: 1 }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 'r1' && f.data?.attach !== true)).toBeDefined());
		const reply = platform.sent.find((f) => f.event === 'r1' && f.data?.attach !== true).data;
		expect(reply).toMatchObject({
			ok: true,
			replay: true,
			seq: 3,
			data: [
				{ seq: 2, event: 'created', data: { id: 2 } },
				{ seq: 3, event: 'created', data: { id: 3 } }
			]
		});
		close(reader, { platform });
		close(writer, { platform });
	});

	it.each(['batch', 'publishBatched'])(
		'preserves exact order across mixed [plain, replay, plain] batches and keeps contiguous plain runs together (%s)',
		(method) => {
			const id = ++seq;
			const repTopic = 'batch-mix-rep-' + id;
			__register('batch/mix-' + id, live.stream(repTopic, async () => [], { replay: true }));
			const { platform, nativeBatchCalls, nativeWireBatchCalls, order } = makeNativePlatform();
			attachReplayBuffer(platform, order);
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);

			ctx[method]([
				{ topic: 'plain-a', event: 'set', data: 1 },
				{ topic: 'plain-b', event: 'set', data: 2 },
				{ topic: repTopic, event: 'created', data: 3 },
				{ topic: 'plain-c', event: 'set', data: 4 }
			], { compress: true });

			const nativeCalls = method === 'publishBatched'
				? nativeWireBatchCalls.map((c) => c.messages.map((m) => m.topic))
				: nativeBatchCalls.map((c) => c.map((m) => m.topic));
			expect(nativeCalls).toEqual([['plain-a', 'plain-b'], ['plain-c']]);
			expect(order.map((e) => `${e.kind}:${e.topic}`)).toEqual([
				`${method}:plain-a`,
				`${method}:plain-b`,
				`replay:${repTopic}`,
				`publish:${repTopic}`,
				`${method}:plain-c`
			]);
		}
	);

	it.each([
		{ method: 'batch', tenant: null },
		{ method: 'publishBatched', tenant: null },
		{ method: 'batch', tenant: 'acme' },
		{ method: 'publishBatched', tenant: 'acme' }
	])('applies stream transform before replay and wire delivery ($method, tenant=$tenant)', async ({ method, tenant }) => {
		const id = ++seq;
		const topic = 'batch-xform-' + id;
		const route = 'batch/xform-' + id;
		__register(route, live.stream(topic, async () => [], {
			replay: true,
			transform: (row) => ({ id: row.id }),
			piiRedact: { fields: { secret: 'omit' } }
		}));
		if (tenant) realtime({ tenant: (user) => user.org });
		const { platform } = makeNativePlatform();
		const replay = attachReplayBuffer(platform);

		const ws = mockWs({ id: 'sub', org: tenant });
		handleRpc(ws, toArrayBuffer({ rpc: route, id: 's1', args: [], stream: true }), platform);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 's1')?.data.ok).toBe(true));

		replay.calls.length = 0;
		platform.published.length = 0;

		const ctx = _buildCtx({ id: 'w', org: tenant }, null, platform, _getCtxHelpers(platform), null);
		ctx[method]([
			{ topic, event: 'updated', data: { id: 7, wideColumn: 'NEVER-WIRE', secret: 'HIDDEN' } },
			{ topic: 'other-' + id, event: 'set', data: { raw: true } }
		]);

		const expectedWire = tenant ? `@t/${tenant}/${topic}` : topic;
		expect(replay.calls).toEqual([{ topic: expectedWire, event: 'updated', data: { id: 7 }, seq: 1 }]);
		expect(platform.published.find((p) => p.topic === expectedWire)?.data).toEqual({ id: 7 });
		expect(platform.published.find((p) => p.topic.endsWith('other-' + id))?.data).toEqual({ raw: true });
		close(ws, { platform });
	});

	it.each(['batch', 'publishBatched'])(
		'transform throwing with onError drops only that member; without onError rethrows (%s)',
		async (method) => {
			const id = ++seq;
			const onError = vi.fn();
			const guardedTopic = 'batch-xf-err-' + id;
			const unguardedTopic = 'batch-xf-throw-' + id;
			__register('batch/xfe-' + id, live.stream(guardedTopic, async () => [], {
				transform: () => { throw new Error('bad row'); },
				onError
			}));
			__register('batch/xft-' + id, live.stream(unguardedTopic, async () => [], {
				transform: () => { throw new Error('fatal row'); }
			}));
			const { platform } = makeNativePlatform();
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: 'batch/xfe-' + id, id: 's1', args: [], stream: true }), platform);
			handleRpc(ws, toArrayBuffer({ rpc: 'batch/xft-' + id, id: 's2', args: [], stream: true }), platform);
			await vi.waitFor(() => expect(platform.sent.filter((f) => f.data?.ok)).toHaveLength(2));

			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			ctx[method]([
				{ topic: guardedTopic, event: 'set', data: { a: 1 } },
				{ topic: 'healthy-' + id, event: 'set', data: { ok: true } }
			]);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(platform.published.map((p) => p.topic)).toEqual(['healthy-' + id]);

			platform.published.length = 0;
			expect(() => ctx[method]([
				{ topic: 'before-throw-' + id, event: 'set', data: 1 },
				{ topic: unguardedTopic, event: 'set', data: { a: 1 } }
			])).toThrow('fatal row');
			// Preceding plain entry in plainRun was not half-flushed before the throw.
			expect(platform.published).toEqual([]);
			close(ws, { platform });
		}
	);

	it.each(['batch', 'publishBatched'])(
		'honors invalidateOn (excluding refreshed events) (%s)',
		async (method) => {
			const id = ++seq;
			let loads = 0;
			const route = 'batch/inval-' + id;
			__register(route, live.stream('batch-summary-' + id, async () => ({ count: ++loads }), {
				invalidateOn: `batch-src-${id}:*`
			}));
			const { platform } = makeNativePlatform();
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: route, id: 's1', args: [], stream: true }), platform);
			await vi.waitFor(() => expect(loads).toBe(1));

			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			// 'refreshed' event must not trigger invalidation.
			ctx[method]([{ topic: `batch-src-${id}:1`, event: 'refreshed', data: {} }]);
			await new Promise((r) => setTimeout(r, 20));
			expect(loads).toBe(1);

			// Normal event triggers invalidation reload + 'refreshed' broadcast.
			ctx[method]([{ topic: `batch-src-${id}:1`, event: 'updated', data: { v: 2 } }]);
			await vi.waitFor(() => expect(loads).toBe(2));
			await vi.waitFor(() => expect(platform.published.some((p) => p.topic === 'batch-summary-' + id && p.event === 'refreshed')).toBe(true));
			close(ws, { platform });
		}
	);

	it.each(['batch', 'publishBatched'])(
		'resets staleAfterMs timer on batched publishes (%s)',
		async (method) => {
			vi.useFakeTimers();
			try {
				const id = ++seq;
				let loads = 0;
				const topic = 'batch-stale-' + id;
				const route = 'batch/stale-' + id;
				__register(route, live.stream(topic, async () => ({ loads: ++loads }), { staleAfterMs: 100 }));
				const { platform } = makeNativePlatform();
				const ws = mockWs({ id: 'u1' });
				handleRpc(ws, toArrayBuffer({ rpc: route, id: 's1', args: [], stream: true }), platform);
				await vi.advanceTimersByTimeAsync(10);
				expect(loads).toBe(1);

				const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
				// Advance 60ms, publish via batch (resets timer), advance another 60ms -> still 1 load!
				await vi.advanceTimersByTimeAsync(60);
				ctx[method]([{ topic, event: 'updated', data: { ok: 1 } }]);
				await vi.advanceTimersByTimeAsync(60);
				expect(loads).toBe(1);

				// Advance remaining 50ms without traffic -> timer fires reload.
				await vi.advanceTimersByTimeAsync(50);
				expect(loads).toBe(2);
				close(ws, { platform });
			} finally {
				vi.useRealTimers();
			}
		}
	);

	it.each(['batch', 'publishBatched'])(
		'honors volatile stream declaration and per-entry options.volatile by setting seq: false (%s)',
		async (method) => {
			const id = ++seq;
			const volTopic = 'batch-vol-' + id;
			const route = 'batch/vol-' + id;
			__register(route, live.stream(volTopic, async () => ({}), { volatile: true }));
			const { platform } = makeNativePlatform();
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: route, id: 's1', args: [], stream: true }), platform);
			await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 's1')?.data.ok).toBe(true));

			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			ctx[method]([
				{ topic: volTopic, event: 'tick', data: 1, options: { relay: false } },
				{ topic: 'ad-hoc-vol-' + id, event: 'tick', data: 2, options: { volatile: true } }
			]);
			const first = platform.published.find((p) => p.topic === volTopic);
			const second = platform.published.find((p) => p.topic === 'ad-hoc-vol-' + id);
			expect(first.options).toEqual({ relay: false, seq: false });
			expect(second.options).toEqual({ volatile: true, seq: false });
			close(ws, { platform });
		}
	);

	it.each(['batch', 'publishBatched'])(
		'honors coalesceBy (local sendCoalesced + zero-subscriber relayCoalesced, key from raw data, transformed wire payload) (%s)',
		async (method) => {
			const id = ++seq;
			const topic = 'batch-coal-' + id;
			const route = 'batch/coal-' + id;
			__register(route, live.stream(topic, async () => ({}), {
				coalesceBy: (d) => d.rawKey,
				transform: (d) => ({ v: d.v })
			}));
			const { platform, order } = makeNativePlatform();
			const coalesced = [];
			const relayed = [];
			platform.sendCoalesced = (ws, entry) => { coalesced.push({ ws, entry }); order.push({ kind: 'coalesce', topic: entry.topic }); return true; };
			platform.relayCoalesced = (t, event, data, key) => { relayed.push({ topic: t, event, data, key }); return true; };

			// Zero local subscribers: declared coalesceBy still relays coalesced with raw key & transformed payload.
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			ctx[method]([
				{ topic: 'before-' + id, event: 'set', data: 1 },
				{ topic, event: 'tick', data: { rawKey: 'k1', v: 10 } },
				{ topic: 'after-' + id, event: 'set', data: 2 }
			]);
			expect(relayed).toEqual([{ topic, event: 'tick', data: { v: 10 }, key: 'k1' }]);
			expect(platform.published.map((p) => p.topic)).toEqual(['before-' + id, 'after-' + id]);

			// Local subscriber: fans out via sendCoalesced in exact order.
			relayed.length = 0;
			order.length = 0;
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: route, id: 's1', args: [], stream: true }), platform);
			await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 's1')?.data.ok).toBe(true));

			ctx[method]([
				{ topic: 'before2-' + id, event: 'set', data: 1 },
				{ topic, event: 'tick', data: { rawKey: 'k2', v: 20 } },
				{ topic: 'after2-' + id, event: 'set', data: 2 }
			]);
			expect(coalesced).toHaveLength(1);
			expect(coalesced[0].entry).toEqual({ key: `${topic}\0k2`, topic, event: 'tick', data: { v: 20 } });
			expect(relayed).toEqual([{ topic, event: 'tick', data: { v: 20 }, key: 'k2' }]);
			expect(order.map((e) => `${e.kind}:${e.topic}`)).toEqual([
				`${method}:before2-${id}`,
				`coalesce:${topic}`,
				`${method}:after2-${id}`
			]);
			close(ws, { platform });
		}
	);

	it.each(['batch', 'publishBatched'])(
		'validates jitterMs atomically, diverts jittered entries to direct publish, and notifies silentTopicWatch (%s)',
		(method) => {
			const id = ++seq;
			const { platform, order } = makeNativePlatform();
			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);

			expect(() => ctx[method]([
				{ topic: 'a-' + id, event: 'set', data: 1 },
				{ topic: 'b-' + id, event: 'set', data: 2, options: { jitterMs: 99999 } }
			])).toThrow(/jitterMs/);
			expect(platform.published).toEqual([]);

			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			vi.useFakeTimers();
			try {
				const watchTopic = 'silent-batch-' + id;
				_armSilentTopicWatch(watchTopic, 50);
				ctx[method]([
					{ topic: watchTopic, event: 'set', data: 1 },
					{ topic: 'jit-' + id, event: 'set', data: 2, options: { jitterMs: 25 } },
					{ topic: 'tail-' + id, event: 'set', data: 3 }
				]);
				vi.advanceTimersByTime(100);
				expect(warn).not.toHaveBeenCalled();
				expect(order.map((e) => `${e.kind}:${e.topic}`)).toEqual([
					`${method}:${watchTopic}`,
					`publish:jit-${id}`,
					`${method}:tail-${id}`
				]);
			} finally {
				vi.useRealTimers();
				warn.mockRestore();
			}
		}
	);
});

describe('ctx.batch(fn) atomic collector with ctx.publishBatched and ctx.batch(list)', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

	it('collects ctx.publish, ctx.batch(list), and ctx.publishBatched across awaits in order, and drops all on throw/reject', async () => {
		const { platform, nativeWireBatchCalls, order } = makeNativePlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);

		const list = [{ topic: 'mut-b', event: 'e', data: { v: 1 } }];
		const opts = { compress: true };
		function* gen() {
			yield { topic: 'gen-c', event: 'e', data: { v: 2 } };
		}

		// Commit path: held across await, immune to caller mutation, flushed in call order.
		const ret = await ctx.batch(async () => {
			ctx.publish('first-a', 'e', { v: 0 });
			ctx.publishBatched(list, opts);
			ctx.batch(gen());
			list.push({ topic: 'mutated-extra', event: 'e', data: 999 });
			list[0].data = { v: 999 };
			opts.compress = false;
			expect(platform.published).toEqual([]);
			await Promise.resolve();
			expect(platform.published).toEqual([]);
			return 'committed';
		});
		expect(ret).toBe('committed');
		await Promise.resolve();
		expect(order.map((e) => `${e.kind}:${e.topic}`)).toEqual([
			'publishBatched:first-a',
			'publishBatched:mut-b',
			'batch:gen-c'
		]);
		expect(platform.published.find((p) => p.topic === 'mut-b')?.data).toEqual({ v: 1 });
		expect(nativeWireBatchCalls.find((c) => c.messages[0]?.topic === 'mut-b')?.options).toEqual({ compress: true });

		// Sync throw drops all collected publish + batch(list) + publishBatched (including nested collectors).
		platform.published.length = 0;
		expect(() => ctx.batch(() => {
			ctx.publish('drop-a', 'e', 1);
			ctx.batch(() => {
				ctx.publishBatched([{ topic: 'drop-b', event: 'e', data: 2 }]);
				ctx.batch([{ topic: 'drop-c', event: 'e', data: 3 }]);
			});
			throw new Error('sync abort');
		})).toThrow('sync abort');
		await Promise.resolve();
		expect(platform.published).toEqual([]);

		// Async rejection drops all collected entries.
		await expect(ctx.batch(async () => {
			ctx.publishBatched([{ topic: 'drop-async', event: 'e', data: 1 }]);
			await Promise.resolve();
			throw new Error('async abort');
		})).rejects.toThrow('async abort');
		await Promise.resolve();
		expect(platform.published).toEqual([]);

		// Array-like inside collector throws LiveError(VALIDATION) immediately and retracts earlier publishes.
		expect(() => ctx.batch(() => {
			ctx.publish('retracted', 'e', 1);
			ctx.publishBatched({ length: 1, 0: { topic: '@t/b/x', event: 'e', data: 1 } });
		})).toThrow(LiveError);
		await Promise.resolve();
		expect(platform.published).toEqual([]);
	});

	it('picks up a replacement publisher between collectors and restores it on failure', () => {
		const ctx = createTestContext();
		const first = ctx.publish = vi.fn(() => true);
		ctx.batch(() => ctx.publish('first', 'e', 1));
		const second = ctx.publish = vi.fn(() => true);
		expect(() => ctx.batch(() => {
			ctx.publish('dropped', 'e', 2);
			throw new Error('rollback');
		})).toThrow('rollback');
		expect(ctx.publish).toBe(second);
		ctx.batch(() => ctx.publish('second', 'e', 3));
		expect(first.mock.calls.map(args => args[0])).toEqual(['first']);
		expect(second.mock.calls.map(args => args[0])).toEqual(['second']);
	});

	it('does not let a handler change a collector ctx.shared for another call', async () => {
		const platform = mockPlatform();
		const rpc = 'batch/shared-scope-' + ++seq;
		const frozenOutside = [];
		__register(rpc, live((ctx, n, tamper) => {
			frozenOutside.push(Object.isFrozen(ctx.shared));
			ctx.batch(() => {
				ctx.shared.publish('room', 'e', n);
				// Whether or not the object is frozen, the change must not reach another call.
				if (tamper) try { ctx.shared.publish = () => { throw new Error('tampered'); }; } catch {}
			});
			ctx.batch(() => { if (!tamper) ctx.shared.publish('room', 'e', n + 10); });
			return n;
		}));
		const alice = mockWs({ id: 'alice' });
		const bob = mockWs({ id: 'bob' });
		const send = (ws, n, tamper) => handleRpc(ws, toArrayBuffer({ rpc, id: String(n), args: [n, tamper] }), platform);
		send(alice, 1, true);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
		send(alice, 2, false);
		send(bob, 3, false);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(3));
		expect(platform.sent.map(f => f.data)).toMatchObject([
			{ ok: true, data: 1 }, { ok: true, data: 2 }, { ok: true, data: 3 }
		]);
		expect(platform.published.map(p => [p.topic, p.data]).sort((a, b) => a[1] - b[1])).toEqual([
			['@s/room', 1], ['@s/room', 2], ['@s/room', 3], ['@s/room', 12], ['@s/room', 13]
		]);
		expect(frozenOutside).toEqual([true, true, true]);
	});

	it('keeps a synchronous RPC on the calling branch while another collector is open', async () => {
		const platform = mockPlatform();
		const ws = mockWs({ id: 'alice' });
		const outer = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		const rpc = 'batch/echo-' + ++seq;
		__register(rpc, live((ctx, n) => {
			outer.publish('caller', 'e', n);
			ctx.batch(() => ctx.shared.publish('echo', 'e', n));
			return n;
		}));
		const send = n => handleRpc(ws, toArrayBuffer({ rpc, id: String(n), args: [n] }), platform);
		// Warm the socket connection record so subsequent calls hit the synchronous fast path.
		send(0);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
		platform.sent.length = 0;
		platform.published.length = 0;
		const pending = outer.batch(async () => {
			send(1);
			await vi.waitFor(() => expect(platform.sent).toHaveLength(2));
			throw new Error('rollback');
		});
		send(2);
		expect(platform.published).toEqual([]);
		await expect(pending).rejects.toThrow('rollback');
		expect(platform.sent.map(f => f.data)).toMatchObject([
			{ ok: true, data: 1 }, { ok: true, data: 2 }
		]);
		expect(platform.published.map(p => [p.topic, p.data])).toEqual([
			['@s/echo', 1], ['caller', 2], ['@s/echo', 2]
		]);
	});

	it('handles Promise, thenable, throwing getter, and LiveError on the synchronous RPC fast path', async () => {
		const platform = mockPlatform();
		const ws = mockWs({ id: 'alice' });
		const base = 'batch/sync-fast-' + ++seq;
		const order = [];
		class DoubleThenPromise extends Promise {
			then(onFulfilled, onRejected) {
				if (onFulfilled) {
					onFulfilled('first');
					onFulfilled('second');
				}
				return Promise.resolve('first');
			}
		}
		__register(base + '/sync', live((_ctx, x) => x + 1));
		__register(base + '/async', live(async (_ctx, x) => x + 2));
		__register(base + '/thenable', live((_ctx, x) => {
			queueMicrotask(() => order.push('microtask'));
			return { then: (resolve) => { order.push('then'); resolve(x + 3); } };
		}));
		__register(base + '/double-then', live(() => new DoubleThenPromise((r) => r('first'))));
		__register(base + '/bad-then', live(() => ({ get then() { throw new LiveError('FORBIDDEN', 'bad then'); } })));
		__register(base + '/boom', live(() => { throw new Error('plain failure'); }));
		const call = (name, id, args = []) => handleRpc(ws, toArrayBuffer({ rpc: base + '/' + name, id, args }), platform);
		call('sync', 'w', [0]);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
		platform.sent.length = 0;

		call('sync', '1', [10]);
		call('async', '2', [10]);
		call('thenable', '3', [10]);
		call('double-then', '6');
		call('bad-then', '4');
		call('boom', '5');
		await vi.waitFor(() => expect(platform.sent).toHaveLength(6));
		const byId = Object.fromEntries(platform.sent.map(f => [f.data.id, f.data]));
		expect(platform.sent.filter(f => f.data.id === '6')).toHaveLength(1);
		expect(order).toEqual(['microtask', 'then']);
		expect(byId['1']).toMatchObject({ ok: true, data: 11 });
		expect(byId['2']).toMatchObject({ ok: true, data: 12 });
		expect(byId['3']).toMatchObject({ ok: true, data: 13 });
		expect(byId['6']).toMatchObject({ ok: true, data: 'first' });
		expect(byId['4']).toMatchObject({ ok: false, code: 'FORBIDDEN', error: 'bad then' });
		expect(byId['5']).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
	});

	it('settles native Promises, thenables and Proxies on the warm fast path like an await', async () => {
		const platform = mockPlatform();
		// The reply envelope is the live result object; snapshot it as it is sent.
		const replies = [];
		const send = platform.send.bind(platform);
		platform.send = (target, topic, event, data) => {
			replies.push(JSON.parse(JSON.stringify(data)));
			return send(target, topic, event, data);
		};
		const ws = mockWs({ id: 'alice' });
		const base = 'batch/warm-boundary-' + ++seq;
		let thenReads = 0;

		__register(base + '/warm', live(() => 'warm'));
		__register(base + '/native-throw-then', live(() => {
			const p = Promise.resolve('native');
			Object.defineProperty(p, 'then', {
				configurable: true,
				get() { throw new Error('throwing own then getter'); }
			});
			return p;
		}));
		__register(base + '/native-override-then', live(() => {
			const p = Promise.resolve('native');
			Object.defineProperty(p, 'then', {
				configurable: true,
				value: (resolve) => { resolve('overridden'); }
			});
			return p;
		}));
		__register(base + '/single-read-thenable', live(() => ({
			get then() {
				thenReads++;
				return (resolve) => resolve('once');
			}
		})));
		__register(base + '/proxy-throw-proto', live(() => new Proxy({ ok: true }, {
			getPrototypeOf() { throw new Error('unexpected getPrototypeOf'); }
		})));
		__register(base + '/proxy-proto-then', live(() => Object.create(new Proxy({}, {
			has() { throw new Error('unexpected has'); },
			get(_t, k) { if (k === 'then') return (resolve) => resolve('from-proto'); }
		}))));
		// `await` settles a native Promise without Promise.prototype in its chain
		// only if it carries its own `then` or names Promise as its constructor.
		__register(base + '/moved-promise', live(() => Object.setPrototypeOf(Promise.resolve('moved'), Object.prototype)));
		__register(base + '/moved-promise-then', live(() => {
			const p = Object.setPrototypeOf(Promise.resolve('moved'), null);
			p.then = (resolve) => resolve('own-then');
			return p;
		}));
		__register(base + '/moved-rejection', live(() => {
			const p = Object.setPrototypeOf(Promise.reject(new LiveError('NOT_FOUND', 'moved')), Object.prototype);
			p.constructor = Promise;
			return p;
		}));

		const call = (name, id) => handleRpc(ws, toArrayBuffer({ rpc: base + '/' + name, id, args: [] }), platform);
		// The first call on a socket takes the general dispatcher; later ones the fast path.
		call('warm', 'w');
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		replies.length = 0;

		call('native-throw-then', 'nt');
		call('native-override-then', 'no');
		call('single-read-thenable', 'sr');
		call('proxy-throw-proto', 'ptp');
		call('proxy-proto-then', 'ppt');
		call('moved-promise', 'mp');
		call('moved-promise-then', 'mpt');
		call('moved-rejection', 'mr');
		await vi.waitFor(() => expect(replies).toHaveLength(8));
		const byId = Object.fromEntries(replies.map(r => [r.id, r]));
		expect(byId['nt']).toMatchObject({ ok: true, data: 'native' });
		expect(byId['no']).toMatchObject({ ok: true, data: 'native' });
		expect(byId['sr']).toMatchObject({ ok: true, data: 'once' });
		expect(byId['ptp']).toMatchObject({ ok: true, data: { ok: true } });
		expect(byId['ppt']).toMatchObject({ ok: true, data: 'from-proto' });
		expect(byId['mp']).toEqual({ id: 'mp', ok: true, data: {} });
		expect(byId['mpt']).toMatchObject({ ok: true, data: 'own-then' });
		expect(byId['mr']).toMatchObject({ ok: false, code: 'NOT_FOUND' });
		expect(thenReads).toBe(1);
	});

	it('keeps unrelated publishes and background reloads independent of a suspended collector', async () => {
		const { platform } = makeNativePlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		const outer = ctx.batch(async () => {
			ctx.publish('outer', 'e', 0);
			const rerun = _rerunCtx(ctx, 'invalidateOn');
			await rerun.batch(async () => {
				await Promise.resolve();
				ctx.publish('also-outer', 'e', 1);
				rerun.publish('reload', 'e', 2);
			});
			await gate;
			throw new Error('rollback');
		});
		ctx.publish('separate', 'e', 3);
		ctx.batch([{ topic: 'separate-list', event: 'e', data: 4 }]);
		ctx.publishBatched([{ topic: 'separate-wire', event: 'e', data: 5 }]);
		await new Promise(resolve => setImmediate(resolve));
		release();
		await expect(outer).rejects.toThrow('rollback');
		expect(platform.published.map(p => p.topic)).toEqual(['separate', 'separate-list', 'separate-wire', 'reload']);
	});

	it('supports concurrent overlapping async ctx.batch(fn) collectors settling out of order without losing batches', async () => {
		const { platform } = makeNativePlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		let finishFirst;
		let finishSecond;
		const p1 = ctx.batch(async () => {
			ctx.publish('conc-1', 'e', 1);
			await new Promise((r) => { finishFirst = r; });
			return 'first';
		});
		const p2 = ctx.batch(async () => {
			ctx.publishBatched([{ topic: 'conc-2', event: 'e', data: 2 }]);
			await new Promise((r) => { finishSecond = r; });
			return 'second';
		});
		// Resolve first collector BEFORE second collector settles.
		finishFirst();
		expect(await p1).toBe('first');
		await Promise.resolve();
		finishSecond();
		expect(await p2).toBe('second');
		await Promise.resolve();
		expect(platform.published.map((p) => p.topic)).toEqual(['conc-1', 'conc-2']);
		// After both settle, ctx.publish is restored to the base helper.
		platform.published.length = 0;
		ctx.publish('after-both', 'e', 3);
		await Promise.resolve();
		expect(platform.published.map((p) => p.topic)).toEqual(['after-both']);
	});

	it('isolates sibling async ctx.batch(fn) collectors across await boundaries and rollback when p2 resolves before p1 rejects', async () => {
		const { platform } = makeNativePlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		let release1;
		let release2;
		const p1 = ctx.batch(async () => {
			ctx.publish('p1-before', 'e', 1);
			await new Promise((r) => { release1 = r; });
			ctx.publish('p1-after', 'e', 2);
			throw new Error('p1-fail');
		});
		const p2 = ctx.batch(async () => {
			ctx.publish('p2-before', 'e', 1);
			await new Promise((r) => { release2 = r; });
			ctx.publish('p2-after', 'e', 2);
			return 'p2-ok';
		});
		// p2 resolves BEFORE p1 rejects; p2's publishes must commit immediately and NOT be swallowed or dropped by p1.
		release2();
		expect(await p2).toBe('p2-ok');
		await Promise.resolve();
		expect(platform.published.map((p) => p.topic)).toEqual(['p2-before', 'p2-after']);

		release1();
		await expect(p1).rejects.toThrow('p1-fail');
		await Promise.resolve();
		expect(platform.published.map((p) => p.topic)).toEqual(['p2-before', 'p2-after']);

		// True async lexical nesting still folds inner commits into the outer transaction.
		platform.published.length = 0;
		await expect(ctx.batch(async () => {
			ctx.publish('outer-pre', 'e', 1);
			await Promise.resolve();
			await ctx.batch(async () => {
				ctx.publish('inner-pre', 'e', 2);
				await Promise.resolve();
				ctx.publish('inner-post', 'e', 3);
			});
			ctx.publish('outer-post', 'e', 4);
			throw new Error('outer-abort');
		})).rejects.toThrow('outer-abort');
		await Promise.resolve();
		expect(platform.published).toEqual([]);

		// Same sibling isolation holds on createTestContext().batch(fn).
		const testPublished = [];
		const tctx = createTestContext();
		tctx.publish = (topic, event, data) => { testPublished.push({ topic, event, data }); return true; };
		let tRelease1;
		let tRelease2;
		const tp1 = tctx.batch(async () => {
			tctx.publish('tp1-before', 'e', 1);
			await new Promise((r) => { tRelease1 = r; });
			tctx.publish('tp1-after', 'e', 2);
			throw new Error('tp1-fail');
		});
		const tp2 = tctx.batch(async () => {
			tctx.publish('tp2-before', 'e', 1);
			await new Promise((r) => { tRelease2 = r; });
			tctx.publish('tp2-after', 'e', 2);
		});
		tRelease2();
		await tp2;
		expect(testPublished.map((p) => p.topic)).toEqual(['tp2-before', 'tp2-after']);
		tRelease1();
		await expect(tp1).rejects.toThrow('tp1-fail');
		expect(testPublished.map((p) => p.topic)).toEqual(['tp2-before', 'tp2-after']);
	});

	it('requires an argument on both real and test contexts, even within a collector', () => {
		const { platform } = makeNativePlatform();
		for (const ctx of [createTestContext(), _buildCtx(null, null, platform, _getCtxHelpers(platform), null)]) {
			for (const call of [() => ctx.batch(), () => ctx.batch(undefined), () => ctx.publishBatched()]) {
				expect(call).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
				expect(() => ctx.batch(call)).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
			}
		}
	});

	it('createTestContext().batch(fn) mirrors collecting ctx.publishBatched and handles concurrent async collectors', async () => {
		const calls = [];
		const ctx = createTestContext({
			platform: { publishBatched: (msgs, opts) => calls.push({ msgs, opts }) }
		});
		await expect(ctx.batch(async () => {
			ctx.publishBatched([{ topic: 't', event: 'e', data: 1 }], { compress: true });
			throw new Error('abort');
		})).rejects.toThrow('abort');
		expect(calls).toEqual([]);

		await ctx.batch(async () => {
			ctx.publishBatched([{ topic: 't', event: 'e', data: 2 }], { compress: true });
		});
		expect(calls).toEqual([{ msgs: [{ topic: 't', event: 'e', data: 2 }], opts: { compress: true } }]);

		// Parity: strings and array-likes are refused directly and eagerly inside ctx.batch(fn) with LiveError(VALIDATION).
		for (const bad of ['abc', undefined, null, { length: 1, 0: { topic: 't', event: 'e', data: 1 } }]) {
			expect(() => ctx.batch(bad)).toThrow(LiveError);
			expect(() => ctx.publishBatched(bad)).toThrow(LiveError);
		}
		calls.length = 0;
		expect(() => ctx.batch(() => {
			ctx.publishBatched([{ topic: 'retracted', event: 'e', data: 1 }]);
			ctx.publishBatched({ length: 1, 0: { topic: 't', event: 'e', data: 2 } });
		})).toThrow(LiveError);
		expect(calls).toEqual([]);

		// Concurrent overlapping async collectors on createTestContext settle out-of-order without losing batches.
		let doneA;
		let doneB;
		const a = ctx.batch(async () => {
			ctx.publishBatched([{ topic: 'test-a', event: 'e', data: 1 }]);
			await new Promise((r) => { doneA = r; });
		});
		const b = ctx.batch(async () => {
			ctx.publishBatched([{ topic: 'test-b', event: 'e', data: 2 }]);
			await new Promise((r) => { doneB = r; });
		});
		doneA();
		await a;
		doneB();
		await b;
		expect(calls.map((c) => c.msgs[0].topic)).toEqual(['test-a', 'test-b']);
	});

	it('tenant-scoped ctx.batch(fn) collects and scopes ctx.publishBatched and ctx.batch(list) atomically', async () => {
		_setTenantResolver((u) => u.org);
		const { platform } = makeNativePlatform();
		const ctx = _buildCtx({ id: 'u1', org: 'blue' }, null, platform, _getCtxHelpers(platform), null);

		await expect(ctx.batch(async () => {
			ctx.publish('a', 'e', 1);
			ctx.publishBatched([{ topic: 'b', event: 'e', data: 2 }], { compress: true });
			ctx.batch([{ topic: 'c', event: 'e', data: 3 }]);
			await Promise.resolve();
			throw new Error('rollback');
		})).rejects.toThrow('rollback');
		await Promise.resolve();
		expect(platform.published).toEqual([]);

		await ctx.batch(async () => {
			ctx.publish('a', 'e', 1);
			ctx.publishBatched([{ topic: 'b', event: 'e', data: 2 }], { compress: true });
			ctx.batch([{ topic: 'c', event: 'e', data: 3 }]);
			await Promise.resolve();
		});
		await Promise.resolve();
		expect(platform.published.map((p) => p.topic)).toEqual(['@t/blue/a', '@t/blue/b', '@t/blue/c']);
	});
});

describe('reply order on the first and later calls of a socket', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

	// The adapter's platform has publishBatched, so a single worker groups bare
	// publishes until the next microtask. The first call on a socket takes the
	// general dispatcher, later calls the synchronous fast path; both must order
	// the reply and the handler's queued work the same way.
	function batchingPlatform() {
		const platform = mockPlatform();
		const wire = [];
		const publish = platform.publish.bind(platform);
		platform.publish = (topic, event, data, options) => {
			wire.push('publish:' + event);
			return publish(topic, event, data, options);
		};
		platform.publishBatched = (entries) => {
			for (const m of entries) platform.publish(m.topic, m.event, m.data, m.options);
			return true;
		};
		const send = platform.send.bind(platform);
		platform.send = (target, topic, event, data) => {
			wire.push('send:' + JSON.stringify(data.ok ? data.data : data.code));
			return send(target, topic, event, data);
		};
		return { platform, wire };
	}

	function queued(depth, ctx, box) {
		let p = Promise.resolve();
		for (let i = 1; i < depth; i++) p = p.then(() => {});
		p.then(() => { box.count++; ctx.publish('t', 'queued', box.count); });
	}

	const shapes = {
		value: (ctx, depth) => { const box = { count: 0 }; queued(depth, ctx, box); return box; },
		throw: (ctx, depth) => { queued(depth, ctx, { count: 0 }); throw new LiveError('CONFLICT', 'c'); },
		promise: (ctx, depth) => { const box = { count: 0 }; queued(depth, ctx, box); return Promise.resolve(box); },
		rejected: (ctx, depth) => { queued(depth, ctx, { count: 0 }); return Promise.reject(new LiveError('NOT_FOUND', 'n')); },
		thenable: (ctx, depth) => { const box = { count: 0 }; queued(depth, ctx, box); return { then(r) { r(box); } }; }
	};

	for (const [shape, handler] of Object.entries(shapes)) {
		for (const depth of [1, 2, 3, 4, 5, 6]) {
			it(shape + ' with work queued ' + depth + ' turns deep', async () => {
				const path = 'batch/warm-order-' + ++seq + '/call';
				__register(path, live((ctx) => handler(ctx, depth)));
				const { platform, wire } = batchingPlatform();
				const ws = mockWs({ id: 'u' + seq });
				const runs = [];
				for (let i = 0; i < 3; i++) {
					wire.length = 0;
					handleRpc(ws, toArrayBuffer({ rpc: path, id: 'c' + i, args: [] }), platform);
					await new Promise(r => setTimeout(r, 5));
					runs.push(wire.slice());
				}
				expect(runs[0]).toHaveLength(2);
				expect(runs[1]).toEqual(runs[0]);
				expect(runs[2]).toEqual(runs[0]);
			});
		}
	}

	it('publishes work queued one turn deep before the reply that carries its count', async () => {
		const path = 'batch/warm-order-' + ++seq + '/call';
		__register(path, live((ctx) => shapes.value(ctx, 1)));
		const { platform, wire } = batchingPlatform();
		const ws = mockWs({ id: 'u' + seq });
		for (let i = 0; i < 3; i++) {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 'c' + i, args: [] }), platform);
			await new Promise(r => setTimeout(r, 5));
		}
		expect(wire).toEqual([
			'publish:queued', 'send:{"count":1}',
			'publish:queued', 'send:{"count":1}',
			'publish:queued', 'send:{"count":1}'
		]);
	});

	// An error hook sends every call of a frame through the general dispatcher.
	it.each([1, 2, 3, 4, 5, 6])('orders the calls of a frame the same with and without an error hook, work queued %i turns deep', async (depth) => {
		const base = 'batch/frame-' + ++seq + '/';
		const open = 'batch/open-' + seq + '/';
		const names = [];
		for (const [name, handler] of Object.entries(shapes)) {
			for (const at of [base, open]) { __register(at + name, live((ctx) => handler(ctx, depth))); names.push(at + name); }
		}
		__registerGuard(base.slice(0, -1), guard(async (ctx) => {
			await null;
			ctx.publish('t', 'guard', 1);
			if (ctx.user.denied) throw new LiveError('FORBIDDEN', 'no');
		}));
		for (const denied of [false, true]) {
			const { platform, wire } = batchingPlatform();
			const send = platform.send;
			platform.send = (target, topic, id, data) => {
				wire.push(JSON.stringify((data.batch ?? [data]).map(({ id, ok, data, code }) => [id, ok, data, code])));
				return send(target, topic, id, data);
			};
			const ws = mockWs({ id: 'u' + seq, denied });
			const run = async (options) => {
				wire.length = 0;
				handleRpc(ws, toArrayBuffer({ batch: names.map((rpc, i) => ({ rpc, id: 'c' + i, args: [] })) }), platform, options);
				handleRpc(ws, toArrayBuffer({ rpc: base + 'value', id: 'after', args: [] }), platform, options);
				await new Promise(r => setTimeout(r, 5));
				return wire.slice();
			};
			await run();
			const general = await run({ onError() {} });
			expect(general.filter((entry) => entry.startsWith('[')).join()).toContain('after');
			expect(await run()).toEqual(general);
		}
	});

	it('looks at the platform of a connection once for the calls of a frame', async () => {
		const path = 'batch/look-' + ++seq + '/call';
		__register(path, live(() => 1));
		const platform = mockPlatform();
		const conn = Object.create(platform);
		conn.requestId = 'conn';
		const frame = () => handleRpc(mockWs({ id: 'u' }), toArrayBuffer({ batch: Array.from({ length: 10 }, (_, i) => ({ rpc: path, id: 'c' + i, args: [] })) }), conn);
		const look = vi.spyOn(Reflect, 'ownKeys');
		try {
			frame();
			// The first call of a socket opens its admission record on the general path.
			expect(look.mock.calls.filter(([object]) => object === conn)).toHaveLength(2);
		} finally {
			look.mockRestore();
		}
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
	});

	it('publishes for the tenant of each call of a frame', async () => {
		const path = 'batch/tenants-' + ++seq + '/call';
		__register(path, live((ctx) => { ctx.publish('t', 'e', 1); ctx.shared.publish('s', 'e', 1); return ctx.tenantId; }));
		const { platform } = batchingPlatform();
		const ws = mockWs({ id: 'u' });
		const tenants = ['warm', 'blue', 'blue', 'red', null, 'blue'];
		_setTenantResolver(() => tenants.shift());
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 'warm', args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
		platform.published.length = 0;
		handleRpc(ws, toArrayBuffer({ batch: [1, 2, 3, 4, 5].map((i) => ({ rpc: path, id: 'c' + i, args: [] })) }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(2));
		expect(platform.published.map(({ topic }) => topic).filter((topic) => !topic.startsWith('@s/')))
			.toEqual(['@t/blue/t', '@t/blue/t', '@t/red/t', 't', '@t/blue/t']);
	});

	it('orders replies, publishes and error hooks of a burst the same on the first and later calls', async () => {
		const base = 'batch/burst-' + ++seq + '/';
		const { platform, wire } = batchingPlatform();
		const send = platform.send;
		platform.send = (target, topic, id, data) => { wire.push('reply ' + id); return send(target, topic, id, data); };
		const onError = path => wire.push('onError ' + path.slice(base.length));
		live.rateLimits({ overrides: { [base + 'limited']: { points: 1, window: 60_000 } } });
		_setTenantResolver(user => { if (user.unresolved) throw new Error('no tenant'); return null; });
		const handlers = {
			value: ctx => { ctx.publish('t', 'value', 1); return { ok: true }; },
			limited: () => 'limited',
			unresolved: () => 'never runs',
			single: ctx => { ctx.publish('t', 'single', 1); return 1; },
			throws: () => { throw new Error('boom'); },
			rejects: () => Promise.reject(new Error('boom')),
			refused: () => { throw new LiveError('CONFLICT', 'c'); },
			later: ctx => { queued(3, ctx, { count: 0 }); return 'later'; }
		};
		for (const [name, handler] of Object.entries(handlers)) {
			__register(base + name, live(handler, name === 'single' ? { perRouteConcurrent: 1 } : undefined));
		}
		const order = ['value', 'limited', 'single', 'single', 'unresolved', 'value', 'throws', 'later', 'rejects', 'refused', 'value', 'limited'];
		const user = (name, i) => ({ id: 'burst-' + seq + '-' + i, unresolved: name === 'unresolved' });
		const call = (ws, name, id) => handleRpc(ws, toArrayBuffer({ rpc: base + name, id, args: [] }), platform, { onError });
		try {
			// Spend the rate limit of each limited caller on a socket of its own.
			order.forEach((name, i) => { if (name === 'limited') call(mockWs(user(name, i)), name, 'spent'); });
			await new Promise(r => setTimeout(r, 5));
			const sockets = order.map((name, i) => mockWs(user(name, i)));
			const runs = [];
			for (let run = 0; run < 3; run++) {
				wire.length = 0;
				order.forEach((name, i) => call(sockets[i], name, i + ' ' + name));
				await new Promise(r => setTimeout(r, 5));
				runs.push(wire.slice());
			}
			expect(runs[0].filter(entry => entry.startsWith('reply '))).toHaveLength(order.length);
			expect(runs[0].filter(entry => entry.startsWith('onError '))).toHaveLength(3);
			expect(runs[1]).toEqual(runs[0]);
			expect(runs[2]).toEqual(runs[0]);
		} finally {
			_resetRateLimits();
		}
	});
});

describe('TOCTOU immunity, options:null, atomic entry validation, and edge cases', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

	it.each([
		{ method: 'batch', withFeature: false },
		{ method: 'publishBatched', withFeature: false },
		{ method: 'batch', withFeature: true },
		{ method: 'publishBatched', withFeature: true }
	])('defeats getter TOCTOU on topic, options, jitterMs, array-mutating getters, and Proxy arrays ($method, features=$withFeature)', ({ method, withFeature }) => {
		const id = ++seq;
		if (withFeature) __register('batch/toctou-' + id, live.stream('unrelated-rep-' + id, async () => [], { replay: true }));
		_setTenantResolver((u) => u?.org ?? null);
		const { platform } = makeNativePlatform();
		const unscoped = _buildCtx({ id: 'guest', org: null }, null, platform, _getCtxHelpers(platform), null);

		// 1. Getter on m.topic returning safe on read 1 and @t/victim on read 2: only read once, published as 'safe'.
		let topicReads = 0;
		const trickEntry = {
			get topic() { return ++topicReads === 1 ? 'safe-' + id : '@t/victim/secret'; },
			event: 'e',
			data: 1
		};
		unscoped[method]([trickEntry]);
		expect(topicReads).toBe(1);
		expect(platform.published.map((p) => p.topic)).toEqual(['safe-' + id]);

		// 2. Getter on m.options returning undefined on read 1 and out-of-range jitterMs on read 2.
		platform.published.length = 0;
		let optReads = 0;
		unscoped[method]([{
			topic: 'safe-opt-' + id,
			event: 'e',
			data: 1,
			get options() { return ++optReads === 1 ? undefined : { jitterMs: 999999 }; }
		}]);
		expect(optReads).toBe(1);
		expect(platform.published[0].options).toBeUndefined();

		// 3. Getter on o.jitterMs returning 0 on read 1 and 999999 on read 2.
		platform.published.length = 0;
		let jitterReads = 0;
		unscoped[method]([{
			topic: 'safe-jit-' + id,
			event: 'e',
			data: 1,
			options: { get jitterMs() { return ++jitterReads === 1 ? 0 : 999999; } }
		}]);
		expect(jitterReads).toBe(1);
		expect(platform.published[0].options).toEqual({ jitterMs: 0 });

		// 4. Plain array mutated via push() inside a getter during snapshot: pushed foreign element never published.
		platform.published.length = 0;
		const mutArr = [];
		mutArr.push({
			get topic() {
				mutArr.push({ topic: '@t/victim/pushed', event: 'pwn', data: 2 });
				return 'safe-push-' + id;
			},
			event: 'e',
			data: 1
		});
		unscoped[method](mutArr);
		expect(platform.published.map((p) => p.topic)).toEqual(['safe-push-' + id]);

		// 5. Proxy wrapping an Array that swaps slot 0 to a foreign tenant on read 2.
		platform.published.length = 0;
		let proxyReads = 0;
		const proxied = new Proxy([{ topic: 'safe-proxy-' + id, event: 'e', data: 1 }], {
			get(target, prop, receiver) {
				if (prop === '0') {
					return ++proxyReads === 1 ? target[0] : { topic: '@t/victim/proxy', event: 'pwn', data: 2 };
				}
				return Reflect.get(target, prop, receiver);
			}
		});
		unscoped[method](proxied);
		expect(proxyReads).toBe(1);
		expect(platform.published.map((p) => p.topic)).toEqual(['safe-proxy-' + id]);
	});

	it.each(['batch', 'publishBatched'])('accepts options: null on null-tenant and tenant-scoped fast paths (%s)', (method) => {
		_setTenantResolver((u) => u?.org ?? null);
		const { platform } = makeNativePlatform();
		const unscoped = _buildCtx({ id: 'g', org: null }, null, platform, _getCtxHelpers(platform), null);
		const scoped = _buildCtx({ id: 'u', org: 'acme' }, null, platform, _getCtxHelpers(platform), null);

		unscoped[method]([{ topic: 'feed', event: 'e', data: 1, options: null }]);
		scoped[method]([{ topic: 'feed', event: 'e', data: 2, options: null }]);
		expect(platform.published.map((p) => ({ topic: p.topic, options: p.options }))).toEqual([
			{ topic: 'feed', options: null },
			{ topic: '@t/acme/feed', options: null }
		]);
	});

	it.each(['batch', 'publishBatched'])('atomically rejects non-object entries and non-string topics without flushing pendingBatch (%s)', async (method) => {
		const { platform } = makeNativePlatform({ nativeBatch: false, nativeWireBatch: true });
		const helpers = _getCtxHelpers(platform);
		const ctx = _buildCtx(null, null, platform, helpers, null);

		// Queue a microtask-batched publish first; rejected batches must NOT flush it synchronously.
		ctx.publish('prior-queued', 'e', 0);
		expect(platform.published).toEqual([]);

		for (const bad of [[{ topic: 'good', event: 'e', data: 1 }, null], [42], [{ topic: 123, event: 'e', data: 1 }], [{ topic: { toString: () => '@t/b/secret' }, event: 'e', data: 1 }]]) {
			try {
				ctx[method](bad);
				expect.unreachable('should have thrown LiveError(VALIDATION)');
			} catch (err) {
				expect(err).toBeInstanceOf(LiveError);
				expect(err.code).toBe('VALIDATION');
			}
		}
		// Direct helpers also refuse array-likes with LiveError(VALIDATION).
		expect(() => helpers[method]({ length: 1, 0: { topic: '@t/b/x', event: 'e', data: 1 } })).toThrow(LiveError);
		// Nothing flushed synchronously yet.
		expect(platform.published).toEqual([]);
		await Promise.resolve();
		// Only the earlier legitimate ctx.publish flushed on the microtask.
		expect(platform.published.map((p) => p.topic)).toEqual(['prior-queued']);
	});

	it('preserves exact order in mixed [plain, replay|coalesce, plain] ctx.batch(list) on a publishBatched-only platform', async () => {
		const id = ++seq;
		const repTopic = 'pb-only-rep-' + id;
		const coalTopic = 'pb-only-coal-' + id;
		__register('batch/pbo-rep-' + id, live.stream(repTopic, async () => [], { replay: true }));
		__register('batch/pbo-coal-' + id, live.stream(coalTopic, async () => ({}), {
			coalesceBy: (d) => d.k
		}));
		const { platform, order } = makeNativePlatform({ nativeBatch: false, nativeWireBatch: true });
		attachReplayBuffer(platform, order);
		platform.relayCoalesced = (t) => { order.push({ kind: 'relayCoalesced', topic: t }); return true; };

		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.batch([
			{ topic: 'plain-1', event: 'e', data: 1 },
			{ topic: repTopic, event: 'created', data: 2 },
			{ topic: 'plain-2', event: 'e', data: 3 },
			{ topic: coalTopic, event: 'tick', data: { k: 'a' } },
			{ topic: 'plain-3', event: 'e', data: 4 }
		]);
		await Promise.resolve();
		expect(order.map((e) => `${e.kind}:${e.topic}`)).toEqual([
			'publishBatched:plain-1',
			`replay:${repTopic}`,
			`publish:${repTopic}`,
			'publishBatched:plain-2',
			`relayCoalesced:${coalTopic}`,
			'publishBatched:plain-3'
		]);
	});

	it.each(['batch', 'publishBatched'])('routes dynamic-factory replay topics and falls back when relayCoalesced returns false (%s)', (method) => {
		const id = ++seq;
		const prefix = `dyn-batch-rep-${id}:`;
		const coalTopic = `coal-fb-${id}`;
		__register('batch/dyn-rep-' + id, live.stream((ctx, roomId) => prefix + roomId, async () => [], { replay: true }));
		__register('batch/coal-fb-' + id, live.stream(coalTopic, async () => ({}), {
			coalesceBy: (d) => d.id,
			transform: (d) => ({ id: d.id }),
			piiRedact: { fields: { ssn: 'omit' } }
		}));
		_setTenantResolver((u) => u?.org ?? null);
		const { platform } = makeNativePlatform();
		const replay = attachReplayBuffer(platform);
		platform.relayCoalesced = () => false;

		const unscoped = _buildCtx({ id: 'g', org: null }, null, platform, _getCtxHelpers(platform), null);
		const scoped = _buildCtx({ id: 'u', org: 'acme' }, null, platform, _getCtxHelpers(platform), null);

		unscoped[method]([
			{ topic: prefix + 'r1', event: 'created', data: { id: 1 } },
			{ topic: coalTopic, event: 'set', data: { id: 9, wide: 'NO', ssn: 'SECRET' } }
		]);
		scoped[method]([
			{ topic: prefix + 'r2', event: 'created', data: { id: 2 } }
		]);
		expect(replay.calls.map((c) => c.topic)).toEqual([prefix + 'r1', '@t/acme/' + prefix + 'r2']);
		expect(platform.published.find((p) => p.topic === coalTopic)?.data).toEqual({ id: 9 });
	});

	it.each(['batch', 'publishBatched'])('does not reset staleAfterMs or trigger invalidateOn when a batch member is dropped by transform, coalesceBy, or piiRedact (%s)', async (method) => {
		vi.useFakeTimers();
		try {
			const id = ++seq;
			let staleLoads = 0;
			let invalLoads = 0;
			const srcTopic = 'batch-drop-src-' + id;
			const sumTopic = 'batch-drop-sum-' + id;
			__register('batch/drop-src-' + id, live.stream(srcTopic, async () => ({ n: ++staleLoads }), {
				staleAfterMs: 100,
				transform: (d) => { if (d.badTransform) throw new Error('bad transform'); return d; },
				coalesceBy: (d) => { if (d.badCoalesce) throw new Error('bad coalesce'); return d.k; },
				piiRedact: (d) => { if (d.secret) throw new Error('bad redact'); return d; },
				onError: () => {}
			}));
			__register('batch/drop-sum-' + id, live.stream(sumTopic, async () => ({ n: ++invalLoads }), {
				invalidateOn: srcTopic
			}));
			const { platform } = makeNativePlatform();
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: 'batch/drop-src-' + id, id: 's1', args: [], stream: true }), platform);
			handleRpc(ws, toArrayBuffer({ rpc: 'batch/drop-sum-' + id, id: 's2', args: [], stream: true }), platform);
			await vi.advanceTimersByTimeAsync(10);
			expect(staleLoads).toBe(1);
			expect(invalLoads).toBe(1);

			const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			// Advance 60ms, publish only dropped entries -> timer must NOT reset and invalidateOn must NOT fire.
			await vi.advanceTimersByTimeAsync(60);
			ctx[method]([
				{ topic: srcTopic, event: 'updated', data: { badCoalesce: true } },
				{ topic: srcTopic, event: 'updated', data: { k: 'a', badTransform: true } },
				{ topic: srcTopic, event: 'updated', data: { k: 'b', secret: 'boom' } }
			]);
			await vi.advanceTimersByTimeAsync(45);
			// Total elapsed 105ms > 100ms staleAfterMs -> stale reload fired once (was NOT reset by dropped members!).
			expect(staleLoads).toBe(2);
			// invalidateOn never fired for the dropped members.
			expect(invalLoads).toBe(1);
			close(ws, { platform });
		} finally {
			vi.useRealTimers();
		}
	});
});


