// A call to a function of a live module waits for the import of that module,
// before any admission. The import can take for ever, so what waits is limited
// by the data it holds, and a closed connection gives its place back.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, __registerSetup, _unregisterForTest, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _loadingBytesForTest } from '../src/server/dispatch.js';

let server;
const sockets = [];
const paths = [];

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

function lazy(path, load) {
	const loader = () => load();
	loader.__lazy = true;
	__register(path, loader, path.slice(0, path.lastIndexOf('/')));
	paths.push(path);
}

async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const client = { ws, replies: [] };
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		for (const one of frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame]) {
			if (one.topic === '__rpc') client.replies.push({ id: one.event, ...one.data });
		}
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return client;
}

const enc = new TextEncoder();
function binaryFrame(rpc, id, bytes) {
	const header = enc.encode(JSON.stringify({ rpc, id }));
	const out = new Uint8Array(3 + header.length + bytes);
	out[1] = (header.length >> 8) & 0xff;
	out[2] = header.length & 0xff;
	out.set(header, 3);
	return out;
}

beforeEach(async () => {
	_resetLifecycle();
	_prepareHmr();
	server = await createTestServer({ handler: { ...realtime({}), upgrade() { return { id: 'u' }; } } });
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
	await server?.close();
	server = undefined;
	for (const path of paths.splice(0)) _unregisterForTest(path);
	_prepareHmr();
});

const never = () => new Promise(() => {});
const big = 'x'.repeat(500 * 1024);

it('lets one connection wait with 4 MiB of calls for a module that never loads, and refuses the rest', async () => {
	lazy('slow/echo', never);
	const client = await connect();
	for (let i = 0; i < 12; i++) client.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'c' + i, args: [big] }));
	await until(() => client.replies.length === 4, 'the refusals');
	expect(client.replies).toEqual(['c8', 'c9', 'c10', 'c11'].map((id) => expect.objectContaining({ id, ok: false, code: 'OVERLOADED', reason: 'queue_full', scope: 'connection' })));
	expect(_loadingBytesForTest()).toBeGreaterThan(8 * 500 * 1024);
	// Another connection has its own share.
	const other = await connect();
	other.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'o1', args: ['small'] }));
	await sleep(50);
	expect(other.replies).toEqual([]);
});

it('frees what the waiting calls of a connection held when it closes', async () => {
	lazy('slow/echo', never);
	const client = await connect();
	for (let i = 0; i < 4; i++) client.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'c' + i, args: [big] }));
	await until(() => _loadingBytesForTest() > 4 * 500 * 1024, 'the calls to wait');
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');
});

it('counts the payload of a binary call', async () => {
	lazy('slow/blob', never);
	const client = await connect();
	for (let i = 0; i < 12; i++) client.ws.send(binaryFrame('slow/blob', 'b' + i, 500 * 1024));
	await until(() => client.replies.length === 4, 'the refusals');
	expect(client.replies.every((reply) => reply.code === 'OVERLOADED')).toBe(true);
});

// 40 calls stay below what the ordinary admission lets one connection run and queue.
it('answers every call, in order, for a module that loads in time', async () => {
	let loads = 0;
	const echo = live(async (_ctx, n) => n);
	lazy('late/echo', async () => { loads++; await sleep(40); return echo; });
	const client = await connect();
	for (let i = 0; i < 40; i++) client.ws.send(JSON.stringify({ rpc: 'late/echo', id: 'c' + i, args: [i] }));
	await until(() => client.replies.length === 40, 'the answers');
	expect(client.replies.map((reply) => reply.data)).toEqual(Array.from({ length: 40 }, (_, i) => i));
	// Each of the first calls starts a load of its own, the rest share the newest.
	expect(loads).toBe(16);
	expect(_loadingBytesForTest()).toBe(0);
});

it('still loads another module for a connection whose calls wait for one that never loads', async () => {
	lazy('slow/echo', never);
	const echo = live(async (_ctx, n) => n);
	lazy('late/echo', async () => { await sleep(20); return echo; });
	const client = await connect();
	for (let i = 0; i < 9; i++) client.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'c' + i, args: [big] }));
	await until(() => client.replies.length === 1, 'the first refusal');
	client.ws.send(JSON.stringify({ rpc: 'late/echo', id: 'ok', args: [7] }));
	await until(() => client.replies.length === 2, 'the answer');
	expect(client.replies[1]).toMatchObject({ id: 'ok', ok: true, data: 7 });
});

it('answers a module that fails to load with an internal error for every waiting call', async () => {
	lazy('broken/echo', async () => { await sleep(20); throw new Error('does not compile'); });
	const client = await connect();
	for (let i = 0; i < 3; i++) client.ws.send(JSON.stringify({ rpc: 'broken/echo', id: 'c' + i, args: [] }));
	await until(() => client.replies.length === 3, 'the answers');
	expect(client.replies.every((reply) => reply.code === 'INTERNAL_ERROR')).toBe(true);
	expect(_loadingBytesForTest()).toBe(0);
});

it('keeps no later entry of a sequential batch after its connection closed', async () => {
	let loads = 0;
	lazy('slow/echo', () => { loads++; return never(); });
	const client = await connect();
	client.ws.send(JSON.stringify({ batch: [0, 1, 2].map((i) => ({ rpc: 'slow/echo', id: 'b' + i, args: ['x'.repeat(200_000)] })), sequential: true }));
	await until(() => _loadingBytesForTest() > 200_000, 'the first entry to wait');
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');
	await sleep(50);
	expect(_loadingBytesForTest()).toBe(0);
	expect(loads).toBe(1);
});

it('does not make the calls to an edited module wait for the version that hangs', async () => {
	lazy('slow/echo', never);
	const client = await connect();
	for (let i = 0; i < 20; i++) client.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'c' + i, args: [i] }));
	await until(() => _loadingBytesForTest() > 20 * 2048, 'the calls to wait');
	lazy('slow/echo', async () => live(async (_ctx, n) => n));
	client.ws.send(JSON.stringify({ rpc: 'slow/echo', id: 'after', args: [7] }));
	await until(() => client.replies.length === 1, 'the answer');
	expect(client.replies[0]).toMatchObject({ id: 'after', ok: true, data: 7 });
});

function uploadFrame(streamId, path, args, bytes) {
	const header = enc.encode(JSON.stringify({ path, args }));
	const out = new Uint8Array(12 + header.length + bytes);
	const view = new DataView(out.buffer);
	out[0] = 1;
	out[1] = 3;
	view.setUint32(2, streamId);
	view.setUint16(10, header.length);
	out.set(header, 12);
	return out;
}

it('counts the arguments of an upload, frees them on close, and still runs one that loads in time', async () => {
	lazy('slow/save', never);
	const client = await connect();
	client.ws.send(uploadFrame(1, 'slow/save', ['x'.repeat(50_000)], 100));
	await until(() => _loadingBytesForTest() > 50_000, 'the upload to wait');
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');

	lazy('late/save', async () => {
		await sleep(20);
		return live.upload(async (ctx, name) => {
			let size = 0;
			for await (const chunk of ctx.stream) size += chunk.length;
			return { name, size };
		});
	});
	const next = await connect();
	const answers = [];
	next.ws.addEventListener('message', (event) => {
		const frame = JSON.parse(event.data);
		for (const one of frame.type === 'batch' ? frame.events : [frame]) if (one.topic === '__upload' && 'ok' in one.data) answers.push(one.data);
	});
	next.ws.send(uploadFrame(1, 'late/save', ['a.txt'], 100));
	await until(() => answers.length === 1, 'the upload answer');
	expect(answers[0]).toMatchObject({ ok: true, data: { name: 'a.txt', size: 100 } });
	expect(_loadingBytesForTest()).toBe(0);
});

const chunk = 'x'.repeat(200_000);

it.each([false, true])('counts a whole batch while one entry waits (sequential: %s)', async (sequential) => {
	lazy('slow/echo', never);
	__register('ready/echo', live(async (_ctx, n) => n));
	paths.push('ready/echo');
	const client = await connect();
	// Only the small first entry waits. The large ones stay in memory with it.
	const batch = [{ rpc: 'slow/echo', id: 'b0', args: [] }, ...[1, 2, 3, 4].map((i) => ({ rpc: 'ready/echo', id: 'b' + i, args: [chunk] }))];
	for (let i = 0; i < 4; i++) client.ws.send(JSON.stringify({ batch, sequential }));
	await until(() => _loadingBytesForTest() > 3_200_000, 'the batches to wait');
	expect(_loadingBytesForTest()).toBeLessThan(3_300_000);
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');
});

// Every call waits first for the files that set something up for the whole app.
const frames = {
	'a call': (id) => JSON.stringify({ rpc: 'ready/echo', id, args: [big] }),
	'a stream': (id) => JSON.stringify({ rpc: 'ready/rows', id, args: [big], stream: true }),
	'a call without an answer': () => JSON.stringify({ rpc: 'ready/echo', args: [big] }),
	'a parallel batch': (id) => JSON.stringify({ batch: [0, 1].map((i) => ({ rpc: 'ready/echo', id: id + '-' + i, args: [chunk] })) }),
	'a sequential batch': (id) => JSON.stringify({ batch: [0, 1].map((i) => ({ rpc: 'ready/echo', id: id + '-' + i, args: [chunk] })), sequential: true }),
	'a binary call': (id) => binaryFrame('ready/blob', id, 500 * 1024)
};

it.each(Object.keys(frames))('limits %s that waits for a file every call needs, and frees it on close', async (kind) => {
	__registerSetup('account', never, true);
	__register('ready/echo', live(async (_ctx, n) => n));
	__register('ready/rows', live.stream('rows', async () => []));
	__register('ready/blob', live.binary(async () => 1));
	paths.push('ready/echo', 'ready/rows', 'ready/blob');
	const client = await connect();
	for (let i = 0; i < 16; i++) client.ws.send(frames[kind]('c' + i));
	await until(() => _loadingBytesForTest() > 3_500_000, 'the calls to wait');
	await sleep(100);
	expect(_loadingBytesForTest()).toBeLessThanOrEqual(4 * 1024 * 1024);
	const refused = client.replies.flatMap((reply) => reply.batch ?? [reply]);
	if (kind === 'a call without an answer') expect(refused).toEqual([]);
	else {
		expect(refused.length).toBeGreaterThan(0);
		for (const reply of refused) expect(reply).toMatchObject({ id: expect.stringMatching(/^c\d/), ok: false, code: 'OVERLOADED', reason: 'queue_full', scope: 'connection' });
	}
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');
});

it('limits uploads that wait for a file every call needs, and frees them on close', async () => {
	__registerSetup('account', never, true);
	__register('ready/save', live.upload(async () => 1));
	paths.push('ready/save');
	const client = await connect();
	const answers = [];
	client.ws.addEventListener('message', (event) => {
		const frame = JSON.parse(event.data);
		for (const one of frame.type === 'batch' ? frame.events : [frame]) if (one.topic === '__upload' && 'ok' in one.data) answers.push(one.data);
	});
	for (let i = 0; i < 9; i++) client.ws.send(JSON.stringify({ rpc: 'ready/echo', id: 'c' + i, args: [big] }));
	await until(() => client.replies.length === 1, 'the connection to be full');
	client.ws.send(uploadFrame(1, 'ready/save', ['x'.repeat(60_000), 'x'.repeat(2000)], 100));
	client.ws.send(uploadFrame(2, 'ready/save', ['x'.repeat(60_000)], 100));
	await until(() => answers.length > 0, 'the refused upload');
	expect(answers[0]).toMatchObject({ ok: false, code: 'OVERLOADED' });
	client.ws.close();
	await until(() => _loadingBytesForTest() === 0, 'the release');
});

it('answers the calls that waited once the file is there, and calls after a reload do not wait for the old one', async () => {
	let loaded;
	__registerSetup('account', () => new Promise((resolve) => { loaded = resolve; }), true);
	__register('ready/echo', live(async (_ctx, n) => n));
	paths.push('ready/echo');
	const client = await connect();
	for (let i = 0; i < 30; i++) client.ws.send(JSON.stringify({ rpc: 'ready/echo', id: 'c' + i, args: [i] }));
	client.ws.send(JSON.stringify({ batch: [{ rpc: 'ready/echo', id: 'b0', args: ['b'] }] }));
	await until(() => _loadingBytesForTest() > 30 * 2048, 'the calls to wait');
	expect(client.replies).toEqual([]);
	loaded(null);
	await until(() => client.replies.length === 31, 'the answers');
	expect(client.replies.slice(0, 30).map((reply) => reply.data)).toEqual(Array.from({ length: 30 }, (_, i) => i));
	expect(client.replies[30].batch).toEqual([expect.objectContaining({ id: 'b0', ok: true, data: 'b' })]);
	expect(_loadingBytesForTest()).toBe(0);

	__registerSetup('account', never, true);
	for (let i = 0; i < 20; i++) client.ws.send(JSON.stringify({ rpc: 'ready/echo', id: 'd' + i, args: [i] }));
	await until(() => _loadingBytesForTest() > 20 * 2048, 'the calls to wait');
	_prepareHmr();
	__registerSetup('account', async () => null, true);
	__register('ready/echo', live(async (_ctx, n) => n));
	client.ws.send(JSON.stringify({ rpc: 'ready/echo', id: 'after', args: [7] }));
	await until(() => client.replies.find((reply) => reply.id === 'after'), 'the answer after the reload');
	expect(client.replies.at(-1)).toMatchObject({ id: 'after', ok: true, data: 7 });
});
