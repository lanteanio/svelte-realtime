import { afterEach, expect, it, vi } from 'vitest';
import { _clearCron, _resetLifecycle, onShutdown, realtime, setBus } from '../src/server.js';
import { _enterInFlight, _exitInFlight } from '../src/server/lifecycle.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const wrap = (platform) => platform;

afterEach(() => {
	vi.unstubAllGlobals();
	setBus(null);
	_clearCron();
	_resetLifecycle();
});

it('rearms teardown when cached hooks initialize a replacement Vite platform', async () => {
	const bus = { wrap, activate: vi.fn(), deactivate: vi.fn() };
	const hooks = realtime({ bus });
	for (const i of [1, 2]) {
		const ctx = { platform: mockContractPlatform() };
		vi.stubGlobal('__uws_dev_platform', ctx.platform);
		await hooks.init(ctx);
		await hooks.shutdown(ctx);
		expect(bus.activate).toHaveBeenCalledTimes(i);
		expect(bus.deactivate).toHaveBeenCalledTimes(i);
		realtime(); // Vite can construct another factory while reusing these hooks.
	}
});

it('does not stop a shared subscriber when an older platform finishes draining', async () => {
	const bus = { wrap, activate: vi.fn(), deactivate: vi.fn() };
	const first = { platform: mockContractPlatform() };
	const second = { platform: mockContractPlatform() };
	vi.stubGlobal('__uws_dev_platform', first.platform);
	const old = realtime({ bus });
	await old.init(first);
	_enterInFlight();
	const drain = old.shutdown(first);
	vi.stubGlobal('__uws_dev_platform', second.platform);
	const replacement = realtime({ bus });
	await replacement.init(second);
	_exitInFlight();
	await drain;
	expect(bus.deactivate).not.toHaveBeenCalled();
	await replacement.shutdown(second);
	expect(bus.deactivate).toHaveBeenCalledOnce();
});

it('cleans up a timed-out init on late shutdown without draining the replacement', async () => {
	const pending = Promise.withResolvers();
	const bus = { wrap, activate: () => pending.promise, deactivate: vi.fn() };
	const newer = { wrap, activate: vi.fn(), deactivate: vi.fn() };
	const first = { platform: mockContractPlatform() };
	const second = { platform: mockContractPlatform() };
	vi.stubGlobal('__uws_dev_platform', first.platform);
	const old = realtime({ bus });
	const init = old.init(first);
	vi.stubGlobal('__uws_dev_platform', second.platform);
	const replacement = realtime({ bus: newer });
	await replacement.init(second);
	pending.resolve();
	await init;
	await old.shutdown(first);
	expect(bus.deactivate).toHaveBeenCalledOnce();
	expect(newer.deactivate).not.toHaveBeenCalled();
	await replacement.shutdown(second);
	expect(newer.deactivate).toHaveBeenCalledOnce();
});

it('ignores a stale activation failure after the same bus has moved to another platform', async () => {
	const pending = Promise.withResolvers();
	const bus = { wrap, activate: vi.fn().mockReturnValueOnce(pending.promise), deactivate: vi.fn() };
	const first = { platform: mockContractPlatform() };
	const second = { platform: mockContractPlatform() };
	vi.stubGlobal('__uws_dev_platform', first.platform);
	const old = realtime({ bus });
	const init = old.init(first);
	vi.stubGlobal('__uws_dev_platform', second.platform);
	const replacement = realtime({ bus });
	await replacement.init(second);
	pending.reject(new Error('old subscriber failed'));
	await expect(init).rejects.toThrow('old subscriber failed');
	await old.shutdown(first);
	expect(bus.deactivate).not.toHaveBeenCalled();
	await replacement.shutdown(second);
	expect(bus.deactivate).toHaveBeenCalledOnce();
});

it('waits for the subscriber on the adapter platform and leaves health enrollment opt-in', async () => {
	const ready = Promise.withResolvers();
	const bus = { wrap, activate: vi.fn(() => ready.promise), hooks: { open: vi.fn() } };
	const hooks = realtime({ bus });
	const ctx = { platform: mockContractPlatform() };
	const started = vi.fn();
	const init = hooks.init(ctx).then(started);
	expect(bus.activate).toHaveBeenCalledWith(ctx.platform);
	expect(bus.activate.mock.contexts[0]).toBe(bus);
	await Promise.resolve();
	expect(started).not.toHaveBeenCalled();
	ready.resolve();
	await init;
	const ws = mockWs({ id: 'alice' });
	hooks.open(ws, ctx);
	expect(bus.hooks.open).not.toHaveBeenCalled();
	hooks.close(ws, ctx);
	await hooks.shutdown(ctx);
});

it.each([null, { wrap }, { wrap, activate: false }])('keeps synchronous startup without an activation method (%j)', (bus) => {
	expect(realtime({ bus }).init({ platform: mockContractPlatform() })).toBeUndefined();
});

it('leaves subscriber ownership with manual setBus wiring', async () => {
	const bus = { wrap, activate: vi.fn(), deactivate: vi.fn() };
	setBus(bus);
	const hooks = realtime();
	const ctx = { platform: mockContractPlatform() };
	expect(hooks.init(ctx)).toBeUndefined();
	await hooks.shutdown(ctx);
	expect(bus.activate).not.toHaveBeenCalled();
	expect(bus.deactivate).not.toHaveBeenCalled();
});

it('reports failed activation and cancels retries even if no shutdown follows', async () => {
	const failure = new Error('Redis unavailable');
	const bus = { wrap, activate: vi.fn().mockRejectedValue(failure), deactivate: vi.fn() };
	const hooks = realtime({ bus });
	const ctx = { platform: mockContractPlatform() };
	await expect(hooks.init(ctx)).rejects.toBe(failure);
	expect(bus.deactivate).toHaveBeenCalledOnce();
	await hooks.shutdown(ctx);
	expect(bus.deactivate).toHaveBeenCalledOnce();
});

it('keeps the bus live through the drain and awaits its teardown once', async () => {
	const stopped = Promise.withResolvers();
	const bus = { wrap, activate: vi.fn(), deactivate: vi.fn(() => stopped.promise) };
	const hooks = realtime({ bus });
	const ctx = { platform: mockContractPlatform() };
	await hooks.init(ctx);
	const done = vi.fn();
	onShutdown(done);
	_enterInFlight();
	const shutdown = hooks.shutdown(ctx);
	expect(hooks.shutdown(ctx)).toBe(shutdown);
	await Promise.resolve();
	expect(bus.deactivate).not.toHaveBeenCalled();
	_exitInFlight();
	await vi.waitFor(() => expect(bus.deactivate).toHaveBeenCalledOnce());
	expect(done).not.toHaveBeenCalled();
	stopped.resolve();
	const outcome = await shutdown;
	expect(done).toHaveBeenCalledWith({ ...ctx, drain: outcome });
	expect(hooks.shutdown(ctx)).toBe(shutdown);
	expect(bus.deactivate).toHaveBeenCalledOnce();
});
