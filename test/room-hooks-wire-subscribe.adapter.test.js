// A guarded room wired through its `.hooks` export, on the adapter's test
// server with the adapter's default configuration. A connection the room guard
// refuses sends a raw subscribe frame for the room's data topic: it must be
// denied, so the guard cannot be skipped by naming the topic directly. The
// same holds for an app that routes RPC frames through `handleRpc` itself.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { _scopedFrameworkPrefixes } from '../src/server/subscribe-gate.js';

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

/** @param {Record<string, any>} handler @param {Record<string, any>} [options] */
async function start(handler, options) {
	server = await createTestServer({ ...options, handler: { ...handler, upgrade() { return users.shift(); } } });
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
	const closed = new Promise((resolve) => {
		socket.addEventListener('close', (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	sockets.push(socket);
	let next = 0;
	const reply = (id) => frames.find((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean')?.data;
	return {
		socket,
		closed,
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

describe('tenant isolation of framework subscriptions', () => {
	it.each([false, true])('returns the scoped admission result over a live connection (batch=%s)', async batch => {
		const seen = [];
		const hooks = api.realtime({
			tenant: user => user.org ?? null,
			...(batch ? { subscribeBatch(_ws, topics) { seen.push(...topics); return {}; } }
				: { subscribe(_ws, topic) { seen.push(topic); return true; } })
		});
		// Use a server subscription. A raw wire request could be refused
		// independently of tenant scoping by the adapter's grant check.
		api.__register('collab/join', api.live(async (ctx, topic) => {
			const refusal = await ctx.platform.subscribe(ctx.ws, topic);
			if (refusal) throw new api.LiveError(refusal, 'Subscription refused');
			return ctx.ws.isSubscribed(topic);
		}), 'collab');
		await start(hooks);
		const tenant = await connect({ id: 'alice', org: 'acme' });
		const unscoped = await connect({ id: 'bob' });
		expect(_scopedFrameworkPrefixes).toEqual(expect.arrayContaining(['__crdt:', '__smooth:', '__smoothcell:']));
		for (const prefix of _scopedFrameworkPrefixes) {
			const suffix = prefix === '__smoothcell:' ? 'arena#3,-2' : 'arena';
			const own = prefix + '@t/acme/' + suffix;
			const other = prefix + '@t/globex/' + suffix;
			seen.length = 0;
			expect(await tenant.call('collab/join', [other])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(await unscoped.call('collab/join', [own])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(seen).toEqual([]);
			expect(await tenant.call('collab/join', [own])).toMatchObject({ ok: true, data: true });
			expect(seen).toEqual([prefix + suffix]);
		}
	});
});

/** A raw subscriber must not receive what a member's action publishes. */
async function leaks(intruder) {
	const member = await connect({ id: 'alice' });
	expect(await member.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: true });
	const text = 'leak-check-' + Math.random().toString(36).slice(2);
	expect(await member.call('collab/board/add', ['secret', text])).toMatchObject({ ok: true });
	await until(() => member.frames.some((f) => JSON.stringify(f).includes(text)), 'the member copy of the publish');
	// Synchronize on intruder's own ordered connection instead of a fixed sleep:
	// any publish dispatched to intruder before member's reply arrives before this ping reply.
	expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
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
		await start({ message, close, unsubscribe }, { authorizeWireSubscribe: false });
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('without init, open, or subscribe, delivers before the first message arms the gate and revokes early subscriptions afterwards on adapters with startup recheck', async () => {
		const { message, close, unsubscribe } = board.hooks;
		// Open until realtime turns strict mode on, which overrides this option.
		await start({ message, close, unsubscribe }, { authorizeWireSubscribe: false });
		const intruder = await connect({ id: 'mallory' });
		// Before any message hook handles a frame on this worker, the gate is not yet armed.
		const early = await intruder.wire('board:secret');
		expect(early).toMatchObject({ type: 'subscribed', topic: 'board:secret' });
		const preArmText = 'pre-arm-' + Math.random().toString(36).slice(2);
		server.platform.publish('board:secret', 'created', { id: 'pre-arm', text: preArmText });
		await until(() => intruder.frames.some((f) => JSON.stringify(f).includes(preArmText)), 'the pre-arm publish');

		// A later message arms the gate for future raw subscribes.
		expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await intruder.wire('board:other')).toMatchObject({ type: 'subscribe-denied', topic: 'board:other', reason: 'FORBIDDEN' });

		if (adapterNewerThan('0.6.0-next.99')) {
			// Adapters with startup recheck revoke the early wire subscription and notify the client.
			await until(
				() => intruder.frames.some((f) => f.type === 'subscribe-denied' && f.topic === 'board:secret' && f.ref === early.ref),
				'the retroactive subscribe-denied frame'
			);
			expect(intruder.frames).toContainEqual(expect.objectContaining({
				type: 'subscribe-denied', topic: 'board:secret', ref: early.ref, reason: 'FORBIDDEN'
			}));
			expect(await leaks(intruder)).toBe(false);
		} else {
			// Registry releases through 0.6.0-next.99 leave an already-accepted early raw subscription active.
			expect(intruder.frames.some((f) => f.type === 'subscribe-denied' && f.topic === 'board:secret')).toBe(false);
			expect(await leaks(intruder)).toBe(true);
		}
	});

	it('still lets a member join through the guarded stream', async () => {
		await start(board.hooks);
		const member = await connect({ id: 'alice' });
		expect(await member.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: true, data: [{ id: 'note-1' }] });
		const refused = await connect({ id: 'mallory' });
		expect(await refused.call('collab/board/__data', ['secret'], { stream: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	});

	it('init fails closed when the adapter cannot arm strict wire-subscribe authorization', () => {
		expect(() => board.hooks.init({ platform: { publish() {} } })).toThrow(/Platform activation failed.*authorizeWireSubscribe: missing function/);
	});
});

describe('room presence on adapter close', () => {
	it.each([
		{ closeCode: 4410, hold: false },
		{ closeCode: 4403, hold: false },
		{ closeCode: 1000, hold: true },
		{ closeCode: 1006, hold: true },
		{ closeCode: 1000, hold: false, omitCode: true }
	])('releases or holds each identity at the close boundary ($closeCode, hold=$hold, omit=$omitCode)', async ({ closeCode, hold, omitCode }) => {
		const hooks = api.realtime();
		const socketsById = new Map();
		const closeContexts = [];
		const onLeave = vi.fn();
		const room = api.live.room({ topic: () => 'room-close', init: async () => [], presence: ctx => ({ name: ctx.user.id }), owner: true, onLeave });
		const pointers = api.live.multiplayer({ topic: () => 'cursor-close', cursors: true });
		api.__register('close/room/__data', room.__dataStream);
		api.__register('close/room/__presence', room.__presenceStream);
		api.__register('close/room/__owner', room.__ownerStream);
		api.__register('close/pointer/__cursors', pointers.__cursorStream);
		api.__register('close/pointer/__cursor/move', pointers.__cursorMove);
		await start({
			...hooks,
			open(ws, ctx) { socketsById.set(ws.getUserData().id, ws); return hooks.open(ws, ctx); },
			close(ws, ctx) {
				closeContexts.push({ code: ctx.code, leave: ctx.leave });
				return hooks.close(ws, omitCode ? { platform: ctx.platform, subscriptions: ctx.subscriptions } : ctx);
			}
		});
		const alice = await connect({ id: 'alice' });
		const bob = await connect({ id: 'bob' });
		const attach = (client, path) => client.call(path, [], { stream: true });
		expect(await attach(alice, 'close/room/__data')).toMatchObject({ ok: true });
		expect(await attach(bob, 'close/room/__data')).toMatchObject({ ok: true });
		expect(await attach(bob, 'close/room/__owner')).toMatchObject({ ok: true, data: { key: 'alice' } });
		expect(await attach(bob, 'close/room/__presence')).toMatchObject({ ok: true });
		expect(await attach(bob, 'close/pointer/__cursors')).toMatchObject({ ok: true });
		expect(await alice.call('close/pointer/__cursor/move', [{ x: 7 }])).toMatchObject({ ok: true });
		await until(() => bob.frames.some(f => f.topic === 'cursor-close:cursors' && f.event === 'update'), 'the cursor sample');
		bob.frames.length = 0;

		if (closeCode === 4410) alice.socket.close(4410);
		else if (closeCode === 1006) socketsById.get('alice').close();
		else socketsById.get('alice').end(closeCode, closeCode === 4403 ? 'session_revoked' : '');
		await alice.closed;
		await until(() => closeContexts.length === 1, 'the close hook');
		expect(closeContexts[0]).toEqual({ code: closeCode, leave: closeCode === 4410 });
		const changes = () => bob.frames.filter(f =>
			(f.topic === 'room-close:presence' && (f.event === 'leave' || f.event === 'join')) ||
			(f.topic === 'room-close:owner' && f.event === 'set') ||
			(f.topic === 'cursor-close:cursors' && f.event === 'remove'));
		if (hold) {
			const rejoined = await connect({ id: 'alice' });
			expect(await attach(rejoined, 'close/room/__data')).toMatchObject({ ok: true });
			expect(await rejoined.call('close/pointer/__cursor/move', [{ x: 8 }])).toMatchObject({ ok: true });
			expect(await bob.call('collab/ping')).toMatchObject({ ok: true });
			expect(changes()).toEqual([]);
			expect(onLeave).not.toHaveBeenCalled();
		} else {
			await until(() => changes().length >= 3, 'immediate presence, owner and cursor changes');
			expect(changes()).toEqual(expect.arrayContaining([
				expect.objectContaining({ topic: 'room-close:presence', event: 'leave', data: { key: 'alice' } }),
				expect.objectContaining({ topic: 'room-close:owner', event: 'set', data: expect.objectContaining({ key: 'bob' }) }),
				expect.objectContaining({ topic: 'cursor-close:cursors', event: 'remove', data: { key: 'alice' } })
			]));
			expect(onLeave).toHaveBeenCalledOnce();
		}
	});
});

it('releases the claim slots for a refused room join and admits a later authorized retry', async () => {
	const { _claimSlotCountForTests } = await import('../src/server/room-owner.js');
	const room = api.live.room({
		topic: () => 'board:planning', init: async () => [],
		owner: true, presence: (ctx) => ({ name: ctx.user.id })
	});
	api.__register('planning/room/__data', room.__dataStream);
	api.__register('planning/room/__owner', room.__ownerStream);
	api.__register('planning/room/__presence', room.__presenceStream);
	let allow = false;
	let nativeSocket;
	const hooks = api.realtime({
		subscribe(ws, topic) {
			nativeSocket = ws;
			return topic !== 'board:planning' || allow;
		}
	});
	await start(hooks);
	const client = await connect({ id: 'alice' });
	const stream = (name) => client.call('planning/room/__' + name, [], { stream: true });
	expect(await stream('data')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	expect(nativeSocket).toBeDefined();
	expect(_claimSlotCountForTests(nativeSocket)).toBe(0);

	allow = true;
	expect(await stream('data')).toMatchObject({ ok: true });
	expect(await stream('owner')).toMatchObject({ ok: true, data: { key: 'alice', reason: 'claimed' } });
	expect(await stream('presence')).toMatchObject({ ok: true, data: [{ key: 'alice', data: { name: 'alice' } }] });
	expect(_claimSlotCountForTests(nativeSocket)).toBe(0);
});

describe('an RPC hook that calls handleRpc itself', () => {
	it('arms the gate on the first RPC, so a raw subscribe to the room topic is denied', async () => {
		await start({
			message(ws, { data, platform }) { api.handleRpc(ws, data, platform); },
			close: api.close,
			unsubscribe: api.unsubscribe
		}, { authorizeWireSubscribe: false });
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('leaves the gate alone when the app opted out here and on the adapter, and the raw subscriber then gets the fan-out', async () => {
		api.realtime({ authorizeWireSubscribe: false });
		await start({
			message(ws, { data, platform }) { api.handleRpc(ws, data, platform); },
			close: api.close,
			unsubscribe: api.unsubscribe
		}, { authorizeWireSubscribe: false });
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
		await start(board.hooks, { authorizeWireSubscribe: false });
		const client = await connect({ id: 'mallory' });
		expect(await client.wire('board:open')).toMatchObject({ type: 'subscribed', topic: 'board:open' });
	});

	it('leaves the default of the adapter behind an upgrade hook in place when only realtime opted out', async () => {
		await start(api.realtime({ authorizeWireSubscribe: false }));
		const client = await connect({ id: 'mallory' });
		expect(await client.wire('board:open')).toMatchObject(adapterNewerThan('0.6.0-next.99')
			? { type: 'subscribe-denied', topic: 'board:open', reason: 'FORBIDDEN' }
			: { type: 'subscribed', topic: 'board:open' });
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
			platform: mockContractPlatform()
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
		expect(reports[0]).toContain('This platform object did not confirm strict wire-subscribe authorization; connections without an armed hook are closed.');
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

describe('arming before first message and fail-closed frame path', () => {
	const rpcFrame = (path, id = 'r1') => new TextEncoder().encode(JSON.stringify({ rpc: path, id, args: [] })).buffer;

	it('arms strict wire-subscribe at open when init is omitted from realtime()', async () => {
		const { open, close, message, unsubscribe } = api.realtime();
		await start({ open, close, message, unsubscribe });
		const intruder = await connect({ id: 'mallory' });
		// Very first frame on the worker, before any RPC: must already be denied.
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('arms strict wire-subscribe at open when init is omitted from board.hooks', async () => {
		const { open, close, message, unsubscribe } = board.hooks;
		await start({ open, close, message, unsubscribe });
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(await leaks(intruder)).toBe(false);
	});

	it('arms strict wire-subscribe from the subscribe hook without invoking appSubscribe or resume when init and open are omitted', async () => {
		const appSubscribe = vi.fn(() => true);
		const resume = vi.fn(() => {});
		const { subscribe, close, message, unsubscribe } = api.realtime({ subscribe: appSubscribe });
		await start({ subscribe, resume, close, message, unsubscribe });
		const intruder = await connect({ id: 'mallory' });
		// Raw subscribe-batch fans out through wsModule.subscribe in one synchronous turn;
		// none of the ungranted topics may reach appSubscribe or resume.
		expect(await intruder.wireBatch(['board:secret', 'board:other'])).toEqual([
			expect.objectContaining({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' }),
			expect.objectContaining({ type: 'subscribe-denied', topic: 'board:other', reason: 'FORBIDDEN' })
		]);
		expect(appSubscribe).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
		// A raw subscribe with recover must also be denied without invoking resume.
		const ref = 999;
		intruder.socket.send(JSON.stringify({ type: 'subscribe', topic: 'board:secret', ref, recover: { offset: 0 } }));
		await until(() => intruder.frames.some((f) => f.ref === ref && f.type === 'subscribe-denied'), 'recover subscribe denied');
		expect(intruder.frames.find((f) => f.ref === ref)).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(resume).not.toHaveBeenCalled();
		expect(await leaks(intruder)).toBe(false);
	});

	it('arms strict wire-subscribe from subscribeBatch without invoking appSubscribeBatch when init and open are omitted', async () => {
		const appSubscribeBatch = vi.fn(() => ({}));
		const { subscribeBatch, close, message, unsubscribe } = api.realtime({ subscribeBatch: appSubscribeBatch });
		await start({ subscribeBatch, close, message, unsubscribe });
		const intruder = await connect({ id: 'mallory' });
		expect(await intruder.wireBatch(['board:secret', 'board:other'])).toEqual([
			expect.objectContaining({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' }),
			expect.objectContaining({ type: 'subscribe-denied', topic: 'board:other', reason: 'FORBIDDEN' })
		]);
		expect(appSubscribeBatch).not.toHaveBeenCalled();
		expect(await leaks(intruder)).toBe(false);
	});

	it('closes the connection with 1011 when handleRpc sees an unconfirmable platform on an unarmed socket', async () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		let executed = false;
		api.__register('collab/sentinel', api.live(async () => { executed = true; return 'ok'; }), 'collab');
		await start({
			message(ws, { data, platform }) {
				// Seam without authorizeWireSubscribe, and no init/open/subscribe exported.
				const seam = {
					publish: platform.publish.bind(platform),
					send: platform.send.bind(platform)
				};
				api.handleRpc(ws, data, seam);
			},
			close: api.close,
			unsubscribe: api.unsubscribe
		});
		const client = await connect({ id: 'mallory' });
		client.socket.send(JSON.stringify({ rpc: 'collab/sentinel', id: 'c1', args: [] }));
		const ev = await client.closed;
		expect(ev.code).toBe(1011);
		expect(executed).toBe(false);
		const reports = errors.filter((line) => line.includes('wire-subscribe.unavailable'));
		expect(reports).toHaveLength(1);
		expect(reports[0]).toContain('"closeCode":1011');
	});

	it('serves a handleRpc seam without authorizeWireSubscribe when open already armed the socket', async () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		const { open, close, unsubscribe } = api.realtime();
		await start({
			open,
			message(ws, { data, platform }) {
				// Seam intentionally omits authorizeWireSubscribe; open already recorded ws as armed.
				const seam = {
					publish: platform.publish.bind(platform),
					send: platform.send.bind(platform)
				};
				api.handleRpc(ws, data, seam);
			},
			close,
			unsubscribe
		});
		const client = await connect({ id: 'mallory' });
		expect(await client.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await client.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		// A second connection exercises the already-armed base-platform fast path in open().
		const second = await connect({ id: 'trudy' });
		expect(await second.call('collab/ping')).toMatchObject({ ok: true, data: 'pong' });
		expect(await second.wire('board:secret')).toMatchObject({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
		expect(errors.filter((line) => line.includes('wire-subscribe.unavailable'))).toEqual([]);
	});

	it('pushHooks.open arms strict on a valid platform and closes with 1011 on an unconfirmable one', () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		const calls = [];
		const armedWs = { getUserData: () => ({ userId: 'u1' }), end: vi.fn() };
		api.pushHooks.open(armedWs, {
			platform: { publish() {}, authorizeWireSubscribe(m) { calls.push(m); return 'strict'; } }
		});
		expect(calls).toEqual(['strict']);
		expect(armedWs.end).not.toHaveBeenCalled();
		// Socket recorded at open is allowed through a seam without authorizeWireSubscribe.
		expect(api.handleRpc(armedWs, rpcFrame('collab/ping'), { publish() {}, send() {} })).toBe(true);

		const badWs = { getUserData: () => ({ userId: 'u2' }), end: vi.fn() };
		api.pushHooks.open(badWs, { platform: { publish() {} } });
		expect(badWs.end).toHaveBeenCalledWith(1011, expect.stringContaining('Wire-subscribe authorization'));
		expect(errors.filter((line) => line.includes('wire-subscribe.unavailable'))).toHaveLength(1);
	});

	it('subscribe and subscribeBatch fail closed with 1011 and FORBIDDEN on an unconfirmable platform', async () => {
		const errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
		const gate = vi.fn(() => true);
		const batchGate = vi.fn(() => ({}));
		const single = api.realtime({ subscribe: gate });
		const batched = api.realtime({ subscribeBatch: batchGate });
		const ws1 = { getUserData: () => ({}), end: vi.fn() };
		expect(await single.subscribe(ws1, 'board:secret', { platform: { publish() {} } })).toBe('FORBIDDEN');
		expect(ws1.end).toHaveBeenCalledWith(1011, expect.any(String));
		expect(gate).not.toHaveBeenCalled();

		const ws2 = { getUserData: () => ({}), end: vi.fn() };
		expect({ ...await batched.subscribeBatch(ws2, ['a', 'b'], { platform: { publish() {} } }) }).toEqual({ a: 'FORBIDDEN', b: 'FORBIDDEN' });
		expect(ws2.end).toHaveBeenCalledWith(1011, expect.any(String));
		expect(batchGate).not.toHaveBeenCalled();
		expect(errors.filter((line) => line.includes('wire-subscribe.unavailable'))).toHaveLength(2);
	});

	it('allows bare mock platforms across open, subscribe and handleRpc when opted out', async () => {
		const hooks = api.realtime({ authorizeWireSubscribe: false, subscribe: () => true });
		const ws = { getUserData: () => ({ userId: 'u1' }), end: vi.fn() };
		const bare = { publish() {}, send() {} };
		hooks.open(ws, { platform: bare });
		expect(await hooks.subscribe(ws, 'board:secret', { platform: bare })).toBe(true);
		expect(api.handleRpc(ws, rpcFrame('collab/ping'), bare)).toBe(true);
		expect(ws.end).not.toHaveBeenCalled();
	});

	it('drops oversized and malformed cursor samples over a real WebSocket without claiming a cursor publisher slot', async () => {
		const hooks = api.realtime();
		const pointers = api.live.multiplayer({ topic: () => 'cursor-bound', cursors: true });
		api.__register('bound/pointer/__cursors', pointers.__cursorStream);
		api.__register('bound/pointer/__cursor/move', pointers.__cursorMove);
		api.__register('bound/pointer/__cursor/reportViewport', pointers.__cursorReportViewport);
		await start(hooks);

		const bob = await connect({ id: 'bob' });
		expect(await bob.call('bound/pointer/__cursors', [], { stream: true })).toMatchObject({ ok: true });

		// Send only invalid samples from a cursor-only socket, then close it:
		// peers see neither an update nor a spurious remove frame.
		const bad = await connect({ id: 'bad' });
		const prefix = '\u20ac\u0000"';
		const used = Buffer.byteLength(JSON.stringify({ x: 1, y: 2, label: prefix }));
		const exactLabel = prefix + 'a'.repeat(2048 - used);
		expect(await bad.call('bound/pointer/__cursor/move', [{ x: 1, y: 2, label: exactLabel + 'a' }])).toMatchObject({ ok: true });
		expect(await bad.call('bound/pointer/__cursor/move', [1, 2, 3])).toMatchObject({ ok: true });
		expect(await bad.call('bound/pointer/__cursor/reportViewport', [0, 0, 100, 200, 300])).toMatchObject({ ok: true });
		expect(await bob.call('collab/ping')).toMatchObject({ ok: true });
		bad.socket.close(4410);
		await bad.closed;
		expect(await bob.call('collab/ping')).toMatchObject({ ok: true });
		expect(bob.frames.filter(f => f.topic === 'cursor-bound:cursors')).toEqual([]);

		// An exact 2,048-byte sample reaches the peer and releases cleanly on close.
		const alice = await connect({ id: 'alice' });
		expect(await alice.call('bound/pointer/__cursor/move', [{ x: 1, y: 2, label: exactLabel, key: 'forged' }])).toMatchObject({ ok: true });
		await until(() => bob.frames.some(f => f.topic === 'cursor-bound:cursors' && f.event === 'update'), 'exact boundary cursor sample');
		const delivered = bob.frames.find(f => f.topic === 'cursor-bound:cursors' && f.event === 'update');
		expect(delivered.data).toMatchObject({ key: 'alice', x: 1, y: 2, label: exactLabel });
		alice.socket.close(4410);
		await alice.closed;
		await until(() => bob.frames.some(f => f.topic === 'cursor-bound:cursors' && f.event === 'remove' && f.data?.key === 'alice'), 'cursor remove on close');
	});
});
