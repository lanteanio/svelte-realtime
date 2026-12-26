import { afterEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';
import { createCircuitBreaker, CircuitBrokenError } from 'svelte-adapter-uws-extensions/breaker';
import { live, LiveError, __register, handleRpc, _prepareHmr } from '../src/server.js';
import { LIVE_ERROR_BRAND } from '../src/shared/error-brand.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { _rateLimits } from '../src/server/state.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const cleanups = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); _prepareHmr(); vi.useRealTimers(); });
function breaker() {
	const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
	cleanups.push(() => cb.destroy());
	return cb;
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

describe('circuit breaker integration', () => {
	it('requires a handler and passes through parsed legacy values', async () => {
		const schema = { _run: () => ({ typed: true, value: 42 }) };
		expect(() => live.validated(schema, null)).toThrow(/live\.validated.*handler function/);
		const read = (_ctx, value) => value;
		expect(await live.validated(schema, read)({}, '42')).toBe(42);
		expect(await live.validated({ _run: () => ({ output: null }) }, read)({}, 'raw')).toBeNull();
		class Result { get output() { return 42; } }
		expect(await live.validated({ _run: () => new Result() }, read)({}, '42')).toBe(42);
	});

	it.each([
		{ _run: async () => ({ issues: [{ message: 'invalid' }] }) },
		{ _run: () => ({}) },
		{ _run: ({ value }) => ({ typed: false, output: value }) },
		{ safeParse: data => ({ success: 'false', data }) },
		{ '~standard': { validate: () => ({}) } },
		{ _run: () => Promise.reject(new Error('schema failed')) },
		{ safeParse: () => Promise.reject(new Error('schema failed')) },
		{ '~standard': { validate: () => Promise.reject(new Error('schema failed')) } }
	])('keeps unsupported validation results out of the breaker and handler', async schema => {
		const guard = vi.fn();
		const handler = vi.fn();
		const validated = live.validated(schema, handler);
		const guarded = live.breaker({ breaker: { guard } }, validated);
		await expect(validated({}, 'input')).rejects.toMatchObject({ code: 'VALIDATION' });
		await expect(guarded({}, 'input')).rejects.toMatchObject({ code: 'VALIDATION' });
		expect(guard).not.toHaveBeenCalled();
		expect(handler).not.toHaveBeenCalled();
	});

	it.each([undefined, null, {}, { state: 'broken' }, { guard: true }, { isOpen: false }])('rejects an unsupported breaker at registration: %j', (cb) => {
		const operation = vi.fn();
		expect(() => live.breaker({ breaker: cb, fallback: [] }, operation))
			.toThrow(expect.objectContaining({ code: 'VALIDATION' }));
		expect(operation).not.toHaveBeenCalled();
	});

	it('honors the canonical guard and preserves fallback without running the handler', async () => {
		const cb = breaker();
		cb.failure(new Error('database connection failed'));
		const events = [];
		cleanups.push(setOperationalEventSink(record => events.push(record)));
		const operation = vi.fn(() => 'private result');
		const wrapped = live.breaker({ breaker: cb, name: 'database', fallback: [] }, operation);
		await expect(wrapped({})).resolves.toEqual([]);
		await expect(wrapped({})).resolves.toEqual([]);
		expect(operation).not.toHaveBeenCalled();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ event: 'breaker.open', attributes: { name: 'database', state: 'open', openObservedAt: expect.any(Number) } });
	});

	it('sends actionable availability copy without operator state on the wire', async () => {
		cleanups.push(setOperationalEventSink(() => {}));
		const ws = mockWs({ id: 'member' });
		const platform = mockPlatform();
		const cb = { isOpen: () => true };
		__register('availability/work', live(live.breaker({ breaker: cb, name: 'private-database' }, () => 'unreachable')));
		handleRpc(ws, new TextEncoder().encode(JSON.stringify({ rpc: 'availability/work', id: 'request', args: [] })).buffer, platform);
		await flush();
		const response = platform.sent.find(item => item.data?.id === 'request').data;
		expect(response).toMatchObject({ ok: false, code: 'SERVICE_UNAVAILABLE', error: 'Service is temporarily unavailable, try again shortly' });
		expect(JSON.stringify(response)).not.toMatch(/private-database|circuit|openObservedAt/);
	});

	it('records the actual handler error and resumes after the breaker resets', async () => {
		const cb = breaker();
		const failure = vi.spyOn(cb, 'failure');
		const problem = new Error('database unavailable');
		const operation = vi.fn().mockRejectedValueOnce(problem).mockResolvedValue('ready');
		const wrapped = live.breaker({ breaker: cb }, operation);
		await expect(wrapped({})).rejects.toBe(problem);
		expect(failure).toHaveBeenCalledWith(problem);
		expect(cb.state).toBe('broken');
		cb.reset();
		await expect(wrapped({})).resolves.toBe('ready');
		expect(cb.state).toBe('healthy');
	});

	it('does not mistake an unrelated guard error for an open circuit', async () => {
		const problem = new Error('invalid breaker configuration');
		const operation = vi.fn();
		const wrapped = live.breaker({ breaker: { guard() { throw problem; } }, fallback: [] }, operation);
		await expect(wrapped({})).rejects.toBe(problem);
		expect(operation).not.toHaveBeenCalled();
	});
	it('admits only the recovery probe budget and resumes after success', async () => {
		vi.useFakeTimers();
		cleanups.push(setOperationalEventSink(() => {}));
		const cb = breaker();
		cb.failure(new Error('backend down'));
		await vi.advanceTimersByTimeAsync(60000);
		let resolve;
		const operation = vi.fn(() => new Promise(done => { resolve = done; }));
		const wrapped = live.breaker({ breaker: cb, fallback: 'waiting' }, operation);
		const first = wrapped({});
		await expect(wrapped({})).resolves.toBe('waiting');
		expect(operation).toHaveBeenCalledTimes(1);
		resolve('recovered');
		await expect(first).resolves.toBe('recovered');
		expect(cb.state).toBe('healthy');
		operation.mockResolvedValue('ready');
		await expect(wrapped({})).resolves.toBe('ready');
	});

	it('reports a fresh refusal after an admitted operation and bounds its operator name', async () => {
		const events = [];
		cleanups.push(setOperationalEventSink(record => events.push(record)));
		let open = true;
		const wrapped = live.breaker({ breaker: { isOpen: () => open }, name: 'x'.repeat(200), fallback: null }, () => 'ready');
		await wrapped({});
		await wrapped({});
		open = false;
		await wrapped({});
		open = true;
		await wrapped({});
		expect(events).toHaveLength(2);
		expect(events[0].attributes.name).toHaveLength(120);
	});

	it('preserves the fallback even when both a diagnostic sink and its console fallback fail', async () => {
		cleanups.push(setOperationalEventSink(() => { throw new Error('sink unavailable'); }));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('console unavailable'); });
		cleanups.push(() => warn.mockRestore());
		const wrapped = live.breaker({ breaker: { isOpen: () => true }, fallback: () => 'waiting' }, vi.fn());
		await expect(wrapped({})).resolves.toBe('waiting');
	});

	it.each(['guard', 'isOpen'])('preserves context, variadic arguments, and asynchronous results with %s', async (api) => {
		const cb = { [api]: () => false, success: vi.fn(), failure: vi.fn() };
		const ctx = { user: { id: 'member' } };
		const operation = vi.fn(async (actual, a, b) => [actual, a, b]);
		const wrapped = live.breaker({ breaker: cb }, operation);
		await expect(wrapped(ctx, 1, 2)).resolves.toEqual([ctx, 1, 2]);
		expect(operation).toHaveBeenCalledWith(ctx, 1, 2);
		expect(cb.success).toHaveBeenCalledOnce();
		expect(cb.failure).not.toHaveBeenCalled();
	});

	it.each(['guard', 'isOpen'])('validates a directly wrapped input before %s and transforms it once', async (api) => {
		const admission = vi.fn(() => false);
		const cb = { [api]: admission, success: vi.fn(), failure: vi.fn() };
		const validate = vi.fn(value => typeof value === 'string'
			? { value: value.trim() }
			: { issues: [{ message: 'Expected a string', path: ['name'] }] });
		const schema = { '~standard': { validate } };
		const operation = vi.fn((_ctx, name, suffix) => name + suffix);
		const wrapped = live.breaker({ breaker: cb, fallback: 'fallback' }, live.validated(schema, operation));
		const ctx = { user: { id: 'member' } };

		await expect(wrapped(ctx, null, '!')).rejects.toMatchObject({
			code: 'VALIDATION', issues: [{ message: 'Expected a string', path: ['name'] }]
		});
		expect(admission).not.toHaveBeenCalled();
		expect(cb.success).not.toHaveBeenCalled();
		expect(cb.failure).not.toHaveBeenCalled();
		expect(operation).not.toHaveBeenCalled();

		await expect(wrapped(ctx, '  Jane ', '!')).resolves.toBe('Jane!');
		expect(validate).toHaveBeenCalledTimes(2);
		expect(admission).toHaveBeenCalledOnce();
		expect(operation).toHaveBeenCalledExactlyOnceWith(ctx, 'Jane', '!');
		expect(cb.success).toHaveBeenCalledOnce();
	});

	it.each(['guard', 'isOpen'])('rejects invalid input with VALIDATION before an open %s breaker returns its fallback', async (api) => {
		cleanups.push(setOperationalEventSink(() => {}));
		const admission = api === 'guard'
			? vi.fn(() => { throw new CircuitBrokenError(); })
			: vi.fn(() => true);
		const cb = { [api]: admission, success: vi.fn(), failure: vi.fn() };
		const schema = {
			'~standard': {
				validate: value => typeof value === 'string' && value.length > 0
					? { value }
					: { issues: [{ message: 'Required string', path: ['value'] }] }
			}
		};
		const operation = vi.fn(() => 'never');
		const wrapped = live.breaker({ breaker: cb, fallback: 'degraded' }, live.validated(schema, operation));

		await expect(wrapped({}, '')).rejects.toMatchObject({
			code: 'VALIDATION', issues: [{ message: 'Required string', path: ['value'] }]
		});
		expect(admission).not.toHaveBeenCalled();
		expect(operation).not.toHaveBeenCalled();

		await expect(wrapped({}, 'valid')).resolves.toBe('degraded');
		expect(admission).toHaveBeenCalledOnce();
		expect(operation).not.toHaveBeenCalled();
	});

	it('validates stacked live.validated layers directly inside live.breaker before admission and transforms once', async () => {
		const guard = vi.fn();
		const cb = { guard, success: vi.fn(), failure: vi.fn() };
		const outer = { '~standard': { validate: vi.fn(v => typeof v === 'string' ? { value: v.trim() } : { issues: [{ message: 'Must be string', path: [] }] }) } };
		const inner = { '~standard': { validate: vi.fn(v => v.length >= 3 ? { value: v.toUpperCase() } : { issues: [{ message: 'Too short', path: [] }] }) } };
		const operation = vi.fn((_ctx, val) => val + '!');
		const wrapped = live.breaker({ breaker: cb, fallback: 'fb' }, live.validated(outer, live.validated(inner, operation)));

		await expect(wrapped({}, 42)).rejects.toMatchObject({ code: 'VALIDATION', issues: [{ message: 'Must be string', path: [] }] });
		await expect(wrapped({}, ' a ')).rejects.toMatchObject({ code: 'VALIDATION', issues: [{ message: 'Too short', path: [] }] });
		expect(guard).not.toHaveBeenCalled();
		expect(operation).not.toHaveBeenCalled();

		await expect(wrapped({}, '  abc  ')).resolves.toBe('ABC!');
		expect(guard).toHaveBeenCalledOnce();
		expect(operation).toHaveBeenCalledExactlyOnceWith({}, 'ABC');
		expect(cb.success).toHaveBeenCalledOnce();
	});

	it('rejects live.scoped nested below directly wrapped live.validated inside live.breaker', () => {
		const schema = { '~standard': { validate: value => ({ value }) } };
		const scoped = live.scoped(() => true, () => 'ok');
		expect(() => live.breaker({ breaker: { isOpen: () => false } }, live.validated(schema, scoped)))
			.toThrow(expect.objectContaining({ code: 'VALIDATION' }));
	});

	it('preserves admission order when a stream wrapper encloses the input schema', async () => {
		const validate = vi.fn(() => ({ value: 'ready' }));
		const loader = live.validated({ '~standard': { validate } }, vi.fn());
		const stream = live.stream('breaker-admission-order', loader);
		const wrapped = live.breaker({ breaker: { isOpen: () => true }, fallback: 'waiting' }, stream);

		await expect(wrapped({}, undefined)).resolves.toBe('waiting');
		expect(validate).not.toHaveBeenCalled();
	});

	it.each([
		'VALIDATION',
		'INVALID_REQUEST',
		'NOT_FOUND',
		'UNAUTHENTICATED',
		'FORBIDDEN',
		'IDEMPOTENCY_KEY_REUSED',
		'PAYLOAD_TOO_LARGE',
		'PROTOCOL_MISMATCH',
		'CANCELLED',
		'TIMEOUT',
		'CONNECTION_CLOSED',
		'RATE_LIMITED',
		'TOO_MANY_UPLOADS',
		'IDEMPOTENCY_IN_PROGRESS',
		'DB_UNREACHABLE'
	])('does not count caller refusal %s against a healthy guard() breaker', async (code) => {
		const cb = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		cleanups.push(() => cb.destroy());
		const success = vi.spyOn(cb, 'success');
		const failure = vi.spyOn(cb, 'failure');
		const wrapped = live.breaker({ breaker: cb }, async () => { throw new LiveError(code, 'caller refusal'); });

		for (let i = 0; i < 5; i++) {
			await expect(wrapped({})).rejects.toMatchObject({ code });
		}
		expect(cb.state).toBe('healthy');
		expect(cb.failures).toBe(0);
		expect(success).not.toHaveBeenCalled();
		expect(failure).not.toHaveBeenCalled();
	});

	it.each([
		['non-LiveError', () => new Error('socket reset')],
		['INTERNAL', () => new LiveError('INTERNAL', 'upstream failed')],
		['INTERNAL_ERROR', () => new LiveError('INTERNAL_ERROR', 'upstream failed')],
		['SERVICE_UNAVAILABLE', () => new LiveError('SERVICE_UNAVAILABLE', 'downstream overloaded')],
		['LOCK_EXECUTION_TIMEOUT', () => new LiveError('LOCK_EXECUTION_TIMEOUT', 'holder stalled')],
		['unrelated AbortError', () => new DOMException('upstream cancelled', 'AbortError')],
		['ordinary error with a caller code', () => Object.assign(new Error('reset'), { code: 'CONFLICT' })]
	])('counts %s as a breaker failure', async (_label, makeError) => {
		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		cleanups.push(() => cb.destroy());
		const wrapped = live.breaker({ breaker: cb }, async () => { throw makeError(); });

		await expect(wrapped({})).rejects.toThrow();
		expect(cb.failures).toBe(1);
		expect(cb.state).toBe('broken');
	});

	it.each([
		['itself', (error) => error],
		['in an error of the handler', ({ code, message }) => new LiveError(code, message)]
	])('counts the refusal of another open breaker that a handler passes on %s', async (_label, passOn) => {
		const inner = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		const outer = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		cleanups.push(() => { inner.destroy(); outer.destroy(); });
		const load = live.breaker({ breaker: inner }, async () => 'rows');
		const page = live.breaker({ breaker: outer }, async (ctx) => {
			try { return await load(ctx); } catch (error) { throw passOn(error); }
		});
		await expect(page({})).resolves.toBe('rows');
		inner.failure();
		for (let i = 0; i < 2; i++) await expect(page({})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
		expect(outer.state).toBe('broken');
	});

	it('keeps rate-limit table saturation neutral for the default identity key', async () => {
		const cb = breaker();
		const wrapped = live.breaker({ breaker: cb }, live.rateLimit({ points: 1, window: 60000 }, async () => 'ok'));
		const windowStart = Date.now();
		for (let i = 0; i < 5000; i++) _rateLimits.set('breaker-capacity:' + i, { prev: 0, curr: 1, windowStart, windowMs: 60000 });
		try {
			for (let i = 0; i < 5; i++) {
				await expect(wrapped({ user: { id: 'alice' } })).rejects.toMatchObject({
					code: 'RATE_LIMITED',
					message: 'Too many concurrent rate-limit identities'
				});
			}
			expect(cb.failures).toBe(0);
			expect(cb.state).toBe('healthy');
		} finally {
			for (let i = 0; i < 5000; i++) _rateLimits.delete('breaker-capacity:' + i);
		}
	});

	it('keeps a configured anonymous bucket refusal neutral even without a socket', async () => {
		const cb = breaker();
		const wrapped = live.breaker({ breaker: cb }, live.rateLimit({ points: 1, window: 60000 }, async () => 'ok'));
		await expect(wrapped({})).resolves.toBe('ok');
		await expect(wrapped({})).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(cb.failures).toBe(0);
	});

	it.each([
		['LOCK_QUEUE_FULL', { maxWaitersPerKey: 0 }],
		['LOCK_TIMEOUT', { maxWaitMs: 1 }]
	])('keeps waiting callers neutral when the lock refuses with %s', async (code, config) => {
		vi.useFakeTimers();
		const cb = breaker();
		let finish;
		const handler = vi.fn(() => new Promise(resolve => { finish = resolve; }));
		const guarded = live.breaker({ breaker: cb }, live.lock({ key: 'held', ...config }, handler));
		const holder = guarded({});
		await flush();
		try {
			for (let i = 0; i < 5; i++) {
				const refusal = expect(guarded({})).rejects.toMatchObject({ code });
				await Promise.all([refusal, vi.advanceTimersByTimeAsync(1)]);
			}
			expect(handler).toHaveBeenCalledOnce();
			expect(cb.failures).toBe(0);
			expect(cb.state).toBe('healthy');
		} finally {
			finish();
			await holder;
		}
	});

	it('counts a lock holder missing its execution deadline', async () => {
		vi.useFakeTimers();
		const cb = breaker();
		let finish;
		const held = live.lock({ key: 'slow', maxExecutionMs: 20 }, () => new Promise(resolve => { finish = resolve; }));
		const timedOut = expect(live.breaker({ breaker: cb }, held)({})).rejects.toMatchObject({ code: 'LOCK_EXECUTION_TIMEOUT' });
		await vi.advanceTimersByTimeAsync(20);
		finish();
		await timedOut;
		expect(cb.failures).toBe(1);
		expect(cb.state).toBe('broken');
	});

	it('returns the probing slot neutrally when guard() returns a release function', async () => {
		let state = 'probing';
		let slots = 1;
		let generation = 1;
		const releaseSpy = vi.fn();
		const cb = {
			get isHealthy() { return state === 'healthy'; },
			guard() {
				if (state === 'healthy') return () => {};
				if (state === 'probing' && slots > 0) {
					slots--;
					const gen = generation;
					let done = false;
					return () => {
						releaseSpy();
						if (done) return;
						done = true;
						if (state === 'probing' && generation === gen) slots++;
					};
				}
				throw new CircuitBrokenError();
			},
			success: vi.fn(() => { state = 'healthy'; generation++; slots = 0; }),
			failure: vi.fn(() => { state = 'broken'; generation++; slots = 0; })
		};

		let failAsCaller = true;
		const wrapped = live.breaker({ breaker: cb }, async () => {
			if (failAsCaller) throw new LiveError('NOT_FOUND', 'missing row');
			return 'recovered';
		});

		// Caller refusal during probing returns the probe slot without calling success() or failure().
		await expect(wrapped({})).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(releaseSpy).toHaveBeenCalledOnce();
		expect(cb.success).not.toHaveBeenCalled();
		expect(cb.failure).not.toHaveBeenCalled();
		expect(state).toBe('probing');
		expect(slots).toBe(1);

		// The very next caller gets the returned probe slot and closes the breaker on success.
		failAsCaller = false;
		await expect(wrapped({})).resolves.toBe('recovered');
		expect(cb.success).toHaveBeenCalledOnce();
		expect(state).toBe('healthy');
	});

	it('keeps the caller LiveError when a custom release function throws', async () => {
		const cb = {
			guard: () => () => { throw new Error('release bug'); },
			success: vi.fn(),
			failure: vi.fn()
		};
		const wrapped = live.breaker({ breaker: cb }, async () => { throw new LiveError('NOT_FOUND', 'no such item'); });
		await expect(wrapped({})).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'no such item' });
		expect(cb.failure).not.toHaveBeenCalled();
	});

	it('falls back to recording failure while probing when guard() returns no release function', async () => {
		vi.useFakeTimers();
		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 1000 });
		cleanups.push(() => cb.destroy());
		// Older breakers admit without handing back a release function.
		const guard = cb.guard;
		cb.guard = (key) => { guard.call(cb, key); };
		cb.failure(new Error('backend down'));
		await vi.advanceTimersByTimeAsync(1000);
		expect(cb.state).toBe('probing');

		const wrapped = live.breaker({ breaker: cb }, async () => { throw new LiveError('NOT_FOUND', 'missing'); });
		await expect(wrapped({})).rejects.toMatchObject({ code: 'NOT_FOUND' });
		// Re-broken (and reset timer re-armed) rather than wedged in probing with 0 slots.
		expect(cb.state).toBe('broken');
		await vi.advanceTimersByTimeAsync(1000);
		expect(cb.state).toBe('probing');
	});

	it('skips failure on a void-returning guard() when admitted healthy even if another call transitions the breaker to probing', async () => {
		vi.useFakeTimers();
		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 1000 });
		cleanups.push(() => cb.destroy());
		const failure = vi.spyOn(cb, 'failure');
		let finishHealthyCall;
		let finishProbe;
		const wrapped = live.breaker({ breaker: cb }, (_ctx, role) => new Promise((res, rej) => {
			if (role === 'healthy') finishHealthyCall = () => rej(new LiveError('NOT_FOUND', 'missing'));
			else finishProbe = () => res('probe-ok');
		}));

		// Call A is admitted while healthy (no probe slot held).
		const healthyCall = wrapped({}, 'healthy');
		// Another call breaks the breaker and time advances to probing; Call B takes the probe slot.
		cb.failure(new Error('unrelated outage'));
		await vi.advanceTimersByTimeAsync(1000);
		expect(cb.state).toBe('probing');
		const probeCall = wrapped({}, 'probe');
		failure.mockClear();

		// Call A finishes with NOT_FOUND: must NOT call failure() or abort Call B's probe.
		finishHealthyCall();
		await expect(healthyCall).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(failure).not.toHaveBeenCalled();
		expect(cb.state).toBe('probing');

		// Call B succeeds and closes the circuit cleanly.
		finishProbe();
		await expect(probeCall).resolves.toBe('probe-ok');
		expect(cb.state).toBe('healthy');
	});

	it('skips failure on a void-returning guard() when a concurrent probe closes the breaker before a second probe throws a caller refusal', async () => {
		vi.useFakeTimers();
		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 1000, probeConcurrency: 2 });
		cleanups.push(() => cb.destroy());
		cb.failure(new Error('backend down'));
		await vi.advanceTimersByTimeAsync(1000);
		expect(cb.state).toBe('probing');

		const failure = vi.spyOn(cb, 'failure');
		let finishA, finishB;
		const wrapped = live.breaker({ breaker: cb }, (_ctx, which) => new Promise((res, rej) => {
			if (which === 'a') finishA = () => res('recovered');
			else finishB = () => rej(new LiveError('NOT_FOUND', 'missing'));
		}));
		const probeA = wrapped({}, 'a');
		const probeB = wrapped({}, 'b');

		finishA();
		await expect(probeA).resolves.toBe('recovered');
		expect(cb.state).toBe('healthy');

		finishB();
		await expect(probeB).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(failure).not.toHaveBeenCalled();
		expect(cb.state).toBe('healthy');
	});

	it('falls back to failure without masking the caller LiveError when isHealthy getter throws, and recognizes branded LiveErrors', async () => {
		const throwingHealthy = {
			guard: vi.fn(),
			get isHealthy() { throw new Error('getter failed'); },
			success: vi.fn(),
			failure: vi.fn()
		};
		const wrappedThrowing = live.breaker({ breaker: throwingHealthy }, async () => { throw new LiveError('NOT_FOUND', 'gone'); });
		await expect(wrappedThrowing({})).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'gone' });
		expect(throwingHealthy.failure).toHaveBeenCalledOnce();

		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		cleanups.push(() => cb.destroy());
		class DualLiveError extends Error {
			constructor(code, message) { super(message); this.code = code; }
		}
		DualLiveError.prototype[LIVE_ERROR_BRAND] = true;
		const branded = new DualLiveError('NOT_FOUND', 'cross-realm not found');
		const wrappedBranded = live.breaker({ breaker: cb }, async () => { throw branded; });
		await expect(wrappedBranded({})).rejects.toBe(branded);
		expect(cb.failures).toBe(0);
		expect(cb.state).toBe('healthy');
	});

	it('keeps recording handler failures on a void-returning guard() without isHealthy and on legacy isOpen() breakers', async () => {
		const bareGuard = { guard: vi.fn(), success: vi.fn(), failure: vi.fn() };
		const legacy = { isOpen: vi.fn(() => false), success: vi.fn(), failure: vi.fn() };
		const wrappedGuard = live.breaker({ breaker: bareGuard }, async () => { throw new LiveError('NOT_FOUND', 'missing'); });
		const wrappedLegacy = live.breaker({ breaker: legacy }, async () => { throw new LiveError('NOT_FOUND', 'missing'); });

		await expect(wrappedGuard({})).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await expect(wrappedLegacy({})).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(bareGuard.failure).toHaveBeenCalledOnce();
		expect(legacy.failure).toHaveBeenCalledOnce();
	});

});

it('types both supported breaker APIs and rejects unsupported shapes', { timeout: 30000 }, () => {
	const file = resolve(import.meta.dirname, 'breaker-consumer.ts').replaceAll('\\', '/');
	const source = `
import { live } from '../src/server.js';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
const handler = (_ctx: unknown, value: number) => value;
live.breaker({ breaker: createCircuitBreaker() }, handler);
live.breaker({ breaker: { guard() {}, success() {}, failure(_error: Error) {} } }, handler);
live.breaker({ breaker: { guard: () => () => {}, isHealthy: true, success() {}, failure(_error: Error) {} } }, handler);
live.breaker({ breaker: { isOpen: () => true }, fallback: 0 }, handler);
// @ts-expect-error an empty object cannot enforce circuit admission
live.breaker({ breaker: {} }, handler);
// @ts-expect-error a state property alone does not admit recovery probes
live.breaker({ breaker: { state: 'broken' } }, handler);
// @ts-expect-error guard must be callable
live.breaker({ breaker: { guard: true } }, handler);
// @ts-expect-error isOpen must return a boolean
live.breaker({ breaker: { isOpen: () => 'open' } }, handler);
// @ts-expect-error null is not a breaker
live.breaker({ breaker: null }, handler);
`;
	const options = {
		noEmit: true, strict: true, skipLibCheck: true,
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler
	};
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (name, ...args) => name === file
		? ts.createSourceFile(name, source, options.target, true)
		: getSourceFile(name, ...args);
	const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host))
		.map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '));
	expect(diagnostics).toEqual([]);
});

// Rejections nobody handles while `run` and the turns after it execute.
async function unhandledDuring(run) {
	const seen = [];
	const note = (err) => seen.push(err);
	process.on('unhandledRejection', note);
	try {
		await run();
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		process.off('unhandledRejection', note);
	}
	return seen;
}

describe('a breaker whose success() and failure() are async', () => {
	it.each([
		['guard', () => ({ guard: () => () => {} })],
		['isOpen', () => ({ isOpen: () => false })]
	])('drops their rejection with %s', async (_api, admit) => {
		// Plain functions: a vi.fn() mock observes the promise it returns.
		const calls = [];
		const success = async () => { calls.push('success'); throw new Error('breaker store offline'); };
		const failure = async () => { calls.push('failure'); throw new Error('breaker store offline'); };
		const fine = live.breaker({ breaker: { ...admit(), success, failure } }, async () => 'fine');
		const broken = live.breaker({ breaker: { ...admit(), success, failure } }, async () => { throw new Error('database down'); });
		const unhandled = await unhandledDuring(async () => {
			expect(await fine({})).toBe('fine');
			await expect(broken({})).rejects.toThrow('database down');
		});
		expect(calls).toEqual(['success', 'failure']);
		expect(unhandled).toEqual([]);
	});

	it('drops the rejection of an async release function', async () => {
		let released = 0;
		const breaker = { guard: () => async () => { released++; throw new Error('breaker store offline'); } };
		const refused = live.breaker({ breaker }, async () => { throw new LiveError('FORBIDDEN', 'not yours'); });
		const unhandled = await unhandledDuring(() => expect(refused({})).rejects.toMatchObject({ code: 'FORBIDDEN' }));
		expect(released).toBe(1);
		expect(unhandled).toEqual([]);
	});
});

describe('a breaker that does not answer at once', () => {
	it.each(['guard', 'isOpen'])('is refused where it is declared: async %s()', (api) => {
		expect(() => live.breaker({ breaker: { [api]: async () => false } }, async () => 'fine')).toThrow(new RegExp('live\\.breaker: ' + api + ' must be a synchronous function'));
	});

	it.each(['guard', 'isOpen'])('fails the call when %s() returns a promise, and handles that promise', async (api) => {
		let ran = 0;
		const guarded = live.breaker({ breaker: { [api]: () => Promise.reject(new Error('breaker store offline')) } }, async () => { ran++; });
		const unhandled = await unhandledDuring(() => expect(guarded({})).rejects.toThrow('live.breaker: ' + api + ' returned a promise'));
		expect(ran).toBe(0);
		expect(unhandled).toEqual([]);
	});
});
