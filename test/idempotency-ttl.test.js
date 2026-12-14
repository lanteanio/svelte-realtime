import { afterEach, expect, it, vi } from 'vitest';
import { live, _resetIdempotencyStore } from '../src/server.js';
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
