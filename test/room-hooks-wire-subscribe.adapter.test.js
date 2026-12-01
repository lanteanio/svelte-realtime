// A guarded room wired through its `.hooks` export, on the adapter's test
// server with the adapter's default configuration (wire-subscribe
// authorization off until realtime arms it). A connection the room guard
// refuses sends a raw subscribe frame for the room's data topic: it must be
// denied, so the guard cannot be skipped by naming the topic directly. The
// same holds for an app that routes RPC frames through `handleRpc` itself.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let api, server, sockets, users, board;
const members = new Map([['alice', new Set(['secret'])]]);

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	sockets = [];
	users = [];
	board = api.live.room({
		topic: (ctx, id) => 'board:' + id,
		topicArgs: 1,
		init: async (ctx, id) => [{ id: 'note-1', board: id, text: 'acquisition shortlist' }],
		guard: (ctx, id) => {
			if (!members.get(ctx.user?.id)?.has(id)) throw new api.LiveError('FORBIDDEN', 'Not a member');
		},
		actions: {
			add: async (ctx, id, text) => { ctx.publish('created', { id: 'n' + Date.now(), text }); return true; }
		}
	});
	api.__register('collab/board/__data', board.__dataStream, 'collab');
	for (const [name, action] of Object.entries(board.__actions)) api.__register('collab/board/' + name, action, 'collab');
	api.__register('collab/ping', api.live(async () => 'pong'), 'collab');
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
	vi.restoreAllMocks();
});

/** @param {Record<string, any>} handler */
async function start(handler) {
	server = await createTestServer({ handler: { ...handler, upgrade() { return users.shift(); } } });
}

async function connect(user) {
	users.push(user);
	const socket = new WebSocket(server.wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		if (frame.type === 'batch' && Array.isArray(frame.events)) frames.push(...frame.events);
		else frames.push(frame);
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	sockets.push(socket);
	let next = 0;
	const reply = (id) => frames.find((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean')?.data;
	return {
		frames,
		async call(path, args = [], extra = {}) {
			const id = 'c' + (++next);
			socket.send(JSON.stringify({ rpc: path, id, args, ...extra }));
			await until(() => reply(id), 'the reply to ' + path);
			return reply(id);
		},
		async wire(topic) {
			const ref = ++next;
			socket.send(JSON.stringify({ type: 'subscribe', topic, ref }));
			await until(() => frames.some((f) => f.ref === ref && (f.type === 'subscribed' || f.type === 'subscribe-denied')), 'the wire subscribe ack');
			return frames.find((f) => f.ref === ref);
		},
		async wireBatch(topics) {
			const ref = ++next;
			socket.send(JSON.stringify({ type: 'subscribe-batch', topics, ref }));
			const acks = () => frames.filter((f) => f.ref === ref && (f.type === 'subscribed' || f.type === 'subscribe-denied'));
			await until(() => acks().length === topics.length, 'the batch acks');
			return acks();
		}
	};
}

/** A raw subscriber must not receive what a member's action publishes. */
async function leaks(intruder) {
	const member = await connect({ id: 'alice' });
	expect(await member.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: true });
	const text = 'leak-check-' + Math.random().toString(36).slice(2);
	expect(await member.call('collab/board/add', ['secret', text])).toMatchObject({ ok: true });
	await until(() => member.frames.some((f) => JSON.stringify(f).includes(text)), 'the member copy of the publish');
	await sleep(50);
	return intruder.frames.some((f) => JSON.stringify(f).includes(text));
}

describe('room .hooks wiring', () => {
	it('is the hook set realtime() returns, init included', () => {
		const hooks = board.hooks;
		const reference = api.realtime();
		expect(Object.keys(hooks).sort()).toEqual(Object.keys(reference).sort());
		for (const name of ['init', 'open', 'close', 'message', 'subscribe', 'unsubscribe', 'shutdown']) {
			expect(typeof hooks[name]).toBe('function');
		}
		expect(Object.hasOwn(hooks, 'subscribeBatch')).toBe(true);
		expect(hooks.subscribeBatch).toBeUndefined();
		expect(board.hooks).toBe(hooks);
	});

	it('denies a raw subscribe to the room topic when the whole set is exported', async () => {
		await start(board.hooks);
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('denies it with the three-hook destructure once the connection has sent an RPC', async () => {
		const { message, close, unsubscribe } = board.hooks;
		await start({ message, close, unsubscribe });
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('still lets a member join through the guarded stream', async () => {
		await start(board.hooks);
		const member = await connect({ id: 'alice' });
		expect(await member.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: true, data: [{ id: 'note-1' }] });
		const refused = await connect({ id: 'mallory' });
		expect(await refused.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	});

	it('init fails closed when the adapter cannot arm strict wire-subscribe authorization', () => {
		expect(() => board.hooks.init({ platform: { publish() {} } })).toThrow(/strict wire-subscribe authorization is unavailable/);
	});
});

describe('an RPC hook that calls handleRpc itself', () => {
	it('arms the gate on the first RPC, so a raw subscribe to the room topic is denied', async () => {
		await start({
			message(ws, { data, platform }) { api.handleRpc(ws, data, platform); },
			close: api.close,
			unsubscribe: api.unsubscribe
		});
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('leaves the gate alone when the app opted out, and the raw subscriber then gets the fan-out', async () => {
		api.realtime({ authorizeWireSubscribe: false });
		await start({
			message(ws, { data, platform }) { api.handleRpc(ws, data, platform); },
			close: api.close,
			unsubscribe: api.unsubscribe
		});
		const client = await connect({ id: 'mallory' });
		expect(await client.call('collab/ping')).toMatchObject({ ok: true });
		expect(await client.wire('board:secret')).toMatchObject({ type: 'subscribed', topic: 'board:secret' });
		// The same probe the denials rely on does see a delivery.
		expect(await leaks(client)).toBe(true);
	});
});

describe('room .hooks object', () => {
	it('is one frozen object shared by every room, and reading it keeps an app opt-out', async () => {
		api.realtime({ authorizeWireSubscribe: false });
		const other = api.live.room({ topic: (ctx, id) => 'other:' + id, init: async () => [] });
		expect(other.hooks).toBe(board.hooks);
		expect(Object.isFrozen(board.hooks)).toBe(true);
		await start(board.hooks);
		const client = await connect({ id: 'mallory' });
		expect(await client.wire('board:open')).toMatchObject({ type: 'subscribed', topic: 'board:open' });
	});

	it('denies a raw subscribe-batch frame for the room topic', async () => {
		await start(board.hooks);
		const intruder = await connect({ id: 'mallory' });
		const acks = await intruder.wireBatch(['board:secret', 'board:other']);
		expect(acks.map((f) => ({ type: f.type, reason: f.reason }))).toEqual([
			{ type: 'subscribe-denied', reason: 'FORBIDDEN' },
			{ type: 'subscribe-denied', reason: 'FORBIDDEN' }
		]);
		expect(await leaks(intruder)).toBe(false);
	});
});

describe('the arming memo', () => {
	const empty = () => new ArrayBuffer(0);

	it('asks a platform again when it did not confirm strict, and reports once per platform without hiding later platforms', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		for (const answer of [() => 'legacy', () => undefined, () => { throw new Error('retired'); }]) {
			const calls = [];
			const platform = { authorizeWireSubscribe(mode) { calls.push(mode); return answer(); } };
			// One socket for both frames: an unconfirmed answer must not be remembered for it either.
			const ws = {};
			api.handleRpc(ws, empty(), platform);
			api.handleRpc(ws, empty(), platform);
			expect(calls).toEqual(['strict', 'strict']);
		}
		expect(errors.filter((line) => line.includes('wire-subscribe.unavailable'))).toHaveLength(3);
	});

	it('arms every instance of a class-based platform wrapper rather than memoizing on the class prototype', () => {
		const calls = [];
		class WrappedPlatform {
			constructor(name) { this.name = name; }
			publish() {}
			authorizeWireSubscribe(mode) { calls.push([this.name, mode]); return 'strict'; }
		}
		const first = new WrappedPlatform('epoch-1');
		const second = new WrappedPlatform('epoch-2');
		api.handleRpc({}, empty(), first);
		api.handleRpc({}, empty(), first);
		api.handleRpc({}, empty(), second);
		expect(calls).toEqual([['epoch-1', 'strict'], ['epoch-2', 'strict']]);
	});

	it('deduplicates unavailable reports per base platform and per socket, and keeps reporting across servers', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		// Server A arms via init; that must not suppress reporting on a separate bare platform.
		board.hooks.init({
			platform: { publish() {}, authorizeWireSubscribe: () => 'strict' }
		});
		// Older adapter: per-connection Object.create(baseWithoutMethod) logs once for the whole base platform.
		const baseWithoutMethod = { publish() {} };
		api.message({}, { data: empty(), platform: Object.create(baseWithoutMethod) });
		api.message({}, { data: empty(), platform: Object.create(baseWithoutMethod) });
		// Per-frame bare wrappers on one socket through message() log once for that socket, not every frame.
		const ws = {};
		api.message(ws, { data: empty(), platform: { publish() {} } });
		api.message(ws, { data: empty(), platform: { publish() {} } });
		const reports = errors.filter((line) => line.includes('wire-subscribe.unavailable'));
		expect(reports).toHaveLength(2);
		expect(reports[0]).toContain('This platform object did not confirm strict wire-subscribe authorization; unless the worker already armed it');
	});

	it('reports a platform without authorizeWireSubscribe and asks again on the next frame', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		// A wrapper that copied the adapter platform's own properties loses the inherited method.
		const ws = {};
		api.handleRpc(ws, empty(), { publish() {} });
		const calls = [];
		api.handleRpc(ws, empty(), { authorizeWireSubscribe(mode) { calls.push(mode); return 'strict'; } });
		expect(calls).toEqual(['strict']);
		const reports = errors.filter((line) => line.includes('wire-subscribe.unavailable'));
		expect(reports).toHaveLength(1);
		expect(reports[0]).toContain('no authorizeWireSubscribe');
	});

	it('never throws out of handleRpc, whatever the platform does', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		const unprintable = { authorizeWireSubscribe: () => Object.create(null) };
		expect(api.handleRpc({}, empty(), unprintable)).toBe(false);
		expect(errors.find((line) => line.includes('wire-subscribe.unavailable'))).toContain('"answer":"object"');
		const getter = Object.defineProperty({}, 'authorizeWireSubscribe', { get() { throw new Error('trap'); } });
		expect(api.handleRpc({}, empty(), getter)).toBe(false);
	});

	it('contains a console.error that throws while reporting', () => {
		const report = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('console down'); });
		expect(api.handleRpc({}, empty(), { authorizeWireSubscribe: () => 'legacy' })).toBe(false);
		expect(report).toHaveBeenCalledTimes(1);
	});

	it('reports a falsy thrown value as a throw, not as an answer', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		expect(api.handleRpc({}, empty(), { authorizeWireSubscribe() { throw undefined; } })).toBe(false);
		const line = errors.find((entry) => entry.includes('wire-subscribe.unavailable'));
		expect(line).toContain('"answer":null');
		expect(line).toContain('"error":"undefined"');
	});

	it('arms a replacement platform that carries every own key of an armed one', () => {
		const first = [];
		const armed = { authorizeWireSubscribe(mode) { first.push(mode); return 'strict'; }, publish() {} };
		api.handleRpc({}, empty(), armed);
		api.handleRpc({}, empty(), armed);
		expect(first).toEqual(['strict']);
		// A dev server reload copies the retired platform's own keys onto the next one.
		const next = [];
		const replacement = {};
		for (const key of Reflect.ownKeys(armed)) Reflect.defineProperty(replacement, key, Reflect.getOwnPropertyDescriptor(armed, key));
		replacement.authorizeWireSubscribe = (mode) => { next.push(mode); return 'strict'; };
		api.handleRpc({}, empty(), replacement);
		expect(next).toEqual(['strict']);
	});

	it('asks the adapter once per worker base platform, not once per frame or connection', async () => {
		const hooks = api.realtime();
		await start({ message: hooks.message, close: hooks.close, unsubscribe: hooks.unsubscribe });
		let calls = 0;
		const arm = server.platform.authorizeWireSubscribe;
		server.platform.authorizeWireSubscribe = function (mode) { calls++; return arm.call(this, mode); };
		const first = await connect({ id: 'mallory' });
		const second = await connect({ id: 'trudy' });
		for (let i = 0; i < 10; i++) {
			expect(await first.call('collab/ping')).toMatchObject({ ok: true });
			expect(await second.call('collab/ping')).toMatchObject({ ok: true });
		}
		expect(calls).toBe(1);
	});

	it('asks once per socket when an app hands handleRpc a fresh platform wrapper every frame', async () => {
		let calls = 0;
		await start({
			message(ws, { data, platform }) {
				const wrapper = Object.assign(Object.create(platform), { authorizeWireSubscribe(mode) { calls++; return platform.authorizeWireSubscribe(mode); } });
				api.handleRpc(ws, data, wrapper);
			},
			close: api.close,
			unsubscribe: api.unsubscribe
		});
		const client = await connect({ id: 'mallory' });
		for (let i = 0; i < 10; i++) expect(await client.call('collab/ping')).toMatchObject({ ok: true });
		expect(calls).toBe(1);
		expect(await client.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
	});

	it('a createMessage platform transform does not make every frame ask again', async () => {
		let seamCalls = 0;
		let baseCalls = 0;
		const message = api.createMessage({
			platform: (p) => Object.assign(Object.create(p), { authorizeWireSubscribe(mode) { seamCalls++; return p.authorizeWireSubscribe(mode); } })
		});
		await start({ message, close: api.close, unsubscribe: api.unsubscribe });
		const arm = server.platform.authorizeWireSubscribe;
		server.platform.authorizeWireSubscribe = function (mode) { baseCalls++; return arm.call(this, mode); };
		const client = await connect({ id: 'mallory' });
		for (let i = 0; i < 20; i++) expect(await client.call('collab/ping')).toMatchObject({ ok: true });
		expect(baseCalls).toBe(1);
		expect(seamCalls).toBe(0);
		expect(await client.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
	});
});
