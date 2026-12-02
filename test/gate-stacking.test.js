import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __register, __directCall, close, handleRpc, live, pipe } from '../src/server.js';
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

	it('short-circuits outer-to-inner when outer gate denies', async () => {
		const order = [];
		const stream = live.gate(
			() => { order.push('outer'); return false; },
			live.gate(
				() => { order.push('inner'); return true; },
				live.stream('gate:short-circuit', async () => [{ id: 1 }])
			)
		);
		__register('gate/short', stream);

		expect(await subscribe('gate/short')).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['outer']);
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

	it('preserves direct predicate reference without extra closure on single live.gate()', () => {
		const pred = () => true;
		const single = live.gate(pred, live.stream('gate:single', async () => []));
		expect(/** @type {any} */ (single).__gatePredicate).toBe(pred);
	});
});
