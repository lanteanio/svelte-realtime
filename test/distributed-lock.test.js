import { afterEach, expect, it, vi } from 'vitest';
import { createDistributedLock, LockAcquireTimeoutError, LockLostError } from 'svelte-adapter-uws-extensions/redis/lock';
import { mockRedisClient } from 'svelte-adapter-uws-extensions/testing';
import { live, LiveError, setOperationalEventSink } from '../src/server.js';
import { _resetTenantResolver, _setTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';

let env;
afterEach(() => {
	env?.cleanup();
	_resetTenantResolver();
});

it.each([
	{ maxWaitMs: 15 },
	{ maxWaitMs: 0, maxExecutionMs: 1 },
	{}
])('maps distributed acquisition timeouts on the wire with %j', async (options) => {
	const redis = mockRedisClient();
	const lock = createDistributedLock(redis, { maxWaitMs: 8, retryDelayMs: 2 });
	const handler = vi.fn();
	const events = [];
	const restore = setOperationalEventSink(event => events.push(event.event));
	try {
		// Hold the lease through the wait without a heartbeat or a Lua release.
		const key = redis.key('lock:private-tenant\0private-resource');
		await redis.redis.set(key, 'holder', 'PX', 60000);
		env = createTestEnv();
		_setTenantResolver(user => user.tenant);
		env.register('locks', { run: live.lock({ key: 'private-resource', lock, ...options }, handler) });
		const peer = env.connect({ id: 'alice', tenant: 'private-tenant' });
		const replies = [];
		peer.onMessage(frame => { if (frame.topic === '__rpc') replies.push(frame.data); });
		const error = await peer.call('locks/run').catch(err => err);
		expect(error.code).toBe('LOCK_TIMEOUT');
		if (options.maxWaitMs === undefined) {
			expect(error.message).toMatch(/^lock: timed out after \d+ms waiting for the lock$/);
			expect(error.params).toBeUndefined();
		} else {
			expect(error.message).toBe('lock: timed out after ' + options.maxWaitMs + 'ms waiting for the lock');
			expect(error.params).toEqual({ maxWaitMs: options.maxWaitMs });
		}
		expect(replies).toHaveLength(1);
		expect(JSON.stringify(replies)).not.toContain('private-');
		expect(handler).not.toHaveBeenCalled();
		expect(await redis.redis.get(key)).toBe('holder');
		expect(events).not.toContain('rpc.execution.non-live-error');
	} finally {
		restore();
		await redis.quit();
	}
});

it('keeps elapsed time separate from the configured wait and hides the distributed key', async () => {
	const timeout = new LockAcquireTimeoutError('private-resource', 51.8);
	const lock = { withLock: async () => { throw timeout; } };
	const run = live.lock({ key: 'private-resource', lock, maxWaitMs: 40 }, () => {});
	const error = await run({}).catch(err => err);
	expect(error).toBeInstanceOf(LiveError);
	expect(error).toMatchObject({
		code: 'LOCK_TIMEOUT', key: 'private-resource', maxWaitMs: 40,
		message: 'lock: timed out after 40ms waiting for the lock'
	});
	expect(error.params).toEqual({ maxWaitMs: 40 });
	const uncapped = live.lock({ key: 'private-resource', lock }, () => {});
	const elapsed = await uncapped({}).catch(err => err);
	expect(elapsed.message).toBe('lock: timed out after 52ms waiting for the lock');
	expect(elapsed).not.toHaveProperty('maxWaitMs');
	expect(elapsed.params).toBeUndefined();
});

it.each([{}, { maxExecutionMs: 1000 }])('preserves unrelated lock and handler errors with %j', async (options) => {
	const key = 'private-resource';
	for (const failure of [new Error('backend unavailable'), new LockLostError(key), new LiveError('LOCK_ACQUIRE_TIMEOUT', 'application error')]) {
		const lock = { withLock: async () => { throw failure; } };
		await expect(live.lock({ key, lock, ...options }, () => {})({})).rejects.toBe(failure);
	}
	const lock = { withLock: async (_key, fn) => fn() };
	const nested = new LockAcquireTimeoutError('inner', 23);
	await expect(live.lock({ key, lock, ...options }, async () => { throw nested; })({})).rejects.toBe(nested);
});
