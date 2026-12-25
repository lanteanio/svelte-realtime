// A subscribe hook may refuse with a string, and the adapter takes an empty
// string as a refusal too: the socket is not subscribed. The stream, the
// document and the smooth world must then hand out nothing.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { CELL_TOPIC_PREFIX } from 'svelte-adapter-uws/plugins/smooth';
import { live, realtime, __register, _prepareHmr, _resetLifecycle, _resetSmooth } from '../src/server.js';

let server;
let socket;
let frames;
let answer;
let loads;
let serial = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
	const deadline = Date.now() + 4000;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

async function call(rpc, args, extra) {
	const id = 'c' + ++serial;
	socket.send(JSON.stringify({ rpc, id, args, ...extra }));
	return (await until(() => frames.find((frame) => frame.topic === '__rpc' && frame.event === id), rpc)).data;
}

async function connect() {
	socket = new WebSocket(server.wsUrl);
	frames = [];
	socket.addEventListener('message', (event) => { if (typeof event.data === 'string') frames.push(JSON.parse(event.data)); });
	await until(() => socket.readyState === WebSocket.OPEN, 'socket open');
}

beforeEach(async () => {
	_resetLifecycle();
	_prepareHmr();
	loads = 0;
	answer = undefined;
	__register('feed/rows', live.stream('rows', async () => { loads++; return [{ id: 1 }]; }));
	const doc = live.doc({ topic: 'board-content' });
	__register('board/content/__doc/sync', doc.__docSync, 'board');
	const world = live.smooth({ topic: 'world', tickMs: 16, initial: { x: 0, y: 0 }, apply: (state) => state });
	__register('world/sync', world.__smoothSync, 'world');
	const grid = live.smooth({ topic: 'grid', tickMs: 16, initial: { x: 5, y: 5 }, apply: (state) => state, interest: { cells: true, radius: 50, cell: 100, position: (state) => state } });
	__register('grid/sync', grid.__smoothSync, 'grid');
	server = await createTestServer({ handler: { ...realtime({}), upgrade() { return { id: 'u' }; }, subscribe(_ws, topic) { return typeof answer === 'function' ? answer(topic) : answer; } } });
	await connect();
});

afterEach(async () => {
	socket?.close();
	_resetSmooth();
	await server?.close();
	server = undefined;
	_prepareHmr();
});

it.each([
	['an empty string', ''],
	['false', false],
	['a reason', 'KYC_PENDING']
])('a hook that answers %s refuses the stream, the document and the smooth world', async (_, refusal) => {
	answer = refusal;
	const code = typeof refusal === 'string' && refusal ? refusal : 'FORBIDDEN';
	expect(await call('feed/rows', [], { stream: true })).toMatchObject({ ok: false, code });
	expect(loads).toBe(0);
	expect(await call('board/content/__doc/sync', [[], 1])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	expect(await call('world/sync', [])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
});

it.each([
	['nothing', undefined],
	['null', null],
	['true', true]
])('a hook that answers %s admits all three', async (_, admission) => {
	answer = admission;
	expect(await call('feed/rows', [], { stream: true })).toMatchObject({ ok: true });
	expect(loads).toBe(1);
	expect(await call('board/content/__doc/sync', [[], 1])).toMatchObject({ ok: true });
	expect(await call('world/sync', [])).toMatchObject({ ok: true });
});

it.each([
	['at once', (topic) => (topic.startsWith(CELL_TOPIC_PREFIX) ? '' : true)],
	['later', async (topic) => (topic.startsWith(CELL_TOPIC_PREFIX) ? '' : true)]
])('a hook that answers an empty string %s for the cells of a smooth world refuses it', async (_, hook) => {
	answer = true;
	expect(await call('grid/sync', [])).toMatchObject({ ok: true });
	socket.close();
	await connect();
	answer = hook;
	expect(await call('grid/sync', [])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
});
