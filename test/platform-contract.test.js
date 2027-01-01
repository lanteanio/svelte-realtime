import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	definePlatformContract,
	INVALID_PLATFORM_CONTRACT,
	PLATFORM_ACTIVATION_FAILED,
	PLATFORM_CONTRACT,
	TEST_PLATFORM_CONTRACT
} from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	REALTIME_PLATFORM_CONTRACT,
	getPlatformCapabilities,
	hasPlatformCapability,
	linkPlatformCapabilities
} from '../src/server/platform-contract.js';
import {
	live,
	realtime,
	createMessage,
	getPlatform,
	setBus,
	getBus,
	__register,
	handleRpc,
	_prepareHmr,
	_resetLifecycle
} from '../src/server.js';
import { state } from '../src/server/state.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { mockContractPlatform, mockPlatformContractWithout } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

describe('platform capability activation contracts', () => {
	let server = null;

	beforeEach(() => {
		_resetLifecycle();
		_prepareHmr();
		setBus(null);
		state.cronPlatform = null;
		state.derivedPlatform = null;
		state.authorizeWireSubscribe = true;
		state.privacySecret = undefined;
		state.maskNotFound = true;
	});

	afterEach(async () => {
		await server?.close();
		server = null;
		setBus(null);
		_prepareHmr();
		_resetLifecycle();
		vi.restoreAllMocks();
	});

	it('keeps REALTIME_PLATFORM_CONTRACT aligned as an exact worker subset of both adapter contracts', () => {
		for (const [name, spec] of Object.entries(REALTIME_PLATFORM_CONTRACT.members)) {
			expect(spec.context).toBe('worker');
			expect(PLATFORM_CONTRACT.members[name]).toEqual(spec);
			expect(TEST_PLATFORM_CONTRACT.members[name]).toEqual(spec);
		}
	});

	it('rejects an invalid platformContract at realtime() construction before mutating state', () => {
		const bad = { schemaVersion: 2, adapter: 'bad', members: {} };
		const bus = { wrap: (p) => p };

		let caught;
		try {
			realtime({
				platformContract: /** @type {any} */ (bad),
				bus,
				privacySecret: 'should-not-apply',
				maskNotFound: false
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect(caught.code).toBe(INVALID_PLATFORM_CONTRACT);
		expect(getBus()).toBe(null);
		expect(state.privacySecret).toBeUndefined();
		expect(state.maskNotFound).toBe(true);
	});

	it('rejects custom contracts missing required worker members or declaring them connection-scoped', () => {
		const noPublish = mockPlatformContractWithout('publish');
		const noSend = mockPlatformContractWithout('send');
		const noWireAuth = mockPlatformContractWithout('authorizeWireSubscribe');
		const noDeliveryAuth = mockPlatformContractWithout('authorizeDelivery');

		for (const [fn, pattern] of [
			[() => realtime({ platformContract: noPublish }), /must declare worker member publish\(\)/],
			[() => realtime({ platformContract: noSend }), /must declare worker member send\(\)/],
			[() => realtime({ platformContract: noWireAuth }), /must declare worker member authorizeWireSubscribe\(\)/],
			[() => realtime({ authorizeDelivery: () => true, platformContract: noDeliveryAuth }), /must declare worker member authorizeDelivery\(\)/]
		]) {
			let caught;
			try { fn(); } catch (error) { caught = error; }
			expect(caught).toBeInstanceOf(TypeError);
			expect(caught.code).toBe(INVALID_PLATFORM_CONTRACT);
			expect(caught.message).toMatch(pattern);
		}

		const connPublish = definePlatformContract({
			schemaVersion: 1,
			adapter: 'example-conn-publish',
			members: {
				publish: { kind: 'function', context: 'connection' },
				send: { kind: 'function', context: 'worker' },
				authorizeWireSubscribe: { kind: 'function', context: 'worker' }
			}
		});
		expect(() => realtime({ platformContract: connPublish })).toThrow(/must declare worker member publish\(\)/);
	});

	it('rejects an incomplete platform in init() with one PLATFORM_ACTIVATION_FAILED error before side effects', () => {
		const platform = mockContractPlatform();
		delete platform.publishBatched;
		delete platform.requestTopic;
		delete platform.forEachSubscriber;
		const armSpy = vi.spyOn(platform, 'authorizeWireSubscribe');
		const deliverySpy = vi.spyOn(platform, 'authorizeDelivery');

		const hooks = realtime({ authorizeDelivery: () => true });
		let caught;
		try {
			hooks.init({ platform });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect(caught.code).toBe(PLATFORM_ACTIVATION_FAILED);
		expect(caught.adapter).toBe('svelte-realtime');
		expect(caught.context).toBe('worker');
		expect(caught.message).toMatch(/svelte-adapter-uws >= \d/);
		expect(caught.failures.map((f) => f.member)).toEqual([
			'forEachSubscriber',
			'publishBatched',
			'requestTopic'
		]);
		expect(armSpy).not.toHaveBeenCalled();
		expect(deliverySpy).not.toHaveBeenCalled();
		expect(getPlatform()).not.toBe(platform);
	});

	it('keeps default worker validation when strict subscriptions are disabled', () => {
		const worker = mockContractPlatform();
		delete worker.authorizeWireSubscribe;
		const hooks = realtime({ authorizeWireSubscribe: false });
		expect(() => hooks.init({ platform: worker })).toThrow(/authorizeWireSubscribe: missing function/);
	});

	it('treats platformContract: null as the default worker contract', () => {
		const platform = mockContractPlatform();
		delete platform.publishWire;
		const hooks = realtime({ platformContract: null });
		let caught;
		try {
			hooks.init({ platform });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect(caught.code).toBe(PLATFORM_ACTIVATION_FAILED);
		expect(caught.adapter).toBe('svelte-realtime');
		expect(caught.failures).toEqual([
			{ member: 'publishWire', problem: 'missing', expected: 'function' }
		]);
	});

	it('validates explicit PLATFORM_CONTRACT and TEST_PLATFORM_CONTRACT against createTestServer', async () => {
		// createTestServer omits sampler subscriptions onPressure / onPublishRate,
		// so explicit PLATFORM_CONTRACT rejects it while TEST_PLATFORM_CONTRACT
		// and the default contract both activate cleanly.
		await expect(
			createTestServer({ handler: realtime({ platformContract: PLATFORM_CONTRACT }) })
		).rejects.toMatchObject({
			code: PLATFORM_ACTIVATION_FAILED,
			adapter: 'svelte-adapter-uws',
			context: 'worker'
		});

		server = await createTestServer({ handler: realtime({ platformContract: TEST_PLATFORM_CONTRACT }) });
		expect(hasPlatformCapability(server.platform, 'publishBatched')).toBe(true);
		expect(hasPlatformCapability(server.platform, 'requestTopic')).toBe(true);
		expect(hasPlatformCapability(server.platform, 'publishWire')).toBe(true);
		await server.close();
		server = null;

		server = await createTestServer({ handler: realtime() });
		expect(getPlatformCapabilities(server.platform).forEachSubscriber).toBe(true);
		expect(getPlatformCapabilities(server.platform).authorizeDelivery).toBe(true);
	});

	it('drives worker capabilities from the declared contract rather than runtime method presence', async () => {
		const alternateContract = definePlatformContract({
			schemaVersion: 1,
			adapter: 'example-alternate',
			members: {
				authorizeWireSubscribe: { kind: 'function', context: 'worker' },
				publish: { kind: 'function', context: 'worker' },
				publishBatched: { kind: 'function', context: 'connection' },
				send: { kind: 'function', context: 'worker' }
			}
		});
		const published = [];
		const batchedCalls = [];
		const platform = {
			authorizeWireSubscribe: () => 'strict',
			publish(topic, event, data, options) {
				published.push({ topic, event, data, options });
				return true;
			},
			// Present on the object, but declared connection-scoped (not worker-scoped).
			publishBatched(batch) {
				batchedCalls.push(batch);
				return true;
			},
			// Present on the object, but omitted from the declared contract.
			requestTopic: async () => [{ ok: true, reply: 'unexpected' }],
			send() { return 1; }
		};

		const hooks = realtime({ platformContract: alternateContract });
		hooks.init({ platform });

		expect(hasPlatformCapability(platform, 'publish')).toBe(true);
		expect(hasPlatformCapability(platform, 'publishBatched')).toBe(false);
		expect(hasPlatformCapability(platform, 'requestTopic')).toBe(false);

		// Per-connection Object.create(platform) inherits declared capabilities cleanly.
		const connView = Object.create(platform);
		connView.requestId = 'req-1';
		expect(hasPlatformCapability(connView, 'publishBatched')).toBe(false);
		expect(hasPlatformCapability(connView, 'publish')).toBe(true);

		// ctx.publish uses synchronous publish() instead of undeclared worker publishBatched().
		const ctx = _buildCtx(null, null, connView, _getCtxHelpers(connView), null);
		ctx.publish('news', 'created', { id: 1 });
		expect(published).toHaveLength(1);
		expect(batchedCalls).toHaveLength(0);

		// live.push({ topic }) respects the declared absence of requestTopic.
		await expect(live.push({ topic: 'news' }, 'ping', {})).rejects.toMatchObject({ code: 'VALIDATION' });
	});

	it('preserves declared contract restrictions across multi-hop ctx.platform views, plain-object wrappers, and own-property shadowing', async () => {
		const alternateContract = definePlatformContract({
			schemaVersion: 1,
			adapter: 'example-alternate-chain',
			members: {
				authorizeWireSubscribe: { kind: 'function', context: 'worker' },
				publish: { kind: 'function', context: 'worker' },
				publishBatched: { kind: 'function', context: 'connection' },
				publishWire: { kind: 'function', context: 'connection' },
				send: { kind: 'function', context: 'worker' }
			}
		});
		const sent = [];
		const base = {
			authorizeWireSubscribe: () => 'strict',
			publish() { return true; },
			publishBatched() { return true; },
			publishWire() { return true; },
			requestTopic: async () => [],
			send(_ws, topic, event, data) { sent.push({ topic, event, data }); return 1; }
		};
		const hooks = realtime({
			platformContract: alternateContract,
			message: createMessage({
				platform: (p) => ({
					...p,
					publish: p.publish.bind(p),
					publishWire: p.publishWire.bind(p),
					send: p.send.bind(p)
				})
			})
		});
		hooks.init({ platform: base });

		// 1-hop connection view, 2-hop live ws ctx.platform, and 3-hop wrapper all preserve exclusions.
		const connView = Object.create(base);
		connView.requestId = 'req-live';
		const ws = mockWs({ id: 'u1' });
		const ctx = _buildCtx(ws.getUserData(), ws, connView, _getCtxHelpers(connView), null);
		const threeHop = Object.create(ctx.platform);

		for (const view of [base, connView, ctx.platform, threeHop]) {
			expect(hasPlatformCapability(view, 'publish')).toBe(true);
			expect(hasPlatformCapability(view, 'publishBatched')).toBe(false);
			expect(hasPlatformCapability(view, 'publishWire')).toBe(false);
			expect(hasPlatformCapability(view, 'requestTopic')).toBe(false);
			const caps = getPlatformCapabilities(view);
			expect(caps.publish).toBe(true);
			expect(caps.publishBatched).toBe(false);
			expect(caps.publishWire).toBe(false);
			expect(caps.requestTopic).toBe(false);
		}

		// Every connection has a view of its own, and they share one table.
		expect(getPlatformCapabilities(Object.create(base))).toBe(getPlatformCapabilities(connView));

		// Own-property shadowing on a derived view cannot re-enable a connection-scoped or omitted capability,
		// while explicitly narrowing an inherited worker capability is respected.
		const shadowed = Object.create(base);
		shadowed.publishWire = () => true;
		shadowed.requestTopic = async () => [];
		shadowed.publish = undefined;
		expect(hasPlatformCapability(shadowed, 'publishWire')).toBe(false);
		expect(hasPlatformCapability(shadowed, 'requestTopic')).toBe(false);
		expect(hasPlatformCapability(shadowed, 'publish')).toBe(false);
		expect(getPlatformCapabilities(shadowed).publishWire).toBe(false);
		expect(getPlatformCapabilities(shadowed).publish).toBe(false);
		expect(getPlatformCapabilities(connView).publish).toBe(true);

		// Partial plain-object wrappers linked to an activated platform never claim methods they omit
		// and never re-enable excluded methods they copy.
		const partial = { publish: base.publish, publishWire: base.publishWire };
		linkPlatformCapabilities(partial, base);
		expect(hasPlatformCapability(partial, 'publish')).toBe(true);
		expect(hasPlatformCapability(partial, 'send')).toBe(false);
		expect(hasPlatformCapability(partial, 'publishWire')).toBe(false);

		// createMessage({ platform }) links plain-object transforms unconditionally so live RPC ctx.platform obeys the contract.
		let seenInRpc = null;
		__register('pc/checkCaps', live.public(async (rpcCtx) => {
			seenInRpc = {
				publish: hasPlatformCapability(rpcCtx.platform, 'publish'),
				publishBatched: hasPlatformCapability(rpcCtx.platform, 'publishBatched'),
				publishWire: hasPlatformCapability(rpcCtx.platform, 'publishWire'),
				requestTopic: hasPlatformCapability(rpcCtx.platform, 'requestTopic'),
				caps: getPlatformCapabilities(rpcCtx.platform)
			};
			return 'ok';
		}));
		hooks.message(ws, { data: toArrayBuffer({ rpc: 'pc/checkCaps', id: 'cap-1', args: [] }), platform: connView });
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0].data).toMatchObject({ ok: true, data: 'ok' });
		expect(seenInRpc.publish).toBe(true);
		expect(seenInRpc.publishBatched).toBe(false);
		expect(seenInRpc.publishWire).toBe(false);
		expect(seenInRpc.requestTopic).toBe(false);
		expect(seenInRpc.caps.publish).toBe(true);
		expect(seenInRpc.caps.publishWire).toBe(false);
		expect(seenInRpc.caps.publishBatched).toBe(false);
		expect(seenInRpc.caps.requestTopic).toBe(false);
	});

	it('exposes real adapter shapes on mockContractPlatform for random and hlc', () => {
		const platform = mockContractPlatform();
		expect(typeof platform.random.float()).toBe('number');
		expect(typeof platform.random.u32()).toBe('number');
		expect(typeof platform.random.uuid()).toBe('string');
		expect(platform.random.bytes(4)).toBeInstanceOf(Uint8Array);
		expect(platform.hlc()).toMatchObject({
			wall: expect.any(Number),
			logical: expect.any(Number),
			nodeId: expect.any(String)
		});
	});

	it('keeps direct handleRpc unit tests working on un-activated mock platforms', async () => {
		__register('pc/echo', live.public(async (_ctx, v) => v));
		const ws = mockWs({ id: 'u1' });
		const platform = {
			sent: [],
			authorizeWireSubscribe: () => 'strict',
			publish() { return true; },
			send(_ws, topic, event, data) { this.sent.push({ topic, event, data }); return 1; }
		};
		expect(handleRpc(ws, toArrayBuffer({ rpc: 'pc/echo', id: 'r1', args: ['ok'] }), platform)).toBe(true);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
		expect(platform.sent[0].data).toMatchObject({ ok: true, data: 'ok' });
	});
});
