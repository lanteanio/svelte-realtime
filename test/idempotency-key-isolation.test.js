// Envelope idempotencyKey isolation: anonymous callers must never occupy or
// read an authenticated user's slot or a tenanted slot by smuggling control
// characters, crafting digest prefixes, or exploiting unstamped wrappers.

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { live, realtime, __register, handleRpc, _prepareHmr, _resetIdempotencyStore } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _rpcIdempotencyKey } from '../src/server/idempotency.js';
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
	it('keeps tenant, path, owner and key components disjoint in durable text keys', () => {
		const seen = new Set();
		for (const tenant of [null, 'rpc', 'rpc2', 'orders', 'a', 'k', 'x'.repeat(64)]) {
			for (const path of [undefined, 'orders', 'a', 'orders:a', 'orders\0a', '~', '雪', 'p/' + 'x'.repeat(234), '雪'.repeat(900)]) {
				for (const [user, app] of [[null, true], [null, false], ['a', false], ['alice', false], ['bob', false]]) {
					for (const key of ['a', 'k', 'a:a', 'orders:a', 'a\0a', '\0', '~AAA', '~', '😀', '\ud800', '\ud801', '\ufffd', '\0'.repeat(256), ':'.repeat(256)]) {
						const encoded = _rpcIdempotencyKey(tenant, path, user, app, key);
						expect(encoded).not.toContain('\0');
						expect(encoded.length).toBeLessThanOrEqual(1024);
						expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(2692);
						expect(seen.has(encoded)).toBe(false);
						seen.add(encoded);
					}
				}
			}
		}
		expect(_rpcIdempotencyKey('a', 'orders', 'alice', true, 'k'))
			.toBe(_rpcIdempotencyKey('a', 'orders', 'bob', true, 'k'));
	});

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
		const forgedHash = createHash('sha256').update('42', 'utf16le').digest('hex').slice(0, 32);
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

		expect(seenKeys[0]).toBe('rpc2::orders/isolated:a:same-key');
		expect(seenKeys[0]).not.toContain('\0');
		expect(seenKeys[1]).not.toBe(seenKeys[0]);
		expect(seenKeys[1]).toMatch(/^rpc2::orders\/isolated:u[0-9a-f]{32}:same-key$/);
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

		expect(seenKeys[0]).toBe('rpc2:a:orders/tenant-a:k:order-1001');
		expect(seenKeys[1]).toMatch(/^rpc2::orders\/unstamped\/:a:~/);
		expect(seenKeys[2]).toMatch(/^rpc2::rooms\/idem\/__data:a:~/);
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

describe('idempotency argument fingerprinting and envelope integrity', () => {
	function makeDeepArray(depth) {
		let cur = 1;
		for (let i = 0; i < depth; i++) cur = [cur];
		return cur;
	}

	it('fingerprints deeply nested JSON iteratively without stack overflow or IDEMPOTENCY_KEY_REUSED bypass', async () => {
		let calls = 0;
		const handler = live.idempotent({ keyFrom: () => 'deep-k' }, async (_ctx, payload) => {
			calls++;
			return { calls, kind: typeof payload };
		});
		__register('idem/deep', handler);

		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();

		// Prime the slot with a normal call.
		const first = await rpcCall(ws, platform, 'idem/deep', [{ ok: true }]);
		expect(first).toMatchObject({ ok: true, data: { calls: 1, kind: 'object' } });

		// Even with raised ingress depth, a 5000-level nested replay hashes iteratively
		// without overflowing the stack and is rejected as IDEMPOTENCY_KEY_REUSED.
		const rawDeepJson = `{"rpc":"idem/deep","id":"deep-replay","args":[${'['.repeat(5000)}1${']'.repeat(5000)}]}`;
		const rawBuf = new TextEncoder().encode(rawDeepJson).buffer;
		handleRpc(ws, rawBuf, platform, { maxEnvelopeDepth: 10000 });
		await flush();
		const replay = platform.sent.find((f) => f.topic === '__rpc' && f.event === 'deep-replay')?.data;
		expect(replay).toMatchObject({
			ok: false,
			code: 'IDEMPOTENCY_KEY_REUSED'
		});
		expect(replay.data).toBeUndefined();
		expect(calls).toBe(1);

		// Ordinary 65-level and 5000-level nested JSON arguments succeed, cache, and replay identically.
		let nestedCalls = 0;
		const nestedHandler = live.idempotent({ keyFrom: () => 'deep-65' }, async () => {
			nestedCalls++;
			return 42;
		});
		const ctx = { user: { id: 'u1' }, ws, platform };
		const deep65 = makeDeepArray(65);
		expect(await nestedHandler(ctx, deep65)).toBe(42);
		expect(await nestedHandler(ctx, makeDeepArray(65))).toBe(42);
		expect(nestedCalls).toBe(1);
		await expect(nestedHandler(ctx, makeDeepArray(66))).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

		let deep5kCalls = 0;
		const deep5kHandler = live.idempotent({ keyFrom: () => 'deep-5000' }, async () => {
			deep5kCalls++;
			return 'ok-5000';
		});
		expect(await deep5kHandler(ctx, makeDeepArray(5000))).toBe('ok-5000');
		expect(await deep5kHandler(ctx, makeDeepArray(5000))).toBe('ok-5000');
		expect(deep5kCalls).toBe(1);

		// Payloads exceeding the node budget still fail closed with INVALID_REQUEST before running handler.
		const huge = new Array(100005).fill(1);
		const hugeHandler = live.idempotent({ keyFrom: () => 'huge-nodes' }, async () => {
			calls++;
			return 'should-not-run';
		});
		await expect(hugeHandler(ctx, huge)).rejects.toMatchObject({
			code: 'INVALID_REQUEST',
			message: 'idempotency request arguments could not be fingerprinted'
		});
		expect(calls).toBe(1);
	});

	it('fails closed on circular references, BigInt args, and exponential DAG payloads', async () => {
		let calls = 0;
		const handler = live.idempotent({ keyFrom: () => 'unserializable' }, async () => {
			calls++;
			return 'ok';
		});
		const ctx = { user: { id: 'u1' }, ws: mockWs({ id: 'u1' }), platform: mockPlatform() };

		const cyclic = {};
		cyclic.self = cyclic;
		await expect(handler(ctx, cyclic)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		await expect(handler(ctx, 42n)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		// Shared DAG doubling 30 times stays at depth 30 (<64) but expands to >1B nodes.
		let dag = [1, 2];
		for (let i = 0; i < 30; i++) dag = [dag, dag];
		await expect(handler(ctx, dag)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(calls).toBe(0);
	});

	it('wraps user payloads carrying reserved envelope keys without spoofing', async () => {
		const entries = new Map();
		const store = {
			async acquire(key) {
				if (entries.has(key)) return { result: JSON.parse(entries.get(key)) };
				return {
					acquired: true,
					commit: async (val) => { entries.set(key, JSON.stringify(val)); },
					abort: async () => {}
				};
			}
		};
		const forged = { __srk_idem_env: 1, __srk_idem_fp: 'forged-fp', __srk_idem_v: 'spoofed' };
		const legacyForged = { __srk_idem_fp: 'forged-fp', __srk_idem_v: 'spoofed' };
		let calls = 0;
		const handler = live.idempotent({ store, keyFrom: (_ctx, k) => k }, async (_ctx, k) => {
			calls++;
			return k === 'env' ? forged : legacyForged;
		});
		__register('idem/spoof', handler);

		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();

		const r1 = await rpcCall(ws, platform, 'idem/spoof', ['env', 1]);
		expect(r1).toMatchObject({ ok: true, data: forged });
		const r2 = await rpcCall(ws, platform, 'idem/spoof', ['env', 1]);
		expect(r2).toMatchObject({ ok: true, data: forged });
		const r3 = await rpcCall(ws, platform, 'idem/spoof', ['env', 2]);
		expect(r3).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });

		const l1 = await rpcCall(ws, platform, 'idem/spoof', ['legacy', 1]);
		expect(l1).toMatchObject({ ok: true, data: legacyForged });
		const l2 = await rpcCall(ws, platform, 'idem/spoof', ['legacy', 1]);
		expect(l2).toMatchObject({ ok: true, data: legacyForged });
		const l3 = await rpcCall(ws, platform, 'idem/spoof', ['legacy', 2]);
		expect(l3).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });
		expect(calls).toBe(2);
	});

	it('preserves undefined results through JSON stores and supports legacy two-key envelopes safely', async () => {
		const entries = new Map();
		const jsonStore = {
			async acquire(key) {
				if (entries.has(key)) return { result: JSON.parse(entries.get(key)) };
				return {
					acquired: true,
					commit: async (val) => { entries.set(key, JSON.stringify(val)); },
					abort: async () => {}
				};
			}
		};
		let calls = 0;
		const voidHandler = live.idempotent({ store: jsonStore, keyFrom: () => 'void-k' }, async () => {
			calls++;
			return undefined;
		});
		const ctx = { user: { id: 'u1' }, ws: mockWs({ id: 'u1' }), platform: mockPlatform() };

		expect(await voidHandler(ctx, { a: 1 })).toBeUndefined();
		expect(await voidHandler(ctx, { a: 1 })).toBeUndefined();
		await expect(voidHandler(ctx, { a: 2 })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
		expect(calls).toBe(1);

		// Legacy two-key envelope without __srk_idem_env still enforces fingerprint and unwraps.
		const legacyStore = {
			async acquire() {
				return { result: { __srk_idem_fp: 'mismatch-fp', __srk_idem_v: 'legacy-val' } };
			}
		};
		const legacyHandler = live.idempotent({ store: legacyStore, keyFrom: () => 'k' }, async () => 'fresh');
		await expect(legacyHandler(ctx, 'x')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

		// Inherited prototype __srk_idem_fp is not treated as an envelope.
		const inherited = Object.create({ __srk_idem_fp: 'forged', __srk_idem_v: 'spoofed' });
		inherited.real = true;
		const protoStore = { async acquire() { return { result: inherited }; } };
		const protoHandler = live.idempotent({ store: protoStore, keyFrom: () => 'k' }, async () => 'fresh');
		expect(await protoHandler(ctx, 'x')).toBe(inherited);
	});

	it('fingerprints ArrayBuffer, Uint8Array, and TypedArray arguments without collisions and bounds byte amplification', async () => {
		let calls = 0;
		const handler = live.idempotent({ keyFrom: (_ctx, label) => label }, async (_ctx, _label, buf) => {
			calls++;
			return buf instanceof ArrayBuffer ? buf.byteLength : buf?.byteLength ?? -1;
		});
		const ctx = { user: { id: 'u1' }, ws: mockWs({ id: 'u1' }), platform: mockPlatform() };

		// ArrayBuffer payloads (used by live.binary) must not collapse to '{}'.
		const ab1 = new Uint8Array([1, 2, 3, 4]).buffer;
		const ab2 = new Uint8Array([1, 2, 3, 4]).buffer;
		const ab3 = new Uint8Array([1, 2, 3, 5]).buffer;
		expect(await handler(ctx, 'ab-k', ab1)).toBe(4);
		expect(await handler(ctx, 'ab-k', ab2)).toBe(4);
		await expect(handler(ctx, 'ab-k', ab3)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
		await expect(handler(ctx, 'ab-k', {})).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

		// Uint8Array and other TypedArrays / DataView hash distinct content and types.
		const u8 = new Uint8Array([1, 2, 3, 4]);
		const dv = new DataView(new Uint8Array([1, 2, 3, 4]).buffer);
		const i16 = new Int16Array([258, 772]);
		expect(await handler(ctx, 'u8-k', u8)).toBe(4);
		expect(await handler(ctx, 'u8-k', new Uint8Array([1, 2, 3, 4]))).toBe(4);
		await expect(handler(ctx, 'u8-k', new Uint8Array([1, 2, 3, 5]))).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
		await expect(handler(ctx, 'u8-k', dv)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
		await expect(handler(ctx, 'u8-k', i16)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

		// Shared DAG of large strings or binary buffers fails closed on byte budget (no OOM/hang).
		let strDag = 'x'.repeat(65536);
		for (let i = 0; i < 12; i++) strDag = [strDag, strDag];
		await expect(handler(ctx, 'dag-str', strDag)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		let binDag = new Uint8Array(65536);
		for (let i = 0; i < 12; i++) binDag = [binDag, binDag];
		await expect(handler(ctx, 'dag-bin', binDag)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		// Unsupported objects (Map, Set, RegExp, Symbol, function) fail closed.
		await expect(handler(ctx, 'bad-map', new Map())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(handler(ctx, 'bad-set', new Set())).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(handler(ctx, 'bad-re', /abc/)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(handler(ctx, 'bad-sym', Symbol('s'))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(handler(ctx, 'bad-fn', () => {})).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		// Extra keys or non-enumerable _FP do not falsely match an envelope; missing _VAL ignores prototype.
		const extraKeys = { __srk_idem_env: 1, __srk_idem_fp: 'x', userField: 'y' };
		const nonEnum = { other: 1 };
		Object.defineProperty(nonEnum, '__srk_idem_fp', { value: 'x', enumerable: false });
		for (const raw of [extraKeys, nonEnum]) {
			const rawStore = { async acquire() { return { result: raw }; } };
			const rawHandler = live.idempotent({ store: rawStore, keyFrom: () => 'k' }, async () => 'fresh');
			expect(await rawHandler(ctx, 'k')).toBe(raw);
		}
		expect(calls).toBe(2);
	});
});
