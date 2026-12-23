// live.rateLimits({ maxBuckets, overflow }): option checks, what eviction may and
// may not take, and what one new caller costs at a full table.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { live, _resetRateLimits } from '../src/server.js';
import { _consumeRateLimitBucket } from '../src/server/rate-limit.js';
import { _rateLimits } from '../src/server/state.js';
import { _RPC_DISCONNECTED } from '../src/server/rpc-admission.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const WINDOW = 600_000;
const take = (tenant, id, points = 10) =>
	_consumeRateLimitBucket(tenant + '\0path\0' + id, points, WINDOW, { user: { id }, tenantId: tenant }, id).ok;
const has = (tenant, id) => _rateLimits.has(tenant + '\0path\0' + id);
function admitted(count, call) {
	let ok = 0;
	for (let i = 0; i < count; i++) {
		try { if (call(i)) ok++; } catch (err) { expect(err.code).toBe('RATE_LIMITED'); }
	}
	return ok;
}

afterEach(() => { vi.restoreAllMocks(); resetRuntimeEnv(); _resetRateLimits(); });

describe('live.rateLimits table options', () => {
	it.each([NaN, 0, -1, 1.5, Infinity, 2 ** 53, '5000', true, null])('refuses maxBuckets %s and keeps the previous config', (maxBuckets) => {
		live.rateLimits({ maxBuckets: 2 });
		expect(() => live.rateLimits({ maxBuckets })).toThrow(TypeError);
		expect(admitted(5, (i) => take('a', 'u' + i))).toBe(2);
	});

	it.each(['drop', 'EVICT', '', null, true])('refuses overflow %s', (overflow) => {
		expect(() => live.rateLimits({ overflow })).toThrow(TypeError);
	});

	it('keeps 5,000 windows and refuses new callers unless told otherwise, also after a config without the options', () => {
		for (const prepare of [() => {}, () => { live.rateLimits({ maxBuckets: 3, overflow: 'evict' }); live.rateLimits({}); }, () => { live.rateLimits({ maxBuckets: 3, overflow: 'evict' }); live.rateLimits(null); }]) {
			_resetRateLimits();
			prepare();
			expect(admitted(5010, (i) => take('a', 'u' + i))).toBe(5000);
		}
	});

	it('applies maxBuckets to live.rateLimit() without a default rule', async () => {
		live.rateLimits({ maxBuckets: 2 });
		const fn = live.rateLimit({ points: 5, window: WINDOW }, async () => 'ok');
		const ctx = (id) => ({ user: { id }, tenantId: null });
		await expect(fn(ctx('a'))).resolves.toBe('ok');
		await expect(fn(ctx('b'))).resolves.toBe('ok');
		await expect(fn(ctx('c'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		await expect(fn(ctx('a'))).resolves.toBe('ok');
	});
});

describe('overflow: evict', () => {
	it('never takes a used-up window, another tenant\'s window or a guest\'s window for a member', () => {
		live.rateLimits({ maxBuckets: 60, overflow: 'evict' });
		for (let i = 0; i < 10; i++) take('a', 'spent' + i, 1);
		for (let i = 0; i < 50; i++) take('b', 'other' + i);
		_consumeRateLimitBucket('a\0path\0__guest_1', 10, WINDOW, { user: {}, tenantId: 'a', ws: {} }, '__guest_1');
		for (let i = 0; i < 500; i++) { try { take('a', 'n' + i); } catch {} }
		for (let i = 0; i < 10; i++) {
			expect(has('a', 'spent' + i)).toBe(true);
			expect(take('a', 'spent' + i, 1)).toBe(false);
		}
		for (let i = 0; i < 50; i++) expect(has('b', 'other' + i)).toBe(true);
		expect(has('a', '__guest_1')).toBe(true);
		expect(_rateLimits.size).toBeLessThanOrEqual(60 + 12 + 1);
	});

	it('uses the same fractional limit and rotation as a charge', () => {
		let now = 0;
		setRuntimeEnv({ clock: { now: () => now, wallEpoch: () => now } });
		live.rateLimits({ maxBuckets: 1, overflow: 'evict' });
		const charge = id => _consumeRateLimitBucket(id, 1.8, 10000, { user: { id } }, id);
		expect(charge('a').ok).toBe(true);
		expect(charge('a').ok).toBe(true);
		now = 11000;
		expect(() => charge('b')).toThrow(/identities/);
		expect(charge('a').ok).toBe(false);
	});

	it('protects the current window after a duration change', () => {
		let now = 0;
		setRuntimeEnv({ clock: { now: () => now, wallEpoch: () => now } });
		live.rateLimits({ maxBuckets: 1, overflow: 'evict' });
		const charge = (id, ms) => _consumeRateLimitBucket(id, 1, ms, { user: { id } }, id);
		expect(charge('a', 1000).ok).toBe(true);
		expect(charge('a', 60000).ok).toBe(false);
		now = 1500;
		expect(() => charge('b', 60000)).toThrow(/identities/);
	});

	it('does not evict another guest for a call that already disconnected', () => {
		live.rateLimits({ maxBuckets: 1, overflow: 'evict' });
		expect(take('a', '__guest_1')).toBe(true);
		const closed = { tenantId: 'a', ws: {}, [_RPC_DISCONNECTED]: true };
		expect(() => _consumeRateLimitBucket('other', 10, WINDOW, closed, '__guest_2')).toThrow(/closed/);
		expect(has('a', '__guest_1')).toBe(true);
	});

	it('still admits new callers when the oldest windows are used up', () => {
		live.rateLimits({ maxBuckets: 500, overflow: 'evict' });
		for (let i = 0; i < 64; i++) take('a', 'spent' + i, 1);
		for (let i = 0; i < 436; i++) take('a', 'idle' + i);
		expect(admitted(200, (i) => take('a', 'late' + i))).toBeGreaterThanOrEqual(190);
	});

	it('does not walk the whole table for each new caller of a small tenant', () => {
		live.rateLimits({ maxBuckets: 1000, overflow: 'evict' });
		for (let i = 0; i < 1000; i++) take('big', 'u' + i);
		for (let i = 0; i < 50; i++) take('small', 'u' + i);
		take('small', 'warm');
		const walks = vi.spyOn(_rateLimits, Symbol.iterator);
		expect(admitted(100, (i) => take('small', 'n' + i))).toBe(100);
		// The periodic sweep may run once; eviction itself must not.
		expect(walks.mock.calls.length).toBeLessThanOrEqual(1);
	});
});
