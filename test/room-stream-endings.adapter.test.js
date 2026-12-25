// A room publishes presence, owner, cursors and reactions on its topic plus an
// ending. A room whose own topic ends the same way would share a topic with a
// stream of another room, and only its own guard would be asked. Over the real
// wire: such a room is refused on every way in, a visitor the guard keeps out
// of a room receives nothing of it, and other names keep working.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

const ENDINGS = ['presence', 'owner', 'cursors', 'reactions'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let api, server, sockets, users;

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	sockets = [];
	users = [];
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
});

function register(base, room) {
	api.__register(base + '/__data', room.__dataStream, 'rooms');
	for (const [name, stream] of [['__presence', room.__presenceStream], ['__owner', room.__ownerStream], ['__cursors', room.__cursorStream], ['__reactions', room.__reactionStream]]) {
		if (stream) api.__register(base + '/' + name, stream, 'rooms');
	}
	for (const [name, action] of Object.entries(room.__actions ?? {})) api.__register(base + '/' + name, action, 'rooms');
}

/** A room that keeps everybody but ann and bob out of `priv` and admits every other id. */
function declare(kind, extra = {}) {
	return api.live[kind]({
		topic: (ctx, id) => 'room:' + id,
		topicArgs: 1,
		init: async () => [],
		presence: (ctx) => ({ name: ctx.user.id }),
		cursors: true,
		guard: (ctx, id) => {
			if (id === 'priv' && !['ann', 'bob'].includes(ctx.user.id)) throw new api.LiveError('FORBIDDEN', 'Not a member');
		},
		actions: {
			say: async (ctx, id, event, data) => { ctx.publish(event, data); return true; }
		},
		...extra
	});
}

async function start() {
	server = await createTestServer({ handler: { ...api.realtime(), upgrade: () => users.shift() } });
}

async function connect(id) {
	users.push({ id });
	const socket = new WebSocket(server.wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		frames.push(...(frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame]));
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	sockets.push(socket);
	let next = 0;
	const reply = (ref) => frames.find((f) => f.topic === '__rpc' && f.event === ref && typeof f.data?.ok === 'boolean')?.data;
	return {
		frames,
		async call(path, args, stream = false) {
			const ref = id + (++next);
			socket.send(JSON.stringify({ rpc: path, id: ref, args, ...(stream ? { stream: true } : {}) }));
			await until(() => reply(ref), 'the reply to ' + path);
			return reply(ref);
		}
	};
}

describe('a room topic that ends like a stream of another room', () => {
	it.each(ENDINGS)('is refused for the data stream, the room streams and the actions (:%s)', async (ending) => {
		register('rooms/room', declare('room', { owner: true }));
		await start();
		const ann = await connect('ann');
		expect(await ann.call('rooms/room/__data', ['priv'], true)).toMatchObject({ ok: true, topic: 'room:priv' });
		for (const stream of ['__presence', '__owner', '__cursors']) expect(await ann.call('rooms/room/' + stream, ['priv'], true)).toMatchObject({ ok: true });

		const eve = await connect('eve');
		expect(await eve.call('rooms/room/__data', ['priv'], true)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		const odd = 'priv:' + ending;
		for (const stream of ['__data', '__presence', '__owner', '__cursors']) {
			expect(await eve.call('rooms/room/' + stream, [odd], true), stream).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		}
		expect(await eve.call('rooms/room/say', [odd, 'set', { key: 'eve' }])).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });

		const bob = await connect('bob');
		expect(await bob.call('rooms/room/__data', ['priv'], true)).toMatchObject({ ok: true });
		await until(() => ann.frames.some((f) => f.topic === 'room:priv:presence' && f.event === 'join' && f.data?.key === 'bob'), 'the join of bob at ann');
		expect(eve.frames.filter((f) => typeof f.topic === 'string' && f.topic.startsWith('room:priv'))).toEqual([]);
		expect(ann.frames.filter((f) => f.topic === 'room:priv:' + ending && f.data?.key === 'eve')).toEqual([]);
	});

	it('is refused in a room without a guard and in a multiplayer room with reactions', async () => {
		register('rooms/open', declare('room', { guard: undefined }));
		register('rooms/play', declare('multiplayer', { reactions: true }));
		await start();
		const eve = await connect('eve');
		for (const ending of ENDINGS) {
			expect(await eve.call('rooms/open/__data', ['lobby:' + ending], true), ending).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(await eve.call('rooms/play/__data', ['priv:' + ending], true), ending).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
			expect(await eve.call('rooms/play/__reactions', ['priv:' + ending], true), ending).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		}
		// The ending alone is an ending too: 'room:owner' is the owner stream of a room on 'room'.
		expect(await eve.call('rooms/open/__data', ['owner'], true)).toMatchObject({ ok: false, code: 'INVALID_TOPIC' });
		expect(await eve.call('rooms/open/__data', ['lobby'], true)).toMatchObject({ ok: true, topic: 'room:lobby' });
	});

	it('says which endings are taken and how to keep the id', async () => {
		register('rooms/room', declare('room'));
		await start();
		const eve = await connect('eve');
		const refused = await eve.call('rooms/room/__data', ['team:owner'], true);
		expect(refused.error).toContain("':presence', ':owner', ':cursors' or ':reactions'");
		expect(refused.error).toContain("'board:' + id + ':room'");
	});
});

describe('names next to the endings', () => {
	it.each(['a:b', 'priv:presence:x', 'presences', 'owner:1', 'my-cursors'])('keeps room id %s working', async (id) => {
		register('rooms/room', declare('room', { owner: true }));
		register('rooms/play', declare('multiplayer', { reactions: true }));
		await start();
		const eve = await connect('eve');
		for (const base of ['rooms/room', 'rooms/play']) {
			expect(await eve.call(base + '/__data', [id], true)).toMatchObject({ ok: true, topic: 'room:' + id });
			expect(await eve.call(base + '/__presence', [id], true)).toMatchObject({ ok: true, topic: 'room:' + id + ':presence' });
			expect(await eve.call(base + '/say', [id, 'created', { id: 1 }])).toMatchObject({ ok: true });
		}
	});

	it('keeps a topic working that has the id before a fixed ending of its own', async () => {
		register('rooms/room', declare('room', { topic: (ctx, id) => 'board:' + id + ':room' }));
		await start();
		const eve = await connect('eve');
		expect(await eve.call('rooms/room/__data', ['team:owner'], true)).toMatchObject({ ok: true, topic: 'board:team:owner:room' });
	});

	it('leaves streams of the application and publishes by hand alone', async () => {
		api.__register('app/cursors', api.live.stream((ctx, id) => 'room:' + id + ':cursors', async () => [], { merge: 'cursor' }), 'app');
		api.__register('app/announce', api.live(async (ctx, id) => { ctx.publish('room:' + id + ':presence', 'join', { key: 'bot', data: {} }); return true; }), 'app');
		register('rooms/room', declare('room'));
		await start();
		const ann = await connect('ann');
		expect(await ann.call('app/cursors', ['priv'], true)).toMatchObject({ ok: true, topic: 'room:priv:cursors' });
		expect(await ann.call('rooms/room/__presence', ['priv'], true)).toMatchObject({ ok: true });
		expect(await ann.call('app/announce', ['priv'])).toMatchObject({ ok: true });
		await until(() => ann.frames.some((f) => f.topic === 'room:priv:presence' && f.data?.key === 'bot'), 'the event published by hand');
	});
});
