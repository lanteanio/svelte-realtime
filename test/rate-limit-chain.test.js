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

	it.each([
		[{ points: 1, interval: 60000 }, /interval.*window/],
		[Object.assign(Object.create({ get store() { return 'redis'; } }), { points: 1, window: 60000 }), /store/],
		[{ points: 1, window: 60000, store: 'redis' }, /store/],
		[{ points: 1, window: 60000, key: 'id' }, /key/],
		[{ points: 1 }, /window/],
		[{ window: 60000 }, /points/],
		...['60s', '60000', 0, -1, NaN, Infinity].flatMap(value => [
			[{ points: 1, window: value }, /window/],
			[{ points: value, window: 60000 }, /points/]
		])
	])('rejects invalid limits before registration or bucket creation (%j)', async (rule, reason) => {
		const handler = vi.fn(() => 'ok');
		expect(() => live.rateLimit(rule, handler)).toThrow(reason);
		const client = env.connect({ id: 'member' });
		await expect(client.call('limits/write')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(handler).not.toHaveBeenCalled();
		expect(_rateLimits.size).toBe(0);
	});

	it('charges exactly one call under a valid rule and snapshots the validated values', async () => {
		const rule = { points: 1, window: 60000 };
		env.register('limits', { write: live.rateLimit(rule, () => 'ok') });
		rule.window = NaN;
		const client = env.connect({ id: 'member' });
		await expect(client.call('limits/write')).resolves.toBe('ok');
		await expect(client.call('limits/write')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(_rateLimits.size).toBe(1);
	});

	it.each([NaN, Infinity])('rejects non-finite registry limits (%s)', value => {
		expect(() => live.rateLimits({ default: { points: value, window: 100 } })).toThrow(/points/);
		expect(() => live.rateLimits({ overrides: { 'items/get': { points: 1, window: value } } })).toThrow(/window/);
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
		// Empty @reg pre-charge bucket was removed on refund for the admitted admin.
		expect([..._rateLimits.keys()].some(k => k.includes('@reg\0admin/action\0admin-1'))).toBe(false);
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

	it('purges pre-charged @reg buckets for a forgotten tenant user', async () => {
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

	it('isolates unscoped @reg pre-charge buckets from a tenant named __reg and keeps forget scoped', async () => {
		_setTenantResolver(u => u?.org ?? null);
		live.rateLimits({ default: { points: 2, window: 60_000 } });
		env.register('iso', {
			act: live.scoped(ctx => ctx.user?.org === '__reg', live.rateLimit({ points: 4, window: 60_000 }, async () => 'ok'))
		});

		const unscoped = env.connect({ id: 'u1', org: null });
		const regTenant = env.connect({ id: 'u1', org: '__reg' });

		// Unscoped user exhausts the default pre-charge bucket (2 refusals -> RATE_LIMITED).
		await expect(unscoped.call('iso/act')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(unscoped.call('iso/act')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(unscoped.call('iso/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Tenant '__reg' user 'u1' is completely unaffected and gets all 4 inner points.
		for (let i = 0; i < 4; i++) expect(await regTenant.call('iso/act')).toBe('ok');
		await expect(regTenant.call('iso/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Forgetting tenant '__reg' must NOT erase unscoped user u1's pre-charge bucket.
		await live.forget('u1', { tenantId: '__reg' });
		await expect(unscoped.call('iso/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(await regTenant.call('iso/act')).toBe('ok');
	});

	it('keeps pre-charge when a custom inner key resolver throws, and charges once when it succeeds', async () => {
		live.rateLimits({ default: { points: 2, window: 60_000 } });
		env.register('keyfn', {
			act: live.scoped(
				() => true,
				live.rateLimit({ points: 4, window: 60_000, key: ctx => ctx.user.orgKey.trim() }, async () => 'ok')
			)
		});

		// Missing orgKey makes keyFn throw -> pre-charge is NOT refunded, capped at 2.
		const broken = env.connect({ id: 'u-broken' });
		await expect(broken.call('keyfn/act')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		await expect(broken.call('keyfn/act')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		await expect(broken.call('keyfn/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Valid orgKey refunds pre-charge and uses custom key bucket (4 calls).
		const valid = env.connect({ id: 'u-valid', orgKey: ' org-1 ' });
		for (let i = 0; i < 4; i++) expect(await valid.call('keyfn/act')).toBe('ok');
		await expect(valid.call('keyfn/act')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('handles live.idempotent cache hits, lock ctx clones, stacked inner limiters, binary RPC, and window rotation refunds', async () => {
		live.rateLimits({ default: { points: 2, window: 60_000 } });
		let runs = 0;
		env.register('edge', {
			idem: live.idempotent({ keyFrom: (_ctx, k) => k }, live.rateLimit({ points: 4, window: 60_000 }, async () => ++runs)),
			lockClone: live.lock({ key: 'lk', maxExecutionMs: 5000 }, live.rateLimit({ points: 4, window: 60_000 }, async () => 'cloned')),
			stacked: live.scoped(
				() => true,
				live.rateLimit({ points: 5, window: 60_000, key: () => 'k1' }, live.rateLimit({ points: 3, window: 60_000, key: () => 'k2' }, async () => 'stacked'))
			),
			bin: live.binary(live.scoped(ctx => ctx.user?.role === 'admin', live.rateLimit({ points: 4, window: 60_000 }, async (_ctx, buf) => buf.byteLength)))
		});

		// Idempotent: fresh calls reach inner limiter (4 allowed); replayed cache hits stay bounded by registry default (2).
		const cIdem = env.connect({ id: 'u-idem' });
		expect(await cIdem.call('edge/idem', 'k1')).toBe(1);
		expect(await cIdem.call('edge/idem', 'k1')).toBe(1); // replay 1 -> charged to @reg
		expect(await cIdem.call('edge/idem', 'k1')).toBe(1); // replay 2 -> charged to @reg
		await expect(cIdem.call('edge/idem', 'k1')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Lock with maxExecutionMs clones ctx via { ...ctx }; symbol refund still works so all 4 calls succeed.
		const cLock = env.connect({ id: 'u-lock-clone' });
		for (let i = 0; i < 4; i++) expect(await cLock.call('edge/lockClone')).toBe('cloned');
		await expect(cLock.call('edge/lockClone')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Stacked inner limiters refund @reg exactly once (no double decrement) and enforce inner limit 3.
		const cStack = env.connect({ id: 'u-stack' });
		for (let i = 0; i < 3; i++) expect(await cStack.call('edge/stacked')).toBe('stacked');
		await expect(cStack.call('edge/stacked')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

		// Binary RPC (0x00) enforces registry pre-charge on refused live.scoped and refunds for admitted admin.
		const bGuest = env.connect({ id: 'u-bguest', role: 'guest' });
		await expect(bGuest.binary('edge/bin', new Uint8Array([1, 2]))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(bGuest.binary('edge/bin', new Uint8Array([1, 2]))).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(bGuest.binary('edge/bin', new Uint8Array([1, 2]))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		const bAdmin = env.connect({ id: 'u-badmin', role: 'admin' });
		for (let i = 0; i < 4; i++) expect(await bAdmin.binary('edge/bin', new Uint8Array([1, 2, 3]))).toBe(3);
		await expect(bAdmin.binary('edge/bin', new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	});

	it('refunds a pre-charged slot cleanly across a single window rotation', async () => {
		vi.useFakeTimers();
		live.rateLimits({ default: { points: 2, window: 1000 } });
		const resolvers = [];
		env.register('rot', {
			act: live.scoped(
				() => new Promise(r => { resolvers.push(() => r(true)); }),
				live.rateLimit({ points: 5, window: 1000 }, async () => 'ok')
			)
		});

		const client = env.connect({ id: 'u-rot' });
		const p1 = client.call('rot/act');
		await vi.advanceTimersByTimeAsync(1100);
		// Second call rotates windowStart += 1000 while p1 is still awaiting the predicate.
		const p2 = client.call('rot/act');
		await vi.advanceTimersByTimeAsync(0);
		expect(resolvers).toHaveLength(2);
		resolvers[0]();
		resolvers[1]();
		await Promise.all([p1, p2]);
		expect([..._rateLimits.keys()].some(k => k.includes('@reg\0rot/act\0u-rot'))).toBe(false);
	});

	it('clears stream admission tracking immediately once all admissions for ctx are taken', () => {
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
