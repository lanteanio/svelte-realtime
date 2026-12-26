import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, _resetLifecycle, live, realtime } from '../src/server.js';
import { __devtools, __rpc, __upload, batch, configure } from '../src/client.js';
import { getRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { pending, pendingUploads } from '../src/client/internal-state.js';

let server, connection, calls;
const echo = __rpc('cleanup/echo');

beforeEach(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	calls = [];
	__register('cleanup/echo', live.public(live((ctx, value) => {
		calls.push(value);
		return value;
	})));
	__register('cleanup/save', live.public(live.upload(async ctx => {
		let total = 0;
		for await (const chunk of ctx.stream) total += chunk.byteLength;
		return total;
	})));
	connection = connect({ url: server.wsUrl });
	await echo('ready');
	calls.length = 0;
});

afterEach(async () => {
	configure({ rpc: { maxPending: 0 }, timeout: 30000 });
	connection?.close();
	await server?.close();
	_prepareHmr();
});

it('keeps the outer batch intact across a nested batch', async () => {
	const result = await batch(() => [echo('before'), batch(() => [echo('inner')]), echo('after')]);
	expect(result).toEqual(['before', ['inner'], 'after']);
	expect(calls.sort()).toEqual(['after', 'before', 'inner']);
	expect(pending.size).toBe(0);
	expect(__devtools.pending.size).toBe(0);
});

it('keeps encoding errors local to the failing batch', async () => {
	let inner;
	const outer = batch(() => {
		const invalid = echo({ id: 1n });
		inner = batch(() => [echo('valid')]);
		return [invalid, echo('must not run')];
	});
	await expect(outer).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
	await expect(inner).resolves.toEqual(['valid']);
	expect(calls).toEqual(['valid']);
	expect(pending.size).toBe(0);
});

it('removes calls and finishes diagnostics after a caught inner throw', async () => {
	const result = await batch(() => {
		const first = echo('first');
		expect(() => batch(() => {
			echo('discard');
			throw new Error('interrupted');
		})).toThrow('interrupted');
		return [first, echo('last')];
	}, { sequential: true });
	expect(result).toEqual(['first', 'last']);
	expect(calls).toEqual(['first', 'last']);
	expect(pending.size).toBe(0);
	expect(__devtools.pending.size).toBe(0);
});

it('settles abandoned nested, invalid and over-capacity calls on a synchronous throw', async () => {
	configure({ rpc: { maxPending: 1 } });
	let escaped;
	expect(() => batch(() => {
		escaped = echo('first');
		batch(() => [echo({ invalid: 1n })]);
		echo('over capacity');
		throw new Error('abandoned');
	})).toThrow('abandoned');
	await expect(escaped).rejects.toThrow('abandoned');
	await echo('barrier');
	expect(calls).toEqual(['barrier']);
	expect(pending.size).toBe(0);
	expect(__devtools.pending.size).toBe(0);
});

it.each(['reject', 'close'])('ties the deadline to live calls on %s', async mode => {
	const env = getRuntimeEnv();
	const timers = new Set();
	configure({ timeout: 15001 });
	setRuntimeEnv({ timers: {
		set(fn, ms, ...args) {
			const timer = env.timers.set(fn, ms, ...args);
			if (ms === 15001) timers.add(timer);
			return timer;
		},
		clear(timer) { timers.delete(timer); env.timers.clear(timer); }
	} });
	try {
		if (mode === 'close') {
			const closed = batch(() => {
				const calls = [echo('one'), echo('two')];
				connection.close();
				return calls;
			});
			await expect(closed).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
			expect(timers.size).toBe(0);
			expect(pending.size).toBe(0);
			return;
		}
		let nested;
		const result = batch(() => [echo(1), nested = batch(() => [echo({ invalid: 1n })]), echo(2)]);
		result.catch(() => {});
		await expect(nested).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(timers.size).toBe(1);
		// The batch itself settles after its last call.
		await expect(result).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(pending.size).toBe(0);
		expect(timers.size).toBe(0);
		expect(calls).toEqual([1, 2]);
	} finally {
		setRuntimeEnv(env);
	}
});

it.each(['cancel', 'disconnect', 'timeout'])('releases a stalled upload reader on %s', async mode => {
	const cancelled = [];
	const source = new ReadableStream({
		cancel(reason) {
			cancelled.push(reason);
			// A producer's asynchronous cleanup must not hold the lock.
			return new Promise(() => {});
		}
	});
	const handle = __upload('cleanup/save', mode === 'timeout' ? { timeout: 100 } : {})(source);
	await Promise.resolve();
	expect(source.locked).toBe(true);
	if (mode === 'cancel') handle.cancel();
	if (mode === 'disconnect') {
		await server.close();
		server = null;
	}
	const code = { cancel: 'CANCELLED', disconnect: 'DISCONNECTED', timeout: 'TIMEOUT' }[mode];
	await expect(handle).rejects.toMatchObject({ code });
	await vi.waitFor(() => expect(source.locked).toBe(false), { timeout: 1000 });
	expect(cancelled).toHaveLength(1);
	expect(pendingUploads.size).toBe(0);
});

it('unlocks a stalled source when the server returns after its first chunk', async () => {
	const stalled = Promise.withResolvers();
	__register('cleanup/first', live.public(live.upload(async ctx => {
		for await (const chunk of ctx.stream) {
			await stalled.promise;
			return chunk.byteLength;
		}
	})));
	const cancelled = [];
	const source = new ReadableStream({
		start(controller) { controller.enqueue(new Uint8Array(1300000)); },
		pull() { stalled.resolve(); },
		cancel(reason) { cancelled.push(reason); }
	}, { highWaterMark: 0 });
	const result = await __upload('cleanup/first', { timeout: 3000 })(source);
	expect(result).toBeGreaterThan(0);
	expect(result).toBeLessThan(1300000);
	expect(source.locked).toBe(false);
	expect(cancelled).toEqual([]);
});

it('unlocks a completed stream without cancelling its producer', async () => {
	const cancelled = [];
	const source = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2, 3]));
			controller.close();
		},
		cancel(reason) { cancelled.push(reason); }
	});
	await expect(__upload('cleanup/save')(source)).resolves.toBe(3);
	expect(source.locked).toBe(false);
	expect(cancelled).toEqual([]);
});
