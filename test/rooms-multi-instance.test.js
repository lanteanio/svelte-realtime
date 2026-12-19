import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live,
	setCronPlatform,
	_presenceRefForTest,
	_resetLifecycle,
	_resetForget,
	configureForget
} from '../src/server.js';
import { state } from '../src/server/state.js';
import { _runShutdown, onShutdown } from '../src/server/lifecycle.js';
import { _resetOwnerForTests, _ownerGet } from '../src/server/room-owner.js';
import { _clusterPresenceList } from '../src/server/presence.js';
import { _clusterRoomsList } from '../src/server/rooms-cluster.js';
import {
	_setRoomInstanceTimingForTests,
	_resetRoomInstancesForTests,
	_shutdownRoomInstances,
	_reconcileRoomInstanceNowForTests,
	_heartbeatRoomInstanceNowForTests,
	_flushRoomRecoveryNowForTests,
	_getRoomInstanceIdForTests
} from '../src/server/room-instances.js';
import { _resetReplayRouting } from '../src/server/replay-routing.js';
import { createTestEnv } from '../src/testing.js';

/**
 * Full-featured in-memory Redis mock supporting TTLs (driven by Date.now() so
 * Vitest fake timers expire keys deterministically), string leases (`get`,
 * `set PX/EX/NX`, `del`, `pexpire`, `expire`), hashes (`hget`, `hset`,
 * `hsetnx`, `hdel`, `hincrby`, `hgetall`), `scan`, `flushall`, and a `.down`
 * toggle to simulate Redis outages.
 */
function createMockRedis({ keyPrefix = '' } = {}) {
	/** @type {Map<string, { type: 'string' | 'hash', value: any, expiresAt: number | null }>} */
	const store = new Map();
	let down = false;

	const checkUp = () => {
		if (down) throw new Error('ECONNREFUSED: mock Redis is down');
	};

	const liveEntry = (k) => {
		const entry = store.get(k);
		if (!entry) return null;
		if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
			store.delete(k);
			return null;
		}
		return entry;
	};

	const raw = {
		get down() { return down; },
		set down(v) { down = Boolean(v); },
		_store: store,
		flushall() { store.clear(); },
		async get(k) {
			checkUp();
			const entry = liveEntry(k);
			return entry && entry.type === 'string' ? entry.value : null;
		},
		async mget(...keys) {
			checkUp();
			return keys.map(k => {
				const entry = liveEntry(k);
				return entry && entry.type === 'string' ? entry.value : null;
			});
		},
		async set(k, val, ...args) {
			checkUp();
			let ttlMs = null;
			let nx = false;
			for (let i = 0; i < args.length; i++) {
				const flag = String(args[i]).toUpperCase();
				if (flag === 'PX') ttlMs = Number(args[++i]);
				else if (flag === 'EX') ttlMs = Number(args[++i]) * 1000;
				else if (flag === 'NX') nx = true;
			}
			if (nx && liveEntry(k) !== null) return null;
			store.set(k, {
				type: 'string',
				value: String(val),
				expiresAt: ttlMs !== null ? Date.now() + ttlMs : null
			});
			return 'OK';
		},
		async del(...keys) {
			checkUp();
			let count = 0;
			for (const k of keys) {
				if (liveEntry(k) !== null) {
					store.delete(k);
					count++;
				}
			}
			return count;
		},
		async pexpire(k, ms) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry) return 0;
			entry.expiresAt = Date.now() + Number(ms);
			return 1;
		},
		async expire(k, sec) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry) return 0;
			entry.expiresAt = Date.now() + Number(sec) * 1000;
			return 1;
		},
		async pttl(k) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry) return -2;
			if (entry.expiresAt === null) return -1;
			return Math.max(0, entry.expiresAt - Date.now());
		},
		async hget(k, field) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') return null;
			return entry.value.has(field) ? entry.value.get(field) : null;
		},
		async hset(k, field, val) {
			checkUp();
			let entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') {
				entry = { type: 'hash', value: new Map(), expiresAt: null };
				store.set(k, entry);
			}
			const isNew = !entry.value.has(field);
			entry.value.set(field, String(val));
			return isNew ? 1 : 0;
		},
		async hsetnx(k, field, val) {
			checkUp();
			let entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') {
				entry = { type: 'hash', value: new Map(), expiresAt: null };
				store.set(k, entry);
			}
			if (entry.value.has(field)) return 0;
			entry.value.set(field, String(val));
			return 1;
		},
		async hdel(k, ...fields) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') return 0;
			let count = 0;
			for (const f of fields) {
				if (entry.value.delete(f)) count++;
			}
			if (entry.value.size === 0) store.delete(k);
			return count;
		},
		async hincrby(k, field, delta) {
			checkUp();
			let entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') {
				entry = { type: 'hash', value: new Map(), expiresAt: null };
				store.set(k, entry);
			}
			const cur = parseInt(entry.value.get(field) || '0', 10) || 0;
			const next = cur + Number(delta);
			entry.value.set(field, String(next));
			return next;
		},
		async hgetall(k) {
			checkUp();
			const entry = liveEntry(k);
			if (!entry || entry.type !== 'hash') return {};
			const out = {};
			for (const [f, v] of entry.value) out[f] = v;
			return out;
		},
		async scan(cursor, ...args) {
			checkUp();
			let pattern = '*';
			for (let i = 0; i < args.length; i++) {
				if (String(args[i]).toUpperCase() === 'MATCH') pattern = String(args[++i]);
			}
			const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
			const re = new RegExp('^' + escaped + '$');
			const out = [];
			for (const k of [...store.keys()]) {
				if (liveEntry(k) !== null && re.test(k)) out.push(k);
			}
			return ['0', out];
		}
	};

	if (!keyPrefix) return raw;
	return {
		redis: raw,
		key: (name) => keyPrefix + name,
		get down() { return raw.down; },
		set down(v) { raw.down = v; },
		flushall: () => raw.flushall(),
		raw
	};
}

function makeRoom(extra = {}) {
	const r = live.room({
		topic: (ctx, id) => 'lobby:' + id,
		topicArgs: 1,
		init: async () => [],
		presence: (ctx) => ({ name: ctx.user.id }),
		owner: true,
		enumerable: true,
		meta: (id) => ({ title: 'Room ' + id }),
		...extra
	});
	r.__setEnumId('test/multi-room');
	return r;
}

function makePlatform(redis) {
	const published = [];
	const platform = {
		redis,
		_published: published,
		publish(topic, event, data) {
			published.push({ topic, event, data });
		}
	};
	return platform;
}

function makeCtx(id, platform, ws = { _id: id + ':' + Math.random() }) {
	const pub = (topic, event, data) => platform.publish(topic, event, data);
	return { user: { id }, ws, platform, publish: pub, _publishWire: pub };
}

beforeEach(() => {
	_resetOwnerForTests();
	_resetRoomInstancesForTests();
	_resetLifecycle();
	_resetForget();
	_resetReplayRouting();
	_presenceRefForTest().clear();
	setCronPlatform(null);
	state.derivedPlatform = null;
});

afterEach(() => {
	_resetRoomInstancesForTests();
	_resetLifecycle();
	_resetForget();
	setCronPlatform(null);
	state.derivedPlatform = null;
	vi.useRealTimers();
});

describe('multi-instance rooms - graceful shutdown', () => {
	it('holds memberships for 5s on shutdown so unreturned visitors expire after 5s and hand off host role', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const ownerChanges = [];
		const room = makeRoom({ onOwnerChange: (c) => ownerChanges.push(c) });
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const alice = makeCtx('alice', platformA);
		const bob = makeCtx('bob', platformB);
		await ds.__onSubscribe(alice, 'lobby:1', ['1']);
		await ds.__onSubscribe(bob, 'lobby:1', ['1']);

		expect(await _ownerGet(platformB, 'lobby:1')).toBe('alice');
		expect((await _clusterPresenceList(platformB, 'lobby:1')).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:1', count: 2 }]);

		// Graceful shutdown on A (shortens A's Redis lease to 5s) followed by
		// adapter closing A's open WebSocket.
		platformB._published.length = 0;
		await _shutdownRoomInstances(platformA);
		await ds.__onUnsubscribe(alice, 'lobby:1', 0);

		// Immediately after shutdown (t = 1s): Alice is STILL present and host,
		// so a rolling deploy does not flip host role before she can reconnect.
		await vi.advanceTimersByTimeAsync(1000);
		expect(await _ownerGet(platformB, 'lobby:1')).toBe('alice');
		expect((await _clusterPresenceList(platformB, 'lobby:1')).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:1', count: 2 }]);

		// After the 5-second grace window expires without Alice reconnecting:
		// B reaps A's expired lease, Alice drops off presence & rooms(), and
		// Bob inherits the host role.
		await vi.advanceTimersByTimeAsync(4500);
		await _reconcileRoomInstanceNowForTests(platformB);

		expect(await _ownerGet(platformB, 'lobby:1')).toBe('bob');
		expect((await _clusterPresenceList(platformB, 'lobby:1')).map(e => e.key)).toEqual(['bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:1', count: 1 }]);
		expect(platformB._published).toContainEqual({
			topic: 'lobby:1:owner', event: 'set', data: { key: 'bob', reason: 'succeeded' }
		});
		expect(platformB._published).toContainEqual({
			topic: 'lobby:1:presence', event: 'leave', data: { key: 'alice' }
		});
		expect(platformB._published).toContainEqual({
			topic: 'rooms-enum:test/multi-room',
			event: 'updated',
			data: { topic: 'lobby:1', args: ['1'], count: 1, meta: { title: 'Room 1' } }
		});
		expect(ownerChanges.filter(c => c.reason === 'succeeded')).toEqual([
			{ topic: 'lobby:1', owner: 'bob', previous: 'alice', reason: 'succeeded' }
		]);
	});

	it('preserves host role when the visitor reconnects to another instance within 5s, and hands off when they later leave', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const aliceA = makeCtx('alice', platformA);
		const bobB = makeCtx('bob', platformB);
		await ds.__onSubscribe(aliceA, 'lobby:2', ['2']);
		await ds.__onSubscribe(bobB, 'lobby:2', ['2']);

		// Deploy shuts down A; Alice disconnects from A.
		await _shutdownRoomInstances(platformA);
		await ds.__onUnsubscribe(aliceA, 'lobby:2', 0);

		// Within 2s Alice reconnects on instance B.
		await vi.advanceTimersByTimeAsync(2000);
		platformB._published.length = 0;
		const aliceB = makeCtx('alice', platformB);
		await ds.__onSubscribe(aliceB, 'lobby:2', ['2']);

		// Advance past A's 5s lease expiry: A is reaped cleanly without firing
		// a spurious leave or stripping Alice's host role, and rooms() settles at 2.
		await vi.advanceTimersByTimeAsync(4000);
		await _reconcileRoomInstanceNowForTests(platformB);

		expect(await _ownerGet(platformB, 'lobby:2')).toBe('alice');
		expect((await _clusterPresenceList(platformB, 'lobby:2')).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:2', count: 2 }]);
		expect(platformB._published.filter(p => p.topic === 'lobby:2:presence' && p.event === 'leave')).toEqual([]);
		expect(platformB._published.filter(p => p.topic === 'lobby:2:owner')).toEqual([]);

		// Now Alice actually leaves B: after the usual 5s grace window, she
		// drops off presence, rooms() drops to 1, and Bob becomes host.
		await ds.__onUnsubscribe(aliceB, 'lobby:2', 1);
		await vi.advanceTimersByTimeAsync(5100);
		await Promise.resolve();
		await Promise.resolve();

		expect(await _ownerGet(platformB, 'lobby:2')).toBe('bob');
		expect((await _clusterPresenceList(platformB, 'lobby:2')).map(e => e.key)).toEqual(['bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:2', count: 1 }]);
	});

	it('shortens the Redis lease during lifecycle _runShutdown before app onShutdown closes Redis', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);

		const alice = makeCtx('alice', platformA);
		await ds.__onSubscribe(alice, 'lobby:3', ['3']);
		const idA = _getRoomInstanceIdForTests(platformA);
		expect(idA).toBeTruthy();
		expect(await redis.pttl('__live-inst:alive:{' + idA + '}')).toBeGreaterThan(30_000);

		let pttlAtAppShutdown = null;
		onShutdown(async () => {
			pttlAtAppShutdown = await redis.pttl('__live-inst:alive:{' + idA + '}');
			redis.down = true; // simulate app closing Redis in onShutdown
		});

		await _runShutdown({ platform: platformA });
		expect(pttlAtAppShutdown).toBeGreaterThan(0);
		expect(pttlAtAppShutdown).toBeLessThanOrEqual(5_000);
	});
});

describe('multi-instance rooms - crash expiry and Redis outage recovery', () => {
	it('expires a crashed instance within ~1 minute even while other visitors keep the room active', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const aliceA = makeCtx('alice', platformA);
		const bobB = makeCtx('bob', platformB);
		await ds.__onSubscribe(aliceA, 'lobby:busy', ['busy']);
		await ds.__onSubscribe(bobB, 'lobby:busy', ['busy']);

		// Simulate SIGKILL on A by stopping its lease refreshes (without calling shutdown).
		const idA = _getRoomInstanceIdForTests(platformA);
		// Freeze A's alive key TTL at 45s while preventing A from refreshing it
		// by deleting its heartbeat through shutdown-less disconnect: in a real
		// crash the whole process vanishes. Here we model SIGKILL by replacing
		// platformA's redis reference with an unreachable handle so A's timers
		// cannot touch Redis while B continues serving live traffic.
		platformA.redis = createMockRedis();
		platformA.redis.down = true;

		// Keep the room very busy on B for 50 seconds: Carol joins & leaves
		// repeatedly, continuously refreshing the shared room hashes' 3600s TTL.
		for (let i = 0; i < 5; i++) {
			const carol = makeCtx('carol-' + i, platformB);
			await ds.__onSubscribe(carol, 'lobby:busy', ['busy']);
			await vi.advanceTimersByTimeAsync(10_000);
			await ds.__onUnsubscribe(carol, 'lobby:busy', 1);
			await vi.advanceTimersByTimeAsync(5_500);
		}

		// A's 45-second lease has expired and B's background reconcile reaped A.
		expect(await redis.get('__live-inst:alive:{' + idA + '}')).toBeNull();
		expect(await _ownerGet(platformB, 'lobby:busy')).toBe('bob');
		expect((await _clusterPresenceList(platformB, 'lobby:busy')).map(e => e.key)).toEqual(['bob']);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toMatchObject([{ topic: 'lobby:busy', count: 1 }]);
	});

	it('heals an empty room whose sole instance crashed when the next visitor reads or joins', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:solo', ['solo']);
		// Simulate SIGKILL on A.
		platformA.redis = createMockRedis();
		platformA.redis.down = true;

		await vi.advanceTimersByTimeAsync(46_000);

		// B had nobody in the room, yet reading rooms() / presence / owner heals A's crash.
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toEqual([]);
		expect(await _clusterPresenceList(platformB, 'lobby:solo')).toEqual([]);
		expect(await _ownerGet(platformB, 'lobby:solo')).toBeNull();
	});

	it('does not double-count rooms() across 8 stream reloads during a Redis network outage', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const a1 = makeCtx('a1', platformA);
		const a2 = makeCtx('a2', platformA);
		const b1 = makeCtx('b1', platformB);
		const b2 = makeCtx('b2', platformB);

		await ds.__onSubscribe(a1, 'lobby:reload', ['reload']);
		await ds.__onSubscribe(a2, 'lobby:reload', ['reload']);
		await ds.__onSubscribe(b1, 'lobby:reload', ['reload']);
		await ds.__onSubscribe(b2, 'lobby:reload', ['reload']);
		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toMatchObject([{ topic: 'lobby:reload', count: 4 }]);

		// Simulate 8 network blips where open sockets reload their stream each time.
		for (let outage = 0; outage < 8; outage++) {
			redis.down = true;
			await ds.__onSubscribe(a1, 'lobby:reload', ['reload']);
			await ds.__onSubscribe(a2, 'lobby:reload', ['reload']);
			await ds.__onSubscribe(b1, 'lobby:reload', ['reload']);
			await ds.__onSubscribe(b2, 'lobby:reload', ['reload']);
			redis.down = false;
			await _flushRoomRecoveryNowForTests(platformA);
			await _flushRoomRecoveryNowForTests(platformB);
			// The clients reload once more after Redis answers again. These reach
			// the shared count, so only the per-socket dedup keeps them out of it.
			for (const member of [a1, a2, b1, b2]) await ds.__onSubscribe(member, 'lobby:reload', ['reload']);
		}

		// Still exactly 4 visitors, never 36.
		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toMatchObject([{ topic: 'lobby:reload', count: 4 }]);

		// Draining all 17 subscribes per socket (1 initial + 16 reloads, matching
		// server.js close draining entry.count times) returns the room cleanly to 0.
		for (const member of [a1, a2, b1, b2]) {
			for (let i = 0; i < 17; i++) {
				await ds.__onUnsubscribe(member, 'lobby:reload', 0);
			}
		}
		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toEqual([]);
	});

	it('re-writes live members cleanly after Redis restarts empty (flushall)', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const a1 = makeCtx('a1', platformA);
		const a2 = makeCtx('a2', platformA);
		const b1 = makeCtx('b1', platformB);
		const b2 = makeCtx('b2', platformB);

		await ds.__onSubscribe(a1, 'lobby:flush', ['flush']);
		await ds.__onSubscribe(a2, 'lobby:flush', ['flush']);
		await ds.__onSubscribe(b1, 'lobby:flush', ['flush']);
		await ds.__onSubscribe(b2, 'lobby:flush', ['flush']);

		// Redis restarts empty.
		redis.down = true;
		redis.flushall();
		await vi.advanceTimersByTimeAsync(16_000); // heartbeat notices outage
		redis.down = false;
		await _flushRoomRecoveryNowForTests(platformA);
		await _flushRoomRecoveryNowForTests(platformB);

		expect((await _clusterPresenceList(platformA, 'lobby:flush')).map(e => e.key).sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toMatchObject([{ topic: 'lobby:flush', count: 4 }]);
		expect(['a1', 'a2', 'b1', 'b2']).toContain(await _ownerGet(platformA, 'lobby:flush'));
	});

	it('recovers without double-counting after a partition longer than the lease TTL when Redis kept memory', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('a1', platformA), 'lobby:part', ['part']);
		await ds.__onSubscribe(makeCtx('a2', platformA), 'lobby:part', ['part']);
		await ds.__onSubscribe(makeCtx('b1', platformB), 'lobby:part', ['part']);
		await ds.__onSubscribe(makeCtx('b2', platformB), 'lobby:part', ['part']);

		// Outage lasts 60s (> 45s lease TTL) while Redis keeps all room hashes.
		redis.down = true;
		await vi.advanceTimersByTimeAsync(60_000);
		redis.down = false;
		await _flushRoomRecoveryNowForTests(platformA);
		await _flushRoomRecoveryNowForTests(platformB);

		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toMatchObject([{ topic: 'lobby:part', count: 4 }]);
		expect((await _clusterPresenceList(platformA, 'lobby:part')).map(e => e.key).sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
		expect(await _ownerGet(platformA, 'lobby:part')).toBe('a1');
	});
});

describe('multi-instance rooms - Redis read failure during outage', () => {
	it('keeps connected clients current view on degraded reload and pushes authoritative state to both connected and brand-new visitors when Redis recovers', async () => {
		_setRoomInstanceTimingForTests({ recoveryBaseMs: 25, recoveryMaxMs: 50 });
		const redis = createMockRedis();
		const room = makeRoom();
		const env = createTestEnv();
		env.register('multi', { room });
		env.platform.redis = redis;

		try {
			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });

			// Both Alice and Bob join the room and observe presence, owner, and rooms().
			const aliceData = alice.subscribe('multi/room/__data', ['r1']);
			await aliceData.waitFor(v => Array.isArray(v));
			const bobData = bob.subscribe('multi/room/__data', ['r1']);
			await bobData.waitFor(v => Array.isArray(v));

			const bobPresence = bob.subscribe('multi/room/__presence', ['r1']);
			const bobOwner = bob.subscribe('multi/room/__owner', ['r1']);
			const bobRooms = bob.subscribe('multi/room/__rooms', []);
			await bobPresence.waitFor(v => Array.isArray(v) && v.length === 2);
			await bobOwner.waitFor(v => v?.key === 'alice');
			await bobRooms.waitFor(v => Array.isArray(v) && v.length === 1 && v[0].count === 2);

			// Redis goes down.
			redis.down = true;

			// Reloading presence, owner, and rooms during the outage marks each
			// subscribe response degraded: true (the real client stream's preservation
			// of existing values on degraded reloads is verified end-to-end in
			// rooms-multi-instance-outage.adapter.test.js).
			const sendReload = (rpc, args, id) => new Promise((resolve) => {
				const off = bob.onMessage(({ topic, event, data }) => {
					if (topic === '__rpc' && event === id && data?.attach !== true) {
						off();
						resolve(data);
					}
				});
				const payload = new TextEncoder().encode(JSON.stringify({ rpc, id, args, stream: true })).buffer;
				bob.sendRaw(payload);
			});

			const reloadPresence = await sendReload('multi/room/__presence', ['r1'], 'reload-p');
			const reloadOwner = await sendReload('multi/room/__owner', ['r1'], 'reload-o');
			const reloadRooms = await sendReload('multi/room/__rooms', [], 'reload-r');
			expect(reloadPresence).toMatchObject({ ok: true, degraded: true });
			expect(reloadOwner).toMatchObject({ ok: true, degraded: true });
			expect(reloadRooms).toMatchObject({ ok: true, degraded: true });

			// 2) A brand-new visitor opens the page during the outage: subscriptions
			//    succeed without failing so the page still renders.
			const carol = env.connect({ id: 'carol' });
			const carolPresence = carol.subscribe('multi/room/__presence', ['r1']);
			const carolOwner = carol.subscribe('multi/room/__owner', ['r1']);
			const carolRooms = carol.subscribe('multi/room/__rooms', []);
			await carolPresence.waitFor(v => Array.isArray(v));
			await carolOwner.waitFor(v => v !== undefined);
			await carolRooms.waitFor(v => Array.isArray(v));
			expect(carolPresence.error).toBeNull();
			expect(carolOwner.error).toBeNull();
			expect(carolRooms.error).toBeNull();

			// 3) Redis comes back: recovery automatically pushes the authoritative
			//    presence list, host, and rooms() list to Carol without a page reload.
			redis.down = false;
			await carolPresence.waitFor(v => Array.isArray(v) && v.length === 2, 2000);
			await carolOwner.waitFor(v => v?.key === 'alice', 2000);
			await carolRooms.waitFor(v => Array.isArray(v) && v.length === 1 && v[0].count === 2, 2000);

			expect(carolPresence.value.map(e => e.key).sort()).toEqual(['alice', 'bob']);
			expect(carolOwner.value).toMatchObject({ key: 'alice' });
			expect(carolRooms.value).toMatchObject([{ topic: 'lobby:r1', count: 2 }]);
		} finally {
			env.cleanup();
		}
	});
});

describe('multi-instance rooms - live.forget compatibility', () => {
	it('keeps __live-presence: and __live-room-owner: schemas clean for durable erasure and does not resurrect erased users', async () => {
		const client = createMockRedis({ keyPrefix: 'app:' });
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(client);

		await ds.__onSubscribe(makeCtx('alice', platform), 'lobby:gdpr', ['gdpr']);
		await ds.__onSubscribe(makeCtx('bob', platform), 'lobby:gdpr', ['gdpr']);

		// Verify __live-presence: and __live-room-owner: scans find ONLY real room keys
		// and contain ONLY their canonical hash fields (no per-instance clutter).
		const [, presenceKeys] = await client.raw.scan('0', 'MATCH', 'app:__live-presence:*');
		expect(presenceKeys).toEqual(['app:__live-presence:lobby:gdpr']);
		const presenceHash = await client.raw.hgetall('app:__live-presence:lobby:gdpr');
		expect(Object.keys(presenceHash).sort()).toEqual(['c:alice', 'c:bob', 'd:alice', 'd:bob']);

		const [, ownerKeys] = await client.raw.scan('0', 'MATCH', 'app:__live-room-owner:*');
		expect(ownerKeys).toEqual(['app:__live-room-owner:lobby:gdpr']);
		const ownerHash = await client.raw.hgetall('app:__live-room-owner:lobby:gdpr');
		expect(Object.keys(ownerHash).sort()).toEqual(['j:alice', 'j:bob', 'n:alice', 'n:bob', 'o', 'q']);

		// Run live.forget('alice') and verify durable store receives roomStore and
		// Alice does not resurrect after a subsequent recovery resync.
		let receivedRoomStore = null;
		configureForget({
			store: {
				async purgeUser(tenantId, userId, cascade, opts) {
					receivedRoomStore = opts?.roomStore ?? null;
					return { rowsAffected: 0 };
				}
			}
		});
		setCronPlatform(platform);
		const res = await live.forget('alice', { tenantId: null });
		expect(res.ok).toBe(true);
		expect(receivedRoomStore?.redis).toBe(client.raw);
		expect(receivedRoomStore?.key('__live-presence:lobby:gdpr')).toBe('app:__live-presence:lobby:gdpr');

		// Alice is gone and Bob is host; forcing a resync must NOT bring Alice back.
		expect(await _ownerGet(platform, 'lobby:gdpr')).toBe('bob');
		expect((await _clusterPresenceList(platform, 'lobby:gdpr')).map(e => e.key)).toEqual(['bob']);
		await _flushRoomRecoveryNowForTests(platform);
		expect(await _ownerGet(platform, 'lobby:gdpr')).toBe('bob');
		expect((await _clusterPresenceList(platform, 'lobby:gdpr')).map(e => e.key)).toEqual(['bob']);
	});

	it('does not confirm erasure if ledger HDEL fails and never resurrects scrubbed PII on recovery', async () => {
		const client = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(client);

		await ds.__onSubscribe(makeCtx('alice', platform), 'lobby:scrub', ['scrub']);
		await ds.__onSubscribe(makeCtx('bob', platform), 'lobby:scrub', ['scrub']);

		// Fail ONLY ledger hdel while allowing canonical presence hdel to succeed.
		const origHdel = client.hdel.bind(client);
		let failLedgerHdel = true;
		client.hdel = async (k, ...fields) => {
			if (failLedgerHdel && String(k).startsWith('__live-inst:held:')) {
				throw new Error('ECONNRESET: ledger hdel failed');
			}
			return origHdel(k, ...fields);
		};

		setCronPlatform(platform);
		await expect(live.forget('alice', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });

		// Recovery resync while erasure is incomplete must NOT resurrect Alice or her PII.
		failLedgerHdel = false;
		await _flushRoomRecoveryNowForTests(platform);
		expect((await _clusterPresenceList(platform, 'lobby:scrub')).map(e => e.key)).toEqual(['bob']);

		// Retrying erasure now confirms cleanly.
		const okRes = await live.forget('alice', { tenantId: null });
		expect(okRes.ok).toBe(true);
		expect(await _ownerGet(platform, 'lobby:scrub')).toBe('bob');
	});
});

describe('multi-instance rooms - failure atomicity, ledger TTL refresh, and command scaling', () => {
	it('retries an interrupted reap without double-decrementing already-reaped fields or emitting spurious leaves', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:mid', ['mid']);
		// Simulate two separate processes holding Alice independently in Redis.
		_presenceRefForTest().delete('lobby:mid\0alice');
		await ds.__onSubscribe(makeCtx('alice', platformB), 'lobby:mid', ['mid']);
		await ds.__onSubscribe(makeCtx('bob', platformB), 'lobby:mid', ['mid']);

		// Expire A's lease to trigger reaping from B.
		const idA = _getRoomInstanceIdForTests(platformA);
		await redis.del('__live-inst:alive:{' + idA + '}');

		// Inject a failure right on the presence decrement during reap so owner
		// release commits first and presence release fails.
		const origHincrby = redis.hincrby.bind(redis);
		let failPresenceOnce = true;
		redis.hincrby = async (k, f, d) => {
			if (failPresenceOnce && String(k) === '__live-presence:lobby:mid' && d === -1) {
				failPresenceOnce = false;
				throw new Error('ECONNRESET: presence blip mid-reap');
			}
			return origHincrby(k, f, d);
		};

		platformB._published.length = 0;
		await _reconcileRoomInstanceNowForTests(platformB);
		// No spurious 'leave' was emitted for Alice when presence failed.
		expect(platformB._published.some(p => p.topic === 'lobby:mid:presence' && p.event === 'leave')).toBe(false);

		// Retry reconcile: owner must NOT be decremented a second time (Alice still
		// has 1 live session on B, so Alice must remain host and in presence with count 1).
		await _reconcileRoomInstanceNowForTests(platformB);
		expect(await _ownerGet(platformB, 'lobby:mid')).toBe('alice');
		expect((await _clusterPresenceList(platformB, 'lobby:mid')).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		const ownerHash = await redis.hgetall('__live-room-owner:lobby:mid');
		expect(ownerHash['n:alice']).toBe('1');
		const presenceHash = await redis.hgetall('__live-presence:lobby:mid');
		expect(presenceHash['c:alice']).toBe('1');
	});

	it('retains a failed owner release in the ledger when concurrent presence release succeeds and drains it on recovery', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(redis);

		const ctxA = makeCtx('alice', platform);
		const ctxB = makeCtx('bob', platform);
		await ds.__onSubscribe(ctxA, 'lobby:conc', ['conc']);
		await ds.__onSubscribe(ctxB, 'lobby:conc', ['conc']);

		// Fail ONLY owner leave decrement while letting presence release succeed.
		const origHincrby = redis.hincrby.bind(redis);
		let failOwnerLeave = true;
		redis.hincrby = async (k, f, d) => {
			if (failOwnerLeave && String(k) === '__live-room-owner:lobby:conc' && f === 'n:alice' && d === -1) {
				throw new Error('ECONNRESET: owner leave blip');
			}
			return origHincrby(k, f, d);
		};

		await ds.__onUnsubscribe(ctxA, 'lobby:conc', 1);
		await vi.advanceTimersByTimeAsync(5000);
		await Promise.resolve();

		// Alice's presence released, owner leave failed; ledger must STILL hold OWNER flag.
		const id = _getRoomInstanceIdForTests(platform);
		const held = await redis.hgetall('__live-inst:held:{' + id + '}');
		expect(held['m:lobby:conc\0alice']).toBe('2');

		// Once Redis recovers, resync drains the failed owner release and promotes Bob.
		failOwnerLeave = false;
		await _flushRoomRecoveryNowForTests(platform);
		expect(await _ownerGet(platform, 'lobby:conc')).toBe('bob');
		expect((await _clusterPresenceList(platform, 'lobby:conc')).map(e => e.key)).toEqual(['bob']);
	});

	it('preserves room args and meta across a transient rooms release failure and empty Redis restart', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(redis);

		const ctx1 = makeCtx('alice', platform);
		const ctx2 = makeCtx('bob', platform);
		await ds.__onSubscribe(ctx1, 'lobby:meta-keep', ['meta-keep']);
		await ds.__onSubscribe(ctx2, 'lobby:meta-keep', ['meta-keep']);

		// Redis fails when Alice leaves while Bob stays in the room.
		redis.down = true;
		await ds.__onUnsubscribe(ctx1, 'lobby:meta-keep', 1);

		// Redis restarts empty before recovery.
		redis.flushall();
		redis.down = false;
		await _flushRoomRecoveryNowForTests(platform);

		const list = await _clusterRoomsList(platform, 'test/multi-room');
		expect(list).toEqual([{
			topic: 'lobby:meta-keep',
			args: ['meta-keep'],
			count: 1,
			meta: { title: 'Room meta-keep' }
		}]);
	});

	it('refreshes ledger and participant index TTLs on heartbeat so long sessions reap cleanly after crash', async () => {
		vi.useFakeTimers();
		_setRoomInstanceTimingForTests({ leaseTtlMs: 30_000, heartbeatMs: 10_000, ledgerTtlSec: 60, ledgerRefreshMs: 20_000 });
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:long', ['long']);
		await ds.__onSubscribe(makeCtx('bob', platformB), 'lobby:long', ['long']);

		// Advance 80s (past initial 60s ledger TTL) with heartbeats keeping A alive.
		for (let i = 0; i < 4; i++) {
			await vi.advanceTimersByTimeAsync(20_000);
			await _heartbeatRoomInstanceNowForTests(platformA);
			await _heartbeatRoomInstanceNowForTests(platformB);
		}

		// Now crash A (cut A off from Redis so its 30s lease expires).
		platformA.redis = createMockRedis();
		platformA.redis.down = true;
		await vi.advanceTimersByTimeAsync(35_000);
		await _heartbeatRoomInstanceNowForTests(platformB);
		await _reconcileRoomInstanceNowForTests(platformB);

		// A's ledger was still alive when A crashed, so B reaped Alice and took host.
		expect(await _ownerGet(platformB, 'lobby:long')).toBe('bob');
		expect((await _clusterPresenceList(platformB, 'lobby:long')).map(e => e.key)).toEqual(['bob']);
	});

	it('deduplicates peer alive checks across many rooms during reconciliation', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		for (let i = 0; i < 10; i++) {
			await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:scale-' + i, ['scale-' + i]);
			await ds.__onSubscribe(makeCtx('bob', platformB), 'lobby:scale-' + i, ['scale-' + i]);
		}

		let aliveCalls = 0;
		const origMget = redis.mget.bind(redis);
		redis.mget = async (...keys) => {
			if (keys.some(k => String(k).startsWith('__live-inst:alive:'))) aliveCalls += keys.length;
			return origMget(...keys);
		};

		await _reconcileRoomInstanceNowForTests(platformB);
		// Across 10 shared rooms with 1 peer instance, alive key is checked ONCE via mget.
		expect(aliveCalls).toBe(1);
	});

	it('keeps recovery and heartbeat timers alive when the last member ledger HDEL fails', async () => {
		vi.useFakeTimers();
		_setRoomInstanceTimingForTests({ recoveryBaseMs: 50, recoveryMaxMs: 50, reconcileMs: 100 });
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(redis);

		const ctx = makeCtx('alice', platform);
		await ds.__onSubscribe(ctx, 'lobby:last-hdel', ['last-hdel']);
		const id = _getRoomInstanceIdForTests(platform);

		// Allow canonical release to succeed, fail ONLY ledger hdel.
		const origHdel = redis.hdel.bind(redis);
		let failLedger = true;
		redis.hdel = async (k, ...fields) => {
			if (failLedger && String(k).startsWith('__live-inst:held:')) {
				throw new Error('ECONNRESET: ledger hdel failed');
			}
			return origHdel(k, ...fields);
		};

		await ds.__onUnsubscribe(ctx, 'lobby:last-hdel', 0);
		await vi.advanceTimersByTimeAsync(5000);
		await Promise.resolve();

		// Even after reconcile deletes the now-inactive watched room, recoveryTimer
		// must stay scheduled so the orphaned ledger entry is cleaned once Redis recovers.
		await vi.advanceTimersByTimeAsync(300);
		expect(Object.keys(await redis.hgetall('__live-inst:held:{' + id + '}'))).not.toEqual([]);

		failLedger = false;
		await vi.advanceTimersByTimeAsync(200);
		expect(await redis.hgetall('__live-inst:held:{' + id + '}')).toEqual({});
	});

	it('tracks repeated failed leaves across rejoin without losing decrements', async () => {
		vi.useFakeTimers();
		_setRoomInstanceTimingForTests({ recoveryBaseMs: 10_000, recoveryMaxMs: 10_000 });
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(redis);

		// Join #1 -> failed leave #1.
		const ctx1 = makeCtx('alice', platform);
		await ds.__onSubscribe(ctx1, 'lobby:repeat', ['repeat']);
		redis.down = true;
		await ds.__onUnsubscribe(ctx1, 'lobby:repeat', 0);
		await vi.advanceTimersByTimeAsync(5100);

		// Redis returns briefly before recovery fires: Alice rejoins (#2).
		redis.down = false;
		const ctx2 = makeCtx('alice', platform);
		await ds.__onSubscribe(ctx2, 'lobby:repeat', ['repeat']);

		// Redis blips again and Alice leaves #2.
		redis.down = true;
		await ds.__onUnsubscribe(ctx2, 'lobby:repeat', 0);
		await vi.advanceTimersByTimeAsync(5100);

		// Recovery must drain BOTH failed decrements, leaving 0 presence and null owner.
		redis.down = false;
		await _flushRoomRecoveryNowForTests(platform);
		expect(await _clusterPresenceList(platform, 'lobby:repeat')).toEqual([]);
		expect(await _ownerGet(platform, 'lobby:repeat')).toBeNull();
	});

	it('still publishes created deltas for new rooms opened during a partition when previous ledger is reaped', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platform = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platform), 'lobby:old', ['old']);

		// Partition longer than lease TTL; while partitioned, a brand-new room opens.
		redis.down = true;
		await ds.__onSubscribe(makeCtx('bob', platform), 'lobby:brand-new', ['brand-new']);
		await vi.advanceTimersByTimeAsync(50_000);

		platform._published.length = 0;
		redis.down = false;
		await _flushRoomRecoveryNowForTests(platform);

		const createdNew = platform._published.find(
			p => p.event === 'created' && p.data?.topic === 'lobby:brand-new'
		);
		expect(createdNew).toBeDefined();
		expect(createdNew.data.count).toBe(1);
	});

	it('does not double-count a partial-flag failed release in the ledger or strip a peer instance on reap', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctxA, 'lobby:partial', ['partial']);
		// Separate process B also holds Alice in the same room (canonical count = 2).
		_presenceRefForTest().delete('lobby:partial\0alice');
		await ds.__onSubscribe(makeCtx('alice', platformB), 'lobby:partial', ['partial']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Fail ONLY A's owner leave while letting presence release succeed, then
		// trigger a crash reap of A from B.
		const origHincrby = redis.hincrby.bind(redis);
		let failOwner = true;
		redis.hincrby = async (k, f, d) => {
			if (failOwner && String(k) === '__live-room-owner:lobby:partial' && f === 'n:alice' && d === -1) {
				throw new Error('ECONNRESET: owner leave blip');
			}
			return origHincrby(k, f, d);
		};

		// Simulate a partial flag failure directly via _instTrackMemberRelease while
		// presence still sits in heldMembers: ledger must record count 1 (mask '3'), never 2.
		const { _instTrackMemberRelease, _INST_FLAG_OWNER } = await import('../src/server/room-instances.js');
		await _instTrackMemberRelease(platformA, 'lobby:partial', 'alice', _INST_FLAG_OWNER, { failed: true });
		await _flushRoomRecoveryNowForTests(platformA);
		expect((await redis.hgetall('__live-inst:held:{' + idA + '}'))['m:lobby:partial\0alice']).toBe('3');
		failOwner = false;
		await _flushRoomRecoveryNowForTests(platformA);

		// Alice on B must still hold owner count 1 and presence count 2 (A presence + B presence).
		const ownerHash = await redis.hgetall('__live-room-owner:lobby:partial');
		expect(ownerHash['n:alice']).toBe('1');
		expect(await _ownerGet(platformB, 'lobby:partial')).toBe('alice');

		// Crash A and reap from B: B's live Alice session must survive intact.
		await redis.del('__live-inst:alive:{' + idA + '}');
		await _reconcileRoomInstanceNowForTests(platformB);
		expect((await redis.hgetall('__live-room-owner:lobby:partial'))['n:alice']).toBe('1');
		expect((await redis.hgetall('__live-presence:lobby:partial'))['c:alice']).toBe('1');
		expect(await _ownerGet(platformB, 'lobby:partial')).toBe('alice');
	});

	it('does not race with an in-flight member leave during recovery resync', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctxA, 'lobby:race', ['race']);
		const refA = _presenceRefForTest().get('lobby:race\0alice');
		// Separate process B also holds Alice (canonical owner/presence = 2).
		_presenceRefForTest().delete('lobby:race\0alice');
		await ds.__onSubscribe(makeCtx('alice', platformB), 'lobby:race', ['race']);
		// Restore A's local ref for A's disconnect below.
		_presenceRefForTest().set('lobby:race\0alice', refA);
		const idA = _getRoomInstanceIdForTests(platformA);

		const origHgetall = redis.hgetall.bind(redis);
		let resyncReadLedger = false;
		redis.hgetall = async (k) => {
			if (String(k) === '__live-inst:held:{' + idA + '}') resyncReadLedger = true;
			return origHgetall(k);
		};

		// Pause A's owner decrement so recovery resync overlaps with ref.leaving.
		const origHincrby = redis.hincrby.bind(redis);
		let releaseOwnerGate;
		const ownerPaused = new Promise(r => { releaseOwnerGate = r; });
		let gateArmed = true;
		let ownerEntered;
		const ownerEnteredPromise = new Promise(r => { ownerEntered = r; });
		redis.hincrby = async (k, f, d) => {
			if (gateArmed && String(k) === '__live-room-owner:lobby:race' && f === 'n:alice' && d === -1) {
				gateArmed = false;
				ownerEntered();
				await ownerPaused;
			}
			return origHincrby(k, f, d);
		};

		// Trigger A's leave and let grace timer expire so ref.gone = true and ref.leaving is in flight.
		await ds.__onUnsubscribe(ctxA, 'lobby:race', 0);
		await vi.advanceTimersByTimeAsync(5000);
		await ownerEnteredPromise;

		// Mark A as needing resync AFTER ref.leaving is paused (so recoveryTimer
		// could not have fired earlier during advanceTimersByTimeAsync), then run
		// recovery resync while ownerPaused is held and prove _runResyncInstance ran.
		const { _scheduleRoomRecovery } = await import('../src/server/room-instances.js');
		resyncReadLedger = false;
		_scheduleRoomRecovery(platformA, { kind: 'presence', topic: 'lobby:race' });
		expect(resyncReadLedger).toBe(false);
		await _flushRoomRecoveryNowForTests(platformA);
		expect(resyncReadLedger).toBe(true);

		// Unblock A's in-flight leave and wait for it to finish.
		releaseOwnerGate();
		await refA.leaving;
		await _flushRoomRecoveryNowForTests(platformA);

		// Process B's live Alice session must NEVER have been double-decremented.
		expect((await redis.hgetall('__live-room-owner:lobby:race'))['n:alice']).toBe('1');
		expect((await redis.hgetall('__live-presence:lobby:race'))['c:alice']).toBe('1');
		expect(await _ownerGet(platformB, 'lobby:race')).toBe('alice');
	});

	it('fences post-partition presence, owner, and room-directory releases after a peer reaped the dead lease', async () => {
		vi.useFakeTimers();
		_setRoomInstanceTimingForTests({ leaseTtlMs: 45_000, heartbeatMs: 15_000, reconcileMs: 5_000 });
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		const ctxB = makeCtx('alice', platformB);
		await ds.__onSubscribe(ctxA, 'lobby:part', ['part']);
		const refA = _presenceRefForTest().get('lobby:part\0alice');
		_presenceRefForTest().delete('lobby:part\0alice');
		await ds.__onSubscribe(ctxB, 'lobby:part', ['part']);
		_presenceRefForTest().set('lobby:part\0alice', refA);

		expect((await redis.hgetall('__live-presence:lobby:part'))['c:alice']).toBe('2');
		expect((await redis.hgetall('__live-room-owner:lobby:part'))['n:alice']).toBe('2');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(2);

		// Simulate a 45s network partition isolating A from Redis while B stays healthy.
		const savedRedisA = platformA.redis;
		const deadRedis = createMockRedis();
		deadRedis.down = true;
		platformA.redis = deadRedis;

		for (let i = 0; i < 4; i++) {
			await vi.advanceTimersByTimeAsync(15_000);
			await _heartbeatRoomInstanceNowForTests(platformB);
		}
		await _reconcileRoomInstanceNowForTests(platformB);

		// B reaped A's expired lease; Alice's live tab on B remains at count 1 everywhere.
		expect((await redis.hgetall('__live-presence:lobby:part'))['c:alice']).toBe('1');
		expect((await redis.hgetall('__live-room-owner:lobby:part'))['n:alice']).toBe('1');
		expect(await _ownerGet(platformB, 'lobby:part')).toBe('alice');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(1);

		// Partition heals: reconnect A to Redis and close Alice's socket on A BEFORE A's next heartbeat.
		platformA.redis = savedRedisA;
		platformA._published.length = 0;
		await ds.__onUnsubscribe(ctxA, 'lobby:part', 0);
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.resolve();

		// Every release on A must be fenced: B's healthy live Alice tab stays untouched,
		// and A emits zero spurious leave/deleted/owner events.
		expect((await redis.hgetall('__live-presence:lobby:part'))['c:alice']).toBe('1');
		expect((await redis.hgetall('__live-room-owner:lobby:part'))['n:alice']).toBe('1');
		expect(await _ownerGet(platformB, 'lobby:part')).toBe('alice');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(1);
		expect(platformA._published.filter(e => e.event === 'leave' || e.event === 'deleted' || e.topic.endsWith(':owner'))).toEqual([]);
	});

	it('does not bring departed members back when their grace releases hit a lost lease', async () => {
		vi.useFakeTimers();
		_setRoomInstanceTimingForTests({ leaseTtlMs: 45_000, heartbeatMs: 15_000, reconcileMs: 5_000 });
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);
		const leaving = ['a1', 'a2', 'a3'].map(id => makeCtx(id, platformA));
		for (const ctx of leaving) await ds.__onSubscribe(ctx, 'lobby:gone', ['gone']);
		await ds.__onSubscribe(makeCtx('bob', platformB), 'lobby:gone', ['gone']);

		// Everybody on A drops at once. The lease is gone before their grace
		// window ends, so the owner and the presence release of each member are
		// both refused, side by side, against the same lost lease.
		for (const ctx of leaving) await ds.__onUnsubscribe(ctx, 'lobby:gone', 0);
		await vi.advanceTimersByTimeAsync(4_900);
		await redis.del('__live-inst:alive:{' + _getRoomInstanceIdForTests(platformA) + '}');
		await vi.advanceTimersByTimeAsync(60_000);

		expect((await _clusterPresenceList(platformB, 'lobby:gone')).map(e => e.key)).toEqual(['bob']);
		expect(await _ownerGet(platformB, 'lobby:gone')).toBe('bob');
		expect(Object.keys(await redis.hgetall('__live-room-owner:lobby:gone')).filter(f => f.startsWith('n:'))).toEqual(['n:bob']);
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(1);
	});

	it('fences releases on Node A while a peer is mid-reap (reap lock held while held ledger still populated)', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		const ctxB = makeCtx('alice', platformB);
		await ds.__onSubscribe(ctxA, 'lobby:midreap', ['midreap']);
		const refA = _presenceRefForTest().get('lobby:midreap\0alice');
		_presenceRefForTest().delete('lobby:midreap\0alice');
		await ds.__onSubscribe(ctxB, 'lobby:midreap', ['midreap']);
		_presenceRefForTest().set('lobby:midreap\0alice', refA);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Simulate Peer B having just claimed reap:{idA} after alive:{idA} expired,
		// BEFORE Peer B finishes decrementing held:{idA}.
		await redis.del('__live-inst:alive:{' + idA + '}');
		await redis.set('__live-inst:reap:{' + idA + '}', '1', 'PX', 300_000);

		await ds.__onUnsubscribe(ctxA, 'lobby:midreap', 0);
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.resolve();

		// Node A must NOT decrement while reap:{idA} is held; counts remain at 2 for Peer B's reap.
		expect((await redis.hgetall('__live-presence:lobby:midreap'))['c:alice']).toBe('2');
		expect((await redis.hgetall('__live-room-owner:lobby:midreap'))['n:alice']).toBe('2');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(2);
	});

	it('schedules self-reap recovery when a sole instance fences a release after its lease expired', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctxA, 'lobby:sole', ['sole']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Lease expired with no peer present to reap idA.
		await redis.del('__live-inst:alive:{' + idA + '}');
		await ds.__onUnsubscribe(ctxA, 'lobby:sole', 0);
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.resolve();

		// Immediate release was fenced, but recovery rotates idA and reaps old ledger once.
		await _flushRoomRecoveryNowForTests(platformA);
		expect(_getRoomInstanceIdForTests(platformA)).not.toBe(idA);
		expect(await redis.hgetall('__live-presence:lobby:sole')).toEqual({});
		expect(await redis.hgetall('__live-room-owner:lobby:sole')).toEqual({});
		expect(await _clusterRoomsList(platformA, 'test/multi-room')).toEqual([]);
	});

	it('does not resurrect an expired lease key during graceful shutdown', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:shut', ['shut']);
		const idA = _getRoomInstanceIdForTests(platformA);
		await redis.del('__live-inst:alive:{' + idA + '}');

		await _shutdownRoomInstances(platformA);
		expect(await redis.get('__live-inst:alive:{' + idA + '}')).toBeNull();
	});

	it('co-locates instance keys with {instId} hash tags and falls back cleanly on Redis Cluster mget CROSSSLOT', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);
		const platformC = makePlatform(redis);

		await ds.__onSubscribe(makeCtx('alice', platformA), 'lobby:cluster', ['cluster']);
		await ds.__onSubscribe(makeCtx('bob', platformB), 'lobby:cluster', ['cluster']);
		await ds.__onSubscribe(makeCtx('carol', platformC), 'lobby:cluster', ['cluster']);

		const idA = _getRoomInstanceIdForTests(platformA);
		const idB = _getRoomInstanceIdForTests(platformB);
		expect(await redis.get('__live-inst:alive:{' + idA + '}')).toBe('1');
		expect(Object.keys(await redis.hgetall('__live-inst:held:{' + idA + '}'))).not.toEqual([]);

		// Expire A and simulate Redis Cluster rejecting multi-key mget with CROSSSLOT.
		await redis.del('__live-inst:alive:{' + idA + '}');
		redis.mget = async (...keys) => {
			if (keys.length > 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
			return [await redis.get(keys[0])];
		};

		await _reconcileRoomInstanceNowForTests(platformC);
		expect((await _clusterPresenceList(platformC, 'lobby:cluster')).map(e => e.key).sort()).toEqual(['bob', 'carol']);
		expect(await redis.get('__live-inst:alive:{' + idB + '}')).toBe('1');
	});

	it('does not overwrite an in-flight fenced room release when a concurrent join writes the ledger', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctx1 = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctx1, 'lobby:inflight', ['inflight']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Pause Tab 1's canonical room-directory decrement AFTER _instFenceRoomRelease decremented held:{idA}.
		const origHincrby = redis.hincrby.bind(redis);
		let releaseGate;
		const paused = new Promise(r => { releaseGate = r; });
		let entered;
		const enteredPromise = new Promise(r => { entered = r; });
		let armed = true;
		redis.hincrby = async (k, f, d) => {
			if (armed && String(k) === '__live-rooms:test/multi-room' && f === 'c:lobby:inflight' && d === -1) {
				armed = false;
				entered();
				await paused;
			}
			return origHincrby(k, f, d);
		};

		const unsubPromise = ds.__onUnsubscribe(ctx1, 'lobby:inflight', 0);
		await enteredPromise;

		// Tab 2 joins while Tab 1's fenced canonical hincrby(-1) is still in flight.
		const ctx2 = makeCtx('bob', platformA);
		await ds.__onSubscribe(ctx2, 'lobby:inflight', ['inflight']);

		// Unblock Tab 1 and wait for completion.
		releaseGate();
		await unsubPromise;

		// Held ledger must record 1 (Tab 2 only), never 2, so reaping A leaves canonical count at 0.
		expect((await redis.hgetall('__live-inst:held:{' + idA + '}'))['r:test/multi-room\0lobby:inflight']).toBe('1');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(1);

		await redis.del('__live-inst:alive:{' + idA + '}');
		await _reconcileRoomInstanceNowForTests(platformB);
		expect(await _clusterRoomsList(platformB, 'test/multi-room')).toEqual([]);
	});

	it('rotates away from a reaped lease on post-partition acquire without leaking ghost counts', async () => {
		vi.useFakeTimers();
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);
		const platformB = makePlatform(redis);

		const ctxA = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctxA, 'lobby:postacq', ['postacq']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Peer B joins so room stays active, then A's lease expires and B reaps A (sets reap:{idA}).
		await ds.__onSubscribe(makeCtx('carol', platformB), 'lobby:postacq', ['postacq']);
		await redis.del('__live-inst:alive:{' + idA + '}');
		await _reconcileRoomInstanceNowForTests(platformB);
		expect(await redis.get('__live-inst:reap:{' + idA + '}')).toBe('1');

		// Partition heals: Bob joins on A before A's heartbeat or recovery runs.
		const ctxBob = makeCtx('bob', platformA);
		await ds.__onSubscribe(ctxBob, 'lobby:postacq', ['postacq']);
		const idA2 = _getRoomInstanceIdForTests(platformA);
		expect(idA2).not.toBe(idA);
		expect(await redis.hgetall('__live-inst:held:{' + idA + '}')).toEqual({});

		// Recovery resync re-registers Alice once and does NOT double-acquire Bob.
		await _flushRoomRecoveryNowForTests(platformA);
		expect((await redis.hgetall('__live-presence:lobby:postacq'))['c:bob']).toBe('1');
		expect((await redis.hgetall('__live-presence:lobby:postacq'))['c:alice']).toBe('1');
		expect((await redis.hgetall('__live-room-owner:lobby:postacq'))['n:bob']).toBe('1');
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(3);

		// Bob leaves cleanly: Bob's counts drop to 0 with zero ghosts.
		await ds.__onUnsubscribe(ctxBob, 'lobby:postacq', 1);
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.resolve();
		expect((await redis.hgetall('__live-presence:lobby:postacq'))['c:bob']).toBeUndefined();
		expect((await _clusterRoomsList(platformB, 'test/multi-room'))[0].count).toBe(2);
	});

	it('tracks multi-tab ledgerMissingCount accurately when held-ledger writes fail on subscribe', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);

		// First subscribe succeeds so alive key exists.
		const ctx0 = makeCtx('seed', platformA);
		await ds.__onSubscribe(ctx0, 'lobby:seed', ['seed']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Fail held:{idA} hset for lobby:miss across two tabs while canonical Redis succeeds.
		const origHset = redis.hset.bind(redis);
		redis.hset = async (k, f, v) => {
			if (String(k) === '__live-inst:held:{' + idA + '}' && String(f) === 'r:test/multi-room\0lobby:miss') {
				throw new Error('ECONNRESET: held blip');
			}
			return origHset(k, f, v);
		};

		const ctx1 = makeCtx('alice', platformA);
		const ctx2 = makeCtx('bob', platformA);
		await ds.__onSubscribe(ctx1, 'lobby:miss', ['miss']);
		await ds.__onSubscribe(ctx2, 'lobby:miss', ['miss']);
		expect((await _clusterRoomsList(platformA, 'test/multi-room')).find(r => r.topic === 'lobby:miss')?.count).toBe(2);

		// Both tabs leave while alive:{idA} is still alive and unreaped: neither leaks.
		await ds.__onUnsubscribe(ctx1, 'lobby:miss', 1);
		await ds.__onUnsubscribe(ctx2, 'lobby:miss', 0);
		expect((await _clusterRoomsList(platformA, 'test/multi-room')).find(r => r.topic === 'lobby:miss')).toBeUndefined();
	});

	it('releases in-flight room fence even when canonical room hash already expired (decremented === 0)', async () => {
		const redis = createMockRedis();
		const room = makeRoom();
		const ds = room.__dataStream;
		const platformA = makePlatform(redis);

		const ctx1 = makeCtx('alice', platformA);
		await ds.__onSubscribe(ctx1, 'lobby:ttl', ['ttl']);
		const idA = _getRoomInstanceIdForTests(platformA);

		// Simulate canonical __live-rooms hash expiring (1h TTL) while alive:{idA} stays fresh.
		await redis.del('__live-rooms:test/multi-room');
		await ds.__onUnsubscribe(ctx1, 'lobby:ttl', 0);

		// A subsequent join must write '1' into held:{idA} (not 0 due to a leaked in-flight fence)
		// and its leave must decrement cleanly without being falsely fenced.
		const ctx2 = makeCtx('bob', platformA);
		await ds.__onSubscribe(ctx2, 'lobby:ttl', ['ttl']);
		expect((await redis.hgetall('__live-inst:held:{' + idA + '}'))['r:test/multi-room\0lobby:ttl']).toBe('1');
		await ds.__onUnsubscribe(ctx2, 'lobby:ttl', 0);
		expect((await _clusterRoomsList(platformA, 'test/multi-room')).find(r => r.topic === 'lobby:ttl')).toBeUndefined();
	});

	it('re-establishes a fresh lease after going idle past the lease TTL so a peer never reaps or inflates wake-up joins', async () => {
		vi.useFakeTimers();
		try {
			const redis = createMockRedis();
			const room = makeRoom();
			const ds = room.__dataStream;
			const platformA = makePlatform(redis);
			const platformB = makePlatform(redis);

			// Worker A serves Alice, then Alice leaves so Worker A goes completely idle.
			const ctxAlice = makeCtx('alice', platformA);
			await ds.__onSubscribe(ctxAlice, 'lobby:idle', ['idle']);
			const idBeforeIdle = _getRoomInstanceIdForTests(platformA);
			await ds.__onUnsubscribe(ctxAlice, 'lobby:idle', 0);
			await vi.advanceTimersByTimeAsync(5_000);
			await Promise.resolve();

			// Worker A rotated its instance id and cleared aliveEnsured when idle stopped.
			const idAfterIdle = _getRoomInstanceIdForTests(platformA);
			expect(idAfterIdle).not.toBe(idBeforeIdle);

			// Simulate idle duration past the 45s lease TTL: old alive key expires in Redis.
			await redis.del('__live-inst:alive:{' + idBeforeIdle + '}');

			// Worker B holds Bob; then Carol joins on the previously idle Worker A.
			const ctxBob = makeCtx('bob', platformB);
			await ds.__onSubscribe(ctxBob, 'lobby:idle', ['idle']);
			const ctxCarol = makeCtx('carol', platformA);
			await ds.__onSubscribe(ctxCarol, 'lobby:idle', ['idle']);

			// Worker A wrote a fresh alive key for its rotated id; peer reconcile does not reap Carol.
			expect(await redis.get('__live-inst:alive:{' + idAfterIdle + '}')).toBe('1');
			await _reconcileRoomInstanceNowForTests(platformB);

			const roster = await redis.hgetall('__live-presence:lobby:idle');
			expect(roster['c:bob']).toBe('1');
			expect(roster['c:carol']).toBe('1');
			expect((await _clusterRoomsList(platformB, 'test/multi-room')).find(r => r.topic === 'lobby:idle')?.count).toBe(2);

			// Subsequent heartbeat keeps counts exact (no +1 resync inflation).
			await vi.advanceTimersByTimeAsync(15_000);
			expect((await _clusterRoomsList(platformB, 'test/multi-room')).find(r => r.topic === 'lobby:idle')?.count).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
