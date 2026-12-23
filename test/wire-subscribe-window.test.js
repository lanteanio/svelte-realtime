import { beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { mockContractPlatform } from './helpers/mock-platform.js';

const enc = new TextEncoder();
const rpcFrame = (path, id = 'c1', args = []) => enc.encode(JSON.stringify({ rpc: path, id, args })).buffer;

function createArmingFixture() {
	const platform = mockContractPlatform({ authorizeWireSubscribe: vi.fn(() => 'strict'), publish: vi.fn(), send: vi.fn() });
	const ws = { getUserData: () => ({ id: 'alice' }), end: vi.fn() };
	return { platform, ws };
}

describe('wire-subscribe arming window and armed-frame fast path', () => {
	let api;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		api.__register('collab/ping', api.live(async () => 'pong'), 'collab');
	});

	it('asks early clients to reconnect once when startup first enables strict mode', async () => {
		const hooks = api.realtime();
		const { platform } = createArmingFixture();
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		const setup = Promise.withResolvers();
		try {
			platform.adviseReconnect = vi.fn(() => 2);
			const startup = setup.promise.then(() => hooks.init({ platform }));
			platform.connections = 2;
			setup.resolve();
			await startup;
			await hooks.init({ platform });
			expect(platform.adviseReconnect).toHaveBeenCalledOnce();
			const [options] = platform.adviseReconnect.mock.calls[0];
			expect(options.close).toBe(true);
			expect(options.windowMs).toBeGreaterThan(0);
			const held = Symbol.for('adapter-uws.ws.subscriptions');
			expect(options.filter({ [held]: new Set() })).toBe(false);
			expect(options.filter({ [held]: new Set(['chat']) })).toBe(true);
			expect(options.filter({})).toBe(true);
			expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('wire-subscribe.late-init'));
		} finally { report.mockRestore(); }
	});

	it('keeps an early client whose only topics come from stream calls when init is late', async () => {
		const hooks = api.realtime();
		for (const name of ['notes', 'tasks']) api.__register('collab/' + name, api.live.stream(name, async () => ['first'], {}), 'collab');
		const server = await createTestServer({ handler: {
			upgrade: () => ({ id: 'alice' }),
			message: hooks.message,
			close: hooks.close,
			unsubscribe: hooks.unsubscribe
		} });
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		const idle = new WebSocket(server.wsUrl);
		const reader = new WebSocket(server.wsUrl);
		const closed = [];
		try {
			const inbox = new Map([[idle, []], [reader, []]]);
			for (const [client, messages] of inbox) {
				client.addEventListener('close', () => closed.push(client === idle ? 'idle' : 'reader'));
				client.addEventListener('message', ({ data }) => {
					if (typeof data !== 'string') return;
					const frame = JSON.parse(data);
					messages.push(...(frame.type === 'batch' ? frame.events : [frame]));
				});
			}
			await Promise.all([once(idle, 'open'), once(reader, 'open')]);
			for (const name of ['notes', 'tasks']) {
				reader.send(JSON.stringify({ rpc: 'collab/' + name, id: name, args: [], stream: true }));
				await vi.waitFor(() => expect(inbox.get(reader)).toContainEqual(expect.objectContaining({ event: name, data: expect.objectContaining({ ok: true }) })));
			}

			await hooks.init({ platform: server.platform });
			expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('wire-subscribe.late-init'));

			server.platform.publish('notes', 'created', { id: 'n2' });
			idle.send(JSON.stringify({ rpc: 'collab/ping', id: 'c1', args: [] }));
			await vi.waitFor(() => {
				expect(inbox.get(reader)).toContainEqual(expect.objectContaining({ topic: 'notes', event: 'created' }));
				expect(inbox.get(idle)).toContainEqual(expect.objectContaining({ event: 'c1', data: expect.objectContaining({ ok: true, data: 'pong' }) }));
			});
			expect(closed).toEqual([]);
			expect([...inbox.values()].flat().some(m => m.type === 'reconnect')).toBe(false);
		} finally {
			report.mockRestore();
			idle.close();
			reader.close();
			await server.close();
		}
	});

	it.each(['nothing', 'an RPC', 'a stream'])('takes a guarded topic from an early raw subscriber that also sent %s, and refuses later raw subscribes', async sent => {
		const hooks = api.realtime();
		api.__register('collab/secret', api.live.stream('secret-topic', async () => ['classified'], {
			access: () => false
		}), 'collab');
		api.__register('collab/notes', api.live.stream('notes', async () => ['first'], {}), 'collab');
		const gate = Promise.withResolvers();
		// The adapter admits the early subscribe only while the app declares its topics public.
		const server = await createTestServer({ authorizeWireSubscribe: false, handler: {
			upgrade: () => ({ id: 'alice' }),
			message: hooks.message,
			close: hooks.close,
			unsubscribe: hooks.unsubscribe
		} });
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		const startup = gate.promise.then(() => hooks.init({ platform: server.platform }));
		const early = new WebSocket(server.wsUrl);
		let late;
		try {
			await once(early, 'open');
			const earlyMessages = [];
			early.addEventListener('message', ({ data }) => {
				if (typeof data === 'string') earlyMessages.push(JSON.parse(data));
			});
			early.send(JSON.stringify({ type: 'subscribe', topic: 'secret-topic', ref: 1 }));
			await vi.waitFor(() => expect(earlyMessages).toContainEqual(expect.objectContaining({ type: 'subscribed', topic: 'secret-topic', ref: 1 })));

			if (sent !== 'nothing') {
				// This frame turns strict mode on, which must not hide the early
				// subscription from the init that follows. Nor must a granted topic.
				early.send(JSON.stringify(sent === 'an RPC' ? { rpc: 'collab/ping', id: 'c1', args: [] } : { rpc: 'collab/notes', id: 'c1', args: [], stream: true }));
				await vi.waitFor(() => expect(earlyMessages).toContainEqual(expect.objectContaining({ event: 'c1', data: expect.objectContaining({ ok: true }) })));
			}

			const closed = once(early, 'close');
			gate.resolve();
			await startup;
			if (adapterNewerThan('0.6.0-next.99')) {
				// The adapter took the topic back itself, so the connection stays.
				await vi.waitFor(() => expect(earlyMessages).toContainEqual(expect.objectContaining({ type: 'subscribe-denied', topic: 'secret-topic', reason: 'FORBIDDEN', ref: 1 })));
			} else {
				expect((await closed)[0].code).toBe(1001);
				expect(earlyMessages).toContainEqual(expect.objectContaining({ type: 'reconnect' }));
			}
			expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('wire-subscribe.late-init'));

			// Publishing after init must never reach the early connection.
			server.platform.publish('secret-topic', 'created', { secret: true });
			await new Promise(resolve => setTimeout(resolve, 25));
			expect(earlyMessages.filter(m => m.topic === 'secret-topic' && m.event === 'created')).toEqual([]);
			if (adapterNewerThan('0.6.0-next.99')) expect(early.readyState).toBe(WebSocket.OPEN);

			// A fresh connection sending a raw subscribe after init is refused with FORBIDDEN.
			late = new WebSocket(server.wsUrl);
			await once(late, 'open');
			const lateMessages = [];
			late.addEventListener('message', ({ data }) => {
				if (typeof data === 'string') lateMessages.push(JSON.parse(data));
			});
			late.send(JSON.stringify({ type: 'subscribe', topic: 'secret-topic', ref: 2 }));
			await vi.waitFor(() => expect(lateMessages).toContainEqual(expect.objectContaining({ type: 'subscribe-denied', topic: 'secret-topic', reason: 'FORBIDDEN', ref: 2 })));
		} finally {
			report.mockRestore();
			early.close();
			late?.close();
			await server.close();
		}
	});

	it.each(['arm-first', 'open', 'subscribe'])('denies early raw subscribes without disconnecting when %s arms strict mode', async mode => {
		const hooks = api.realtime();
		const gate = Promise.withResolvers();
		const server = await createTestServer({ handler: {
			upgrade: () => ({ id: 'alice' }),
			message: hooks.message,
			close: hooks.close,
			unsubscribe: hooks.unsubscribe,
			...(mode === 'open' ? { open: hooks.open } : {}),
			...(mode === 'subscribe' ? { subscribe: hooks.subscribe } : {})
		} });
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		let startup;
		if (mode === 'arm-first') {
			await hooks.init({ platform: server.platform });
			startup = gate.promise;
		} else {
			startup = gate.promise.then(() => hooks.init({ platform: server.platform }));
		}
		const client = new WebSocket(server.wsUrl);
		try {
			await once(client, 'open');
			const messages = [];
			let closed = false;
			client.addEventListener('close', () => { closed = true; });
			client.addEventListener('message', ({ data }) => {
				if (typeof data === 'string') messages.push(JSON.parse(data));
			});
			client.send(JSON.stringify({ type: 'subscribe', topic: 'secret-topic', ref: 1 }));
			await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'subscribe-denied', topic: 'secret-topic', reason: 'FORBIDDEN', ref: 1 })));
			gate.resolve();
			await startup;
			await new Promise(resolve => setTimeout(resolve, 25));
			expect(closed).toBe(false);
			expect(messages.some(m => m.type === 'reconnect')).toBe(false);
			// Behind an upgrade hook a newer adapter refuses the topic without
			// asking the subscribe hook, so that hook has not turned strict mode on.
			if (mode === 'subscribe' && adapterNewerThan('0.6.0-next.99')) expect(report).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('wire-subscribe.late-init'));
			else expect(report).not.toHaveBeenCalled();
		} finally {
			report.mockRestore();
			client.close();
			await server.close();
		}
	});

	it('does not advise reconnects on a normal start or after a dev reload closes prior sockets', async () => {
		const hooks = api.realtime();
		const first = createArmingFixture();
		const second = createArmingFixture();
		first.platform.connections = 0;
		first.platform.adviseReconnect = vi.fn();
		second.platform.connections = 0;
		second.platform.adviseReconnect = vi.fn();
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await hooks.init({ platform: first.platform });
			await hooks.init({ platform: second.platform });
			expect(first.platform.adviseReconnect).not.toHaveBeenCalled();
			expect(second.platform.adviseReconnect).not.toHaveBeenCalled();
			expect(report).not.toHaveBeenCalled();
		} finally { report.mockRestore(); }
	});

	it.each(['init', 'open', 'subscribe'])('keeps existing clients when %s already enabled strict mode', async hook => {
		const hooks = api.realtime();
		const { platform, ws } = createArmingFixture();
		platform.connections = 0;
		platform.adviseReconnect = vi.fn();
		if (hook === 'init') await hooks.init({ platform });
		platform.connections = 1;
		const ctx = { platform: Object.create(platform) };
		if (hook === 'open') hooks.open(ws, ctx);
		if (hook === 'subscribe') await hooks.subscribe(ws, 'status', ctx);
		await hooks.init({ platform });
		expect(platform.adviseReconnect).not.toHaveBeenCalled();
	});

	it('arms strict mode before answering the first RPC when only message is exported', async () => {
		const { platform, ws } = createArmingFixture();
		const board = api.live.room({ topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [] });
		const { message } = board.hooks;
		message(ws, { data: rpcFrame('collab/ping'), platform: Object.create(platform) });
		await vi.waitFor(() => expect(platform.send).toHaveBeenCalled());
		expect(platform.authorizeWireSubscribe).toHaveBeenCalledExactlyOnceWith('strict');
		expect(platform.authorizeWireSubscribe.mock.invocationCallOrder[0]).toBeLessThan(platform.send.mock.invocationCallOrder[0]);
		expect(platform.send.mock.calls[0].slice(0, 4)).toEqual([ws, '__rpc', 'c1', expect.objectContaining({ ok: true, data: 'pong' })]);
	});

	it('arms strict mode in either init or open', () => {
		const init = createArmingFixture();
		const board = api.live.room({ topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [] });
		board.hooks.init({ platform: init.platform });
		expect(init.platform.authorizeWireSubscribe).toHaveBeenCalledExactlyOnceWith('strict');

		const open = createArmingFixture();
		board.hooks.open(open.ws, { platform: Object.create(open.platform) });
		expect(open.platform.authorizeWireSubscribe).toHaveBeenCalledExactlyOnceWith('strict');
	});

	it('skips prototype-chain walks on armed sockets and plain armed platforms across subsequent message frames', () => {
		let protoReads = 0;
		let ownDescReads = 0;
		let armCalls = 0;
		const rawBase = mockContractPlatform({
			publish() { return true; },
			send() { return true; },
			authorizeWireSubscribe(mode) { armCalls++; return mode === 'strict' ? 'strict' : 'off'; }
		});
		const hooks = api.realtime();
		hooks.init({ platform: rawBase });
		expect(armCalls).toBe(1);

		// Per-connection view (Object.create(base)) wrapped in a Proxy counting prototype & property inspections.
		const connRaw = Object.create(rawBase);
		const trackedConn = new Proxy(connRaw, {
			getPrototypeOf(target) { protoReads++; return Reflect.getPrototypeOf(target); },
			getOwnPropertyDescriptor(target, prop) { ownDescReads++; return Reflect.getOwnPropertyDescriptor(target, prop); }
		});
		const ws = { getUserData: () => ({ id: 'u1' }), end: vi.fn() };
		const empty = new ArrayBuffer(0);

		// First frame records both socket and per-connection platform view.
		hooks.message(ws, { data: empty, platform: trackedConn });
		const protoAfterFirst = protoReads;
		const ownAfterFirst = ownDescReads;

		// Subsequent frames via message(), createMessage(), and handleRpc() do zero prototype or descriptor walks.
		const custom = api.createMessage({ onUnhandled() {} });
		for (let i = 0; i < 20; i++) {
			hooks.message(ws, { data: empty, platform: trackedConn });
			custom(ws, { data: empty, platform: trackedConn });
			api.handleRpc(ws, empty, trackedConn);
		}
		expect(protoReads).toBe(protoAfterFirst);
		expect(ownDescReads).toBe(ownAfterFirst);
		expect(armCalls).toBe(1);

		// Plain armed platform object (no prototype) also skips prototype walk on a brand-new socket.
		let plainProtoReads = 0;
		let plainOwnDescReads = 0;
		const plainTracked = new Proxy(rawBase, {
			getPrototypeOf(target) { plainProtoReads++; return Reflect.getPrototypeOf(target); },
			getOwnPropertyDescriptor(target, prop) { plainOwnDescReads++; return Reflect.getOwnPropertyDescriptor(target, prop); }
		});
		const wsPlain = { getUserData: () => ({ id: 'u2' }), end: vi.fn() };
		hooks.init({ platform: plainTracked });
		const plainProtoAfterInit = plainProtoReads;
		const plainOwnAfterInit = plainOwnDescReads;
		hooks.message(wsPlain, { data: empty, platform: plainTracked });
		hooks.message(wsPlain, { data: empty, platform: plainTracked });
		expect(plainProtoReads).toBe(plainProtoAfterInit);
		expect(plainOwnDescReads).toBe(plainOwnAfterInit);
	});

	it('retries observing a dev platform after a transient wrapper failure', async () => {
		const lifecycle = await import('../src/server/lifecycle.js');
		const previous = {};
		const current = {};
		vi.stubGlobal('__uws_dev_platform', undefined);
		try {
			lifecycle._activateLifecyclePlatform(previous);
			vi.stubGlobal('__uws_dev_platform', current);
			let available = false;
			let reads = 0;
			const connection = new Proxy(Object.create(current), {
				getPrototypeOf(target) {
					if (++reads > 1 && !available) throw new Error('platform view is initializing');
					return Reflect.getPrototypeOf(target);
				}
			});
			lifecycle._observeLifecyclePlatform(connection);
			expect(lifecycle._isRetiredLifecyclePlatform(previous)).toBe(false);
			available = true;
			lifecycle._observeLifecyclePlatform(connection);
			expect(lifecycle._isRetiredLifecyclePlatform(previous)).toBe(true);
		} finally { vi.unstubAllGlobals(); }
	});
});
