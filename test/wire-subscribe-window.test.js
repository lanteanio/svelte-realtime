import { beforeEach, describe, expect, it, vi } from 'vitest';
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
