import { afterAll, beforeAll, expect, it } from 'vitest';
import { connect, ready } from 'svelte-adapter-uws/client';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _resetMiddleware, introspect, live, realtime } from '../src/server.js';
import { __upload } from '../src/client.js';

let server, connection;
beforeAll(async () => {
	server = await createTestServer({ handler: realtime() });
	connection = connect({ url: server.wsUrl });
	await ready();
});
afterAll(async () => {
	connection?.close();
	await server?.close();
});

async function sum(ctx) {
	let count = 0;
	for await (const chunk of ctx.stream) for (const byte of chunk) count += byte;
	return count;
}

it('answers uploads with an inner volatile marker, including one beneath a rate limit', async () => {
	const inner = live.volatile(sum);
	const before = introspect().handlers.modifiers.volatile;
	__register('files/direct', live.upload(inner));
	__register('files/limited', live.upload(live.rateLimit({ points: 1, window: 60000, key: () => 'uploads' }, inner)));
	expect(introspect().handlers.modifiers.volatile).toBe(before);
	expect(inner.__volatileRpc).toBe(true);
	const bytes = new Uint8Array(100000).fill(7);
	await expect(__upload('files/direct')(bytes)).resolves.toBe(700000);
	const limited = __upload('files/limited');
	await expect(limited(bytes)).resolves.toBe(700000);
	await expect(limited(bytes)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
});

it('checks access before replay and retains limits and credit through nested wrappers', async () => {
	let runs = 0, allow = true;
	const upload = live.upload(async ctx => {
		runs++;
		return sum(ctx);
	}, { maxSize: 100000, maxBufferedChunks: 1, maxConcurrentPerSession: 1 });
	const cached = live.idempotent({ keyFrom: (_ctx, key) => key }, upload);
	__register('files/sum', live.public(live.scoped(() => allow, live.lock('files', cached))));
	const send = __upload('files/sum');
	const bytes = new Uint8Array(100000).fill(3);
	await expect(send(bytes, 'first', 'a')).resolves.toBe(300000);
	await expect(send(bytes.fill(4), 'first', 'a')).resolves.toBe(300000);
	expect(runs).toBe(1);
	await expect(send(bytes, 'first', 'b')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
	allow = false;
	await expect(send(bytes, 'first', 'a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
	allow = true;
	await expect(send(new Uint8Array(100001), 'second', 'b')).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	await expect(send(bytes, 'third', 'c')).resolves.toBe(400000);
});

const card = { '~standard': { validate: value => typeof value?.name === 'string' && value.name.trim()
	? { value: { name: value.name.trim() } }
	: { issues: [{ path: ['name'], message: 'required' }] } } };

it.each([
	['around', (fn, options) => live.validated(card, live.upload(fn, options))],
	['inside', (fn, options) => live.upload(live.validated(card, fn), options)],
	['under live() and a breaker around', (fn, options) => live(live.breaker({ breaker: { guard() {}, isHealthy: true } }, live.validated(card, live.upload(fn, options))))]
])('validates the first argument with live.validated %s the upload', async (order, build) => {
	let runs = 0;
	const path = 'files/validated-' + order.length;
	__register(path, build(async (ctx, meta, tag) => {
		runs++;
		return [meta.name, tag, await sum(ctx)];
	}, { maxSize: 100000, maxConcurrentPerSession: 1 }));
	const send = __upload(path);
	const bytes = new Uint8Array(100000).fill(2);
	await expect(send(bytes, { name: ' ' }, 'a')).rejects.toMatchObject({ code: 'VALIDATION', issues: [{ path: ['name'], message: 'required' }] });
	expect(runs).toBe(0);
	await expect(send(bytes, { name: ' logo ' }, 'a')).resolves.toEqual(['logo', 'a', 200000]);
	await expect(send(new Uint8Array(100001), { name: 'logo' }, 'a')).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	expect(() => live.stream('rows', build(sum))).toThrow('REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER');
});

it.each([
	['around', (options, fn) => live.breaker(options, live.upload(fn))],
	['inside', (options, fn) => live.upload(live.breaker(options, fn))]
])('trips on a failing dependency and answers from the open breaker %s the upload', async (order, build) => {
	const breaker = createCircuitBreaker({ failureThreshold: 2, resetTimeout: 60000 });
	let down = true, runs = 0;
	const store = async ctx => {
		runs++;
		const total = await sum(ctx);
		if (down) throw new Error('storage unavailable');
		return total;
	};
	__register('files/store-' + order, build({ breaker }, store));
	__register('files/queue-' + order, build({ breaker, fallback: 'queued' }, store));
	const send = __upload('files/store-' + order);
	const bytes = new Uint8Array(100000).fill(1);
	try {
		await expect(send(bytes)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		await expect(send(bytes)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(breaker.isHealthy).toBe(false);
		await expect(send(bytes)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
		await expect(__upload('files/queue-' + order)(bytes)).resolves.toBe('queued');
		expect(runs).toBe(2);
		breaker.reset();
		down = false;
		await expect(send(bytes)).resolves.toBe(100000);
	} finally { breaker.destroy(); }
});

it('keeps the breaker closed when a client ends its upload and the driver reports an abort', async () => {
	const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 60000 });
	let started, ended;
	__register('files/abort', live.breaker({ breaker }, live.upload(ctx => {
		started();
		// Storage drivers reject with their own error once the signal aborts.
		return new Promise((_resolve, reject) => ctx.abortSignal.addEventListener('abort', () => {
			reject(new DOMException('The operation was aborted', 'AbortError'));
			setTimeout(ended, 0);
		}));
	}, { maxSize: 3e6, timeout: 500 })));
	const send = __upload('files/abort');
	// The client sends its first chunk once it fills a frame.
	const run = async () => {
		let source;
		const running = new Promise(resolve => { started = resolve; });
		const done = new Promise(resolve => { ended = resolve; });
		const upload = send(new ReadableStream({ start(controller) { source = controller; source.enqueue(new Uint8Array(15e5)); } }));
		const outcome = upload.catch(error => error.code);
		await running;
		return { upload, source, outcome, done };
	};
	try {
		const cancelled = await run();
		cancelled.upload.cancel();
		await expect(cancelled.outcome).resolves.toBe('CANCELLED');
		await cancelled.done;
		expect(breaker.failures).toBe(0);

		const large = await run();
		large.source.enqueue(new Uint8Array(2e6));
		await expect(large.outcome).resolves.toBe('PAYLOAD_TOO_LARGE');
		await large.done;
		expect(breaker.failures).toBe(0);

		const late = await run();
		await expect(late.outcome).resolves.toBe('TIMEOUT');
		await late.done;
		expect(breaker.failures).toBe(0);

		// A middleware gave up on the storage.
		live.middleware((_ctx, next) => Promise.race([next(), new Promise((_resolve, reject) => setTimeout(reject, 100, new Error('too slow')))]));
		const slow = await run();
		await expect(slow.outcome).resolves.toBe('INTERNAL_ERROR');
		await slow.done;
		expect(breaker.isHealthy).toBe(false);
	} finally {
		_resetMiddleware();
		breaker.destroy();
	}
});

it('leaves a recovering breaker waiting when an upload ends and its handler returns', async () => {
	const breaker = createCircuitBreaker({ failureThreshold: 1, resetTimeout: 10 });
	let started, returned;
	__register('files/probe', live.breaker({ breaker }, live.upload(async ctx => {
		started?.();
		try { return await sum(ctx); }
		catch { setTimeout(returned, 0); }
	})));
	const send = __upload('files/probe');
	const abandon = async end => {
		const running = new Promise(resolve => { started = resolve; });
		const done = new Promise(resolve => { returned = resolve; });
		const upload = send(new ReadableStream({ start: controller => controller.enqueue(new Uint8Array(15e5)) }));
		const outcome = upload.catch(error => error.code);
		await running;
		end(upload);
		await done;
		expect(breaker.state).toBe('probing');
		return outcome;
	};
	try {
		breaker.failure(new Error('storage unavailable'));
		await expect.poll(() => breaker.state).toBe('probing');
		await expect(abandon(upload => upload.cancel())).resolves.toBe('CANCELLED');
		await expect(send(new Uint8Array(10).fill(1))).resolves.toBe(10);
		expect(breaker.state).toBe('healthy');
		breaker.failure(new Error('storage unavailable'));
		await expect.poll(() => breaker.state).toBe('probing');
		// Last in this file: the shared connection does not reopen.
		await expect(abandon(() => connection.close())).resolves.toBe('CONNECTION_CLOSED');
	} finally { breaker.destroy(); }
});
