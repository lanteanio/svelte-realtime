import { describe, it, expect, afterEach, vi } from 'vitest';
import {
	onShutdown,
	_runShutdown,
	_resetLifecycle,
	_isShuttingDown,
	_enterInFlight,
	_exitInFlight,
	inFlightCount
} from '../src/server/lifecycle.js';
import { __register, __registerCron, __directCall, handleRpc, _clearCron, realtime, live } from '../src/server.js';
import { state } from '../src/server/state.js';
import { _ensureCronInterval, _cronTimerActive } from '../src/server/cron-engine.js';
import { _handleUploadChunkFrame } from '../src/server/upload.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

// RPC responses are written on the dispatch microtask; a macrotask flush is the
// simplest deterministic "let the in-flight handler settle" the tests can use.
const flush = () => new Promise((r) => setTimeout(r, 0));

function callRpc(ws, platform, rpc, id, args) {
	return handleRpc(ws, toArrayBuffer({ rpc, id, args: args || [] }), platform);
}

// Build a chunk-0 upload frame: byte0 = _UPLOAD_FRAME_CHUNK (0x01), byte1 flags
// (HAS_ARGS | IS_LAST = 0x03), streamId @2 (u32 BE), seq @6 (u32 BE) = 0,
// argsLen @10 (u16 BE), the args JSON, then the (empty here) payload.
function uploadChunk0Frame(streamId, argsObj) {
	const argsJson = new TextEncoder().encode(JSON.stringify(argsObj));
	const buf = new ArrayBuffer(12 + argsJson.length);
	const view = new DataView(buf);
	view.setUint8(0, 0x01);
	view.setUint8(1, 0x03);
	view.setUint32(2, streamId, false);
	view.setUint32(6, 0, false);
	view.setUint16(10, argsJson.length, false);
	new Uint8Array(buf).set(argsJson, 12);
	return buf;
}

describe('graceful shutdown - onShutdown + in-flight drain + reject-new', () => {
	afterEach(() => {
		_resetLifecycle();
		_clearCron();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('onShutdown validates its arguments', () => {
		expect(() => onShutdown(123)).toThrow(/handler must be a function/);
		expect(() => onShutdown(() => {}, null)).toThrow(/options must be an object/);
		expect(() => onShutdown(() => {}, { drainMs: -1 })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {}, { drainMs: 'soon' })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {}, { drainMs: Infinity })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {})).not.toThrow();
		expect(() => onShutdown(() => {}, {})).not.toThrow();
	});

	it('runs registered handlers in order with the { platform } ctx', async () => {
		const platform = mockPlatform();
		const order = [];
		onShutdown((ctx) => { order.push(['a', ctx.platform]); });
		onShutdown(async (ctx) => { order.push(['b', ctx.platform]); });
		await _runShutdown({ platform });
		expect(order).toEqual([['a', platform], ['b', platform]]);
	});

	it('is idempotent - a second shutdown does not re-run handlers', async () => {
		let runs = 0;
		onShutdown(() => { runs++; });
		const p1 = _runShutdown({ platform: mockPlatform() });
		const p2 = _runShutdown({ platform: mockPlatform() });
		expect(p1).toBe(p2); // latched promise
		await p1;
		await _runShutdown({ platform: mockPlatform() });
		expect(runs).toBe(1);
	});

	it('a fresh development platform reopens the gate and keeps completed drains tied to their owner', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const teardown = vi.fn();
		onShutdown(teardown);
		hooks.init({ platform: previous });
		const oldDrain = hooks.shutdown({ platform: previous });
		await oldDrain;
		hooks.init({ platform: previous });
		expect(_isShuttingDown()).toBe(true);
		hooks.init({ platform: current });
		expect(_isShuttingDown()).toBe(false);
		hooks.init({ platform: previous });
		expect(state.cronPlatform).toBe(current);
		expect(hooks.shutdown({ platform: previous })).toBe(oldDrain);
		expect(_isShuttingDown()).toBe(false);
		const newDrain = hooks.shutdown({ platform: current });
		expect(newDrain).not.toBe(oldDrain);
		await newDrain;
		expect(teardown.mock.calls.map(([ctx]) => ctx.platform)).toEqual([previous, current]);
	});

	it('a pending development drain leaves replacement teardown handlers for their own shutdown', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const oldHandler = vi.fn();
		const releasedHandler = vi.fn();
		const newHandler = vi.fn();
		hooks.init({ platform: previous });
		onShutdown(oldHandler);
		const off = onShutdown(releasedHandler);
		_enterInFlight();
		const retiring = hooks.shutdown({ platform: previous });
		hooks.init({ platform: current });
		onShutdown(newHandler);
		off();
		_exitInFlight();
		await retiring;
		expect(oldHandler).toHaveBeenCalledTimes(1);
		expect(releasedHandler).not.toHaveBeenCalled();
		expect(newHandler).not.toHaveBeenCalled();
		await hooks.shutdown({ platform: current });
		expect(newHandler.mock.calls.map(([ctx]) => ctx.platform)).toEqual([current]);
	});

	it('cleanup of a failed development init leaves the serving instance active', async () => {
		const priorPolicy = state.authorizeWireSubscribe;
		const hooks = realtime({ authorizeWireSubscribe: true });
		const current = mockPlatform();
		const failed = mockPlatform();
		failed.authorizeWireSubscribe = () => { throw new Error('retired'); };
		const teardown = vi.fn();
		onShutdown(teardown);
		try {
			hooks.init({ platform: current });
			expect(() => hooks.init({ platform: failed })).toThrow();
			const cleanup = hooks.shutdown({ platform: failed });
			expect(hooks.shutdown({ platform: failed })).toBe(cleanup);
			await cleanup;
			expect(_isShuttingDown()).toBe(false);
			expect(state.cronPlatform).toBe(current);
			expect(teardown).not.toHaveBeenCalled();
		} finally { realtime({ authorizeWireSubscribe: priorPolicy }); }
	});

	it('an old development platform finishing cleanup late cannot stop its successor', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const teardown = vi.fn();
		onShutdown(teardown);
		hooks.init({ platform: previous });
		hooks.init({ platform: current });
		_enterInFlight();
		try {
			const drain = await hooks.shutdown({ platform: previous });
			expect(drain.remaining).toBe(1);
			expect(_isShuttingDown()).toBe(false);
			expect(inFlightCount()).toBe(1);
			expect(teardown).not.toHaveBeenCalled();
		} finally { _exitInFlight(); }
	});

	it.each(['RPC', 'SSR'])('accepts a replacement Vite platform on its first %s without an init export', async kind => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'same-dev-server';
		const oldRequest = Object.create(previous);
		const newRequest = Object.create(current);
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		__register('shutdown-test/handoff', live((_ctx, name) => name));
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', current);
		await expect(__directCall('shutdown-test/handoff', ['old'], oldRequest))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		if (kind === 'SSR') {
			await expect(__directCall('shutdown-test/handoff', ['current'], newRequest)).resolves.toBe('current');
		} else {
			callRpc(mockWs({}), newRequest, 'shutdown-test/handoff', 'current', ['current']);
			await flush();
			expect(current.sent.find(message => message.event === 'current')?.data)
				.toMatchObject({ ok: true, data: 'current' });
		}
		await expect(__directCall('shutdown-test/handoff', ['old'], oldRequest))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		expect(_isShuttingDown()).toBe(false);
	});

	it('runs shutdown for a new Vite platform that served no requests and exported no init', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		vi.stubGlobal('__uws_dev_platform', previous);
		const { shutdown } = realtime();
		const teardown = vi.fn();
		onShutdown(teardown);
		const first = shutdown({ platform: previous });
		await first;
		vi.stubGlobal('__uws_dev_platform', current);
		const second = shutdown({ platform: current });
		expect(second).not.toBe(first);
		await second;
		expect(teardown.mock.calls.map(([ctx]) => ctx.platform)).toEqual([previous, current]);
	});

	it('keeps a late user initializer from reclaiming the current opt-out Vite platform', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		const priorPolicy = state.authorizeWireSubscribe;
		previous.processId = current.processId = 'same-dev-server';
		try {
			vi.stubGlobal('__uws_dev_platform', previous);
			const oldHooks = realtime({ authorizeWireSubscribe: false });
			vi.stubGlobal('__uws_dev_platform', current);
			const hooks = realtime({ authorizeWireSubscribe: false });
			hooks.init({ platform: current });
			oldHooks.init({ platform: previous });
			expect(state.cronPlatform).toBe(current);
			await oldHooks.shutdown({ platform: previous });
			expect(_isShuttingDown()).toBe(false);
			hooks.shutdown({ platform: current });
			expect(_isShuttingDown()).toBe(true);
		} finally { realtime({ authorizeWireSubscribe: priorPolicy }); }
	});

	it('keeps an unrelated Vite server global out of this worker’s shutdown and init', async () => {
		const previous = mockPlatform();
		const unrelated = mockPlatform();
		const replacement = mockPlatform();
		previous.processId = replacement.processId = 'application-worker';
		unrelated.processId = 'other-vite-server';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		hooks.init({ platform: previous });
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', unrelated);
		await expect(__directCall('shutdown-test/handoff', [], Object.create(previous)))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		await expect(__directCall('shutdown-test/handoff', [], Object.create(unrelated)))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		expect(_isShuttingDown()).toBe(true);
		hooks.init({ platform: replacement });
		expect(state.cronPlatform).toBe(replacement);
		expect(_isShuttingDown()).toBe(false);
	});

	it('calls teardown handlers with an undefined receiver', async () => {
		let receiver = null;
		onShutdown(function () { receiver = this; });
		await _runShutdown({ platform: mockPlatform() });
		expect(receiver).toBeUndefined();
	});

	it.each([true, false])('rearms registered cron jobs on a Vite replacement (init %s)', async withInit => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'cron-dev-server';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		__registerCron('shutdown-test/cron', live.cron('* * * * *', 'shutdown-cron', () => 1));
		if (withInit) hooks.init({ platform: previous });
		else {
			__register('shutdown-test/ready', live(() => 'ready'));
			await __directCall('shutdown-test/ready', [], Object.create(previous));
		}
		expect(_cronTimerActive()).toBe(true);
		await hooks.shutdown({ platform: previous });
		expect(_cronTimerActive()).toBe(false);
		vi.stubGlobal('__uws_dev_platform', current);
		if (withInit) hooks.init({ platform: current });
		else await __directCall('shutdown-test/ready', [], Object.create(current));
		expect(_cronTimerActive()).toBe(true);
		expect(state.cronPlatform).toBe(current);
		await hooks.shutdown({ platform: current });
		expect(_cronTimerActive()).toBe(false);
	});

	it('publishes a newly registered cron on a no-init replacement after an empty handover', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'late-cron-worker';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		hooks.init({ platform: previous });
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', current);
		__register('shutdown-test/late-ready', live(() => 'ready'));
		await __directCall('shutdown-test/late-ready', [], Object.create(current));
		expect(_cronTimerActive()).toBe(false);

		vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
		try {
			__registerCron('shutdown-test/late', live.cron('* * * * * *', 'shutdown-late', () => 42));
			await vi.advanceTimersByTimeAsync(1000);
			expect(current.published).toEqual([expect.objectContaining({ topic: 'shutdown-late', event: 'set', data: 42 })]);
			expect(previous.published).toEqual([]);
		} finally {
			_clearCron();
			vi.useRealTimers();
		}
	});

	it('a throwing handler is contained and does not abort the rest', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		let secondRan = false;
		onShutdown(() => { throw new Error('boom'); });
		onShutdown(() => { secondRan = true; });
		await expect(_runShutdown({ platform: mockPlatform() })).resolves.toMatchObject({ drained: true, timedOut: false, remaining: 0 });
		expect(secondRan).toBe(true);
		expect(errSpy).toHaveBeenCalled();
	});

	it('an unregistered handler does not run', async () => {
		let ran = false;
		const off = onShutdown(() => { ran = true; });
		off();
		await _runShutdown({ platform: mockPlatform() });
		expect(ran).toBe(false);
	});

	it('rejects NEW rpc calls with UNAVAILABLE once shutdown has begun', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		__register('shutdown-test/echo', async (ctx, x) => x);

		// Before shutdown: normal success.
		expect(callRpc(ws, platform, 'shutdown-test/echo', 'r1', ['hi'])).toBe(true);
		await flush();
		const before = platform.sent.find((m) => m.event === 'r1');
		expect(before.data.ok).toBe(true);
		expect(before.data.data).toBe('hi');

		await _runShutdown({ platform });
		expect(_isShuttingDown()).toBe(true);

		// After shutdown: the funnel rejects before resolving the handler.
		callRpc(ws, platform, 'shutdown-test/echo', 'r2', ['hi']);
		await flush();
		const after = platform.sent.find((m) => m.event === 'r2');
		expect(after.data.ok).toBe(false);
		expect(after.data.code).toBe('UNAVAILABLE');
	});

	it('waits for an in-flight unit to settle before resolving', async () => {
		const platform = mockPlatform();
		_enterInFlight(); // simulate an RPC mid-handler
		expect(inFlightCount()).toBe(1);

		let resolved = false;
		const p = _runShutdown({ platform }).then(() => { resolved = true; });

		// Default budget is 5s, so while the unit is in-flight the drain must wait.
		await new Promise((r) => setTimeout(r, 60));
		expect(resolved).toBe(false);
		expect(inFlightCount()).toBe(1);

		_exitInFlight(); // the in-flight unit settles
		await p;
		expect(resolved).toBe(true);
	});

	it('caps the drain at drainMs even when work never settles', async () => {
		const platform = mockPlatform();
		let ran = false;
		onShutdown(() => { ran = true; }, { drainMs: 50 });
		_enterInFlight(); // never exits within the budget

		await _runShutdown({ platform }); // must resolve via the 50ms budget, not hang
		expect(ran).toBe(true);
		expect(inFlightCount()).toBe(1); // still in-flight; the budget elapsed
		_exitInFlight();
	});

	it('stops the cron scheduler so no new ticks fire during the drain', async () => {
		_ensureCronInterval();
		expect(_cronTimerActive()).toBe(true);
		await _runShutdown({ platform: mockPlatform() });
		expect(_cronTimerActive()).toBe(false);
	});

	it('realtime() exposes a shutdown hook that drives the drain', async () => {
		const hooks = realtime();
		expect(typeof hooks.shutdown).toBe('function');
		const out = hooks.shutdown({ platform: mockPlatform() });
		expect(out).toBeInstanceOf(Promise);
		await out;
		expect(_isShuttingDown()).toBe(true);
	});

	it('rejects a NEW upload (chunk 0) with UNAVAILABLE once shutdown has begun', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		await _runShutdown({ platform });
		// The gate rejects synchronously via _respondUpload before any handler resolution.
		_handleUploadChunkFrame(ws, uploadChunk0Frame(1, { rpc: 'files/upload', args: [] }), platform, {});
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp).toBeTruthy();
		expect(resp.data.code).toBe('UNAVAILABLE');
	});

	// The upload handler holds the ONLY in-flight increment for its stream;
	// every exit path must give it back, or each upload permanently inflates
	// the count and every later drain burns its full budget.

	it('a completed upload returns the in-flight count to baseline', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		__register('shutdown-test/upload', live.upload(async (ctx) => {
			let bytes = 0;
			for await (const chunk of ctx.stream) bytes += chunk.byteLength;
			return { bytes };
		}));
		expect(inFlightCount()).toBe(0);
		_handleUploadChunkFrame(ws, uploadChunk0Frame(2, { rpc: 'shutdown-test/upload', args: [] }), platform, {});
		await flush();
		await flush();
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp.data.ok).toBe(true);
		expect(inFlightCount()).toBe(0);
	});

	it('an upload that fails early (unknown rpc) returns the in-flight count to baseline', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		expect(inFlightCount()).toBe(0);
		_handleUploadChunkFrame(ws, uploadChunk0Frame(3, { rpc: 'shutdown-test/missing', args: [] }), platform, {});
		await flush();
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp.data.ok).toBe(false);
		expect(inFlightCount()).toBe(0);
	});
});
