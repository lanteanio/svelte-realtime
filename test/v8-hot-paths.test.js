import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	close,
	configureRpc,
	handleRpc,
	live,
	__register,
	_prepareHmr,
	_resetRateLimits
} from '../src/server.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _ctxHelpersCache, _rateLimits } from '../src/server/state.js';
import {
	_admitRpc,
	_closeRpcConnection,
	_openRpcConnection,
	_releaseRpc,
	_rpcRoute
} from '../src/server/rpc-admission.js';
import { _consumeRateLimitBucket } from '../src/server/rate-limit.js';
import { _presenceRosterEntry } from '../src/server/presence.js';
import { createInterestState } from '../src/server/interest.js';
import { createRttTracker } from '../src/server/rtt.js';
import { exceedsEnvelopeDepth } from '../src/server/validate.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

function makeAdapterClone(base, requestId, traceCtx = null) {
	function PlatformClone(reqId) {
		this.requestId = reqId;
	}
	PlatformClone.prototype = base;
	const clone = new PlatformClone(requestId);
	if (traceCtx !== null) {
		Object.defineProperty(clone, 'connectionTraceContext', { value: traceCtx });
	}
	return clone;
}

describe('server and client hot-path optimizations', () => {
	afterEach(() => {
		configureRpc(null);
		_resetRateLimits();
		_resetTenantResolver();
		vi.doUnmock('svelte-adapter-uws/client');
	});

	it('shares one helper bag and one operation-platform prototype across per-connection clones without unwrapping proxies or transforms', () => {
		const base = mockPlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		const conn1 = makeAdapterClone(base, 'conn-1');
		const conn2 = makeAdapterClone(base, 'conn-2', { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' });

		const h1 = _getCtxHelpers(conn1);
		const h2 = _getCtxHelpers(conn2);
		expect(h1).toBe(h2);
		expect(_ctxHelpersCache.get(base)).toBe(h1);

		const ctx1 = _buildCtx({ id: 'u1' }, ws1, conn1, h1, null, undefined, 'op-1');
		const ctx2 = _buildCtx({ id: 'u2' }, ws2, conn2, h2, null, undefined, 'op-2');

		expect(Object.getPrototypeOf(ctx1.platform)).toBe(base);
		expect(Object.getPrototypeOf(ctx2.platform)).toBe(base);
		expect(ctx1.platform.constructor).toBe(ctx2.platform.constructor);
		expect(ctx1.platform.requestId).toBe('op-1');
		expect(ctx1.platform.connectionId).toBe('conn-1');
		expect(ctx2.platform.requestId).toBe('op-2');
		expect(ctx2.platform.connectionId).toBe('conn-2');
		expect(ctx2.platform.connectionTraceContext).toEqual({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' });
		expect(ctx1.platform.connectionTraceContext).toBeUndefined();

		// An untraced socket never shows a trace found further up the chain.
		const untraced = Object.create({ __proto__: base, publish: base.publish, connectionTraceContext: { traceparent: 'other' } });
		untraced.requestId = 'conn-4';
		Object.defineProperty(untraced, 'connectionTraceContext', { value: null });
		expect(_buildCtx({ id: 'u4' }, ws1, untraced, h1, null, undefined, 'op-4').platform.connectionTraceContext).toBeNull();

		// Destructured ctx.tenant remains bound and cached per helper bag.
		expect(ctx1.tenant).toBe(ctx2.tenant);
		const { tenant } = ctx1;
		expect(typeof tenant('acme').publish).toBe('function');

		// Proxy and transformed clones must never be unwrapped.
		const customClone = Object.assign(makeAdapterClone(base, 'conn-3'), { lane: 'transformed' });
		const proxied = new Proxy(conn1, {
			get(target, prop, receiver) {
				if (prop === 'marker') return 'proxied';
				return Reflect.get(target, prop, receiver);
			}
		});
		const ctxCustom = _buildCtx({ id: 'u3' }, mockWs({ id: 'u3' }), customClone, _getCtxHelpers(customClone), null, undefined, 'op-3');
		const ctxProxied = _buildCtx({ id: 'u4' }, mockWs({ id: 'u4' }), proxied, _getCtxHelpers(proxied), null, undefined, 'op-4');
		expect(Object.getPrototypeOf(ctxCustom.platform)).toBe(customClone);
		expect(ctxCustom.platform.lane).toBe('transformed');
		expect(Object.getPrototypeOf(ctxProxied.platform)).toBe(proxied);
		expect(ctxProxied.platform.marker).toBe('proxied');

		// Base platform with getter+setter or Proxy must use defineOwn and never invoke prototype setters.
		let setterCalled = false;
		const setterBase = {
			publish() {},
			get requestId() { return 'base-req'; },
			set requestId(_v) { setterCalled = true; }
		};
		const ctxSetter = _buildCtx({ id: 'u5' }, mockWs({ id: 'u5' }), setterBase, _getCtxHelpers(setterBase), null, undefined, 'op-5');
		expect(setterCalled).toBe(false);
		expect(ctxSetter.platform.requestId).toBe('op-5');
		expect(setterBase.requestId).toBe('base-req');
	});

	it('looks at the platform of a connection once for each call, and sees what was added to it since the last one', async () => {
		const base = mockPlatform();
		const conn = makeAdapterClone(base, 'conn-1', { traceparent: 'x' });
		const ws = mockWs({ id: 'u1' });
		const late = Symbol('late');
		let seen;
		__register('look/once', live((ctx) => {
			seen = [ctx.platform.lane, ctx.platform[late], ctx.platform.hidden];
			ctx.publish('room', 'set', 1);
			return true;
		}));
		let calls = 0;
		const call = async () => {
			const id = 'c' + ++calls;
			expect(handleRpc(ws, toArrayBuffer({ rpc: 'look/once', id, args: [] }), conn)).toBe(true);
			await vi.waitFor(() => expect(base.sent.find((frame) => frame.event === id)?.data).toMatchObject({ ok: true }));
		};
		const look = vi.spyOn(Reflect, 'ownKeys');
		try {
			await call();
			expect(look.mock.calls.filter(([object]) => object === conn)).toHaveLength(1);
		} finally {
			look.mockRestore();
		}
		expect(seen).toEqual([undefined, undefined, undefined]);
		conn.lane = 'fast';
		await call();
		expect(seen).toEqual(['fast', undefined, undefined]);
		delete conn.lane;
		conn[late] = 1;
		await call();
		expect(seen).toEqual([undefined, 1, undefined]);
		delete conn[late];
		Object.defineProperty(conn, 'hidden', { value: 2, configurable: true });
		await call();
		expect(seen).toEqual([undefined, undefined, 2]);
		delete conn.hidden;
		const own = vi.fn(() => true);
		Object.defineProperty(conn, 'publish', { value: own });
		await call();
		await vi.waitFor(() => expect(own).toHaveBeenCalledWith('room', 'set', 1, undefined));
		_prepareHmr();
	});

	it('skips helper bag allocation on idle socket close', () => {
		const freshBase = mockPlatform();
		const ws = mockWs({ id: 'idle-user' });
		close(ws, { platform: freshBase });
		expect(_ctxHelpersCache.has(freshBase)).toBe(false);
	});

	it('keeps rpc-admission active counts finite across close even when perConnectionConcurrent is 0', () => {
		configureRpc({ perConnectionConcurrent: 0, maxQueue: 0 });
		const fn = live(() => 'ok');
		const route = _rpcRoute('v8/unbounded', fn);
		const user = { id: 'u1' };
		const ws = mockWs(user);
		const opened = _openRpcConnection(user, ws, true);

		const permit = _admitRpc(user, ws, route, 0, opened);
		expect(permit).toBe(opened);
		expect(opened.active).toBe(1);

		_closeRpcConnection(user, ws);
		expect(opened.closed).toBe(true);
		expect(Number.isSafeInteger(opened.active)).toBe(true);
		expect(opened.active).toBe(1);

		// Late calls on the closed connection are refused even with perConnectionConcurrent: 0.
		const late = _admitRpc(user, ws, route, 0);
		expect(late).toMatchObject({ closed: true });

		// Post-close settlement decrements cleanly to 0 without reopening the connection.
		_releaseRpc(route, opened, null);
		expect(opened.active).toBe(0);
		expect(_admitRpc(user, ws, route, 0)).toMatchObject({ closed: true });
	});

	it('keeps rate-limit bucket return shape uniform and supports tenant-partitioned non-exhausted eviction', () => {
		const accept = _consumeRateLimitBucket('shape:a', 1, 60000, { user: { id: 'u1' } }, 'u1');
		const reject = _consumeRateLimitBucket('shape:a', 1, 60000, { user: { id: 'u1' } }, 'u1');
		expect(Object.keys(accept)).toEqual(['ok', 'retryAfter', 'bucket', 'windowStart']);
		expect(Object.keys(reject)).toEqual(['ok', 'retryAfter', 'bucket', 'windowStart']);
		expect(accept.ok).toBe(true);
		expect(reject.ok).toBe(false);

		_resetRateLimits();
		_setTenantResolver((user) => user?.org ?? null);
		live.rateLimits({ maxBuckets: 50, overflow: 'evict' });

		// Fill tenant A to its full per-tenant share (50): 49 exhausted + 1 non-exhausted.
		for (let i = 0; i < 49; i++) {
			const r = _consumeRateLimitBucket('a\0p\0u-ex-' + i, 1, 60000, { user: { id: 'u-ex-' + i, org: 'a' }, tenantId: 'a' }, 'u-ex-' + i);
			expect(r.ok).toBe(true);
		}
		const quiet = _consumeRateLimitBucket('a\0p\0u-quiet', 10, 60000, { user: { id: 'u-quiet', org: 'a' }, tenantId: 'a' }, 'u-quiet');
		expect(quiet.ok).toBe(true);

		// Also add a non-exhausted bucket in tenant B (must never be evicted by tenant A).
		const bQuiet = _consumeRateLimitBucket('b\0p\0u-b', 10, 60000, { user: { id: 'u-b', org: 'b' }, tenantId: 'b' }, 'u-b');
		expect(bQuiet.ok).toBe(true);

		// 51st identity in tenant A evicts tenant A's single non-exhausted bucket, preserving all exhausted buckets and tenant B.
		const admitted = _consumeRateLimitBucket('a\0p\0u-new', 1, 60000, { user: { id: 'u-new', org: 'a' }, tenantId: 'a' }, 'u-new');
		expect(admitted.ok).toBe(true);
		expect(_rateLimits.has('a\0p\0u-ex-0')).toBe(true);
		expect(_rateLimits.has('a\0p\0u-quiet')).toBe(false);
		expect(_rateLimits.has('b\0p\0u-b')).toBe(true);

		// Exhausted identity must STILL be rate-limited (no Sybil self-eviction).
		const recheck = _consumeRateLimitBucket('a\0p\0u-ex-0', 1, 60000, { user: { id: 'u-ex-0', org: 'a' }, tenantId: 'a' }, 'u-ex-0');
		expect(recheck.ok).toBe(false);

		// Now all 50 buckets in tenant A are exhausted: fail closed instead of evicting tenant B or exhausted buckets.
		expect(() => _consumeRateLimitBucket('a\0p\0u-over', 1, 60000, { user: { id: 'u-over', org: 'a' }, tenantId: 'a' }, 'u-over'))
			.toThrow(/Too many concurrent rate-limit identities/);
		expect(_rateLimits.has('b\0p\0u-b')).toBe(true);

		// Small maxBuckets (< 50) scales tenantShare and reserve proportionally and fails closed on unknown-points buckets.
		_resetRateLimits();
		live.rateLimits({ maxBuckets: 3, overflow: 'reject' });
		for (let i = 0; i < 3; i++) {
			expect(_consumeRateLimitBucket('s\0p\0u' + i, 5, 60000, { user: { id: 'u' + i, org: 's' }, tenantId: 's' }, 'u' + i).ok).toBe(true);
		}
		expect(() => _consumeRateLimitBucket('s\0p\0u-4th', 5, 60000, { user: { id: 'u-4th', org: 's' }, tenantId: 's' }, 'u-4th'))
			.toThrow(/Too many concurrent rate-limit identities/);

		_resetRateLimits();
		live.rateLimits({ maxBuckets: 1, overflow: 'evict' });
		_rateLimits.set('direct-no-points', { prev: 0, curr: 1, windowStart: Date.now(), windowMs: 60000, guest: false, tenant: null });
		expect(() => _consumeRateLimitBucket('u-new', 5, 60000, { user: { id: 'u-new' }, tenantId: null }, 'u-new'))
			.toThrow(/Too many concurrent rate-limit identities/);
		expect(_rateLimits.has('direct-no-points')).toBe(true);
	});

	it('drops __proto__, constructor and prototype from a roster entry', () => {
		const data = JSON.parse('{"name":"Alice","constructor":"c","prototype":"p","__proto__":{"polluted":true},"lock:doc":true}');
		const { data: payload, ...entry } = _presenceRosterEntry('alice', data, (name) => name.startsWith('lock:'));
		expect(entry).toEqual({ key: 'alice', 'lock:doc': true });
		expect(Object.keys(payload)).toEqual(['name']);
		expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
		expect(payload.polluted).toBeUndefined();
	});

	it('lifts presence sticky fields cleanly, enforces Uint8Array depth limits, ranks hotspot/budgeted interest via typed arrays, and rotates RTT tracker', () => {
		const lifted = _presenceRosterEntry('alice', { name: 'Alice', 'lock:doc': true }, (k) => k.startsWith('lock:'));
		expect(lifted).toEqual({ key: 'alice', 'lock:doc': true, data: { name: 'Alice' } });
		expect('lock:doc' in lifted.data).toBe(false);

		// Uint8Array at depth = max + 1 must be rejected on both recursive and iterative paths.
		expect(exceedsEnvelopeDepth([new Uint8Array(4)], 1)).toBe(true);
		expect(exceedsEnvelopeDepth({ bin: new Uint8Array(4) }, 1)).toBe(true);
		expect(exceedsEnvelopeDepth([new Uint8Array(4)], 2)).toBe(false);

		const interest = createInterestState({
			radius: 500,
			position: (s) => ({ x: s.x, y: s.y }),
			hotspot: { nearest: 10, rate: 4 }
		});
		const catalog = [];
		for (let i = 0; i < 120; i++) {
			catalog.push({ key: 'e' + i, state: { x: i * 3, y: 0 } });
		}
		const out = interest.compute(catalog, ['e0'], 1, () => 15);
		const delivered = out.get('e0');
		expect(delivered.size).toBe(15);
		expect(delivered.has('e0')).toBe(true);
		expect(delivered.has('e1')).toBe(true);

		// When cand.length > hotspot.nearest due to alwaysVisible entities while positioned heapLen <= hotspot.nearest,
		// positioned in-quota peers must never be misclassified as overflow via heap.length capacity.
		const hotspotInterest = createInterestState({
			radius: 500,
			position: (s) => (s.pos ? { x: s.pos.x, y: s.pos.y } : null),
			hotspot: { nearest: 2, rate: 4 }
		});
		hotspotInterest.reportCenter('cam', 0, 0);
		for (let tick = 1; tick <= 5; tick++) {
			const c = [
				{ key: 'e0', state: { pos: { x: 1, y: 0 }, tick } },
				{ key: 'e1', state: { pos: { x: 2, y: 0 }, tick } },
				{ key: 'av0', state: { pos: null, tick } },
				{ key: 'av1', state: { pos: null, tick } }
			];
			const r = hotspotInterest.compute(c, ['cam'], tick);
			expect(r.get('cam').has('e0')).toBe(true);
			expect(r.get('cam').has('e1')).toBe(true);
		}

		const rtt = createRttTracker({ bucketMs: 1000, buckets: 2 });
		expect(rtt.maxUplink()).toBeNull();
		expect(rtt.minUplink()).toBeNull();
		rtt.sample(20, 100);
		rtt.sample(50, 200);
		expect(rtt.maxUplink()).toBe(50);
		expect(rtt.minUplink()).toBe(20);
		rtt.sample(10, 2500);
		expect(rtt.maxUplink()).toBe(10);
		expect(rtt.minUplink()).toBe(10);
	});

	it('updates a member moved by a leave while reading the delta', async () => {
		const { __stream } = await import('../src/client.js');
		const roster = __stream('people/move', { merge: 'presence' });
		const original = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
		roster.hydrate(original);
		let undoLeave;
		const undo = roster.optimistic('update', {
			key: 'c',
			get typing() {
				undoLeave = roster.optimistic('leave', { key: 'a' });
				return true;
			}
		});
		expect(roster.current).toEqual([{ key: 'c', typing: true }, { key: 'b' }]);
		undo();
		expect(roster.current).toEqual([{ key: 'c' }, { key: 'b' }]);
		undoLeave();
		expect(roster.current).toEqual([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
	});

	it('keeps the presence index on the original key when reading a field changes the input', async () => {
		const { __stream } = await import('../src/client.js');
		const roster = __stream('people/list', { merge: 'presence' });
		roster.hydrate([]);
		let member = 'alice';
		const undo = roster.optimistic('update', {
			get key() { return member; },
			get typing() { member = 'bob'; return true; }
		});
		const before = roster.current[0];
		member = 'alice';
		const undoEdit = roster.optimistic('update', { key: member, idle: false });
		expect(roster.current).toEqual([{ key: 'alice', typing: true, idle: false }]);
		expect(before).toEqual({ key: 'alice', typing: true });
		undoEdit();
		expect(roster.current).toEqual([before]);
		undo();
		expect(roster.current).toEqual([]);
	});

	it('caches bound sendSerialized across RPCs, rebinds on connection swap, and isolates concurrent binary RPC buffers', async () => {
		vi.resetModules();
		const statusSubs = new Set();
		let currentStatus = 'open';
		let rpcSub = null;
		const sent = [];
		let withSerialized = true;
		const emitStatus = (s) => {
			currentStatus = s;
			for (const fn of statusSubs) fn(s);
		};
		const makeConn = () => {
			const conn = {
				status: { subscribe(fn) { statusSubs.add(fn); fn(currentStatus); return () => statusSubs.delete(fn); } },
				failure: { subscribe(fn) { fn(null); return () => {}; } },
				revoked: { subscribe(fn) { fn(null); return () => {}; } },
				denials: { subscribe(fn) { fn(null); return () => {}; } },
				events: { subscribe(fn) { fn(null); return () => {}; } },
				on(topic) {
					return {
						subscribe(fn) {
							if (topic === '__rpc') rpcSub = fn;
							return () => {};
						}
					};
				},
				onRequest() { return () => {}; },
				send(payload) { sent.push(payload); return true; },
				sendQueued(payload) { sent.push(payload); return true; }
			};
			if (withSerialized) {
				conn.sendSerialized = function sendSerialized(text) {
					sent.push(text);
					return true;
				};
			}
			return conn;
		};
		let activeConn = makeConn();
		vi.doMock('svelte-adapter-uws/client', () => ({
			connect: () => activeConn,
			status: { subscribe(fn) { statusSubs.add(fn); fn(currentStatus); return () => statusSubs.delete(fn); } },
			revoked: { subscribe(fn) { fn(null); return () => {}; } },
			features: { sourceGap: true },
			setTopicManaged: () => {}
		}));

		const { __binaryRpc, __rpc } = await import('../src/client.js');
		const { _conn } = await import('../src/client/connection.js');
		const { pending } = await import('../src/client/internal-state.js');

		const following = _conn();
		const s1 = following.sendSerialized;
		const s2 = following.sendSerialized;
		expect(typeof s1).toBe('function');
		expect(s1).toBe(s2);

		// Concurrent binary RPCs must receive distinct, uncorrupted ArrayBuffers.
		const uploadBin = __binaryRpc('bin/echo');
		const a = new Uint8Array([1, 2, 3, 4]);
		const b = new Uint8Array([9, 8, 7, 6]);
		const p1 = uploadBin(a, 'first');
		const p2 = uploadBin(b, 'second');

		expect(sent).toHaveLength(2);
		expect(sent[0]).toBeInstanceOf(ArrayBuffer);
		expect(sent[1]).toBeInstanceOf(ArrayBuffer);
		expect(sent[0]).not.toBe(sent[1]);
		expect(Array.from(new Uint8Array(sent[0]).slice(-4))).toEqual([1, 2, 3, 4]);
		expect(Array.from(new Uint8Array(sent[1]).slice(-4))).toEqual([9, 8, 7, 6]);

		for (const id of [...pending.keys()]) {
			rpcSub({ event: id, data: { ok: true, data: id } });
		}
		await Promise.all([p1, p2]);

		// Parked RPC wake clears entry.wake to null instead of deleting the property.
		emitStatus('disconnected');
		const call = __rpc('demo/ping');
		const p3 = call('hi');
		const [parkedId] = [...pending.keys()];
		const parkedEntry = pending.get(parkedId);
		expect(typeof parkedEntry.wake).toBe('function');
		emitStatus('open');
		expect(parkedEntry.wake).toBeNull();
		expect(Object.prototype.hasOwnProperty.call(parkedEntry, 'wake')).toBe(true);
		rpcSub({ event: parkedId, data: { ok: true, data: 'pong' } });
		expect(await p3).toBe('pong');

		// Removing sendSerialized on replacement connection invalidates cached getter.
		withSerialized = false;
		activeConn = makeConn();
		emitStatus('failed');
		emitStatus('open');
		expect(following.sendSerialized).toBeUndefined();
	});
});
