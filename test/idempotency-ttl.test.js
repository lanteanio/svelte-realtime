import { afterEach, expect, it, vi } from 'vitest';
import { live, _resetIdempotencyStore } from '../src/server.js';
import { _createInMemoryIdempotencyStore } from '../src/server/idempotency.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

afterEach(() => {
	_resetIdempotencyStore();
	resetRuntimeEnv();
});
for (const ttl of [1.5, NaN, Infinity, -Infinity, -1, '1', null]) {
	it(`rejects invalid idempotency TTL ${String(ttl)} during registration`, () => {
		const acquire = vi.fn();
		for (const store of [undefined, { acquire }]) {
			expect(() => live.idempotent({ ttl, ...(store ? { store } : {}) }, async () => 'value')).toThrow(/ttl.*non-negative integer/);
			expect(() => live.idempotent({ ttlSeconds: ttl, store }, async () => 'value')).toThrow(/ttlSeconds.*non-negative integer/);
		}
		expect(acquire).not.toHaveBeenCalled();
	});
}
it('rejects conflicting TTLs at registration', () => {
	expect(() => live.idempotent({ ttlSeconds: 0, ttl: 3 }, () => {})).toThrow(/ttlSeconds.*ttl/);
});
it.each([{ ttlSeconds: 3 }, { ttl: 3 }, { ttlSeconds: 3, ttl: 3 }])('expires %o after three seconds', async options => {
	let now = 1000;
	setRuntimeEnv({ clock: { now: () => now, monotonic: () => now, wallEpoch: () => now } });
	let runs = 0;
	const fn = live.idempotent({ ...options, keyFrom: () => 'same' }, () => ++runs);
	const ctx = { user: { id: 'member' } };
	expect(await fn(ctx)).toBe(1);
	now += 2999;
	expect(await fn(ctx)).toBe(1);
	now += 1;
	expect(await fn(ctx)).toBe(2);
});
it('passes ttlSeconds to a custom store unchanged, including zero', async () => {
	const acquire = vi.fn(async () => ({ result: 'cached' }));
	for (const ttlSeconds of [0, 60, undefined]) {
		const fn = live.idempotent({ ttlSeconds, store: { acquire }, keyFrom: () => 'same' }, () => {});
		await fn({ user: { id: 'member' } });
		expect(acquire.mock.lastCall[1]).toBe(ttlSeconds ?? 172800);
	}
});
it('keeps zero TTL as a cache-write bypass', async () => {
	const work = vi.fn(async () => 'value');
	const fn = live.idempotent({ ttl: 0, keyFrom: () => 'same' }, work);
	await expect(fn({ user: { id: 'member' } })).resolves.toBe('value');
	await expect(fn({ user: { id: 'member' } })).resolves.toBe('value');
	expect(work).toHaveBeenCalledTimes(2);
});
it('accepts an integer TTL and caches successful work', async () => {
	const work = vi.fn(async () => 'value');
	const fn = live.idempotent({ ttl: 1, keyFrom: () => 'same' }, work);
	await expect(fn({ user: { id: 'member' } })).resolves.toBe('value');
	await expect(fn({ user: { id: 'member' } })).resolves.toBe('value');
	expect(work).toHaveBeenCalledOnce();
});

it('coalesces concurrent in-flight callers on ttlSeconds: 0 without caching sequential calls', async () => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	let runs = 0;
	const fn = live.idempotent({ ttlSeconds: 0, keyFrom: () => 'zero-inflight' }, async () => {
		const n = ++runs;
		if (n === 1) await gate;
		return { run: n };
	});
	const ctx = { user: { id: 'member' } };
	const first = fn(ctx);
	const second = fn(ctx);
	const third = fn(ctx);
	const different = expect(fn(ctx, 'different')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
	release();
	expect(await Promise.all([first, second, third])).toEqual([{ run: 1 }, { run: 1 }, { run: 1 }]);
	await different;
	expect(runs).toBe(1);
	// A sequential call after commit still bypasses cache when ttlSeconds is 0.
	expect(await fn(ctx)).toEqual({ run: 2 });
	expect(runs).toBe(2);
});

it('delivers thenable and undefined committed results to concurrent waiters without assimilating .then', async () => {
	const store = _createInMemoryIdempotencyStore();
	const thenSpy = vi.fn(() => { throw new Error('must not assimilate thenable'); });
	const payload = { ok: true, then: thenSpy };
	const slot1 = await store.acquire('thenable-key', 0, { user: 'member', tenant: null });
	expect(slot1.acquired).toBe(true);
	const waiter = store.acquire('thenable-key', 0, { user: 'member', tenant: null });
	await slot1.commit(payload);
	const slot2 = await waiter;
	expect(slot2.acquired).toBeUndefined();
	expect(slot2.result).toBe(payload);
	expect(thenSpy).not.toHaveBeenCalled();

	const u1 = await store.acquire('undef-key', 0, { user: 'member', tenant: null });
	const uWaiter = store.acquire('undef-key', 0, { user: 'member', tenant: null });
	await u1.commit(undefined);
	const u2 = await uWaiter;
	expect(u2.acquired).toBeUndefined();
	expect(u2.result).toBeUndefined();
});
