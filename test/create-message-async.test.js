import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createMessage, live, realtime, __register } from '../server.js';
import { connect } from './helpers/ws-client.js';

// Callbacks of createMessage() run on frames a visitor chose. When one is async
// and fails, only the connection that sent the frame may end.

let server;
let clients;
let unhandled;
const onUnhandledRejection = (reason) => unhandled.push(reason);

async function start(hooks) {
	__register('x/echo', live(async (ctx, value) => value));
	server = await createTestServer({ handler: { ...hooks, upgrade: () => ({ id: 'u' }) } });
}

async function open() {
	const client = await connect(server.url);
	client.closed = new Promise((resolve) => client.ws.addEventListener('close', (event) => resolve(event.code)));
	clients.push(client);
	return client;
}

beforeEach(() => {
	clients = [];
	unhandled = [];
	process.on('unhandledRejection', onUnhandledRejection);
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const client of clients) await client.close();
	await server.close();
	process.off('unhandledRejection', onUnhandledRejection);
});

const JSON_FRAME = '{"type":"note","n":1}';
const rejects = async () => { throw new Error('boom'); };
const throws = () => { throw new Error('boom'); };

describe('a callback of createMessage() that fails', () => {
	it.each([
		['onJsonMessage that rejects', () => ({ message: createMessage({ onJsonMessage: rejects }) }), JSON_FRAME],
		['onJsonMessage that throws', () => ({ message: createMessage({ onJsonMessage: throws }) }), JSON_FRAME],
		['onUnhandled that rejects, binary frame', () => ({ message: createMessage({ onUnhandled: rejects }) }), new Uint8Array([0x7f, 1, 2])],
		['onUnhandled that rejects, text that is no JSON', () => ({ message: createMessage({ onUnhandled: rejects }) }), 'hello'],
		['the hook inside realtime()', () => ({ ...realtime(), message: createMessage({ onJsonMessage: rejects }) }), JSON_FRAME]
	])('closes only the sender: %s', async (name, hooks, frame) => {
		await start(hooks());
		const sender = await open();
		const other = await open();
		sender.ws.send(frame);
		expect(await sender.closed).toBe(1011);
		expect(await other.call('x/echo', ['hi'])).toMatchObject({ ok: true, data: 'hi' });
		expect(unhandled).toEqual([]);
	});
});

describe('a callback of createMessage() that works', () => {
	it.each([
		['nothing', () => undefined], ['a value', () => 42], ['false', () => false], ['an object', () => ({ ok: true })],
		['a promise', async () => ({ ok: false })], ['an object with another then', () => ({ then: 'later' })]
	])('may return %s', async (name, answer) => {
		const seen = [];
		await start({ message: createMessage({ onJsonMessage(ws, msg) { seen.push(msg.n); return answer(); } }) });
		const client = await open();
		client.ws.send(JSON_FRAME);
		expect(await client.call('x/echo', ['hi'])).toMatchObject({ ok: true, data: 'hi' });
		expect(seen).toEqual([1]);
		expect(client.ws.readyState).toBe(WebSocket.OPEN);
	});

	it('keeps the order of frames and holds up nothing while it is pending', async () => {
		const seen = [];
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		let lateSend;
		await start({ message: createMessage({
			async onJsonMessage(ws, msg, platform) {
				seen.push('start ' + msg.n);
				if (msg.n !== 1) return;
				await gate;
				lateSend = platform.send(ws, 'late', 'done', msg);
			}
		}) });
		const client = await open();
		for (const n of [1, 2, 3]) client.ws.send(JSON.stringify({ type: 'note', n }));
		expect(await client.call('x/echo', ['hi'])).toMatchObject({ ok: true, data: 'hi' });
		expect(seen).toEqual(['start 1', 'start 2', 'start 3']);
		release();
		await client.call('x/echo', ['again']);
		expect(lateSend).toBeDefined();
		expect(client.events.find((event) => event.topic === 'late').data).toEqual({ type: 'note', n: 1 });
	});

	it('may still be pending when its connection closes', async () => {
		let release;
		const finished = new Promise((resolve) => { release = resolve; });
		await start({ message: createMessage({ onJsonMessage: () => finished.then(rejects) }) });
		const sender = await open();
		sender.ws.send(JSON_FRAME);
		await sender.call('x/echo', ['hi']);
		await sender.close();
		release();
		const other = await open();
		expect(await other.call('x/echo', ['hi'])).toMatchObject({ ok: true, data: 'hi' });
		expect(unhandled).toEqual([]);
	});
});
