// live.breaker records the function it wraps as `__wrappedFn`, like every
// other wrapper, so the code that walks a wrapper chain sees through it:
// registration stamps the RPC path onto rate-limit and idempotency layers
// inside a breaker, the route record reads the options of the live() function
// it wraps, and a deprecation or volatile marker below it is found. The
// registry default limiter skips a handler with a limiter anywhere in its
// chain, so a call is charged once. Driven through the adapter's real test
// server.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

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

/** @param {Record<string, any>} modules */
async function start(modules) {
	for (const [path, fn] of Object.entries(modules)) api.__register(path, fn);
	const hooks = api.realtime();
	server = await createTestServer({ handler: {
		...hooks,
		open(ws, ctx) {
			Object.assign(ws.getUserData(), { id: 'alice' });
			return hooks.open?.(ws, ctx);
		}
	} });
}

async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const client = { ws, replies: new Map() };
	ws.addEventListener('message', (event) => {
		const frame = JSON.parse(String(event.data));
		if (frame.topic === '__rpc') client.replies.set(frame.event, frame.data);
	});
	sockets.push(ws);
	await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.OPEN));
	return client;
}

/** @param {any} client @param {string} rpc @param {Record<string, any>} [extra] */
async function request(client, rpc, extra = {}) {
	const id = 'r' + nextId++;
	client.ws.send(JSON.stringify({ rpc, id, args: [], ...extra }));
	await vi.waitFor(() => expect(client.replies.has(id)).toBe(true));
	return client.replies.get(id);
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
		const open = circuit({ failureThreshold: 1 });
		try { await open.guard(async () => { throw new Error('trip'); }); } catch {}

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
