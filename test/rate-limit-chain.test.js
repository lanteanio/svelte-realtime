import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, LiveError, _resetRateLimits, _resetForget, _resetIdempotencyStore } from '../src/server.js';
import { _rateLimits } from '../src/server/state.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { _recordStreamAdmission, _takeStreamAdmission, _endStreamAdmissions } from '../src/server/stream-admission.js';
import { createTestEnv } from '../src/testing.js';

describe('live.rateLimits with inner live.rateLimit below outer wrappers', () => {
	let env;

	beforeEach(() => {
		_resetRateLimits();
		_resetForget();
		_resetIdempotencyStore();
		_resetTenantResolver();
		env = createTestEnv();
	});

	afterEach(() => {
		vi.useRealTimers();
		env?.cleanup();
		_resetRateLimits();
		_resetForget();
		_resetIdempotencyStore();
		_resetTenantResolver();
	});

	it('bounds calls refused by live.scoped above live.rateLimit while charging admitted calls once', async () => {
		let predicateCalls = 0;
		const isOrgAdmin = (ctx) => {
			predicateCalls++;
			return ctx.user?.role === 'admin';
		};

		live.rateLimits({ default: { points: 3, window: 60_000 } });
		env.register('admin', {
			action: live.scoped(isOrgAdmin, live.rateLimit({ points: 5, window: 60_000 }, async () => 'ok'))
		});

		const guest = env.connect({ id: 'guest-1', role: 'guest' });
		const codes = [];
		for (let i = 0; i < 8; i++) {
			try {
				await guest.call('admin/action');
				codes.push('OK');
			} catch (err) {
				codes.push(err.code);
			}
		}
		// Calls 1..3 run isOrgAdmin and fail FORBIDDEN; calls 4..8 are rejected by
		// the registry limiter BEFORE isOrgAdmin runs.
		expect(codes).toEqual([
			'FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN',
			'RATE_LIMITED', 'RATE_LIMITED', 'RATE_LIMITED', 'RATE_LIMITED', 'RATE_LIMITED'
		]);
		expect(predicateCalls).toBe(3);

		// Admitted caller reaches inner live.rateLimit(5): pre-charge is refunded,
		// so all 5 calls succeed even though registry default is 3, and call 6 hits
		// the inner 5-point limit.
		const admin = env.connect({ id: 'admin-1', role: 'admin' });
		for (let i = 0; i < 5; i++) {
			expect(await admin.call('admin/action')).toBe('ok');
		}
		await expect(admin.call('admin/action')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		// Empty __reg pre-charge bucket was removed on refund for the admitted admin.
		expect([..._rateLimits.keys()].some(k => k.includes('__reg\0admin/action\0admin-1'))).toBe(false);
	});

	it('caps concurrent async bursts rejected by live.scoped above live.rateLimit', async () => {
		let predicateCalls = 0;
		const isOrgAdmin = async (ctx) => {
			predicateCalls++;
			await new Promise(r => setTimeout(r, 15));
			return ctx.user?.role === 'admin';
		};

		live.rateLimits({ default: { points: 3, window: 60_000 } });
		env.register('burst', {
			action: live.scoped(isOrgAdmin, live.rateLimit({ points: 5, window: 60_000 }, async () => 'ok'))
		});

		const guest = env.connect({ id: 'burst-guest', role: 'guest' });
		const results = await Promise.allSettled(
			Array.from({ length: 10 }, () => guest.call('burst/action'))
		);
		const codes = results.map(r => r.status === 'rejected' ? r.reason.code : 'OK');
		expect(codes.filter(c => c === 'FORBIDDEN')).toHaveLength(3);
		expect(codes.filter(c => c === 'RATE_LIMITED')).toHaveLength(7);
		expect(predicateCalls).toBe(3);
	});

	it('bounds invalid live.validated calls and open-breaker fallbacks above inner live.rateLimit', async () => {
		let schemaCalls = 0;
		const schema = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate: (v) => {
					schemaCalls++;
					return v?.valid ? { value: v } : { issues: [{ message: 'bad' }] };
				}
			}
		};
		let breakerOpen = true;
		const cb = { isOpen: () => breakerOpen };

		live.rateLimits({ default: { points: 2, window: 60_000 } });
		env.register('wrap', {
			validated: live.validated(schema, live.rateLimit({ points: 4, window: 60_000 }, async () => 'ok')),
			breaker: live.breaker({ breaker: cb, fallback: 'fb' }, live.rateLimit({ points: 4, window: 60_000 }, async () => 'live'))
		});

		const badClient = env.connect({ id: 'u-bad' });
		for (let i = 0; i < 2; i++) {
			await expect(badClient.call('wrap/validated', { valid: false })).rejects.toMatchObject({ code: 'VALIDATION' });
		}
		await expect(badClient.call('wrap/validated', { valid: false })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(schemaCalls).toBe(2);

		const goodClient = env.connect({ id: 'u-good' });
		for (let i = 0; i < 4; i++) {
			expect(await goodClient.call('wrap/validated', { valid: true })).toBe('ok');
		}
		await expect(goodClient.call('wrap/validated', { valid: true })).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Open breaker returns fallback without reaching inner limiter -> bounded by registry default (2).
		const fbClient = env.connect({ id: 'u-fb' });
		expect(await fbClient.call('wrap/breaker')).toBe('fb');
		expect(await fbClient.call('wrap/breaker')).toBe('fb');
		await expect(fbClient.call('wrap/breaker')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Closed breaker reaches inner limiter -> refunds pre-charge and allows all 4.
		breakerOpen = false;
		const okClient = env.connect({ id: 'u-ok' });
		for (let i = 0; i < 4; i++) {
			expect(await okClient.call('wrap/breaker')).toBe('live');
		}
		await expect(okClient.call('wrap/breaker')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('bounds lock timeouts and skips registry when live.rateLimit is outermost or exempt', async () => {
		let lockCalls = 0;
		const failingLock = { withLock: async () => { lockCalls++; throw new LiveError('LOCK_TIMEOUT', 'busy'); } };
		live.rateLimits({
			default: { points: 2, window: 60_000 },
			exempt: ['ex/free']
		});
		env.register('ex', {
			locked: live.lock({ lock: failingLock, key: 'k' }, live.rateLimit({ points: 5, window: 60_000 }, async () => 'ok')),
			outer: live.rateLimit({ points: 4, window: 60_000 }, async () => 'ok'),
			free: live.scoped(() => false, live.rateLimit({ points: 1, window: 60_000 }, async () => 'ok'))
		});

		const c1 = env.connect({ id: 'u-lock' });
		await expect(c1.call('ex/locked')).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
		await expect(c1.call('ex/locked')).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });
		await expect(c1.call('ex/locked')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(lockCalls).toBe(2);

		const c2 = env.connect({ id: 'u-outer' });
		for (let i = 0; i < 4; i++) expect(await c2.call('ex/outer')).toBe('ok');
		await expect(c2.call('ex/outer')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		const c3 = env.connect({ id: 'u-free' });
		for (let i = 0; i < 5; i++) {
			await expect(c3.call('ex/free')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
	});

	it('purges pre-charged __reg buckets for a forgotten tenant user', async () => {
		_setTenantResolver(u => u?.org ?? null);
		live.rateLimits({ default: { points: 2, window: 60_000 } });
		env.register('t', {
			act: live.scoped(() => false, live.rateLimit({ points: 5, window: 60_000 }, async () => 'ok'))
		});

		const uA = env.connect({ id: 'u1', org: 'acme' });
		const uB = env.connect({ id: 'u1', org: 'globex' });
		for (let i = 0; i < 2; i++) {
			await expect(uA.call('t/act')).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(uB.call('t/act')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		await expect(uA.call('t/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		await expect(uB.call('t/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		await live.forget('u1', { tenantId: 'acme' });
		// acme's pre-charge bucket was erased; globex's stays intact.
		await expect(uA.call('t/act')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(uB.call('t/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('clears stream admission tracking cleanly when a subscribe settles', () => {
		const ctx = {};
		const owner = () => {};
		const args = ['a'];
		_recordStreamAdmission(ctx, owner, args);
		expect(_takeStreamAdmission(ctx, owner, args)).toBe(true);
		expect(_takeStreamAdmission(ctx, owner, args)).toBe(false);
		_endStreamAdmissions(ctx);
		// Calling _endStreamAdmissions again is idempotent and does not underflow.
		_endStreamAdmissions(ctx);
		expect(_takeStreamAdmission(ctx, owner, args)).toBe(false);
	});
});
