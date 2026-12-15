import { AsyncLocalStorage } from 'node:async_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	__directCall,
	__register,
	_resetAlarms,
	configureAlarm,
	configureWebhooks,
	getDeadLetter,
	handleRpc,
	live
} from '../src/server.js';
import { _bindAlarmCtx, _pollAlarms } from '../src/server/alarm.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { registry, state } from '../src/server/state.js';
import { _fireWebhookOut } from '../src/server/webhook-out.js';
import { createTestContext } from '../src/testing.js';
import { memoryAlarmStore } from './helpers/alarm-store.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

const deliveryMocks = vi.hoisted(() => ({ hooks: [] }));

vi.mock('svelte-adapter-uws/plugins/webhooks', async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		deliverWebhook(...args) {
			deliveryMocks.hooks.push(args[4] ?? null);
			return actual.deliverWebhook(...args);
		}
	};
});

const ROOT = {
	traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
	tracestate: 'vendor=value'
};

function makeTracingPlatform() {
	const platform = mockPlatform();
	const active = new AsyncLocalStorage();
	const spans = [];
	let next = 1;
	const trace = {
		enabled: true,
		current: () => active.getStore() ?? ROOT,
		extract(carrier) {
			const traceparent = carrier?.traceparent ?? carrier?.get?.('traceparent');
			return typeof traceparent === 'string' && traceparent.startsWith('00-')
				? { traceparent, ...(carrier?.tracestate ? { tracestate: carrier.tracestate } : {}) }
				: null;
		},
		inject(carrier, context = trace.current()) {
			if (context) Object.assign(carrier, context);
			return carrier;
		},
		run(name, options, fn) {
			const parent = options.parent ?? trace.current();
			const context = {
				traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-' +
					(next++).toString(16).padStart(16, '0') + '-01',
				...(parent?.tracestate ? { tracestate: parent.tracestate } : {})
			};
			spans.push({ name, options, context });
			return active.run(context, () => fn(null));
		},
		withContext(context, fn) {
			return context ? active.run(context, fn) : fn();
		}
	};
	platform.trace = trace;
	Object.defineProperty(platform, 'traceContext', {
		enumerable: true,
		get: () => trace.current()
	});
	return { platform, spans, trace };
}

describe('operation tracing', () => {
	beforeEach(() => {
		configureWebhooks({ deadLetter: false });
		deliveryMocks.hooks.length = 0;
	});

	it('creates an isolated RPC span and projects its context into ctx', async () => {
		const { platform, spans, trace } = makeTracingPlatform();
		const ws = mockWs();
		let seen;
		__register('tracing/rpc', async (ctx) => {
			await Promise.resolve();
			seen = {
				context: ctx.traceContext,
				platformContext: ctx.platform.traceContext,
				trace: ctx.trace
			};
			return 'ok';
		});

		handleRpc(ws, toArrayBuffer({ rpc: 'tracing/rpc', id: 'trace-rpc', args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({
			name: 'realtime.rpc',
			options: { kind: 'server', parent: ROOT }
		});
		expect(seen.context).toEqual(spans[0].context);
		expect(seen.platformContext).toEqual(spans[0].context);
		expect(seen.trace).toBe(trace);
	});

	it('extracts an inbound webhook parent before verify, transform, and publish', async () => {
		const { platform, spans, trace } = makeTracingPlatform();
		const publishedContexts = [];
		platform.publish = () => {
			publishedContexts.push(trace.current());
			return true;
		};
		const inbound = {
			traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
			tracestate: 'edge=one'
		};
		const handler = live.webhook('payments', {
			verify: ({ body }) => JSON.parse(body),
			transform: (event) => ({ event: 'received', data: event })
		});

		const result = await handler.handle({
			body: '{"id":7}',
			headers: inbound,
			platform
		});

		expect(result).toEqual({ status: 200, body: 'OK' });
		expect(spans[0]).toMatchObject({
			name: 'realtime.webhook.inbound',
			options: { kind: 'server', parent: inbound }
		});
		expect(publishedContexts).toEqual([spans[0].context]);
	});

	it('retains an outbound span context in the dead-letter record for replay', async () => {
		const { platform, spans } = makeTracingPlatform();
		configureWebhooks({ deadLetter: true });
		await _fireWebhookOut(
			{ id: 'tracing/outbound', config: { url: 'http://127.0.0.1:9/blocked' } },
			'orders',
			'created',
			{ id: 7 },
			platform
		);

		expect(spans[0]).toMatchObject({
			name: 'realtime.webhook.outbound',
			options: { kind: 'producer', parent: ROOT }
		});
		expect(getDeadLetter().list()[0].traceContext).toEqual(spans[0].context);
	});

	it('propagates a restored outbound context without allocating a span', async () => {
		const platform = mockPlatform();
		const active = new AsyncLocalStorage();
		const run = vi.fn();
		platform.trace = {
			enabled: false,
			current: () => active.getStore() ?? null,
			run,
			withContext: (context, fn) => context ? active.run(context, fn) : fn()
		};
		Object.defineProperty(platform, 'traceContext', {
			enumerable: true,
			get: () => platform.trace.current()
		});
		configureWebhooks({ deadLetter: true });
		await platform.trace.withContext(ROOT, () => _fireWebhookOut(
			{ id: 'tracing/no-provider', config: { url: 'http://127.0.0.1:9/blocked' } },
			'orders',
			'created',
			{ id: 8 },
			platform
		));

		expect(run).not.toHaveBeenCalled();
		expect(deliveryMocks.hooks).toEqual([expect.objectContaining({ traceContext: ROOT })]);
		expect(getDeadLetter().list()[0].traceContext).toEqual(ROOT);
	});

	it('mirrors trace fields in direct test contexts', () => {
		const { platform, trace } = makeTracingPlatform();
		const ctx = createTestContext({ platform });
		expect(ctx.traceContext).toEqual(ROOT);
		expect(ctx.trace).toBe(trace);
		const detached = createTestContext({ platform, traceContext: null });
		expect(detached.traceContext).toBeNull();
		expect(detached.platform.traceContext).toBeNull();
	});

	it('creates a server span for binary RPCs and projects its context into ctx', async () => {
		const { platform, spans } = makeTracingPlatform();
		const ws = mockWs();
		let seen;
		__register('tracing/binary', live.binary(async (ctx, buf) => {
			await Promise.resolve();
			seen = { context: ctx.traceContext, bytes: buf.byteLength };
			return { ok: true };
		}));

		const headerBytes = new TextEncoder().encode(JSON.stringify({ rpc: 'tracing/binary', id: 'bin-trace', args: [] }));
		const payload = new Uint8Array([1, 2, 3, 4]);
		const frame = new Uint8Array(3 + headerBytes.length + payload.length);
		frame[0] = 0;
		new DataView(frame.buffer).setUint16(1, headerBytes.length);
		frame.set(headerBytes, 3);
		frame.set(payload, 3 + headerBytes.length);

		handleRpc(ws, frame.buffer, platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({
			name: 'realtime.rpc.binary',
			options: { kind: 'server', parent: ROOT }
		});
		expect(seen).toEqual({ context: spans[0].context, bytes: 4 });
	});

	it('creates a server span for __directCall and projects its context into ctx', async () => {
		const { platform, spans } = makeTracingPlatform();
		let seen;
		__register('tracing/direct', live(async (ctx, n) => {
			await Promise.resolve();
			seen = { context: ctx.traceContext, n };
			return n * 2;
		}));

		const result = await __directCall('tracing/direct', [21], platform, { user: null });
		expect(result).toBe(42);
		expect(spans).toHaveLength(1);
		expect(spans[0]).toMatchObject({
			name: 'realtime.direct',
			options: { kind: 'server', parent: ROOT }
		});
		expect(seen).toEqual({ context: spans[0].context, n: 21 });
	});

	it('captures active trace context on ctx.setAlarm and restores it on durable recovery fire', async () => {
		const { platform, spans } = makeTracingPlatform();
		const savedCron = state.cronPlatform;
		state.cronPlatform = platform;
		const store = memoryAlarmStore();
		const fired = [];
		const stream = live.stream('alarm-trace-room', () => ({}), {
			alarm: {
				id: 'alarm-trace-id',
				onAlarm: (ctx) => {
					fired.push({ context: ctx.traceContext, recovered: ctx.alarm?.recovered });
				}
			}
		});
		registry.set('tracing/alarm', stream);
		try {
			configureAlarm({ store, pollMs: 60000 });
			const scheduleCtx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
			_bindAlarmCtx(scheduleCtx, {
				wireTopic: 'alarm-trace-room',
				onAlarm: stream.__streamOptions.alarm.onAlarm,
				alarmId: 'alarm-trace-id',
				path: 'tracing/alarm',
				tenantId: null
			});
			await scheduleCtx.setAlarm(Date.now() - 100);
			const stored = await store.get('alarm-trace-room');
			expect(stored.meta.traceContext).toEqual(ROOT);

			// Simulate restart: drop local pending timer so recovery poll claims and fires it.
			_resetAlarms();
			configureAlarm({ store, pollMs: 60000 });
			await _pollAlarms();

			expect(spans).toHaveLength(1);
			expect(spans[0]).toMatchObject({
				name: 'realtime.alarm',
				options: {
					kind: 'consumer',
					parent: ROOT,
					attributes: { 'rpc.system': 'svelte-realtime', 'realtime.alarm.recovered': true }
				}
			});
			expect(fired).toEqual([{ context: spans[0].context, recovered: true }]);
		} finally {
			registry.delete('tracing/alarm');
			_resetAlarms();
			configureAlarm(null);
			state.cronPlatform = savedCron;
		}
	});

	it('leaves alarm meta free of traceContext when inactive, rejects malformed trace carriers, restores withContext when disabled, and detaches stale ALS', async () => {
		const savedCron = state.cronPlatform;
		const store = memoryAlarmStore();
		const seen = [];
		const stream = live.stream('alarm-trace-edge', () => ({}), {
			alarm: {
				id: 'alarm-trace-edge-id',
				onAlarm: (ctx) => {
					seen.push({
						ctxTrace: ctx.traceContext,
						activeTrace: ctx.platform?.trace?.current?.() ?? null
					});
				}
			}
		});
		registry.set('tracing/alarm-edge', stream);
		try {
			// 1. Inactive tracing: no traceContext key persisted in meta.
			const plainPlatform = mockPlatform();
			state.cronPlatform = plainPlatform;
			configureAlarm({ store, pollMs: 60000 });
			const plainCtx = _buildCtx(null, null, plainPlatform, _getCtxHelpers(plainPlatform), null);
			_bindAlarmCtx(plainCtx, {
				wireTopic: 'alarm-trace-edge',
				onAlarm: stream.__streamOptions.alarm.onAlarm,
				alarmId: 'alarm-trace-edge-id',
				path: 'tracing/alarm-edge',
				tenantId: null
			});
			await plainCtx.setAlarm(Date.now() + 60000);
			const plainRow = await store.get('alarm-trace-edge');
			expect('traceContext' in plainRow.meta).toBe(false);

			// 2. Malformed traceparent / oversized tracestate rejected or stripped.
			const badCtx = _buildCtx(null, null, plainPlatform, _getCtxHelpers(plainPlatform), null);
			badCtx.traceContext = { traceparent: 'not-a-traceparent\r\nInjected: 1', tracestate: 'x'.repeat(600) };
			_bindAlarmCtx(badCtx, {
				wireTopic: 'alarm-trace-edge',
				onAlarm: stream.__streamOptions.alarm.onAlarm,
				alarmId: 'alarm-trace-edge-id',
				path: 'tracing/alarm-edge',
				tenantId: null
			});
			await badCtx.setAlarm(Date.now() + 60000);
			const badRow = await store.get('alarm-trace-edge');
			expect('traceContext' in badRow.meta).toBe(false);

			// Valid traceparent with oversized tracestate keeps traceparent and drops tracestate.
			badCtx.traceContext = { traceparent: ROOT.traceparent, tracestate: 'k=' + 'v'.repeat(600) };
			await badCtx.setAlarm(Date.now() - 100);
			const strippedRow = await store.get('alarm-trace-edge');
			expect(strippedRow.meta.traceContext).toEqual({ traceparent: ROOT.traceparent });

			// 3. trace.enabled === false restores persisted traceContext via withContext without creating a span.
			const disabledPlatform = mockPlatform();
			const active = new AsyncLocalStorage();
			const runSpy = vi.fn();
			disabledPlatform.trace = {
				enabled: false,
				current: () => active.getStore() ?? null,
				run: runSpy,
				withContext: (context, fn) => active.run(context ?? null, fn)
			};
			Object.defineProperty(disabledPlatform, 'traceContext', {
				enumerable: true,
				get: () => disabledPlatform.trace.current()
			});
			state.cronPlatform = disabledPlatform;
			_resetAlarms();
			configureAlarm({ store, pollMs: 60000 });
			await _pollAlarms();
			expect(runSpy).not.toHaveBeenCalled();
			expect(seen.at(-1)).toEqual({
				ctxTrace: { traceparent: ROOT.traceparent },
				activeTrace: { traceparent: ROOT.traceparent }
			});

			// 4. Alarm with no persisted traceContext does NOT inherit an unrelated active ALS context.
			const gen = await store.nextGeneration('alarm-trace-edge');
			await store.set('alarm-trace-edge', Date.now() - 100, {
				alarmId: 'alarm-trace-edge-id',
				path: 'tracing/alarm-edge',
				tenantId: null
			}, gen);
			await active.run(ROOT, () => _pollAlarms());
			expect(seen.at(-1)).toEqual({ ctxTrace: null, activeTrace: null });
		} finally {
			registry.delete('tracing/alarm-edge');
			_resetAlarms();
			configureAlarm(null);
			state.cronPlatform = savedCron;
		}
	});
});
