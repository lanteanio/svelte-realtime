// Use the adapter's own connection and subscription registry. The store
// stands in for an asynchronous history read, with no membership logic.
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { authorizeReplay } from '../src/server.js';

const topic = 'orders';
const item = { seq: 1, event: 'created', data: { id: 1 } };
let socket, server;

afterEach(async () => {
	socket?.close();
	await server?.close();
	vi.restoreAllMocks();
});

async function open(subscribe = () => true) {
	const opened = Promise.withResolvers();
	const closed = Promise.withResolvers();
	server = await createTestServer({ handler: {
		open(ws) { opened.resolve(ws); },
		subscribe,
		close() { closed.resolve(); }
	} });
	const { platform } = server;
	const memory = createReplay({ size: 2 });
	memory.publish(platform, topic, item.event, item.data);
	const sent = vi.spyOn(platform, 'send');
	socket = new WebSocket(server.wsUrl);
	const ws = await opened.promise;
	return {
		ws, platform, memory,
		async close() { socket.close(); await closed.promise; },
		// Record terminal sends even on close, where the socket cannot deliver them.
		frames(reqId) {
			return sent.mock.calls
				.filter(([target, name, , data]) => target === ws && name === '__replay:' + topic && data?.reqId === reqId)
				.map(([, , event, data]) => ({ event, data }));
		}
	};
}

for (const outcome of ['grant', 'deny', 'cancel', 'close']) {
	it(`matches in-memory replay behind a pending subscribe (${outcome})`, async () => {
		const pending = Promise.withResolvers();
		const entered = Promise.withResolvers();
		const check = Promise.withResolvers();
		const { ws, platform, memory, close, frames } = await open((_ws, _topic, ctx) => {
			if (ctx.authorizationOnly) return check.promise;
			entered.resolve();
			return pending.promise;
		});
		const joining = platform.subscribe(ws, topic);
		await entered.promise;
		const read = vi.fn(async () => item);
		const store = authorizeReplay(ws, topic, platform, 'store', async (reqId, send) => {
			const row = await read();
			if (send('msg', { reqId, ...row })) send('end', { reqId });
		});
		const buffer = memory.handleReplay(ws, topic, 0, platform, 'memory');
		try {
			await new Promise(setImmediate);
			expect(read).not.toHaveBeenCalled();
			expect(frames('store')).toEqual([]);
			if (outcome === 'cancel') platform.unsubscribe(ws, topic);
			if (outcome === 'close') await close();
			pending.resolve(outcome !== 'deny');
			await joining;
			await new Promise(setImmediate);
			expect(read).not.toHaveBeenCalled();
		} finally {
			pending.resolve(false);
			check.resolve(true);
		}
		const granted = outcome === 'grant';
		const expected = granted ? null : 'FORBIDDEN';
		expect(await Promise.all([store, buffer])).toEqual([expected, expected]);
		expect(read).toHaveBeenCalledTimes(granted ? 1 : 0);
		for (const reqId of ['store', 'memory']) {
			expect(frames(reqId)).toEqual(granted ? [
				{ event: 'msg', data: { reqId, ...item } },
				{ event: 'end', data: { reqId } }
			] : [{ event: 'denied', data: { reqId, code: expected } }]);
		}
	});
}

it('requires confirmed membership even when the ordinary subscribe check allows the topic', async () => {
	const { ws, platform, frames } = await open();
	expect(await platform.checkSubscribe(ws, topic)).toBeNull();
	const read = vi.fn();
	expect(await authorizeReplay(ws, topic, platform, 4, read)).toBe('FORBIDDEN');
	expect(read).not.toHaveBeenCalled();
	expect(frames(4)).toEqual([{ event: 'denied', data: { reqId: 4, code: 'FORBIDDEN' } }]);
});

it('does not start a read if membership ends during the replay authorization check', async () => {
	const checking = Promise.withResolvers();
	const decision = Promise.withResolvers();
	const { ws, platform, frames } = await open((_ws, _topic, ctx) => {
		if (!ctx.authorizationOnly) return true;
		checking.resolve();
		return decision.promise;
	});
	expect(await platform.subscribe(ws, topic)).toBeNull();
	const read = vi.fn();
	const replay = authorizeReplay(ws, topic, platform, 5, read);
	await checking.promise;
	platform.unsubscribe(ws, topic);
	decision.resolve(true);
	expect(await replay).toBe('FORBIDDEN');
	expect(read).not.toHaveBeenCalled();
	expect(frames(5)).toEqual([{ event: 'denied', data: { reqId: 5, code: 'FORBIDDEN' } }]);
});

for (const change of ['unsubscribe', 'replace', 'close']) {
	it(`stops delivery from an outstanding store read on ${change}`, async () => {
		const { ws, platform, close, frames } = await open();
		expect(await platform.subscribe(ws, topic)).toBeNull();
		const reading = Promise.withResolvers();
		const result = Promise.withResolvers();
		const sends = [];
		const store = authorizeReplay(ws, topic, platform, 7, async (reqId, send) => {
			reading.resolve();
			const row = await result.promise;
			sends.push(send('msg', { reqId, ...row }), send('end', { reqId }));
		});
		await reading.promise;
		if (change === 'close') await close();
		else {
			platform.unsubscribe(ws, topic);
			if (change === 'replace') expect(await platform.subscribe(ws, topic)).toBeNull();
		}
		result.resolve(item);
		expect(await store).toBe('FORBIDDEN');
		expect(sends).toEqual([false, false]);
		expect(frames(7)).toEqual([{ event: 'denied', data: { reqId: 7, code: 'FORBIDDEN' } }]);
		if (change === 'replace') {
			expect(await authorizeReplay(ws, topic, platform, 8, (reqId, send) => {
				expect(send('end', { reqId })).toBe(true);
			})).toBeNull();
			expect(frames(8)).toEqual([{ event: 'end', data: { reqId: 8 } }]);
		}
	});
}

it('passes only a bounded request id to the store and propagates read errors', async () => {
	const { ws, platform } = await open();
	expect(await platform.subscribe(ws, topic)).toBeNull();
	const read = vi.fn();
	expect(await authorizeReplay(ws, topic, platform, read)).toBeNull();
	expect(await authorizeReplay(ws, topic, platform, 'x'.repeat(257), read)).toBeNull();
	expect(read.mock.calls.map(([id]) => id)).toEqual([undefined, undefined]);
	const failure = new Error('store unavailable');
	await expect(authorizeReplay(ws, topic, platform, async () => { throw failure; })).rejects.toBe(failure);
});
