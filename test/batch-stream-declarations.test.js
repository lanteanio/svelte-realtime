import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live,
	realtime,
	handleRpc,
	close,
	__register,
	_resetReplayRouting,
	_resetInvalidationWatch,
	_resetStaleWatch,
	_resetVolatileRegistry,
	_resetCoalesceRegistry,
	_resetTransformRegistry,
	_resetRedactRegistry,
	_resetSilentTopicWarning
} from '../src/server.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { _armSilentTopicWatch } from '../src/server/dev-warnings.js';
import { createTestContext } from '../src/testing.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';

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
			return target.publish(wireTopic, event, data, { seq: next });
		},
		seq: async (wireTopic) => seqs.get(wireTopic) || 0,
		since: async (wireTopic, afterSeq) => (buffers.get(wireTopic) || []).filter((e) => e.seq > afterSeq)
	};
	return { buffers, seqs, calls };
}

describe('ctx.batch and ctx.publishBatched input validation and tenant safety', () => {
	beforeEach(resetAll);
	afterEach(resetAll);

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

			expect(() => invoke(foreignArrayLike)).toThrow(TypeError);
			expect(() => invoke(reservedArrayLike)).toThrow(TypeError);
			expect(() => invoke(null)).toThrow(TypeError);
			expect(() => invoke(undefined)).toThrow(TypeError);
			expect(() => invoke('abc')).toThrow(TypeError);
			expect(() => invoke(42)).toThrow(TypeError);
			expect(() => invoke({})).toThrow(TypeError);
			expect(platform.published).toEqual([]);
			expect(nativeBatchCalls).toEqual([]);
			expect(nativeWireBatchCalls).toEqual([]);
		}
	);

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
		handleRpc(reader, toArrayBuffer({ rpc: streamRoute, id: 'r1', args: [], stream: true, seq: 1 }), platform);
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

		// Array-like inside collector throws TypeError immediately and retracts earlier publishes.
		expect(() => ctx.batch(() => {
			ctx.publish('retracted', 'e', 1);
			ctx.publishBatched({ length: 1, 0: { topic: '@t/b/x', event: 'e', data: 1 } });
		})).toThrow(TypeError);
		await Promise.resolve();
		expect(platform.published).toEqual([]);
	});

	it('createTestContext().batch(fn) mirrors collecting ctx.publishBatched and preserves no-arg batch()', async () => {
		const calls = [];
		const ctx = createTestContext({
			platform: { publishBatched: (msgs, opts) => calls.push({ msgs, opts }) }
		});
		expect(ctx.batch()).toBeUndefined();
		await expect(ctx.batch(async () => {
			ctx.publishBatched([{ topic: 't', event: 'e', data: 1 }], { compress: true });
			throw new Error('abort');
		})).rejects.toThrow('abort');
		expect(calls).toEqual([]);

		await ctx.batch(async () => {
			ctx.publishBatched([{ topic: 't', event: 'e', data: 2 }], { compress: true });
		});
		expect(calls).toEqual([{ msgs: [{ topic: 't', event: 'e', data: 2 }], opts: { compress: true } }]);
	});
});

