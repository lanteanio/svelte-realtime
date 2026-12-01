// Envelope idempotencyKey isolation: anonymous callers must never occupy or
// read an authenticated user's slot by smuggling NUL/control characters or
// sharing the same key string.

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { live, __register, handleRpc, _prepareHmr } from '../src/server.js';
import { _resetIdempotencyStore } from '../src/server/idempotency.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const flush = () => new Promise((r) => setTimeout(r, 15));

async function rpcCall(ws, platform, rpc, args, idempotencyKey) {
	const id = 'idem-' + platform.sent.length + '-' + Math.random();
	const msg = { rpc, id, args };
	if (idempotencyKey !== undefined) msg.idempotencyKey = idempotencyKey;
	handleRpc(ws, toArrayBuffer(msg), platform);
	const end = Date.now() + 2000;
	while (Date.now() < end) {
		const found = platform.sent.find((f) => f.topic === '__rpc' && f.event === id);
		if (found) return found.data;
		await flush();
	}
	throw new Error('Timed out waiting for RPC reply');
}

beforeEach(() => {
	_resetIdempotencyStore();
	_prepareHmr();
});

afterEach(() => {
	_resetIdempotencyStore();
	_prepareHmr();
});

describe('envelope idempotencyKey isolation and control-character rejection', () => {
	it('rejects NUL and other C0 control characters in envelope idempotencyKey so an anonymous caller cannot forge an authenticated slot', async () => {
		let calls = 0;
		const createOrder = live.idempotent({}, async (ctx, payload) => {
			calls++;
			return { owner: ctx.user?.id ?? 'anon', item: payload.item, seq: calls };
		});
		__register('orders/create', createOrder);

		const platform = mockPlatform();
		const victim = mockWs({ id: '42' });
		const attacker = mockWs({});

		// Victim caches a result under 'order-1001'.
		const victimRes = await rpcCall(victim, platform, 'orders/create', [{ item: 'widget' }], 'order-1001');
		expect(victimRes).toMatchObject({ ok: true, data: { owner: '42', item: 'widget', seq: 1 } });

		// Attacker attempts to forge sha256('42').slice(0, 32) + '\0' + 'order-1001'.
		const forgedHash = createHash('sha256').update('42').digest('hex').slice(0, 32);
		const forgedKey = forgedHash + '\0' + 'order-1001';
		const forgedRes = await rpcCall(attacker, platform, 'orders/create', [{ item: 'widget' }], forgedKey);
		expect(forgedRes).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(calls).toBe(1);

		// Other C0 control characters are also refused on both anonymous and authenticated sockets.
		for (const bad of ['a\x00b', 'a\x01b', 'a\tb', 'a\nb', 'a\rb', 'a\x1fb']) {
			expect(await rpcCall(attacker, platform, 'orders/create', [{ item: 'x' }], bad))
				.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
			expect(await rpcCall(victim, platform, 'orders/create', [{ item: 'x' }], bad))
				.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		}
		expect(calls).toBe(1);

		// Victim's cached slot is untouched and still replays cleanly.
		const victimReplay = await rpcCall(victim, platform, 'orders/create', [{ item: 'widget' }], 'order-1001');
		expect(victimReplay).toMatchObject({ ok: true, data: { owner: '42', item: 'widget', seq: 1 } });
		expect(calls).toBe(1);
	});

	it('isolates anonymous and authenticated envelope keys into disjoint store segments', async () => {
		const seenKeys = [];
		const entries = new Map();
		const store = {
			async acquire(key) {
				seenKeys.push(key);
				if (entries.has(key)) return { result: entries.get(key) };
				return {
					acquired: true,
					async commit(value) { entries.set(key, value); },
					async abort() {}
				};
			}
		};
		let calls = 0;
		const handler = live.idempotent({ store }, async (ctx, payload) => {
			calls++;
			return { owner: ctx.user?.id ?? 'anon', payload, seq: calls };
		});
		__register('orders/isolated', handler);

		const platform = mockPlatform();
		const anon = mockWs({});
		const user = mockWs({ id: '42' });

		// Anonymous runs first with 'same-key', then authenticated runs with 'same-key'.
		const anonFirst = await rpcCall(anon, platform, 'orders/isolated', [{ n: 1 }], 'same-key');
		const userFirst = await rpcCall(user, platform, 'orders/isolated', [{ n: 1 }], 'same-key');
		expect(anonFirst).toMatchObject({ ok: true, data: { owner: 'anon', seq: 1 } });
		expect(userFirst).toMatchObject({ ok: true, data: { owner: '42', seq: 2 } });

		// Both replay their own distinct cached values.
		expect(await rpcCall(anon, platform, 'orders/isolated', [{ n: 1 }], 'same-key'))
			.toMatchObject({ ok: true, data: { owner: 'anon', seq: 1 } });
		expect(await rpcCall(user, platform, 'orders/isolated', [{ n: 1 }], 'same-key'))
			.toMatchObject({ ok: true, data: { owner: '42', seq: 2 } });
		expect(calls).toBe(2);

		// Anonymous key uses its own 'a\0' segment, disjoint from the 32-hex user segment.
		expect(seenKeys[0]).toBe('rpc:orders/isolated:a\0same-key');
		expect(seenKeys[1]).not.toBe(seenKeys[0]);
		expect(seenKeys[1]).toMatch(/^rpc:orders\/isolated:[0-9a-f]{32}\0same-key$/);
	});
});
