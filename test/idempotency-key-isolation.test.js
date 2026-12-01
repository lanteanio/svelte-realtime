// Envelope idempotencyKey isolation: anonymous callers must never occupy or
// read an authenticated user's slot or a tenanted slot by smuggling control
// characters, crafting digest prefixes, or exploiting unstamped wrappers.

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { live, realtime, __register, handleRpc, _prepareHmr, _resetIdempotencyStore } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const flush = () => new Promise((r) => setTimeout(r, 15));

async function rpcCall(ws, platform, rpc, args, idempotencyKey, extra = {}) {
	const id = 'idem-' + platform.sent.length + '-' + Math.random();
	const msg = { rpc, id, args, ...extra };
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

async function batchCall(ws, platform, items) {
	const before = platform.sent.length;
	handleRpc(ws, toArrayBuffer({ batch: items }), platform);
	const end = Date.now() + 2000;
	while (Date.now() < end) {
		const found = platform.sent.slice(before).find((f) => f.topic === '__rpc' && f.event === '__batch');
		if (found) return found.data.batch;
		await flush();
	}
	throw new Error('Timed out waiting for batch RPC reply');
}

beforeEach(() => {
	_resetIdempotencyStore();
	_resetTenantResolver();
	_prepareHmr();
});

afterEach(() => {
	_resetIdempotencyStore();
	_resetTenantResolver();
	_prepareHmr();
});

describe('envelope idempotencyKey isolation and control-character rejection', () => {
	it('rejects NUL, C0, and DEL control characters in both orders without leaking IDEMPOTENCY_KEY_REUSED', async () => {
		let calls = 0;
		const createOrder = live.idempotent({}, async (ctx, payload) => {
			calls++;
			return { owner: ctx.user?.id ?? 'anon', item: payload.item, seq: calls };
		});
		__register('orders/create', createOrder);

		const platform = mockPlatform();
		const victim = mockWs({ id: '42' });
		const attacker = mockWs({});
		const forgedHash = createHash('sha256').update('42').digest('hex').slice(0, 32);
		const forgedKey = forgedHash + '\0' + 'order-1001';

		// Reverse-order attempt: anonymous caller sends forged key BEFORE victim runs.
		const preForge = await rpcCall(attacker, platform, 'orders/create', [{ item: 'poison' }], forgedKey);
		expect(preForge).toMatchObject({
			ok: false,
			code: 'INVALID_REQUEST',
			error: 'idempotencyKey must not contain control characters'
		});
		expect(calls).toBe(0);

		// Victim caches a result under 'order-1001'.
		const victimRes = await rpcCall(victim, platform, 'orders/create', [{ item: 'widget' }], 'order-1001');
		expect(victimRes).toMatchObject({ ok: true, data: { owner: '42', item: 'widget', seq: 1 } });

		// Post-cache attempt with matching and mismatching args: always INVALID_REQUEST, never IDEMPOTENCY_KEY_REUSED.
		for (const payload of [{ item: 'widget' }, { item: 'other' }]) {
			const res = await rpcCall(attacker, platform, 'orders/create', [payload], forgedKey);
			expect(res).toMatchObject({
				ok: false,
				code: 'INVALID_REQUEST',
				error: 'idempotencyKey must not contain control characters'
			});
		}
		expect(calls).toBe(1);

		// C0 control characters and DEL (0x7F) are refused on both anonymous and authenticated sockets.
		for (const bad of ['a\x00b', 'a\x01b', 'a\tb', 'a\nb', 'a\rb', 'a\x1fb', 'a\x7fb']) {
			expect(await rpcCall(attacker, platform, 'orders/create', [{ item: 'x' }], bad)).toMatchObject({
				ok: false,
				code: 'INVALID_REQUEST',
				error: 'idempotencyKey must not contain control characters'
			});
			expect(await rpcCall(victim, platform, 'orders/create', [{ item: 'x' }], bad)).toMatchObject({
				ok: false,
				code: 'INVALID_REQUEST',
				error: 'idempotencyKey must not contain control characters'
			});
		}
		expect(calls).toBe(1);

		// Victim's cached slot is untouched and still replays cleanly.
		const victimReplay = await rpcCall(victim, platform, 'orders/create', [{ item: 'widget' }], 'order-1001');
		expect(victimReplay).toMatchObject({ ok: true, data: { owner: '42', item: 'widget', seq: 1 } });
		expect(calls).toBe(1);
	});

	it('isolates anonymous and authenticated envelope keys into disjoint NUL-free anonymous segments', async () => {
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

		// Anonymous key uses 'a:' (no NUL byte, PostgreSQL TEXT-safe) and is disjoint from <32-hex>\0.
		expect(seenKeys[0]).toBe('rpc:orders/isolated:a:same-key');
		expect(seenKeys[0]).not.toContain('\0');
		expect(seenKeys[1]).not.toBe(seenKeys[0]);
		expect(seenKeys[1]).toMatch(/^rpc:orders\/isolated:[0-9a-f]{32}\0same-key$/);
	});

	it('prevents unscoped anonymous and unstamped/room idempotent wrappers from colliding with tenant "a" slots', async () => {
		realtime({ tenant: (u) => u?.orgId ?? null });
		const seenKeys = [];
		const entries = new Map();
		const sharedStore = {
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

		// Registered keyFrom RPC used by tenant 'a'.
		__register('orders/tenant-a', live.idempotent(
			{ keyFrom: (_ctx, id) => id, store: sharedStore },
			async (ctx) => ({ secret: 'tenant-a-only', tenant: ctx.tenantId })
		));

		// Unstamped live.idempotent invoked through a plain user wrapper.
		const inner = live.idempotent({ store: sharedStore }, async () => ({ from: 'unstamped' }));
		__register('orders/unstamped', live(async (ctx, ...args) => inner(ctx, ...args)));

		// live.room({ init: live.idempotent(...) }) should also get path-stamped via roomInit.__wrappedFn.
		const room = live.room({
			topic: () => 'idem-room',
			init: live.idempotent({ store: sharedStore }, async () => [{ id: 'room-row' }])
		});
		__register('rooms/idem/__data', room.__dataStream, 'rooms/idem');

		const platform = mockPlatform();
		const tenantA = mockWs({ id: 'u1', orgId: 'a' });
		const unscopedAnon = mockWs({});

		// Tenant 'a' populates its slot.
		expect(await rpcCall(tenantA, platform, 'orders/tenant-a', ['order-1001']))
			.toMatchObject({ ok: true, data: { secret: 'tenant-a-only', tenant: 'a' } });

		// Unscoped anonymous caller tries to hit tenant 'a's store key via unstamped wrapper (matching args).
		const unstampedRes = await rpcCall(unscopedAnon, platform, 'orders/unstamped', ['order-1001'], 'rpc:orders/tenant-a:order-1001');
		expect(unstampedRes).toMatchObject({ ok: true, data: { from: 'unstamped' } });

		// Unscoped anonymous caller subscribes to room with idempotent init using the same crafted key.
		const roomRes = await rpcCall(unscopedAnon, platform, 'rooms/idem/__data', ['order-1001'], 'rpc:orders/tenant-a:order-1001', { stream: true });
		expect(roomRes).toMatchObject({ ok: true, data: [{ id: 'room-row' }] });

		expect(seenKeys[0]).toBe('a\0rpc:orders/tenant-a:order-1001');
		expect(seenKeys[1]).toBe('rpc::a:rpc:orders/tenant-a:order-1001');
		expect(seenKeys[2]).toBe('rpc:rooms/idem/__data:a:rpc:orders/tenant-a:order-1001');
	});

	it('isolates same-tenant anonymous vs authenticated callers, batch/volatile RPCs, edge user shapes, and leaves keyFrom untouched', async () => {
		realtime({ tenant: (u) => u?.hostTenant ?? null });
		let calls = 0;
		const handler = live.idempotent({}, async (ctx, tag) => {
			calls++;
			return { uid: ctx.user?.id ?? ctx.user?.user_id ?? null, tag, seq: calls };
		});
		__register('host/op', handler);

		let volatileCalls = 0;
		__register('host/vol', live.volatile(live.idempotent({}, async (ctx) => {
			volatileCalls++;
			return { uid: ctx.user?.id ?? null, n: volatileCalls };
		})));

		let keyFromCalls = 0;
		__register('host/keyfrom', live.idempotent(
			{ keyFrom: (_ctx, a, b) => a + '\0' + b },
			async (_ctx, a, b) => ({ a, b, n: ++keyFromCalls })
		));

		const platform = mockPlatform();
		const anonSameTenant = mockWs({ hostTenant: 'acme' });
		const authSameTenant = mockWs({ id: '42', hostTenant: 'acme' });

		// Same tenant, anonymous vs authenticated with identical envelope key.
		expect(await rpcCall(anonSameTenant, platform, 'host/op', ['t1'], 'shared-k'))
			.toMatchObject({ ok: true, data: { uid: null, seq: 1 } });
		expect(await rpcCall(authSameTenant, platform, 'host/op', ['t1'], 'shared-k'))
			.toMatchObject({ ok: true, data: { uid: '42', seq: 2 } });

		// Batch RPC rejects control chars and isolates anonymous vs authenticated slots.
		const batchRes = await batchCall(anonSameTenant, platform, [
			{ rpc: 'host/op', id: 'b1', args: ['t1'], idempotencyKey: 'bad\x00key' },
			{ rpc: 'host/op', id: 'b2', args: ['t1'], idempotencyKey: 'shared-k' }
		]);
		expect(batchRes[0]).toMatchObject({ id: 'b1', ok: false, code: 'INVALID_REQUEST', error: 'idempotencyKey must not contain control characters' });
		expect(batchRes[1]).toMatchObject({ id: 'b2', ok: true, data: { uid: null, seq: 1 } });

		// Volatile (fire-and-forget) RPC refuses control chars before running handler.
		handleRpc(anonSameTenant, toArrayBuffer({ rpc: 'host/vol', args: [], idempotencyKey: 'bad\nkey' }), platform);
		await flush();
		expect(volatileCalls).toBe(0);
		handleRpc(anonSameTenant, toArrayBuffer({ rpc: 'host/vol', args: [], idempotencyKey: 'ok-vol' }), platform);
		await flush();
		handleRpc(authSameTenant, toArrayBuffer({ rpc: 'host/vol', args: [], idempotencyKey: 'ok-vol' }), platform);
		await flush();
		expect(volatileCalls).toBe(2);

		// Edge userId shapes: '' and null are anonymous; 0, 'a', and user_id:'42' are distinct authenticated identities.
		const emptyStr = mockWs({ id: '', hostTenant: 'acme' });
		const nullId = mockWs({ id: null, hostTenant: 'acme' });
		const zeroId = mockWs({ id: 0, hostTenant: 'acme' });
		const letterA = mockWs({ id: 'a', hostTenant: 'acme' });
		const aliasUser = mockWs({ user_id: '42', hostTenant: 'acme' });

		// '' and null hit the anonymous segment (replaying seq: 1).
		expect(await rpcCall(emptyStr, platform, 'host/op', ['t1'], 'shared-k')).toMatchObject({ ok: true, data: { seq: 1 } });
		expect(await rpcCall(nullId, platform, 'host/op', ['t1'], 'shared-k')).toMatchObject({ ok: true, data: { seq: 1 } });
		// 0 and 'a' each get their own authenticated slot.
		expect(await rpcCall(zeroId, platform, 'host/op', ['t1'], 'shared-k')).toMatchObject({ ok: true, data: { uid: 0, seq: 3 } });
		expect(await rpcCall(letterA, platform, 'host/op', ['t1'], 'shared-k')).toMatchObject({ ok: true, data: { uid: 'a', seq: 4 } });
		// user_id: '42' hashes identically to id: '42' (seq: 2).
		expect(await rpcCall(aliasUser, platform, 'host/op', ['t1'], 'shared-k')).toMatchObject({ ok: true, data: { uid: '42', seq: 2 } });

		// App-owned keyFrom returning NUL-delimited keys continues to work unchanged.
		expect(await rpcCall(anonSameTenant, platform, 'host/keyfrom', ['p1', 'p2']))
			.toMatchObject({ ok: true, data: { a: 'p1', b: 'p2', n: 1 } });
		expect(await rpcCall(authSameTenant, platform, 'host/keyfrom', ['p1', 'p2']))
			.toMatchObject({ ok: true, data: { a: 'p1', b: 'p2', n: 1 } });
		expect(keyFromCalls).toBe(1);
	});
});
