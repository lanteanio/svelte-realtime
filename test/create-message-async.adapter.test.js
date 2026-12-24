// A callback of createMessage() runs on a frame a visitor chose. When it is
// async and fails, the adapter has to see the promise: it closes that one
// connection, and the worker goes on serving the others.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createMessage, live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

let server;
const sockets = [];
let unhandled;
const onUnhandledRejection = (reason) => { unhandled.push(reason); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

async function start(hooks) {
	__register('x/echo', live(async (_ctx, value) => value));
	server = await createTestServer({ handler: { ...realtime({}), ...hooks, upgrade() { return { id: 'u' }; } } });
}

async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const state = { ws, closed: null, replies: new Map() };
	ws.addEventListener('close', (event) => { state.closed = event.code; });
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		if (frame.topic === '__rpc') state.replies.set(frame.event, frame.data);
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return state;
}

async function echo(client, id) {
	client.ws.send(JSON.stringify({ rpc: 'x/echo', id, args: ['hi'] }));
	await until(() => client.replies.has(id), 'echo reply');
	return client.replies.get(id);
}

beforeEach(() => {
	_resetLifecycle();
	_prepareHmr();
	unhandled = [];
	process.on('unhandledRejection', onUnhandledRejection);
});

afterEach(async () => {
	process.off('unhandledRejection', onUnhandledRejection);
	for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
	await server?.close();
	server = undefined;
	_prepareHmr();
});

const boom = async () => { throw new Error('boom'); };

describe('an async callback of createMessage() that rejects', () => {
	it.each([
		['onJsonMessage, JSON frame', () => ({ message: createMessage({ onJsonMessage: boom }) }), '{"type":"note"}'],
		['onUnhandled, binary frame', () => ({ message: createMessage({ onUnhandled: boom }) }), new Uint8Array([0x7f, 1, 2])],
		['onUnhandled, text that is no JSON', () => ({ message: createMessage({ onUnhandled: boom }) }), 'hello'],
		['onJsonMessage through realtime({ message })', () => realtime({ message: createMessage({ onJsonMessage: boom }) }), '{"type":"note"}']
	])('closes only the sender with 1011: %s', async (_, hooks, frame) => {
		await start(hooks());
		const sender = await connect();
		const other = await connect();
		sender.ws.send(frame);
		await until(() => sender.closed !== null, 'the sender to be closed');
		expect(sender.closed).toBe(1011);
		expect(await echo(other, 'e1')).toMatchObject({ ok: true, data: 'hi' });
		await sleep(20);
		expect(unhandled).toEqual([]);
	});

	it('leaves the connection open when the callback resolves, and the next frame does not wait for it', async () => {
		const seen = [];
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		await start({ message: createMessage({ async onJsonMessage(_ws, msg) { seen.push(msg.n); if (msg.n === 1) await gate; } }) });
		const client = await connect();
		client.ws.send('{"type":"note","n":1}');
		client.ws.send('{"type":"note","n":2}');
		await until(() => seen.length === 2, 'both frames');
		expect(seen).toEqual([1, 2]);
		expect(await echo(client, 'e1')).toMatchObject({ ok: true, data: 'hi' });
		release();
		await sleep(20);
		expect(client.closed).toBe(null);
		expect(unhandled).toEqual([]);
	});
});
