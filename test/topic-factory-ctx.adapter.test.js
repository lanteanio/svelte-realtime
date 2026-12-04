// A stream or channel topic factory is always called as (ctx, ...args). The
// client's frame decides nothing about which value sits in the ctx slot: not
// the number of arguments it sends, not whether they are objects, and not
// what the factory's first parameter is called (a minified build renames it).
// Driven through the adapter's real test server.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

let api, server, users, sockets, events;
let nextId = 0;

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	users = [];
	sockets = [];
	events = [];
	api.setOperationalEventSink((event) => { events.push(event); });
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
	api.setOperationalEventSink(null);
	vi.restoreAllMocks();
});

/** @param {Record<string, any>} modules */
async function start(modules) {
	for (const [path, fn] of Object.entries(modules)) api.__register(path, fn);
	const hooks = api.realtime();
	server = await createTestServer({ handler: { ...hooks, upgrade() { return users.shift(); } } });
}

async function connect(user) {
	users.push(user);
	const socket = new WebSocket(server.wsUrl);
	const replies = new Map();
	socket.addEventListener('message', ({ data }) => {
		const frame = JSON.parse(String(data));
		if (frame.topic === '__rpc' && frame.data?.attach !== true) replies.set(frame.event, frame.data);
	});
	await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.OPEN));
	sockets.push(socket);
	return {
		async subscribe(rpc, args) {
			const id = 's' + nextId++;
			socket.send(JSON.stringify({ rpc, id, args, stream: true }));
			await vi.waitFor(() => expect(replies.has(id)).toBe(true));
			return replies.get(id);
		}
	};
}

const victim = { id: 'victim', org: 'acme' };
const attacker = { id: 'mallory', org: 'acme' };

describe('the ctx slot of a topic factory', () => {
	const shapes = {
		named: (ctx) => 'inbox:' + ctx.user.id,
		renamed: (c) => 'inbox:' + c.user.id,
		destructured: ({ user }) => 'inbox:' + user.id,
		// A minified build keeps neither the name nor the arity hint.
		minified: (a, b) => 'inbox:' + a.user.id + (b === undefined ? '' : ':' + b)
	};

	for (const [shape, factory] of Object.entries(shapes)) {
		it(`${shape}: extra, missing or object arguments cannot replace ctx`, async () => {
			await start({ ['inbox/' + shape]: api.live.stream(factory, async (ctx) => [{ id: ctx.user.id }], { merge: 'crud' }) });
			const client = await connect(attacker);
			for (const args of [[], [{ user: { id: 'victim' } }], [{ user: { id: 'victim' } }, 'x'], ['victim', 'victim', 'victim']]) {
				const reply = await client.subscribe('inbox/' + shape, args);
				if (shape === 'minified' && args[0] && typeof args[0] === 'object') {
					expect(reply).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
				} else {
					expect(reply.ok).toBe(true);
					expect(reply.topic.startsWith('inbox:mallory')).toBe(true);
					expect(reply.topic).not.toContain('victim:');
					expect(reply.topic === 'inbox:victim').toBe(false);
				}
			}
		});
	}

	it('a loader that takes more arguments than its factory keeps working', async () => {
		const seen = [];
		await start({
			'board/notes': api.live.stream((ctx, boardId) => 'notes:' + boardId, async (ctx, boardId, page, size) => {
				seen.push([boardId, page, size]);
				return [{ id: boardId + ':' + page + ':' + size }];
			}, { merge: 'crud' })
		});
		const client = await connect(victim);
		expect(await client.subscribe('board/notes', ['b1', 2, 50])).toMatchObject({ ok: true, topic: 'notes:b1', data: [{ id: 'b1:2:50' }] });
		expect(seen).toEqual([['b1', 2, 50]]);
	});
});

describe('a factory written without ctx', () => {
	it('is refused, reported on the server and never subscribes the socket', async () => {
		await start({ 'feed/legacy': api.live.stream((id) => 'feed:' + id, async () => [{ id: 1 }]) });
		const client = await connect(victim);
		const reply = await client.subscribe('feed/legacy', ['news']);
		expect(reply).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(reply.topic).toBeUndefined();
		const report = events.find((event) => event.event === 'rpc.execution.non-live-error');
		expect(report?.attributes?.path).toBe('feed/legacy');
		expect(JSON.stringify(report)).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('a channel factory written without ctx is refused the same way', async () => {
		await start({ 'doc/cursors': api.live.channel((docId) => 'cursors:' + docId, { merge: 'cursor' }) });
		const reply = await (await connect(victim)).subscribe('doc/cursors', ['d1']);
		expect(reply).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(JSON.stringify(events)).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('an object argument that yields "[object Object]" is a client error with no server report', async () => {
		await start({ 'room/join': api.live.stream((ctx, roomId) => 'room:' + roomId, async () => []) });
		const reply = await (await connect(attacker)).subscribe('room/join', [{ roomId: 'r1' }]);
		expect(reply).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(JSON.stringify(events)).not.toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('a string argument containing "[object Object]" is a client error with no server report', async () => {
		await start({ 'room/join': api.live.stream((ctx, roomId) => 'room:' + roomId, async () => []) });
		const reply = await (await connect(attacker)).subscribe('room/join', ['[object Object]']);
		expect(reply).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(JSON.stringify(events)).not.toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('a pass-through factory written without ctx reports REALTIME-ERR-TOPIC-FACTORY-CTX', async () => {
		await start({ 'feed/raw': api.live.stream((x) => x, async () => []) });
		const reply = await (await connect(victim)).subscribe('feed/raw', ['room1']);
		expect(reply).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(JSON.stringify(events)).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});
});

describe('a resolved topic with an interpolated undefined or NaN segment', () => {
	it('refuses a missing client argument with INVALID_REQUEST and no server fault report', async () => {
		await start({ 'room/missing': api.live.stream((ctx, roomId) => 'room:' + roomId, async () => []) });
		const client = await connect(victim);
		expect(await client.subscribe('room/missing', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(JSON.stringify(events)).not.toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('refuses legacy destructured and numeric-coercion factories with INTERNAL_ERROR and reports once per declaration', async () => {
		await start({
			'room/destr': api.live.stream(({ roomId }) => 'room:' + roomId, async () => []),
			'board/num': api.live.stream((id) => 'b:' + Number(id), async () => [])
		});
		const client = await connect(victim);

		expect(await client.subscribe('room/destr', [{ roomId: 'r1' }])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await client.subscribe('room/destr', [{ roomId: 'r2' }])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const destrReports = events.filter((e) => e.event === 'rpc.execution.non-live-error' && e.attributes?.path === 'room/destr');
		expect(destrReports).toHaveLength(1);
		expect(JSON.stringify(destrReports[0])).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(destrReports[0].attributes.error.message).toContain('"undefined" segment');

		expect(await client.subscribe('board/num', [42])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await client.subscribe('board/num', ['99'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const numReports = events.filter((e) => e.event === 'rpc.execution.non-live-error' && e.attributes?.path === 'board/num');
		expect(numReports).toHaveLength(1);
		expect(JSON.stringify(numReports[0])).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(numReports[0].attributes.error.message).toContain('"NaN" segment');
	});
});
