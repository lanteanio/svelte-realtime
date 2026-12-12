import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __register, __directCall, close, handleRpc, live, pipe, LiveError } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

describe('stacked live.gate() predicates', () => {
	let platform;
	let ws;
	let reqId = 0;

	beforeEach(() => {
		platform = mockPlatform();
		ws = mockWs({ id: 'u1', role: 'member' });
	});

	afterEach(() => {
		close(ws, { platform });
	});

	async function subscribe(route, args = []) {
		const id = 'g' + (++reqId);
		expect(handleRpc(ws, toArrayBuffer({ rpc: route, id, args, stream: true }), platform)).toBe(true);
		const reply = () => platform.sent.find(f => f.event === id && f.data?.attach !== true);
		await vi.waitFor(() => expect(reply()).toBeDefined());
		return reply().data;
	}

	it('gates and subscribes nothing when outer gate passes and inner gate denies', async () => {
		const order = [];
		let loads = 0;
		const stream = live.gate(
			() => { order.push('outer'); return true; },
			live.gate(
				() => { order.push('inner'); return false; },
				live.stream('gate:stacked-deny', async () => { loads++; return [{ id: 1 }]; })
			)
		);
		__register('gate/deny', stream);

		expect(await subscribe('gate/deny')).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['outer', 'inner']);
		expect(loads).toBe(0);
		expect(ws.isSubscribed('gate:stacked-deny')).toBe(false);

		// .load() enforces the composed gate too.
		order.length = 0;
		expect(await __directCall('gate/deny', [], platform, { user: { id: 'u1' } })).toBeNull();
		expect(order).toEqual(['outer', 'inner']);
		expect(loads).toBe(0);
	});

	it('short-circuits outer-to-inner when outer gate denies and still evaluates inner when outer allows', async () => {
		let allowOuter = false;
		let allowInner = false;
		const order = [];
		const stream = live.gate(
			() => { order.push('outer'); return allowOuter; },
			live.gate(
				() => { order.push('inner'); return allowInner; },
				live.stream('gate:short-circuit', async () => [{ id: 1 }])
			)
		);
		__register('gate/short', stream);

		expect(await subscribe('gate/short')).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['outer']);
		expect(ws.isSubscribed('gate:short-circuit')).toBe(false);

		// Allowing the outer gate must still invoke the inner gate (proves stacking composed rather than overwrote).
		order.length = 0;
		allowOuter = true;
		expect(await subscribe('gate/short')).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['outer', 'inner']);
		expect(ws.isSubscribed('gate:short-circuit')).toBe(false);
	});

	it('subscribes and returns data when all stacked async gates pass (including 3 levels and intervening wrappers)', async () => {
		const order = [];
		const tripled = live.gate(
			async (ctx, room) => { order.push('g1:' + room); return true; },
			pipe(
				live.scoped(
					(ctx, room) => { order.push('scoped:' + room); return ctx.user?.id === 'u1'; },
					live.gate(
						async (ctx, room) => { order.push('g2:' + room); return room !== 'blocked'; },
						live.gate(
							async (ctx, room) => { order.push('g3:' + room); return true; },
							live.stream((ctx, room) => 'gate:multi:' + room, async (ctx, room) => [{ id: 2 }, { id: 1 }])
						)
					)
				),
				pipe.sort('id', 'asc')
			)
		);
		__register('gate/multi', tripled);

		// g2 denies 'blocked': scoped runs first, then g1, then g2 (g3 skipped).
		expect(await subscribe('gate/multi', ['blocked'])).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['scoped:blocked', 'g1:blocked', 'g2:blocked']);
		expect(ws.isSubscribed('gate:multi:blocked')).toBe(false);

		// All pass for 'open': scoped -> g1 -> g2 -> g3, socket subscribes, pipe.sort applies.
		order.length = 0;
		expect(await subscribe('gate/multi', ['open'])).toMatchObject({ ok: true, data: [{ id: 1 }, { id: 2 }], topic: 'gate:multi:open' });
		expect(order).toEqual(['scoped:open', 'g1:open', 'g2:open', 'g3:open']);
		expect(ws.isSubscribed('gate:multi:open')).toBe(true);
	});

	it('preserves direct predicate reference on single live.gate() and composes into a new predicate when stacked', async () => {
		const pred = () => false;
		const outer = () => true;
		const single = live.gate(pred, live.stream('gate:single', async () => []));
		expect(/** @type {any} */ (single).__gatePredicate).toBe(pred);
		const stacked = live.gate(outer, single);
		expect(/** @type {any} */ (stacked).__gatePredicate).not.toBe(outer);
		expect(/** @type {any} */ (stacked).__gatePredicate).not.toBe(pred);
		expect(await /** @type {any} */ (stacked).__gatePredicate({ user: { id: 'u1' } })).toBe(false);
	});

	it.each([
		['stream', (topic, init) => live.stream(topic, init)],
		['derived', (_topic, init) => live.derived([], init)]
	])('runs gates inside leading scoped layers of a %s loader', async (kind, declare) => {
		const route = 'gate/loader-' + kind;
		const topic = 'gate:loader-' + kind;
		const order = [];
		const load = vi.fn(async () => [{ id: 1 }]);
		const init = live.scoped(
			() => { order.push('access'); return true; },
			live.gate(
				() => { order.push('outer'); return true; },
				live.gate(() => { order.push('inner'); return false; }, load)
			)
		);
		__register(route, declare(topic, init));

		expect(await subscribe(route)).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['access', 'outer', 'inner']);
		expect(load).not.toHaveBeenCalled();
		expect(ws.getTopics()).toEqual([]);
	});

	it.each([
		['room', live.room],
		['multiplayer', live.multiplayer]
	])('runs the guard before the %s init gate and skips its loader and joins on refusal', async (kind, declare) => {
		const order = [];
		const load = vi.fn(async () => [{ id: 1 }]);
		const join = vi.fn();
		const topic = 'gate:' + kind;
		const route = 'gate/' + kind + '/__data';
		const declaration = declare({
			topic: () => topic,
			guard: () => { order.push('guard'); },
			init: live.gate(ctx => { order.push('gate'); return ctx.user.role === 'allowed'; }, load),
			onJoin: join
		});
		__register(route, declaration.__dataStream);

		expect(await subscribe(route)).toMatchObject({ ok: true, data: null, gated: true });
		expect(ws.getTopics()).toEqual([]);
		expect(order).toEqual(['guard', 'gate']);
		expect(load).not.toHaveBeenCalled();
		expect(join).not.toHaveBeenCalled();

		ws.getUserData().role = 'allowed';
		expect(await subscribe(route)).toMatchObject({ topic, data: [{ id: 1 }] });
		expect(ws.isSubscribed(topic)).toBe(true);
		expect(order).toEqual(['guard', 'gate', 'guard', 'gate']);
		expect(load).toHaveBeenCalledTimes(1);
		expect(join).toHaveBeenCalledTimes(1);

		order.length = 0;
		expect(await __directCall(route, [], platform, { user: { id: 'm', role: 'member' } })).toBeNull();
		expect(order).toEqual(['guard', 'gate']);
		expect(load).toHaveBeenCalledTimes(1);
		expect(join).toHaveBeenCalledTimes(1);
	});

	it('refuses to register a loader gate as an RPC, including through other wrappers', () => {
		const init = live.gate(() => true, async () => []);
		const register = fn => () => __register('gate/rpc', fn);
		for (const attempt of [register(init), register(live.scoped(() => true, init))]) {
			expect(attempt).toThrow(LiveError);
			expect(attempt).toThrow('[REALTIME-ERR-GATE-REQUIRES-STREAM]');
		}
	});

	it('refuses a gate around the room namespace at declaration', () => {
		const room = live.room({ topic: () => 'gate:room-namespace', init: async () => [] });
		expect(() => live.gate(() => true, room)).toThrow('[REALTIME-ERR-GATE-REQUIRES-STREAM]');
	});

	it('refuses a gated RPC when its lazy handler resolves', async () => {
		const handler = vi.fn(async () => []);
		const gated = live.gate(() => true, handler);
		const load = Object.assign(async () => live.public(gated), { __lazy: true });
		__register('gate/lazy-rpc', load);

		await expect(__directCall('gate/lazy-rpc', [], platform, { user: { id: 'u1' } }))
			.rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('[REALTIME-ERR-GATE-REQUIRES-STREAM]') });
		expect(handler).not.toHaveBeenCalled();
	});

	it('refuses a non-function predicate with LiveError(VALIDATION)', () => {
		const stream = live.stream('gate:bad-pred', async () => []);
		for (const bad of [null, undefined, 'yes', 42]) {
			expect(() => live.gate(/** @type {any} */ (bad), stream)).toThrow(LiveError);
			try {
				live.gate(/** @type {any} */ (bad), stream);
			} catch (err) {
				expect(err).toBeInstanceOf(LiveError);
				expect(err.code).toBe('VALIDATION');
			}
		}
	});

	it('refuses live.gate() below validated/rateLimit/idempotent/lock in a stream, derived, or room loader at declaration', () => {
		const gatedLoader = live.gate(() => true, async () => []);
		const wrappers = [
			['validated', live.validated({ safeParse: (data) => ({ success: true, data }) }, gatedLoader)],
			['rateLimit', live.rateLimit({ points: 5, window: 1000 }, gatedLoader)],
			['idempotent', live.idempotent({ ttl: 1000 }, gatedLoader)],
			['lock', live.lock('gate-lock', gatedLoader)]
		];
		for (const [_name, wrapped] of wrappers) {
			for (const attempt of [
				() => live.stream('gate:buried', wrapped),
				() => live.derived(['src'], wrapped),
				() => live.room({ topic: () => 'gate:room-buried', init: wrapped })
			]) {
				try {
					attempt();
					expect.unreachable('should have thrown VALIDATION');
				} catch (err) {
					expect(err).toBeInstanceOf(LiveError);
					expect(err.code).toBe('VALIDATION');
				}
			}
		}
	});

	it('refuses a gated live.room() action at declaration time rather than deferring to lazy drain', () => {
		expect(() => live.room({
			topic: () => 'gate:room-action',
			init: async () => [],
			actions: {
				good: live(async () => 'ok'),
				bad: live.gate(() => true, live(async () => 'nope'))
			}
		})).toThrow('[REALTIME-ERR-GATE-REQUIRES-STREAM]');
	});
});
