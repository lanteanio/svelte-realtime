// live.breaker records the function it wraps as `__wrappedFn`, like every
// other wrapper, so the code that walks a wrapper chain sees through it:
// registration stamps the RPC path onto rate-limit and idempotency layers
// inside a breaker, the route record reads the options of the live() function
// it wraps, and a deprecation or volatile marker below it is found. The
// registry default limiter bypasses an outermost limiter and pre-charges an
// inner limiter so calls rejected above it stay bounded while admitted calls
// are charged once. Driven through the adapter's real test server.

import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';

let api, admission, server;
const sockets = [];
let nextId = 0;
const closed = { isOpen: () => false };

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	admission = await import('../src/server/rpc-admission.js');
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) ws.close();
	await server?.close();
	server = null;
	vi.restoreAllMocks();
});

/** @param {Record<string, any>} modules @param {string[]} [identities] */
async function start(modules, identities = []) {
	for (const [path, fn] of Object.entries(modules)) api.__register(path, fn);
	const hooks = api.realtime();
	let opened = 0;
	server = await createTestServer({ handler: {
		...hooks,
		open(ws, ctx) {
			Object.assign(ws.getUserData(), { id: identities[opened++] ?? 'alice' });
			return hooks.open?.(ws, ctx);
		}
	} });
}

async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const client = { ws, replies: new Map(), pending: new Map() };
	ws.addEventListener('message', (event) => {
		const frame = JSON.parse(String(event.data));
		if (frame.topic !== '__rpc') return;
		const reply = client.pending.get(frame.event);
		if (reply) reply(frame.data);
		else client.replies.set(frame.event, frame.data);
	});
	sockets.push(ws);
	await once(ws, 'open', { signal: AbortSignal.timeout(1000) });
	return client;
}

/** @param {any} client @param {string} rpc @param {Record<string, any>} [extra] */
async function request(client, rpc, extra = {}) {
	const id = 'r' + nextId++;
	let timer, closed;
	try {
		return await new Promise((resolve, reject) => {
			closed = () => reject(new Error('Socket closed before reply to ' + rpc));
			client.ws.addEventListener('close', closed);
			timer = setTimeout(() => reject(new Error('No reply to ' + rpc + ' (' + id + ')')), 1000);
			client.pending.set(id, resolve);
			client.ws.send(JSON.stringify({ rpc, id, args: [], ...extra }));
		});
	} finally {
		clearTimeout(timer);
		client.ws.removeEventListener('close', closed);
		client.pending.delete(id);
	}
}

describe('live.breaker as a link in a wrapper chain', () => {
	it('keeps a rate limit inside a breaker per RPC path', async () => {
		const limited = (answer) => api.live.breaker({ breaker: closed }, api.live.rateLimit({ points: 1, window: 60000 }, async () => answer));
		await start({ 'rl/one': limited('one'), 'rl/two': limited('two') });
		const client = await connect();
		expect(await request(client, 'rl/one')).toMatchObject({ ok: true, data: 'one' });
		expect(await request(client, 'rl/two')).toMatchObject({ ok: true, data: 'two' });
		expect(await request(client, 'rl/one')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	});

	it('keeps idempotency records inside a breaker per RPC path', async () => {
		const runs = [];
		const once = (answer) => api.live.breaker({ breaker: closed }, api.live.idempotent({}, async () => { runs.push(answer); return answer; }));
		await start({ 'once/one': once('one'), 'once/two': once('two') });
		const client = await connect();
		expect(await request(client, 'once/one', { idempotencyKey: 'k1' })).toMatchObject({ ok: true, data: 'one' });
		expect(await request(client, 'once/two', { idempotencyKey: 'k1' })).toMatchObject({ ok: true, data: 'two' });
		expect(await request(client, 'once/one', { idempotencyKey: 'k1' })).toMatchObject({ ok: true, data: 'one' });
		expect(runs).toEqual(['one', 'two']);
	});

	it('finds a deprecation marker below a breaker and another wrapper', async () => {
		await start({
			'dep/old': api.live.breaker({ breaker: closed }, api.live.rateLimit({ points: 100, window: 60000 }, api.live.deprecate(async () => 'x', { since: '0.6', use: 'dep/new' })))
		});
		const client = await connect();
		expect((await request(client, 'dep/old')).deprecation).toEqual({ path: 'dep/old', since: '0.6', use: 'dep/new' });
		expect((await request(client, 'dep/old')).deprecation).toBeUndefined();
	});

	it('finds a volatile marker below a breaker', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const ran = [];
		await start({
			'vol/move': api.live.breaker({ breaker: closed }, api.live.volatile(async () => { ran.push('move'); })),
			'vol/plain': api.live.breaker({ breaker: closed }, api.live(async () => { ran.push('plain'); }))
		});
		const client = await connect();
		client.ws.send(JSON.stringify({ rpc: 'vol/move', args: [] }));
		client.ws.send(JSON.stringify({ rpc: 'vol/plain', args: [] }));
		await vi.waitFor(() => expect([...ran].sort()).toEqual(['move', 'plain']));
		const unmarked = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('rpc.volatile.unmarked'));
		expect(unmarked).toHaveLength(1);
		expect(unmarked[0]).toContain('vol/plain');
	});

	it('applies the route options of the live() function inside a breaker', async () => {
		await start({ 'route/limited': api.live.breaker({ breaker: closed }, api.live(async () => 'x', { perRouteConcurrent: 2 })) });
		expect(admission._rpcAdmissionSnapshot().routes['route/limited']).toMatchObject({ cap: 2 });
	});

	it('fires ctx.abortSignal at the timeout of the live() function inside a breaker', async () => {
		const waitForAbort = async (ctx) => {
			const signal = ctx.abortSignal;
			return new Promise((resolve) => {
				const timer = setTimeout(() => resolve('still running'), 3000);
				signal.addEventListener('abort', () => { clearTimeout(timer); resolve('aborted'); }, { once: true });
			});
		};
		await start({ 'route/slow': api.live.breaker({ breaker: closed }, api.live(waitForAbort, { timeout: 200 })) });
		expect(await request(await connect(), 'route/slow')).toMatchObject({ ok: true, data: 'aborted' });
	});
});

describe('the live.rateLimits registry default with a limiter inside the chain', () => {
	const permissive = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };

	/** Call `path` until it is refused, at most `max` times; returns how many calls were admitted. */
	async function admitted(client, path, max) {
		for (let i = 0; i < max; i++) {
			const reply = await request(client, path, { args: [{}] });
			if (!reply.ok) {
				expect(reply.code).toBe('RATE_LIMITED');
				return i;
			}
		}
		return max;
	}

	it('charges each call once to the inner limiter, below live.breaker or live.validated', async () => {
		api.live.rateLimits({ default: { points: 2, window: 60000 } });
		await start({
			'limit/breaker': api.live.breaker({ breaker: closed }, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'limit/validated': api.live.validated(permissive, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'limit/scoped': api.live.scoped(() => true, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'limit/lock': api.live.lock('k', api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'limit/idempotent': api.live.idempotent({}, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'limit/nested-keys': api.live.rateLimit({ points: 4, window: 60000, key: () => 'outer' }, api.live.rateLimit({ points: 3, window: 60000, key: () => 'inner' }, async () => 'ok')),
			'limit/breaker-plain': api.live.breaker({ breaker: closed }, api.live(async () => 'ok')),
			'limit/validated-plain': api.live.validated(permissive, api.live(async () => 'ok')),
			'limit/plain': api.live(async () => 'ok')
		});
		const client = await connect();
		expect(await admitted(client, 'limit/breaker', 8)).toBe(5);
		expect(await admitted(client, 'limit/validated', 8)).toBe(5);
		expect(await admitted(client, 'limit/scoped', 8)).toBe(5);
		expect(await admitted(client, 'limit/lock', 8)).toBe(5);
		expect(await admitted(client, 'limit/idempotent', 8)).toBe(5);
		expect(await admitted(client, 'limit/nested-keys', 8)).toBe(3);
		// A wrapped handler without its own limiter is still held to the registry default.
		expect(await admitted(client, 'limit/breaker-plain', 8)).toBe(2);
		expect(await admitted(client, 'limit/validated-plain', 8)).toBe(2);
		expect(await admitted(client, 'limit/plain', 8)).toBe(2);
	});

	it('bounds calls refused above an inner live.rateLimit to the registry default', async () => {
		let scopedCalls = 0;
		let schemaCalls = 0;
		const rejectingSchema = { '~standard': { version: 1, vendor: 'test', validate: () => { schemaCalls++; return { issues: [{ message: 'bad' }] }; } } };
		const open = { isOpen: () => true };

		api.live.rateLimits({ default: { points: 2, window: 60000 } });
		await start({
			'refused/scoped': api.live.scoped(() => { scopedCalls++; return false; }, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'refused/validated': api.live.validated(rejectingSchema, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok')),
			'refused/breaker': api.live.breaker({ breaker: open, fallback: 'fb' }, api.live.rateLimit({ points: 5, window: 60000 }, async () => 'ok'))
		});

		const client = await connect();
		expect(await request(client, 'refused/scoped')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await request(client, 'refused/scoped')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await request(client, 'refused/scoped')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(scopedCalls).toBe(2);

		expect(await request(client, 'refused/validated', { args: [{}] })).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(await request(client, 'refused/validated', { args: [{}] })).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(await request(client, 'refused/validated', { args: [{}] })).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(schemaCalls).toBe(2);

		expect(await request(client, 'refused/breaker')).toMatchObject({ ok: true, data: 'fb' });
		expect(await request(client, 'refused/breaker')).toMatchObject({ ok: true, data: 'fb' });
		expect(await request(client, 'refused/breaker')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	});
});

describe('live.breaker caller-refusal isolation over the real adapter', () => {
	it('leaves a healthy breaker healthy after twenty VALIDATION and twenty NOT_FOUND replies while counting dependency faults', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 60000 });
		const validate = vi.fn((value) => typeof value === 'string' && value.trim().length > 0
			? { value: value.trim() }
			: { issues: [{ message: 'Expected a non-empty string', path: ['id'] }] });
		const schema = { '~standard': { validate } };
		const guardSpy = vi.spyOn(cb, 'guard');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		try {
			await start({
				'items/find': api.live.breaker({ breaker: cb }, api.live.validated(schema, async (_ctx, id) => {
					if (id === 'bad-body') throw new api.LiveError('VALIDATION', 'domain validation failed');
					if (id === 'missing') throw new api.LiveError('NOT_FOUND', 'item not found');
					if (id === 'boom') throw new Error('database connection lost');
					if (id === 'internal') throw new api.LiveError('INTERNAL', 'downstream internal error');
					return { id };
				})),
				'items/limited': api.live.breaker({ breaker: cb }, api.live.validated(schema, api.live.rateLimit({ points: 1, window: 60000 }, async (_ctx, id) => id))),
				'items/limited2': api.live.breaker({ breaker: cb }, api.live.validated(schema, api.live.rateLimit({ points: 1, window: 60000 }, async (_ctx, id) => id)))
			}, ['alice', 'bob']);
			const client = await connect();

			// Ten schema VALIDATION refusals (rejected before guard()) + ten handler VALIDATION refusals.
			for (let i = 0; i < 10; i++) {
				const res = await request(client, 'items/find', { args: [''] });
				expect(res).toMatchObject({ ok: false, code: 'VALIDATION' });
			}
			expect(guardSpy).not.toHaveBeenCalled();

			for (let i = 0; i < 10; i++) {
				const res = await request(client, 'items/find', { args: ['bad-body'] });
				expect(res).toMatchObject({ ok: false, code: 'VALIDATION' });
			}
			// Twenty NOT_FOUND refusals from the same client.
			for (let i = 0; i < 20; i++) {
				const res = await request(client, 'items/find', { args: ['missing'] });
				expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });
			}
			expect(cb.state).toBe('healthy');
			expect(cb.failures).toBe(0);

			// Valid call transforms input once and succeeds.
			expect(await request(client, 'items/find', { args: ['  item-42  '] })).toMatchObject({ ok: true, data: { id: 'item-42' } });
			expect(cb.failures).toBe(0);

			// Path stamping still traverses live.breaker -> live.validated -> live.rateLimit.
			expect(await request(client, 'items/limited', { args: ['a'] })).toMatchObject({ ok: true, data: 'a' });
			expect(await request(client, 'items/limited2', { args: ['b'] })).toMatchObject({ ok: true, data: 'b' });
			expect(await request(client, 'items/limited', { args: ['c'] })).toMatchObject({ ok: false, code: 'RATE_LIMITED', retryAfter: expect.any(Number) });
			expect(cb.failures).toBe(0);
			expect(cb.state).toBe('healthy');
			expect(await request(await connect(), 'items/limited', { args: ['d'] })).toMatchObject({ ok: true, data: 'd' });

			// A thrown non-LiveError and a LiveError INTERNAL both count as dependency failures.
			expect(await request(client, 'items/find', { args: ['boom'] })).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
			expect(cb.failures).toBe(1);
			expect(await request(client, 'items/find', { args: ['internal'] })).toMatchObject({ ok: false, code: 'INTERNAL' });
			expect(cb.failures).toBe(2);
			for (let i = 0; i < 3; i++) {
				expect(await request(client, 'items/find', { args: ['internal'] })).toMatchObject({ ok: false, code: 'INTERNAL' });
			}
			expect(cb.state).toBe('broken');
			expect(await request(client, 'items/find', { args: ['ok'] })).toMatchObject({ ok: false, code: 'SERVICE_UNAVAILABLE' });
			// Directly wrapped invalid input still rejects with VALIDATION even while the breaker is open.
			expect(await request(client, 'items/find', { args: [null] })).toMatchObject({ ok: false, code: 'VALIDATION' });
		} finally {
			warn.mockRestore();
			cb.destroy();
		}
	});

	it('keeps twenty replies per application code neutral and serves another caller', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 60000 });
		try {
			cb.failure(new Error('previous failure'));
			await start({
				'items/reserve': api.live.breaker({ breaker: cb }, async (ctx, code) => {
					if (code) throw new api.LiveError(code, 'refused');
					return ctx.user.id;
				})
			}, ['alice', 'bob']);
			const client = await connect();
			for (const code of ['OUT_OF_STOCK', 'CONFLICT', 'RATE_LIMITED', 'UNAVAILABLE', 'TIMEOUT']) {
				for (let i = 0; i < 20; i++) {
					expect(await request(client, 'items/reserve', { args: [code] })).toMatchObject({ ok: false, code });
				}
				expect(cb.state).toBe('healthy');
				expect(cb.failures).toBe(1);
			}
			expect(await request(await connect(), 'items/reserve')).toMatchObject({ ok: true, data: 'bob' });
			expect(cb.failures).toBe(0);
		} finally { cb.destroy(); }
	});

	it('opens on five consecutive service or internal errors', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 60000 });
		try {
			await start({
				'items/load': api.live.breaker({ breaker: cb, fallback: 'cached' }, async (_ctx, code) => {
					throw new api.LiveError(code, 'failed');
				})
			});
			const client = await connect();
			for (const code of ['SERVICE_UNAVAILABLE', 'INTERNAL_ERROR', 'INTERNAL']) {
				cb.reset();
				for (let i = 1; i <= 5; i++) {
					expect(await request(client, 'items/load', { args: [code] })).toMatchObject({ ok: false, code });
					expect(cb.failures).toBe(i);
				}
				expect(cb.state).toBe('broken');
				expect(await request(client, 'items/load')).toMatchObject({ ok: true, data: 'cached' });
			}
		} finally { cb.destroy(); }
	});

	it('keeps a live.push recipient timeout neutral within the caller deadline', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
		api.live.configurePush({ identify: ws => ws.getUserData().id });
		try {
			await start({
				'items/confirm': api.live.breaker({ breaker: cb }, async () =>
					api.live.push({ userId: 'bob' }, 'confirm', {}, { timeoutMs: 25 }))
			}, ['alice', 'bob']);
			const client = await connect();
			await connect(); // Bob never replies to the push.
			expect(await request(client, 'items/confirm')).toMatchObject({ ok: false, code: 'TIMEOUT' });
			expect(cb.failures).toBe(0);
			expect(cb.state).toBe('healthy');
		} finally {
			api.live.configurePush(null);
			cb.destroy();
		}
	});

	it.each(['direct', 'wrapped', 'under a lock'])('keeps a guard breaker healthy for a caller disconnect (%s)', async (delivery) => {
		const cb = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		const success = vi.spyOn(cb, 'success');
		const failure = vi.spyOn(cb, 'failure');
		let started = false;
		let cancellation;
		try {
			const guarded = api.live.breaker({ breaker: cb }, api.live(async (ctx, wait) => {
				if (!wait) return 'available';
				started = true;
				try {
					await delay(60_000, undefined, { signal: ctx.abortSignal, ref: false });
				} catch (error) {
					cancellation = error;
					throw delivery === 'direct' ? ctx.abortSignal.reason : error;
				}
			}));
			const endpoint = delivery === 'under a lock'
				? api.live.lock({ key: 'items', maxExecutionMs: 60_000 }, guarded)
				: guarded;
			await start({ 'items/wait': endpoint }, ['alice', 'bob']);
			const client = await connect();
			client.ws.send(JSON.stringify({ rpc: 'items/wait', id: 'close-in-flight', args: [true] }));
			await vi.waitFor(() => expect(started).toBe(true));
			client.ws.close();
			await vi.waitFor(() => expect(cancellation).toMatchObject({
				code: 'ABORT_ERR',
				cause: { code: 'CONNECTION_CLOSED' }
			}));
			await vi.waitFor(() => expect(admission._rpcAdmissionSnapshot().routes['items/wait'].active).toBe(0));
			expect(success).not.toHaveBeenCalled();
			expect(failure).not.toHaveBeenCalled();
			expect(cb.state).toBe('healthy');
			expect(await request(await connect(), 'items/wait')).toMatchObject({ ok: true, data: 'available' });
		} finally { cb.destroy(); }
	});

	it('opens on five stalled wire calls without a signal read and ignores both kinds of late settlement', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 60000 });
		const failure = vi.spyOn(cb, 'failure');
		const success = vi.spyOn(cb, 'success');
		const pending = [];
		const stalled = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
		try {
			await start({
				'items/stalled': api.live.breaker({ breaker: cb, fallback: 'cached' }, api.live(stalled, { timeout: 250 }))
			});
			const client = await connect();
			for (let i = 0; i < 5; i++) {
				client.ws.send(JSON.stringify({ rpc: 'items/stalled', id: 'hang-' + i, args: [] }));
			}
			await vi.waitFor(() => expect(pending).toHaveLength(5));
			expect(admission._rpcAdmissionSnapshot()).toMatchObject({ active: 5, openSignals: 0, scheduledSignals: 0 });
			await vi.waitFor(() => expect(cb.state).toBe('broken'), { timeout: 3000 });
			expect(failure).toHaveBeenCalledTimes(5);
			for (const [err] of failure.mock.calls) expect(err).toMatchObject({ code: 'TIMEOUT' });
			expect(client.replies.size).toBe(0);
			expect(await request(client, 'items/stalled')).toMatchObject({ ok: true, data: 'cached' });
			expect(pending).toHaveLength(5);
			expect(admission._rpcAdmissionSnapshot().active).toBe(5);

			// A stale verdict would now either add a failure or erase the next one.
			cb.reset();
			cb.failure(new Error('new failure'));
			failure.mockClear();
			pending[0].reject(new Error('late'));
			for (const call of pending.slice(1)) call.resolve('late');
			await vi.waitFor(() => expect(admission._rpcAdmissionSnapshot().active).toBe(0));
			expect(success).not.toHaveBeenCalled();
			expect(failure).not.toHaveBeenCalled();
			expect(cb.failures).toBe(1);
		} finally {
			for (const call of pending) call.resolve();
			cb.destroy();
		}
	});

	it('records a Node timer abort when the running call reaches its deadline', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		const failure = vi.spyOn(cb, 'failure');
		try {
			await start({
				'items/deadline': api.live.breaker({ breaker: cb }, api.live(async ctx => {
					await delay(60_000, undefined, { signal: ctx.abortSignal, ref: false });
				}, { timeout: 50 }))
			});
			await request(await connect(), 'items/deadline');
			expect(failure).toHaveBeenCalledWith(expect.objectContaining({
				code: 'ABORT_ERR',
				cause: expect.objectContaining({ code: 'TIMEOUT' })
			}));
			expect(cb.failures).toBe(1);
		} finally { cb.destroy(); }
	});

	it('keeps an explicit caller-key quota neutral and serves a different caller', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		const handle = vi.fn(async () => 'ok');
		try {
			await start({
				'items/by-user': api.live.breaker({ breaker: cb },
					api.live.rateLimit({ points: 1, window: 60000, key: ctx => ctx.user.id }, handle))
			}, ['alice', 'bob']);
			const alice = await connect();
			const bob = await connect();
			expect(await request(alice, 'items/by-user')).toMatchObject({ ok: true, data: 'ok' });
			expect(await request(alice, 'items/by-user')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
			expect(cb.failures).toBe(0);
			expect(handle).toHaveBeenCalledTimes(1);
			expect(await request(bob, 'items/by-user')).toMatchObject({ ok: true, data: 'ok' });
		} finally { cb.destroy(); }
	});

	it('keeps a shared configured bucket refusal neutral through a guard breaker', async () => {
		const cb = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
		try {
			await start({
				'items/shared': api.live.breaker({ breaker: cb }, api.live.rateLimit({ points: 1, window: 60000, key: () => 'shared' }, async () => 'ok'))
			}, ['alice', 'bob']);
			expect(await request(await connect(), 'items/shared')).toMatchObject({ ok: true, data: 'ok' });
			expect(await request(await connect(), 'items/shared')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
			expect(cb.failures).toBe(0);
		} finally { cb.destroy(); }
	});

	it('preserves in-place live route options and live.volatile markers on directly validated breaker handlers', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const schema = { '~standard': { validate: (v) => ({ value: v }) } };
		const ran = [];
		const waitForAbort = async (ctx) => new Promise((resolve) => {
			const timer = setTimeout(() => resolve('still running'), 3000);
			ctx.abortSignal.addEventListener('abort', () => { clearTimeout(timer); resolve('aborted'); }, { once: true });
		});

		try {
			await start({
				'val/route': api.live.breaker({ breaker: closed }, api.live(api.live.validated(schema, waitForAbort), { timeout: 200, perRouteConcurrent: 3 })),
				'val/volatile': api.live.breaker({ breaker: closed }, api.live.volatile(api.live.validated(schema, async (_ctx, v) => { ran.push(v); })))
			});
			expect(admission._rpcAdmissionSnapshot().routes['val/route']).toMatchObject({ cap: 3 });
			const client = await connect();
			expect(await request(client, 'val/route', { args: ['x'] })).toMatchObject({ ok: true, data: 'aborted' });

			client.ws.send(JSON.stringify({ rpc: 'val/volatile', args: ['ping'] }));
			await vi.waitFor(() => expect(ran).toEqual(['ping']));
			const unmarked = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('rpc.volatile.unmarked'));
			expect(unmarked).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});
});
