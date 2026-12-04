import { beforeEach, describe, expect, it, vi } from 'vitest';

const enc = new TextEncoder();
const rpcFrame = (path, id = 'c1', args = []) => enc.encode(JSON.stringify({ rpc: path, id, args })).buffer;

/**
 * Minimal adapter simulator matching svelte-adapter-uws subscribe policy:
 * strict mode starts off until `platform.authorizeWireSubscribe('strict')` is
 * called; raw subscribe frames accepted before strict mode is armed remain
 * subscribed even after a later message frame arms the gate.
 */
function createWirePolicyHarness() {
	let strict = false;
	const subs = new Map();
	const published = [];

	const basePlatform = {
		authorizeWireSubscribe(mode) {
			if (mode === 'strict') {
				strict = true;
				return 'strict';
			}
			return strict ? 'strict' : 'off';
		},
		publish(topic, event, data) {
			published.push({ topic, event, data });
			for (const [ws, topics] of subs) {
				if (topics.has(topic)) ws.received.push({ topic, event, data });
			}
			return true;
		},
		send(ws, topic, event, data) {
			ws.received.push({ topic, event, data });
			return true;
		}
	};

	function createSocket(user) {
		const topics = new Set();
		const ws = {
			received: [],
			closed: null,
			getUserData: () => user,
			subscribe: (t) => { topics.add(t); return true; },
			unsubscribe: (t) => { topics.delete(t); return true; },
			getTopics: () => [...topics],
			end(code, reason) { ws.closed = { code, reason }; },
			close() { ws.closed = { code: 1000, reason: '' }; }
		};
		subs.set(ws, topics);
		return ws;
	}

	function rawSubscribe(ws, topic, hook) {
		const connPlatform = Object.create(basePlatform);
		if (strict) return { type: 'subscribe-denied', topic, reason: 'FORBIDDEN' };
		if (hook) {
			const res = hook(ws, topic, { platform: connPlatform });
			if (res === false || typeof res === 'string') {
				return { type: 'subscribe-denied', topic, reason: typeof res === 'string' ? res : 'FORBIDDEN' };
			}
		}
		subs.get(ws).add(topic);
		return { type: 'subscribed', topic };
	}

	return {
		basePlatform,
		createSocket,
		rawSubscribe,
		isStrict: () => strict,
		published
	};
}

describe('wire-subscribe arming window and armed-frame fast path', () => {
	let api;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		api.__register('collab/ping', api.live(async () => 'pong'), 'collab');
	});

	it('without init, open, or subscribe, a raw subscribe before the first message on a worker is accepted and kept after arming', async () => {
		const harness = createWirePolicyHarness();
		const board = api.live.room({
			topic: (ctx, id) => 'board:' + id,
			topicArgs: 1,
			init: async () => []
		});
		const { message } = board.hooks;
		const intruder = harness.createSocket({ id: 'mallory' });
		const member = harness.createSocket({ id: 'alice' });

		// No init/open/subscribe wired: worker starts unarmed and accepts a raw subscribe.
		expect(harness.isStrict()).toBe(false);
		expect(harness.rawSubscribe(intruder, 'board:secret')).toEqual({ type: 'subscribed', topic: 'board:secret' });

		// A later message frame on that worker arms strict mode.
		message(member, { data: rpcFrame('collab/ping'), platform: Object.create(harness.basePlatform) });
		await Promise.resolve();
		expect(harness.isStrict()).toBe(true);

		// Future raw subscribes are now denied, while the pre-arming subscription stays active.
		expect(harness.rawSubscribe(intruder, 'board:other')).toEqual({ type: 'subscribe-denied', topic: 'board:other', reason: 'FORBIDDEN' });
		harness.basePlatform.publish('board:secret', 'created', { text: 'kept-after-arming' });
		expect(intruder.received).toContainEqual({ topic: 'board:secret', event: 'created', data: { text: 'kept-after-arming' } });
	});

	it('with init or open exported from realtime() or board.hooks, strict mode is armed before any raw subscribe arrives', () => {
		const hInit = createWirePolicyHarness();
		const board = api.live.room({ topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [] });
		board.hooks.init({ platform: hInit.basePlatform });
		const ws1 = hInit.createSocket({ id: 'mallory' });
		expect(hInit.rawSubscribe(ws1, 'board:secret')).toEqual({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });

		const hOpen = createWirePolicyHarness();
		const ws2 = hOpen.createSocket({ id: 'mallory' });
		board.hooks.open(ws2, { platform: Object.create(hOpen.basePlatform) });
		expect(hOpen.rawSubscribe(ws2, 'board:secret')).toEqual({ type: 'subscribe-denied', topic: 'board:secret', reason: 'FORBIDDEN' });
	});

	it('skips prototype-chain walks on armed sockets and plain armed platforms across subsequent message frames', () => {
		let protoReads = 0;
		let ownDescReads = 0;
		let armCalls = 0;
		const rawBase = {
			publish() { return true; },
			send() { return true; },
			authorizeWireSubscribe(mode) { armCalls++; return mode === 'strict' ? 'strict' : 'off'; }
		};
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
