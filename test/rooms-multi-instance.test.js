import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live, setCronPlatform, configureForget, _presenceRefForTest, _resetLifecycle, _resetForget
} from '../src/server.js';
import { state } from '../src/server/state.js';
import { _runShutdown, onShutdown } from '../src/server/lifecycle.js';
import { _resetOwnerForTests, _ownerGet, _ownerOnJoin, _ownerOnLeave, _ownerTransfer } from '../src/server/room-owner.js';
import { _clusterPresenceAcquire, _clusterPresenceList, _clusterPresenceRelease } from '../src/server/presence.js';
import { _clusterRoomsList } from '../src/server/rooms-cluster.js';
import {
	_setRoomInstanceTimingForTests, _resetRoomInstancesForTests, _shutdownRoomInstances,
	_tickRoomsForTests, _getRoomInstanceIdForTests, _purgeMembership, _shareField
} from '../src/server/room-instances.js';
import { ROOM_LEASES, ROOM_MEMBERSHIP } from '../src/server/room-membership-script.js';
import { _resetReplayRouting, _registerReplayTopic } from '../src/server/replay-routing.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createTestEnv } from '../src/testing.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { createRoomRedis, otherServer, roomFields } from './helpers/room-redis.js';

const LEASES = '__live-inst:leases';
const LIST = 'rooms-enum:test/multi-room';

function makeRoom(extra = {}) {
	const room = live.room({
		topic: (ctx, id) => 'lobby:' + id,
		topicArgs: 1,
		init: async () => [],
		presence: (ctx) => ({ name: ctx.user.id }),
		owner: true,
		enumerable: true,
		meta: (id) => ({ title: 'Room ' + id }),
		...extra
	});
	room.__setEnumId('test/multi-room');
	return room;
}

function makePlatform(redis) {
	const published = [];
	return {
		redis,
		published,
		publish(topic, event, data) { published.push({ topic, event, data }); },
		frames(topic) { return published.filter((frame) => frame.topic === topic).map(({ event, data }) => [event, data]); }
	};
}

/** The process is gone: its timers cannot reach Redis any more. */
function crash(platform) {
	platform.redis = createRoomRedis();
	platform.redis.state.down = true;
}

function makeCtx(id, platform, ws = { id }) {
	const publish = (topic, event, data) => platform.publish(topic, event, data);
	return { user: { id }, ws, platform, publish, _publishWire: publish };
}

/** Join `users` to the room on `platform`. */
async function join(room, platform, id, ...users) {
	const members = [];
	for (const user of users) {
		const ctx = makeCtx(user, platform);
		await room.__dataStream.__onSubscribe(ctx, 'lobby:' + id, [id]);
		members.push(ctx);
	}
	return members;
}
const leave = (room, ctx, id, remaining = 0) => room.__dataStream.__onUnsubscribe(ctx, 'lobby:' + id, remaining);
const names = async (platform, id) => (await _clusterPresenceList(platform, 'lobby:' + id)).map((entry) => entry.key).sort();
const count = async (platform, id) => (await _clusterRoomsList(platform, 'test/multi-room')).find((room) => room.topic === 'lobby:' + id)?.count;
const host = (platform, id) => _ownerGet(platform, 'lobby:' + id);

/** Everything the servers keep must add up to what the room shows. */
async function expectConsistent(redis) {
	for (const [name, { value }] of redis.data) {
		if (name.endsWith(LEASES)) continue;
		const owner = name.includes('__live-room-owner:');
		const shares = {}, peers = {};
		let sum = 0, shown = 0;
		for (const [field, raw] of value) {
			if (field.startsWith('v:')) for (const [server, n] of Object.entries(JSON.parse(raw))) if (n > 0) { sum += n; peers[server] = (peers[server] ?? 0) + n; }
			if (field.startsWith(owner ? 'n:' : 'c:')) shown += Number(raw);
			if (field === '@') for (const [server, n] of Object.entries(JSON.parse(raw))) if (n > 0) shares[server] = n;
		}
		expect({ name, shown, shares }).toEqual({ name, shown: sum, shares: peers });
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	// The clock that no setSystemTime moves goes on with the timers.
	const start = Date.now();
	setRuntimeEnv({ clock: { monotonic: () => start + performance.now() } });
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
	resetRuntimeEnv();
	vi.useRealTimers();
});

describe('rooms on several servers - normal stop', () => {
	it('keeps a visitor of a stopping server for 5 s and then passes the host role on', async () => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push(change) });
		const a = makePlatform(redis), b = makePlatform(redis);
		const [alice] = await join(room, a, '1', 'alice');
		await join(room, b, '1', 'bob');
		b.published.length = 0;
		await _shutdownRoomInstances(a);
		await leave(room, alice, '1');

		await vi.advanceTimersByTimeAsync(4_900);
		expect([await host(b, '1'), await names(b, '1'), await count(b, '1')]).toEqual(['alice', ['alice', 'bob'], 2]);
		expect(b.published).toEqual([]);

		await vi.advanceTimersByTimeAsync(5_100);
		expect(b.frames('lobby:1:owner')).toEqual([['set', { key: 'bob', reason: 'succeeded' }]]);
		expect(b.frames('lobby:1:presence')).toEqual([['leave', { key: 'alice' }]]);
		expect(b.frames(LIST)).toEqual([['updated', { topic: 'lobby:1', args: ['1'], count: 1, meta: { title: 'Room 1' } }]]);
		expect(changes.filter(({ reason }) => reason === 'succeeded')).toEqual([{ topic: 'lobby:1', owner: 'bob', previous: 'alice', reason: 'succeeded' }]);
		await expectConsistent(redis);
	});

	it('keeps the host role for a visitor who comes back on another server in time', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		const [alice] = await join(room, a, '2', 'alice');
		await join(room, b, '2', 'bob');
		await _shutdownRoomInstances(a);
		await leave(room, alice, '2');
		await vi.advanceTimersByTimeAsync(2_000);
		b.published.length = 0;
		const [back] = await join(room, b, '2', 'alice');
		await vi.advanceTimersByTimeAsync(10_000);
		expect([await host(b, '2'), await names(b, '2'), await count(b, '2')]).toEqual(['alice', ['alice', 'bob'], 2]);
		expect(b.published.filter(({ event }) => event === 'leave')).toEqual([]);
		expect(b.frames('lobby:2:owner')).toEqual([]);

		await leave(room, back, '2', 1);
		await vi.advanceTimersByTimeAsync(5_100);
		expect([await host(b, '2'), await names(b, '2'), await count(b, '2')]).toEqual(['bob', ['bob'], 1]);
		await expectConsistent(redis);
	});

	it('shortens the lease before the app closes Redis, and never starts a new one', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		const [alice] = await join(room, a, '3', 'alice');
		const id = _getRoomInstanceIdForTests(a);
		const left = async () => Number(await redis.zscore(LEASES, id)) - Date.now();
		expect(await left()).toBeGreaterThan(30_000);
		let atShutdown;
		onShutdown(async () => { atShutdown = await left(); });
		await _runShutdown({ platform: a });
		expect(atShutdown).toBeGreaterThan(0);
		expect(atShutdown).toBeLessThanOrEqual(5_000);
		await leave(room, alice, '3');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await left()).toBeLessThan(0);
	});

	it('does not revive a lease that ended before the stop', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		await join(room, a, '4', 'alice');
		const id = _getRoomInstanceIdForTests(a);
		vi.setSystemTime(Date.now() + 50_000);
		const ended = await redis.zscore(LEASES, id);
		await _shutdownRoomInstances(a);
		expect(await redis.zscore(LEASES, id)).toBe(ended);
	});
});

describe('rooms on several servers - a server dies', () => {
	it('clears its members within a minute from a room that stays busy', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'busy', 'alice', 'dora');
		await join(room, b, 'busy', 'bob');
		crash(a);
		for (let i = 0; i < 4; i++) {
			const [carol] = await join(room, b, 'busy', 'carol' + i);
			await vi.advanceTimersByTimeAsync(9_000);
			await leave(room, carol, 'busy', 1);
			await vi.advanceTimersByTimeAsync(6_000);
		}
		expect([await host(b, 'busy'), await names(b, 'busy'), await count(b, 'busy')]).toEqual(['bob', ['bob'], 1]);
		expect(b.frames('lobby:busy:presence').filter(([event]) => event === 'leave').map(([, { key }]) => key))
			.toEqual(['carol0', 'carol1', 'carol2', 'alice', 'dora', 'carol3']);
		expect(b.frames('lobby:busy:owner')).toEqual([['set', { key: 'bob', reason: 'succeeded' }]]);
		await expectConsistent(redis);
	});

	it('cleans a room nobody uses when it is opened or read again', async () => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push(change) });
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'solo', 'alice');
		crash(a);
		await vi.advanceTimersByTimeAsync(46_000);
		expect(await _clusterRoomsList(b, 'test/multi-room')).toEqual([]);
		expect(await names(b, 'solo')).toEqual([]);
		const [bob] = await join(room, b, 'solo', 'bob');
		expect([await host(b, 'solo'), await names(b, 'solo'), await count(b, 'solo')]).toEqual(['bob', ['bob'], 1]);
		expect(changes.map(({ owner, reason }) => [owner, reason])).toEqual([['alice', 'claimed'], ['bob', 'succeeded']]);
		await leave(room, bob, 'solo');
		await expectConsistent(redis);
	});

	it('gives a returning user the new payload and the last place in the succession', async () => {
		const redis = createRoomRedis(), room = makeRoom({ presence: (ctx) => ({ on: ctx.platform.name }) });
		const a = Object.assign(makePlatform(redis), { name: 'a' }), b = Object.assign(makePlatform(redis), { name: 'b' });
		await join(room, a, 'late', 'alice');
		await join(room, b, 'late', 'bob');
		crash(a);
		_presenceRefForTest().delete('lobby:late\0alice');
		// Nothing ticks on this server between the end of the lease and the join.
		vi.setSystemTime(Date.now() + 46_000);
		await join(room, b, 'late', 'alice');
		expect(await host(b, 'late')).toBe('bob');
		expect((await _clusterPresenceList(b, 'lobby:late')).find(({ key }) => key === 'alice').data).toEqual({ on: 'b' });
		await expectConsistent(redis);
	});

	it('does not make a member of a dead server host', async () => {
		const redis = createRoomRedis();
		const [a, b, c] = [makePlatform(redis), makePlatform(redis), makePlatform(redis)];
		await _ownerOnJoin(a, 'lobby:h', 'alice');
		await _ownerOnJoin(b, 'lobby:h', 'bob');
		crash(b);
		vi.setSystemTime(Date.now() + 40_000);
		await _tickRoomsForTests(a);
		await _ownerOnJoin(c, 'lobby:h', 'carol');
		vi.setSystemTime(Date.now() + 10_000);
		expect(await _ownerOnLeave(a, 'lobby:h', 'alice')).toMatchObject({ previous: 'alice', owner: 'carol', reason: 'succeeded' });
		expect(await redis.hget('__live-room-owner:lobby:h', 'n:bob')).toBeNull();
	});

	it('keeps its own lease while it cleans up for longer than a lease lasts', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis), c = makePlatform(redis);
		for (const id of ['slow1', 'slow2']) {
			await join(room, a, id, 'alice');
			await join(room, b, id, 'bob');
			await join(room, c, id, 'carol');
		}
		const ids = [b, c].map(_getRoomInstanceIdForTests);
		crash(a);
		redis.state.before = (name) => name === 'hkeys' ? new Promise((resolve) => setTimeout(resolve, 100_000)) : undefined;
		await vi.advanceTimersByTimeAsync(400_000);
		expect([b, c].map(_getRoomInstanceIdForTests)).toEqual(ids);
		for (const id of ['slow1', 'slow2']) {
			expect([await names(b, id), await count(b, id), await host(b, id)]).toEqual([['bob', 'carol'], 2, 'bob']);
			expect([...b.frames('lobby:' + id + ':presence'), ...c.frames('lobby:' + id + ':presence')].filter(([event]) => event === 'leave').map(([, { key }]) => key)).toEqual(['alice']);
		}
		await expectConsistent(redis);
	});

	it('gives no lease up because a busy list has a version ahead of the clock', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		await join(room, a, 'busy', 'alice');
		const id = _getRoomInstanceIdForTests(a);
		await redis.hset('__live-rooms:test/multi-room', '#', Date.now() + 3_600_000);
		await join(room, a, 'busy', 'bob');
		await vi.advanceTimersByTimeAsync(120_000);
		expect([_getRoomInstanceIdForTests(a), await count(a, 'busy')]).toEqual([id, 2]);
	});

	it('stores nothing under a lease that ended while the write was on its way', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'way', 'bob');
		await join(room, a, 'way', 'alice');
		const old = _getRoomInstanceIdForTests(a);
		let hold = true;
		const seen = [];
		redis.state.onRoom = async ({ server, mode, key }, run) => {
			if (server === old && mode === 'set' && hold) await new Promise((resolve) => setTimeout(resolve, 60_000));
			const reply = run();
			if (key === 'dora' && server === old) seen.push(reply[1]);
			return reply;
		};
		const joining = join(room, a, 'way', 'dora');
		// The renewals of this server fail meanwhile.
		redis.state.before = (name, args) => { if (args[0] === ROOM_LEASES && args[4] === old && hold) throw new Error('connection lost'); };
		await vi.advanceTimersByTimeAsync(59_000);
		hold = false;
		await vi.advanceTimersByTimeAsync(2_000);
		await joining;
		expect(new Set(seen)).toEqual(new Set(['late']));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(_getRoomInstanceIdForTests(a)).not.toBe(old);
		expect([await names(b, 'way'), await count(b, 'way'), await host(b, 'way')]).toEqual([['alice', 'bob', 'dora'], 3, 'bob']);
		await expectConsistent(redis);
	});

	it('keeps its lease when a write arrives after the end it was sent with, but the lease was renewed', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:slow', 'alice', {});
		const id = _getRoomInstanceIdForTests(a);
		const seen = [];
		redis.state.onRoom = async ({ key }, run) => {
			if (key === 'bob' && !seen.length) await new Promise((resolve) => setTimeout(resolve, 50_000));
			const reply = run();
			if (key === 'bob') seen.push(reply[1]);
			return reply;
		};
		const joining = _clusterPresenceAcquire(a, 'lobby:slow', 'bob', {});
		await vi.advanceTimersByTimeAsync(51_000);
		await joining;
		expect([seen, _getRoomInstanceIdForTests(a)]).toEqual([['late', 'first'], id]);
	});

	it.each([['a write that comes too late', false], ['people who left in an outage', true]])('writes only under a lease it has, when the id changes over %s while a renewal is on its way', async (_name, outage) => {
		const redis = createRoomRedis(), a = makePlatform(redis), b = makePlatform(redis);
		await _clusterPresenceAcquire(b, 'lobby:u', 'bob', {});
		await _clusterPresenceAcquire(a, 'lobby:u', 'alice', {});
		const old = _getRoomInstanceIdForTests(a), wrong = [];
		let lost = false;
		redis.state.onRoom = (op, run) => {
			if (lost && op.server === old) throw new Error('connection lost');
			const reply = run();
			if (op.mode === 'set' && op.count > 0 && reply[1] !== 'late' && !(redis.data.get(LEASES).value.get(op.server) > Date.now())) wrong.push(op.key);
			return reply;
		};
		if (outage) {
			lost = true;
			const left = [];
			for (let i = 0; i < 5_100; i++) left.push(_clusterPresenceAcquire(a, 'lobby:many', 'v' + i, {}));
			await vi.advanceTimersByTimeAsync(10);
			for (let i = 0; i < 5_100; i++) left.push(_clusterPresenceRelease(a, 'lobby:many', 'v' + i));
			// The renewal is answered only after the people were dropped.
			redis.state.before = async (_command, args) => { if (args[0] === ROOM_LEASES && args[4] === old) while (_getRoomInstanceIdForTests(a) === old) await new Promise((resolve) => setTimeout(resolve, 10)); };
			await vi.advanceTimersByTimeAsync(20_000);
			await Promise.all(left);
		} else {
			// The process stood still for a minute: no timer ran.
			vi.setSystemTime(Date.now() + 60_000);
			redis.state.before = () => new Promise((resolve) => setTimeout(resolve, 5));
			const joining = _clusterPresenceAcquire(a, 'lobby:u', 'late', {});
			await vi.advanceTimersByTimeAsync(1);
			const tick = _tickRoomsForTests(a);
			await vi.advanceTimersByTimeAsync(1_000);
			await Promise.all([joining, tick]);
		}
		expect(_getRoomInstanceIdForTests(a)).not.toBe(old);
		expect(wrong).toEqual([]);
		redis.state.before = null;
		expect(await names(b, 'u')).toEqual(outage ? ['alice', 'bob'] : ['alice', 'late']);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(b.frames('lobby:u:presence').filter(([event]) => event === 'leave')).toEqual([]);
		expect(await names(b, 'u')).toEqual(outage ? ['alice', 'bob'] : ['alice', 'bob', 'late']);
	});

	it('removes a second dead server for a reader who came while the first one was being removed', async () => {
		const redis = createRoomRedis(), b = makePlatform(redis);
		await _clusterPresenceAcquire(b, 'lobby:two', 'bob', {});
		await otherServer(redis, 'presence', 'lobby:two', 'anna', 1, { id: 'one', leaseMs: 1_000 });
		await otherServer(redis, 'presence', 'lobby:two', 'cid', 1, { id: 'two', leaseMs: 4_000 });
		await vi.advanceTimersByTimeAsync(2_000);
		redis.state.before = (name) => name === 'hkeys' ? new Promise((resolve) => setTimeout(resolve, 6_000)) : undefined;
		const first = names(b, 'two');
		await vi.advanceTimersByTimeAsync(3_000);
		// Without the look of a tick in between.
		const second = names(b, 'two');
		await vi.advanceTimersByTimeAsync(20_000);
		expect([await first, await second].at(-1)).toEqual(['bob']);
	});

	it('takes a lease on the new Redis when the client is replaced while the first lease is on its way', async () => {
		const first = createRoomRedis(), second = createRoomRedis(), a = makePlatform(first), wrong = [];
		first.state.before = () => new Promise((resolve) => setTimeout(resolve, 1_000));
		second.state.before = (_name, args) => args[0] === ROOM_LEASES ? new Promise((resolve) => setTimeout(resolve, 3_000)) : undefined;
		second.state.onRoom = (op, run) => { if (!(second.data.get(LEASES)?.value.get(op.server) > Date.now())) wrong.push(op.key); return run(); };
		const joining = [_clusterPresenceAcquire(a, 'lobby:new', 'alice', {})];
		await vi.advanceTimersByTimeAsync(100);
		a.redis = second;
		joining.push(_clusterPresenceAcquire(a, 'lobby:new', 'bob', {}));
		await vi.advanceTimersByTimeAsync(20_000);
		await Promise.all(joining);
		expect(wrong).toEqual([]);
		second.state.before = null;
		expect(await names(makePlatform(second), 'new')).toEqual(['alice', 'bob']);
	});

	it.each([2, 40])('hands the role on once when %i readers find the host gone', async (readers) => {
		const redis = createRoomRedis(), changes = [];
		const hook = (change) => changes.push([change.owner, change.previous, change.reason]);
		const a = makePlatform(redis), b = makePlatform(redis);
		await _ownerOnJoin(a, 'lobby:f', 'alice');
		crash(a);
		await vi.advanceTimersByTimeAsync(50_000);
		redis.state.before = () => new Promise((resolve) => setTimeout(resolve, 5));
		const reads = [];
		for (let i = 0; i < readers; i++) { reads.push(_ownerGet(b, 'lobby:f', hook)); await vi.advanceTimersByTimeAsync(i % 3); }
		await vi.advanceTimersByTimeAsync(3_000);
		expect(new Set(await Promise.all(reads))).toEqual(new Set([null]));
		expect(changes).toEqual([[null, 'alice', 'vacated']]);
		expect(b.frames('lobby:f:owner')).toHaveLength(1);
	});

	it('does not look at the rooms again while a look takes longer than a tick', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:tick', 'alice', {});
		redis.state.before = (name) => name === 'hmget' ? new Promise((resolve) => setTimeout(resolve, 100_000)) : undefined;
		// Another server dies, so every tick would want to look.
		for (let i = 0; i < 20; i++) {
			await redis.eval(ROOM_LEASES, 1, LEASES, 'open', 'short' + i, 1);
			await vi.advanceTimersByTimeAsync(5_000);
		}
		expect(redis.state.calls.filter((name) => name === 'hmget').length).toBeLessThanOrEqual(2);
	});

	it('makes nobody host while the members of the old one are being removed', async () => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push([change.owner, change.previous, change.reason]) });
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'crowd', ...Array.from({ length: 450 }, (_, i) => 'u' + i));
		await join(room, b, 'crowd', 'bob');
		changes.length = 0;
		crash(a);
		let joined;
		redis.state.onRoom = async ({ kind, mode }, run) => {
			const reply = run();
			if (kind === 'owner' && mode === 'reap' && !joined) {
				joined = join(room, b, 'crowd', 'late');
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			return reply;
		};
		await vi.advanceTimersByTimeAsync(60_000);
		expect(joined).toBeDefined();
		expect(changes).toEqual([['bob', 'u0', 'succeeded']]);
		await expectConsistent(redis);
	});

	it('starts over in a room an older version left behind', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		await redis.hset('__live-presence:lobby:old', 'c:ghost', 1, 'd:ghost', '{}', 'c:alice', 2, 'd:alice', '{"name":"before"}');
		await redis.hset('__live-room-owner:lobby:old', 'o', 'ghost', 'q', 2, 'n:ghost', 1, 'j:ghost', 1, 'n:alice', 2, 'j:alice', 2);
		await redis.hset('__live-rooms:test/multi-room', 'c:lobby:old', 3, 'm:lobby:old', '{"args":["old"]}', 'c:lobby:gone', 1, 'm:lobby:gone', '{"args":["gone"]}');
		expect([await names(a, 'old'), await host(a, 'old'), await _clusterRoomsList(a, 'test/multi-room')]).toEqual([[], null, []]);
		await join(room, a, 'old', 'alice');
		expect(await _clusterPresenceList(a, 'lobby:old')).toEqual([{ key: 'alice', data: { name: 'alice' } }]);
		expect([await host(a, 'old'), await _clusterRoomsList(a, 'test/multi-room')])
			.toEqual(['alice', [{ topic: 'lobby:old', args: ['old'], count: 1, meta: { title: 'Room old' } }]]);
		await expectConsistent(redis);
		// An older server that is still there takes its own people off again.
		await redis.hincrby('__live-rooms:test/multi-room', 'c:lobby:old', 2);
		await join(room, a, 'old', 'bob');
		expect(await count(a, 'old')).toBe(2);
		await expectConsistent(redis);
	});

	it('takes only the share of the dead server from a user who is on two', async () => {
		const redis = createRoomRedis();
		const a = makePlatform(redis), b = makePlatform(redis);
		for (const platform of [a, b]) {
			await _clusterPresenceAcquire(platform, 'lobby:two', 'alice', { n: 1 });
			await _ownerOnJoin(platform, 'lobby:two', 'alice');
		}
		crash(a);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await roomFields(redis, '__live-presence:lobby:two')).toEqual({ 'c:alice': '1', 'd:alice': '{"n":1}' });
		expect(await roomFields(redis, '__live-room-owner:lobby:two')).toMatchObject({ 'n:alice': '1', o: 'alice' });
		expect(b.published).toEqual([]);
		expect(await _clusterPresenceRelease(b, 'lobby:two', 'alice')).toEqual({ isLast: true });
		await expectConsistent(redis);
	});

	it('removes a large room in one succession when the answers to the removal are lost', async () => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push(change) });
		const a = makePlatform(redis), b = makePlatform(redis);
		const crowd = Array.from({ length: 450 }, (_, i) => 'm' + i);
		await join(room, a, 'large', ...crowd);
		await join(room, b, 'large', 'bob');
		b.published.length = 0;
		changes.length = 0;
		crash(a);
		let lost = 0;
		redis.state.onRoom = (op, run) => {
			const reply = run();
			// The last part names the new host. Its answer never arrives.
			if (op.mode === 'reap' && op.kind === 'owner' && reply.length && lost++ === 0) throw new Error('reply lost');
			return reply;
		};
		await vi.advanceTimersByTimeAsync(60_000);
		expect(lost).toBeGreaterThan(1);
		expect(changes).toEqual([{ topic: 'lobby:large', owner: 'bob', previous: 'm0', reason: 'succeeded' }]);
		// The second frame is the list this server loaded again for its viewers.
		expect(b.frames('lobby:large:owner')).toEqual([['set', { key: 'bob', reason: 'succeeded' }], ['set', { key: 'bob', reason: null }]]);
		expect(b.frames('lobby:large:presence').map(([, { key }]) => key).sort()).toEqual(crowd.sort());
		await expectConsistent(redis);
	});
});

describe('rooms on several servers - Redis is away for a while', () => {
	it('counts each socket once, however often it loads the stream again', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		const members = [...await join(room, a, 'reload', 'a1', 'a2'), ...await join(room, b, 'reload', 'b1', 'b2')];
		const reload = async () => { for (const ctx of members) await room.__dataStream.__onSubscribe(ctx, 'lobby:reload', ['reload']); };
		for (let i = 0; i < 4; i++) {
			redis.state.down = true;
			await reload();
			redis.state.down = false;
			await vi.advanceTimersByTimeAsync(6_000);
			await reload();
		}
		expect(await count(a, 'reload')).toBe(4);
		for (const ctx of members) for (let i = 0; i < 9; i++) await leave(room, ctx, 'reload');
		expect(await _clusterRoomsList(a, 'test/multi-room')).toEqual([]);
		await vi.advanceTimersByTimeAsync(5_100);
		await expectConsistent(redis);
	});

	it('writes every member again after Redis came back empty', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'flush', 'a1', 'a2');
		await join(room, b, 'flush', 'b1', 'b2');
		redis.state.down = true;
		redis.flushall();
		await vi.advanceTimersByTimeAsync(16_000);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(10_000);
		expect([await names(a, 'flush'), await count(a, 'flush')]).toEqual([['a1', 'a2', 'b1', 'b2'], 4]);
		expect(['a1', 'a2', 'b1', 'b2']).toContain(await host(a, 'flush'));
		expect((await redis.hgetall('__live-rooms:test/multi-room'))['m:lobby:flush']).toBe('{"args":["flush"],"meta":{"title":"Room flush"}}');
		await expectConsistent(redis);
	});

	it.each([[60_000, false], [60_000, true]])('settles after an outage of %s ms, with a third server cleaning up meanwhile: %s', async (ms, cleaned) => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'part', 'a1', 'a2');
		await join(room, b, 'part', 'b1', 'b2');
		const old = _getRoomInstanceIdForTests(a);
		if (cleaned) {
			// Only a loses Redis, so b sees the lease end.
			crash(a);
			await vi.advanceTimersByTimeAsync(ms);
			expect(await names(b, 'part')).toEqual(['b1', 'b2']);
			a.redis = redis;
		} else {
			redis.state.down = true;
			await vi.advanceTimersByTimeAsync(ms);
			redis.state.down = false;
		}
		await vi.advanceTimersByTimeAsync(10_000);
		expect(_getRoomInstanceIdForTests(a)).not.toBe(old);
		expect([await names(a, 'part'), await count(a, 'part'), await host(a, 'part')])
			.toEqual([['a1', 'a2', 'b1', 'b2'], 4, cleaned ? 'b1' : 'a1']);
		await expectConsistent(redis);
	});

	it.each([false, true])('keeps out who left while the lease was lost, with a third server cleaning up meanwhile: %s', async (cleaned) => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		const [alice, , carol] = await join(room, a, 'gone', 'alice', 'anna', 'carol');
		await join(room, b, 'gone', 'bob');
		if (cleaned) crash(a);
		else redis.state.down = true;
		await leave(room, alice, 'gone', 1);
		await vi.advanceTimersByTimeAsync(58_000);
		// This one is inside the grace when Redis is back.
		await leave(room, carol, 'gone', 1);
		a.redis = redis;
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(70_000);
		expect([await names(b, 'gone'), await count(b, 'gone'), await host(b, 'gone')]).toEqual([['anna', 'bob'], 2, cleaned ? 'bob' : 'anna']);
		await expectConsistent(redis);
	});

	it('closes a room whose last member left while Redis was away', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'open', 'bob');
		const [alice] = await join(room, a, 'last', 'alice');
		redis.state.down = true;
		await leave(room, alice, 'last', 0);
		await vi.advanceTimersByTimeAsync(30_000);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await _clusterRoomsList(b, 'test/multi-room')).map(({ topic }) => topic)).toEqual(['lobby:open']);
		expect([await names(b, 'last'), await host(b, 'last')]).toEqual([[], null]);
		expect(a.frames(LIST).at(-1)).toEqual(['deleted', { topic: 'lobby:last' }]);
		await expectConsistent(redis);
	});

	it('is alive again for the others when somebody joins after a long idle time', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'idle', 'bob');
		const [alice] = await join(room, a, 'idle', 'alice');
		await leave(room, alice, 'idle', 1);
		await vi.advanceTimersByTimeAsync(67_000);
		expect(_getRoomInstanceIdForTests(a)).not.toBe(null);
		await join(room, a, 'idle', 'carol');
		for (let i = 0; i < 12; i++) {
			await vi.advanceTimersByTimeAsync(10_000);
			expect([await names(b, 'idle'), await count(b, 'idle'), await host(b, 'idle')]).toEqual([['bob', 'carol'], 2, 'bob']);
		}
		await expectConsistent(redis);
	});

	it('uses no pipeline on a Redis Cluster', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const cluster = Object.assign(Object.create(redis), { isCluster: true, pipeline() { throw new Error('All the keys in a pipeline command should belong to the same slots'); } });
		const a = makePlatform(cluster), b = makePlatform(cluster);
		await join(room, a, 'slots', 'alice', 'anna');
		await join(room, b, 'slots', 'bob');
		crash(a);
		await vi.advanceTimersByTimeAsync(60_000);
		expect([await names(b, 'slots'), await count(b, 'slots'), await host(b, 'slots')]).toEqual([['bob'], 1, 'bob']);
		await expectConsistent(redis);
	});

	it('writes joins and leaves that Redis missed, and reports the outage once', async () => {
		const redis = createRoomRedis(), room = makeRoom(), records = [];
		const restore = setOperationalEventSink((record) => records.push(record));
		try {
			const a = makePlatform(redis), b = makePlatform(redis);
			const [alice] = await join(room, a, 'miss', 'alice', 'dora');
			await join(room, b, 'miss', 'bob');
			redis.state.down = true;
			await leave(room, alice, 'miss', 1);
			await join(room, a, 'miss', 'carol');
			await vi.advanceTimersByTimeAsync(20_000);
			expect(a.frames('lobby:miss:presence').at(-1)).toEqual(['leave', { key: 'alice' }]);
			redis.state.down = false;
			await vi.advanceTimersByTimeAsync(6_000);
			expect([await names(b, 'miss'), await count(b, 'miss'), await host(b, 'miss')]).toEqual([['bob', 'carol', 'dora'], 3, 'dora']);
			expect(a.frames('lobby:miss:owner')).toEqual([['set', { key: 'alice', reason: 'claimed' }], ['set', { key: 'dora', reason: 'succeeded' }]]);
			const outages = records.filter(({ event }) => event === 'room.store.failed');
			expect(outages.map(({ attributes }) => attributes.code)).toEqual(['ECONNREFUSED']);
			expect(JSON.stringify(outages)).not.toMatch(/alice|carol|miss/);
			await expectConsistent(redis);
		} finally { restore(); }
	});

	it('writes a user who joins and leaves while the first write is on its way once per state', async () => {
		const redis = createRoomRedis();
		const a = makePlatform(redis);
		const writes = [];
		let release;
		redis.state.onRoom = async (op, run) => {
			writes.push(op.count);
			if (writes.length === 1) await new Promise((resolve) => { release = resolve; });
			return run();
		};
		const first = _clusterPresenceAcquire(a, 'lobby:fast', 'alice', {});
		await vi.advanceTimersByTimeAsync(0);
		const rest = [];
		for (let i = 0; i < 20; i++) rest.push(_clusterPresenceRelease(a, 'lobby:fast', 'alice'), _clusterPresenceAcquire(a, 'lobby:fast', 'alice', {}));
		release();
		await Promise.all([first, ...rest]);
		expect(writes).toEqual([1, 1]);
		expect(await roomFields(redis, '__live-presence:lobby:fast')).toEqual({ 'c:alice': '1', 'd:alice': '{}' });
		await expectConsistent(redis);
	});

	it.each(['before', 'after'])('announces one host change when the write fails %s Redis ran it', async (when) => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push([change.owner, change.previous, change.reason]) });
		const a = makePlatform(redis);
		let fail = true;
		redis.state.onRoom = (op, run) => {
			if (!fail || op.kind !== 'owner') return run();
			if (when === 'after') run();
			throw new Error('connection lost');
		};
		const [alice] = await join(room, a, 'once', 'alice');
		expect(a.frames('lobby:once:owner')).toEqual([]);
		fail = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(changes).toEqual([['alice', null, 'claimed']]);
		await join(room, a, 'once', 'bob');
		fail = true;
		await leave(room, alice, 'once', 1);
		await vi.advanceTimersByTimeAsync(5_100);
		fail = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(changes).toEqual([['alice', null, 'claimed'], ['bob', 'alice', 'succeeded']]);
		expect(a.frames('lobby:once:owner').map(([, { key }]) => key)).toEqual(['alice', 'bob']);
		await expectConsistent(redis);
	});

	it('announces the new host when the old one is back before the lost answer is known', async () => {
		const redis = createRoomRedis(), changes = [];
		const room = makeRoom({ onOwnerChange: (change) => changes.push([change.owner, change.previous, change.reason]) });
		const a = makePlatform(redis);
		const [alice] = await join(room, a, 'back', 'alice', 'bob');
		let lost = false;
		redis.state.onRoom = (op, run) => {
			const reply = run();
			if (lost) throw new Error('connection lost');
			return reply;
		};
		lost = true;
		await leave(room, alice, 'back', 1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await redis.hgetall('__live-room-owner:lobby:back')).o).toBe('bob');
		await join(room, a, 'back', 'alice');
		lost = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(changes).toEqual([['alice', null, 'claimed'], ['bob', 'alice', 'succeeded']]);
		expect(a.frames('lobby:back:owner').at(-1)).toEqual(['set', { key: 'bob', reason: 'succeeded' }]);
		expect(await names(a, 'back')).toEqual(['alice', 'bob']);
		await expectConsistent(redis);
	});

	it.each(['before', 'after'])('announces a transfer whose connection was lost %s Redis made it only if Redis made it', async (when) => {
		const redis = createRoomRedis(), changes = [];
		const a = makePlatform(redis);
		const hook = (change) => changes.push([change.topic, change.owner, change.previous, change.reason]);
		await _ownerOnJoin(a, 'lobby:hand', 'alice', hook);
		await _ownerOnJoin(a, 'lobby:hand', 'bob', hook);
		changes.length = a.published.length = 0;
		redis.state.onRoom = (op, run) => {
			if (when === 'after') run();
			throw new Error('connection lost');
		};
		expect(await _ownerTransfer(a, 'lobby:hand', 'alice', 'bob', hook)).toBe(null);
		redis.state.onRoom = null;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await _ownerGet(a, 'lobby:hand')).toBe(when === 'after' ? 'bob' : 'alice');
		expect(changes).toEqual(when === 'after' ? [['lobby:hand', 'bob', 'alice', 'transferred']] : []);
		expect(a.frames('lobby:hand:owner')).toEqual(when === 'after' ? [['set', { key: 'bob', reason: 'transferred' }]] : []);
	});

	it('forgets who came and left during a long outage', async () => {
		const redis = createRoomRedis(), room = makeRoom({ owner: false, presence: undefined });
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'stay', 'alice');
		const [carol] = await join(room, a, 'left', 'carol');
		await _clusterPresenceAcquire(a, 'lobby:alone', 'dora', {});
		redis.state.down = true;
		await leave(room, carol, 'left');
		_clusterPresenceRelease(a, 'lobby:alone', 'dora');
		for (let i = 0; i < 5_100; i++) {
			const ctx = makeCtx('v' + i, a);
			const joining = room.__dataStream.__onSubscribe(ctx, 'lobby:v' + i, ['v' + i]);
			const leaving = leave(room, ctx, 'v' + i);
			if (i % 100 === 0) await vi.advanceTimersByTimeAsync(0);
			joining.catch(() => {}), leaving.catch(() => {});
		}
		await vi.advanceTimersByTimeAsync(20_000);
		redis.state.down = false;
		let writes = 0;
		redis.state.onRoom = (op, run) => { writes++; return run(); };
		await vi.advanceTimersByTimeAsync(60_000);
		expect(writes).toBeLessThan(20);
		expect((await _clusterRoomsList(b, 'test/multi-room')).map(({ topic }) => topic)).toEqual(['lobby:stay']);
		expect(await names(b, 'alone')).toEqual([]);
		await expectConsistent(redis);
	});

	it('does not send thousands of writes to a Redis that does not answer', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:all', 'alice', {});
		redis.state.down = true;
		redis.state.calls.length = 0;
		const joining = Array.from({ length: 3_000 }, (_, i) => _clusterPresenceAcquire(a, 'lobby:all', 'v' + i, {}));
		await vi.advanceTimersByTimeAsync(0);
		await Promise.all(joining);
		expect(redis.state.calls.length).toBeLessThan(600);
	});

	it('names the right host in the replay buffer after an outage, also when nobody is left on this server', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis), buffered = [];
		a.replay = { publish: async (platform, topic, event, data) => { buffered.push(data.key); return 1; } };
		_registerReplayTopic('lobby:gone:owner');
		await _ownerOnJoin(a, 'lobby:gone', 'alice');
		await _ownerOnJoin(makePlatform(redis), 'lobby:gone', 'bob');
		await vi.advanceTimersByTimeAsync(4_000);
		buffered.length = 0;
		await _ownerOnLeave(a, 'lobby:gone', 'alice', null, () => {});
		a.publish = () => {};
		await _ownerTransfer(a, 'lobby:gone', 'bob', 'bob');
		const { _ownerAnnounced } = await import('../src/server/room-instances.js');
		_ownerAnnounced(a, 'lobby:gone', 'alice');
		redis.state.down = true;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(buffered).toEqual([]);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(buffered).toEqual(['bob']);
	});

	it('looks at the host again when another change was announced during the last look', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis), buffered = [];
		a.replay = { publish: async (platform, topic, event, data) => { buffered.push(data.key); return 1; } };
		_registerReplayTopic('lobby:twice:owner');
		await _ownerOnJoin(a, 'lobby:twice', 'bob');
		await vi.advanceTimersByTimeAsync(4_000);
		await _ownerOnJoin(a, 'lobby:twice', 'alice');
		const { _ownerAnnounced } = await import('../src/server/room-instances.js');
		const { hmget } = redis;
		redis.hmget = async (...args) => { redis.hmget = hmget; const reply = await hmget(...args); await new Promise((resolve) => setTimeout(resolve, 2_000)); return reply; };
		_ownerAnnounced(a, 'lobby:twice', 'bob');
		await vi.advanceTimersByTimeAsync(1_500);
		// Another server made carol the host, and what this one publishes comes last.
		await redis.hset('__live-room-owner:lobby:twice', 'o', 'carol', 'n:carol', 1, 'j:carol', 9);
		buffered.push('alice');
		_ownerAnnounced(a, 'lobby:twice', 'alice');
		await vi.advanceTimersByTimeAsync(20_000);
		expect(buffered.at(-1)).toBe('carol');
	});

	it('names the host in the replay buffer when the server that changed it died first', async () => {
		const redis = createRoomRedis(), buffered = [];
		const a = makePlatform(redis), b = makePlatform(redis);
		for (const platform of [a, b]) platform.replay = { publish: async (_platform, topic, event, data) => { buffered.push(data); return 1; } };
		_registerReplayTopic('lobby:d:owner');
		await _ownerOnJoin(b, 'lobby:d', 'bob', null, () => {});
		await _ownerOnJoin(a, 'lobby:d', 'anna');
		await _ownerOnJoin(b, 'lobby:d', 'carl');
		await vi.advanceTimersByTimeAsync(5_000);
		buffered.length = 0;
		redis.state.onRoom = (op, run) => {
			const reply = run();
			if (op.mode === 'transfer') { crash(a); a.replay = null; throw new Error('gone'); }
			return reply;
		};
		await _ownerTransfer(a, 'lobby:d', 'bob', 'carl');
		await vi.advanceTimersByTimeAsync(120_000);
		expect(await host(b, 'd')).toBe('carl');
		expect(buffered).toEqual([{ key: 'carl', reason: null }]);
		// Nothing to repeat when the change was made by a server that lives.
		redis.state.onRoom = null;
		const c = makePlatform(redis);
		await _ownerOnJoin(c, 'lobby:d', 'cid');
		await _ownerTransfer(b, 'lobby:d', 'carl', 'bob');
		await vi.advanceTimersByTimeAsync(5_000);
		buffered.length = 0;
		crash(c);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(buffered).toEqual([]);
		// Nor when it was made long before its server died.
		const d = makePlatform(redis);
		d.replay = b.replay;
		await _ownerOnJoin(d, 'lobby:d', 'dan');
		await _ownerTransfer(d, 'lobby:d', 'bob', 'carl');
		await vi.advanceTimersByTimeAsync(200_000);
		buffered.length = 0;
		crash(d);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(buffered).toEqual([]);
	});

	it('names the right host last when the replay buffer took two changes in the wrong order', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		const buffered = [];
		a.replay = { publish: async (platform, topic, event, data) => { buffered.push(data); return 1; } };
		_registerReplayTopic('lobby:order:owner');
		await _ownerOnJoin(a, 'lobby:order', 'alice');
		await _ownerOnJoin(a, 'lobby:order', 'bob');
		await vi.advanceTimersByTimeAsync(2_000);
		expect(buffered).toEqual([{ key: 'alice', reason: 'claimed' }]);
		await _ownerOnLeave(a, 'lobby:order', 'alice');
		// Another server hands the role on and publishes that first.
		await _ownerTransfer(makePlatform(redis), 'lobby:order', 'bob', 'bob');
		await redis.hset('__live-room-owner:lobby:order', 'o', 'carol', 'n:carol', 1, 'j:carol', 9);
		await vi.advanceTimersByTimeAsync(4_000);
		expect(buffered.slice(1)).toEqual([{ key: 'bob', reason: 'succeeded' }, { key: 'carol', reason: null }]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(buffered).toHaveLength(3);
	});

	it('keeps one entry per server that changed the host', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'long', 'bob');
		for (let i = 0; i < 12; i++) {
			await _ownerTransfer(b, 'lobby:long', 'bob', 'alice');
			const [alice] = await join(room, a, 'long', 'alice');
			await _ownerTransfer(a, 'lobby:long', 'bob', 'alice');
			await leave(room, alice, 'long', 1);
			await vi.advanceTimersByTimeAsync(600_000);
		}
		const { e } = await redis.hgetall('__live-room-owner:lobby:long');
		expect(Object.keys(JSON.parse(e)).length).toBeLessThanOrEqual(8);
	});

	it('puts right what a write from a lost connection did after newer ones', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'late', 'alice');
		await join(room, b, 'late', 'bob');
		const writes = [];
		redis.state.onRoom = (op, run) => { if (op.mode === 'set') writes.push(run); return run(); };
		const [eve] = await join(room, a, 'late', 'eve');
		redis.state.onRoom = null;
		await leave(room, eve, 'late', 1);
		await vi.advanceTimersByTimeAsync(5_100);
		expect([await names(b, 'late'), await count(b, 'late')]).toEqual([['alice', 'bob'], 2]);
		expect(writes).toHaveLength(3);
		for (const write of writes) write();
		expect([await names(b, 'late'), await count(b, 'late')]).toEqual([['alice', 'bob', 'eve'], 3]);
		await vi.advanceTimersByTimeAsync(65_000);
		expect([await names(b, 'late'), await count(b, 'late'), await host(b, 'late')]).toEqual([['alice', 'bob'], 2, 'alice']);
		expect((await redis.hgetall('__live-room-owner:lobby:late'))['n:eve']).toBe(undefined);
		await expectConsistent(redis);
	});

	it('does not hold up a join while another one waits for a look at the leases', async () => {
		const redis = createRoomRedis();
		const a = makePlatform(redis), b = makePlatform(redis);
		await _clusterPresenceAcquire(b, 'lobby:two', 'alice', {});
		let release;
		redis.state.before = (name) => name === 'hget' ? new Promise((resolve) => { release = resolve; }) : undefined;
		const done = [];
		const both = [_clusterPresenceAcquire(a, 'lobby:two', 'alice', {}).then(() => done.push('alice')), _clusterPresenceAcquire(a, 'lobby:one', 'carol', {}).then(() => done.push('carol'))];
		await vi.advanceTimersByTimeAsync(0);
		expect(done).toEqual(['carol']);
		release();
		await Promise.all(both);
		expect(done).toEqual(['carol', 'alice']);
		await expectConsistent(redis);
	});

	it('restores a room that Redis lost while the lease stayed', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, a, 'shard', 'alice', 'dora');
		await join(room, b, 'shard', 'bob');
		const id = _getRoomInstanceIdForTests(a);
		await redis.del('__live-presence:lobby:shard', '__live-room-owner:lobby:shard', '__live-rooms:test/multi-room');
		await join(room, b, 'shard', 'carol');
		await vi.advanceTimersByTimeAsync(70_000);
		expect(_getRoomInstanceIdForTests(a)).toBe(id);
		expect([await names(b, 'shard'), await count(b, 'shard')]).toEqual([['alice', 'bob', 'carol', 'dora'], 4]);
		await expectConsistent(redis);
	});

	it('keeps the hash of a quiet room from expiring', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis);
		await join(room, a, 'quiet', 'alice');
		await vi.advanceTimersByTimeAsync(2 * 3_600_000);
		for (const hash of ['__live-presence:lobby:quiet', '__live-room-owner:lobby:quiet', '__live-rooms:test/multi-room']) {
			expect(await redis.pttl(hash)).toBeGreaterThan(1_800_000);
		}
		expect([await names(a, 'quiet'), await host(a, 'quiet'), await count(a, 'quiet')]).toEqual([['alice'], 'alice', 1]);
	});

	it('costs one command per tick however many rooms are open', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'other', 'bob');
		for (let i = 0; i < 100; i++) await join(room, a, 'r' + i, 'u' + i);
		await vi.advanceTimersByTimeAsync(60_000);
		redis.state.calls.length = 0;
		await vi.advanceTimersByTimeAsync(60_000);
		const calls = Object.groupBy(redis.state.calls, (name) => name);
		// Two servers, one lease each per 5 s, and every hash looked at once.
		expect(calls.eval).toHaveLength(24);
		expect(calls.hmget.length).toBeLessThanOrEqual(206);
		expect(Object.keys(calls).sort()).toEqual(['eval', 'hmget']);
	});
});

describe('multi-instance rooms - Redis read failure during outage', () => {
	beforeEach(() => vi.useRealTimers());

	it('keeps connected clients current view on degraded reload and pushes authoritative state to both connected and brand-new visitors when Redis recovers', async () => {
		_setRoomInstanceTimingForTests({ retryMs: 25, retryMaxMs: 50 });
		const redis = createRoomRedis();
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
			redis.state.down = true;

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
			redis.state.down = false;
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

describe('rooms on several servers - erasure', () => {
	it('keeps the public fields a forget store looks for, and no name outside of them', async () => {
		const client = createRoomRedis({ keyPrefix: 'app:' }), room = makeRoom();
		const platform = makePlatform(client);
		await join(room, platform, 'gdpr', 'alice', 'bob');
		expect(await roomFields(client.redis, 'app:__live-presence:lobby:gdpr'))
			.toEqual({ 'c:alice': '1', 'c:bob': '1', 'd:alice': '{"name":"alice"}', 'd:bob': '{"name":"bob"}' });
		expect(await roomFields(client.redis, 'app:__live-room-owner:lobby:gdpr'))
			.toEqual({ 'j:alice': '1', 'j:bob': '2', 'n:alice': '1', 'n:bob': '1', o: 'alice', q: '2' });
		let roomStore;
		configureForget({ store: { purgeUser: async (_tenant, _user, _cascade, options) => { roomStore = options?.roomStore; return { rowsAffected: 0 }; } } });
		setCronPlatform(platform);
		expect((await live.forget('alice', { tenantId: null })).ok).toBe(true);
		expect(roomStore?.redis).toBe(client.redis);
		expect(roomStore?.key('x')).toBe('app:x');
		await vi.advanceTimersByTimeAsync(120_000);
		expect([await names(platform, 'gdpr'), await host(platform, 'gdpr')]).toEqual([['bob'], 'bob']);
		for (const [, { value }] of client.data) expect(JSON.stringify([...value])).not.toContain('alice');
	});

	it.each([false, true])('does not bring an erased name back from another server that still holds it, lease lost: %s', async (lost) => {
		const redis = createRoomRedis();
		const a = makePlatform(redis), b = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:e', 'alice', { name: 'alice' });
		await _ownerOnJoin(a, 'lobby:e', 'alice');
		await _clusterPresenceAcquire(a, 'lobby:e', 'dora', { name: 'dora' });
		await _clusterPresenceAcquire(b, 'lobby:e', 'bob', {});
		await _ownerOnJoin(b, 'lobby:e', 'bob');
		if (lost) { redis.state.down = true; vi.setSystemTime(Date.now() + 46_000); redis.state.down = false; }
		await _purgeMembership(b, 'presence', 'lobby:e', 'alice');
		await _purgeMembership(b, 'owner', 'lobby:e', 'alice');
		await vi.advanceTimersByTimeAsync(130_000);
		expect(await names(a, 'e')).toEqual(['bob', 'dora']);
		expect(await host(a, 'e')).toBe('bob');
		// The tab on a closes: nothing of the name is left.
		await _clusterPresenceRelease(a, 'lobby:e', 'alice');
		await _ownerOnLeave(a, 'lobby:e', 'alice');
		expect(await names(a, 'e')).toEqual(['bob', 'dora']);
		// A new visit is a new membership.
		await _clusterPresenceAcquire(a, 'lobby:e', 'alice', { name: 'new' });
		expect((await _clusterPresenceList(b, 'lobby:e')).find(({ key }) => key === 'alice').data).toEqual({ name: 'new' });
		await expectConsistent(redis);
	});

	it('does not bring a name back that a forget store deleted from Redis', async () => {
		const redis = createRoomRedis();
		const a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:s', 'alice', { name: 'alice' });
		await _clusterPresenceAcquire(a, 'lobby:s', 'dora', {});
		await redis.hdel('__live-presence:lobby:s', 'c:alice', 'd:alice');
		// The next outage makes the server write everything it holds again.
		redis.state.down = true;
		await vi.advanceTimersByTimeAsync(60_000);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(130_000);
		expect(await names(a, 's')).toEqual(['dora']);
		await expectConsistent(redis);
	});

	it.each(['before', 'after'])('does not bring a name back with a join that arrives long after the erasure, checked %s a minute', async (when) => {
		const redis = createRoomRedis(), room = makeRoom();
		const a = makePlatform(redis), b = makePlatform(redis);
		await join(room, b, 'erase', 'eve');
		const writes = [];
		redis.state.onRoom = (op, run) => { if (op.mode === 'set') writes.push(run); return run(); };
		await vi.advanceTimersByTimeAsync(1_000);
		await join(room, a, 'erase', 'eve');
		redis.state.onRoom = null;
		await vi.advanceTimersByTimeAsync(1_000);
		for (const kind of ['presence', 'owner']) await _purgeMembership(a, kind, 'lobby:erase', 'eve');
		// Nobody is left, but what is known about the erasure has to stay.
		for (const hash of ['__live-presence:lobby:erase', '__live-room-owner:lobby:erase']) expect(await redis.pttl(hash)).toBe(3_600_000);
		if (when === 'after') await vi.advanceTimersByTimeAsync(70_000);
		for (const write of writes) write();
		await vi.advanceTimersByTimeAsync(when === 'after' ? 1_000 : 70_000);
		expect(await names(b, 'erase')).toEqual([]);
		for (const { value } of redis.data.values()) expect(JSON.stringify([...value])).not.toContain('eve');
	});

	it('takes somebody in who comes back right after an erasure', async () => {
		const redis = createRoomRedis();
		const a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:again', 'eve', {});
		await vi.advanceTimersByTimeAsync(30_000);
		await _purgeMembership(a, 'presence', 'lobby:again', 'eve');
		await _clusterPresenceAcquire(a, 'lobby:again', 'eve', {});
		expect(await names(a, 'again')).toEqual(['eve']);
		await vi.advanceTimersByTimeAsync(130_000);
		expect(await names(a, 'again')).toEqual(['eve']);
	});

	describe('takes somebody in who comes back', () => {
		let redis, a, b;
		const erase = async () => { for (const kind of ['presence', 'owner']) await _purgeMembership(b, kind, 'lobby:x', 'eve'); };
		const comeBack = () => _clusterPresenceAcquire(a, 'lobby:x', 'eve', {});
		const stays = async () => {
			expect(await names(b, 'x')).toEqual(['bob', 'eve']);
			await vi.advanceTimersByTimeAsync(130_000);
			expect(await names(b, 'x')).toEqual(['bob', 'eve']);
			await expectConsistent(redis);
		};
		beforeEach(async () => {
			redis = createRoomRedis();
			[a, b] = [makePlatform(redis), makePlatform(redis)];
			for (const key of ['bob', 'eve']) await _clusterPresenceAcquire(b, 'lobby:x', key, {});
			await vi.advanceTimersByTimeAsync(1_000);
		});

		it('on a server that gets the answers of Redis late', async () => {
			await erase();
			await vi.advanceTimersByTimeAsync(100);
			const { pipeline } = redis;
			redis.pipeline = () => {
				const chain = pipeline(), { exec } = chain;
				chain.exec = async () => { const replies = await exec(); await new Promise((resolve) => setTimeout(resolve, 1_500)); return replies; };
				return chain;
			};
			const joining = comeBack();
			await vi.advanceTimersByTimeAsync(8_000);
			await joining;
			redis.pipeline = pipeline;
			await stays();
		});

		it('when the first write failed after a forget store deleted the name', async () => {
			await _clusterPresenceAcquire(a, 'lobby:x', 'dora', {});
			await redis.hdel('__live-presence:lobby:x', 'c:eve', 'd:eve');
			redis.state.onRoom = () => { throw new Error('connection lost'); };
			await comeBack();
			await vi.advanceTimersByTimeAsync(2_500);
			redis.state.onRoom = null;
			await vi.advanceTimersByTimeAsync(10_000);
			await _clusterPresenceRelease(a, 'lobby:x', 'dora');
			await stays();
		});

		it('when the clock of Redis has just jumped ahead', async () => {
			await _clusterPresenceAcquire(a, 'lobby:x', 'dora', {});
			await vi.advanceTimersByTimeAsync(20_000);
			vi.setSystemTime(Date.now() + 30_000);
			await vi.advanceTimersByTimeAsync(5_500);
			await erase();
			await vi.advanceTimersByTimeAsync(500);
			await comeBack();
			await _clusterPresenceRelease(a, 'lobby:x', 'dora');
			await stays();
		});

		it('on a server whose clock has just been set back', async () => {
			await _clusterPresenceAcquire(a, 'lobby:y', 'dora', {});
			await vi.advanceTimersByTimeAsync(20_000);
			await erase();
			await vi.advanceTimersByTimeAsync(1_000);
			const now = Date.now();
			vi.setSystemTime(now - 5_000);
			const joining = comeBack();
			vi.setSystemTime(now);
			await joining;
			await stays();
		});

		it('after the clock of Redis was set back', async () => {
			await erase();
			vi.setSystemTime(Date.now() - 1_800_000);
			await vi.advanceTimersByTimeAsync(1_000);
			await comeBack();
			await stays();
		});

		it('to a list whose version is ahead of the clock', async () => {
			await redis.hset('__live-presence:lobby:x', '#', Date.now() + 3_000);
			await erase();
			await vi.advanceTimersByTimeAsync(1_000);
			await comeBack();
			await vi.advanceTimersByTimeAsync(10_000);
			// The next outage makes the server write everything it holds again.
			redis.state.down = true;
			await vi.advanceTimersByTimeAsync(60_000);
			redis.state.down = false;
			await vi.advanceTimersByTimeAsync(60_000);
			await stays();
		});

		it('after a forget store deleted the name from Redis, while a tab is open on another server', async () => {
			await redis.hdel('__live-presence:lobby:x', 'c:eve', 'd:eve');
			await comeBack();
			await stays();
			// The older tab does not count any more.
			await _clusterPresenceRelease(a, 'lobby:x', 'eve');
			expect(await names(b, 'x')).toEqual(['bob']);
		});

		it.each(['the erasure', 'a forget store'])('when the write of the last visit got lost, after %s', async (by) => {
			await _clusterPresenceRelease(b, 'lobby:x', 'eve');
			await comeBack();
			redis.state.onRoom = (op, run) => { if (op.count === 0 && op.mode === 'set') throw new Error('connection lost'); return run(); };
			await _clusterPresenceRelease(a, 'lobby:x', 'eve');
			if (by === 'the erasure') await erase();
			else await redis.hdel('__live-presence:lobby:x', 'c:eve', 'd:eve');
			redis.state.onRoom = null;
			await vi.advanceTimersByTimeAsync(10);
			await comeBack();
			await stays();
		});

		it.each(['the write', 'the answer'])('when the erasure met a write of the visit before, and %s was late', async (what) => {
			await _clusterPresenceRelease(b, 'lobby:x', 'eve');
			await _clusterPresenceAcquire(a, 'lobby:x', 'dora', {});
			let release;
			redis.state.onRoom = async (op, run) => { if (op.key !== 'eve' || op.mode !== 'set' || release) return run();
				const reply = what === 'the answer' && run();
				await new Promise((resolve) => { release = resolve; });
				return reply || run();
			};
			const visits = [comeBack()];
			await vi.advanceTimersByTimeAsync(500);
			await erase();
			await vi.advanceTimersByTimeAsync(500);
			visits.push(_clusterPresenceRelease(a, 'lobby:x', 'eve'), comeBack());
			release();
			await Promise.all(visits);
			await _clusterPresenceRelease(a, 'lobby:x', 'dora');
			await stays();
		});
	});

	it.each([['first', true], ['repeated', false]])('refuses a %s write that comes after the erasure when lease commands were slow', async (_name, held) => {
		const redis = createRoomRedis(), a = makePlatform(redis), b = makePlatform(redis);
		await _clusterPresenceAcquire(b, 'lobby:w', 'bob', {});
		await _clusterPresenceAcquire(a, 'lobby:w', 'anna', {});
		redis.state.before = (_name, args) => args[0] === ROOM_LEASES ? new Promise((resolve) => setTimeout(resolve, 4_000)) : undefined;
		await vi.advanceTimersByTimeAsync(9_500);
		let release;
		redis.state.onRoom = async (op, run) => { if (held && op.key === 'eve' && op.mode === 'set') await new Promise((resolve) => { release = resolve; }); return run(); };
		const joining = _clusterPresenceAcquire(a, 'lobby:w', 'eve', {});
		await vi.advanceTimersByTimeAsync(1_000);
		await _purgeMembership(b, 'presence', 'lobby:w', 'eve');
		release?.();
		await joining;
		expect(await names(b, 'w')).toEqual(['anna', 'bob']);
		// The next outage makes the server write everything it holds again.
		redis.state.down = true;
		await vi.advanceTimersByTimeAsync(60_000);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await names(b, 'w')).toEqual(['anna', 'bob']);
	});

	it.each([['the clock of Redis was set back', -1_800_000], ['the version was ahead of the clock', 0]])('does not bring a name back from another tab after %s', async (_name, step) => {
		const redis = createRoomRedis(), a = makePlatform(redis), b = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:t', 'bob', {});
		if (!step) await redis.hset('__live-presence:lobby:t', '#', Date.now() + 3_600_000);
		await _clusterPresenceAcquire(b, 'lobby:t', 'eve', {});
		await vi.advanceTimersByTimeAsync(1_000);
		await _purgeMembership(a, 'presence', 'lobby:t', 'eve');
		vi.setSystemTime(Date.now() + step);
		await vi.advanceTimersByTimeAsync(70_000);
		redis.state.down = true;
		await vi.advanceTimersByTimeAsync(60_000);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await names(a, 't')).toEqual(['bob']);
	});

	it('keeps the time of an erasure when a forget store deletes the name again', async () => {
		const redis = createRoomRedis(), hash = '__live-presence:lobby:k', field = _shareField('eve');
		const write = (id, since, known) => redis.eval(ROOM_MEMBERSHIP, 1, hash, 'presence', 'set', id, 'eve', 1, '{}', 1, '', since, 1, field, '', '', known, '');
		const now = Date.now();
		await otherServer(redis, 'presence', 'lobby:k', 'bob');
		await redis.eval(ROOM_MEMBERSHIP, 1, hash, 'presence', 'purge', 'a', 'eve', 1, 1, field);
		await vi.advanceTimersByTimeAsync(1_000);
		expect((await write('b', now + 1_000, 'no'))[1]).toBe('first');
		await redis.hdel(hash, 'c:eve', 'd:eve');
		// Began before the first erasure and arrives only now.
		expect((await write('c', now - 500, 'no'))[1]).toBe('erased');
		// Its estimate is ahead of the clock. The tab of b is older all the same.
		expect((await write('c', now + 9_000, 'no'))[1]).toBe('first');
		await redis.hdel(hash, 'c:eve', 'd:eve');
		expect((await write('d', now + 9_000, 'no'))[1]).toBe('first');
		expect((await write('b', now + 500, 'yes'))[1]).toBe('erased');
	});

	it('tells no viewer that a refused member has left', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis), b = makePlatform(redis), left = [];
		for (const platform of [a, b]) await _clusterPresenceAcquire(platform, 'lobby:r', platform === a ? 'anna' : 'bob', {});
		let release;
		redis.state.onRoom = async (op, run) => { if (op.key === 'eve' && op.mode === 'set') await new Promise((resolve) => { release = resolve; }); return run(); };
		const visit = [_clusterPresenceAcquire(a, 'lobby:r', 'eve', {})];
		await vi.advanceTimersByTimeAsync(500);
		await _purgeMembership(b, 'presence', 'lobby:r', 'eve');
		visit.push(_clusterPresenceRelease(a, 'lobby:r', 'eve', { announce: () => left.push('eve') }));
		release();
		await vi.advanceTimersByTimeAsync(1_000);
		await Promise.all(visit);
		expect(left).toEqual([]);
	});

	it('does not compare the clocks of two nodes on a Redis Cluster', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis), b = makePlatform(redis);
		redis.isCluster = true;
		for (const platform of [a, b]) await _clusterPresenceAcquire(platform, 'lobby:c', platform === a ? 'anna' : 'bob', {});
		const writes = [];
		const { eval: run } = redis;
		redis.eval = (...args) => { if (args[0] === ROOM_MEMBERSHIP && args[4] === 'set') writes.push([args[11], args[15]]); return run(...args); };
		await _clusterPresenceAcquire(a, 'lobby:c', 'eve', {});
		expect(writes).toEqual([['', '']]);
		// What the node itself said about an earlier write can be compared.
		await vi.advanceTimersByTimeAsync(1_000);
		await _purgeMembership(b, 'presence', 'lobby:c', 'eve');
		await vi.advanceTimersByTimeAsync(70_000);
		expect(await names(b, 'c')).toEqual(['anna', 'bob']);
	});

	it('does not bring a name back when only the answer to its first write was lost', async () => {
		const redis = createRoomRedis(), a = makePlatform(redis);
		await _clusterPresenceAcquire(a, 'lobby:n', 'bob', {});
		redis.state.onRoom = (op, run) => { run(); throw new Error('connection lost'); };
		await _clusterPresenceAcquire(a, 'lobby:n', 'eve', {});
		await redis.hdel('__live-presence:lobby:n', 'c:eve', 'd:eve');
		redis.state.onRoom = null;
		await vi.advanceTimersByTimeAsync(130_000);
		expect(await names(a, 'n')).toEqual(['bob']);
	});

	it('announces no change of host for a refused member who leaves at once', async () => {
		const redis = createRoomRedis(), changes = [], a = makePlatform(redis), b = makePlatform(redis);
		const note = (change) => changes.push([change.owner, change.reason]);
		await _ownerOnJoin(b, 'lobby:n', 'bob');
		await _ownerOnJoin(a, 'lobby:n', 'anna');
		let release;
		redis.state.onRoom = async (op, run) => { if (op.key === 'eve' && op.mode === 'set') await new Promise((resolve) => { release = resolve; }); return run(); };
		const visit = [_ownerOnJoin(a, 'lobby:n', 'eve', note, note)];
		await vi.advanceTimersByTimeAsync(500);
		await _purgeMembership(b, 'owner', 'lobby:n', 'eve');
		visit.push(_ownerOnLeave(a, 'lobby:n', 'eve', note, note));
		release();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await Promise.all(visit)).toEqual([null, null]);
		expect(changes).toEqual([]);
		expect(await host(a, 'n')).toBe('bob');
	});

	it('does not confirm an erasure Redis did not confirm, and does not store the name meanwhile', async () => {
		const redis = createRoomRedis(), room = makeRoom();
		const platform = makePlatform(redis);
		await join(room, platform, 'scrub', 'alice', 'bob');
		redis.state.onRoom = (op, run) => { if (op.mode === 'purge') throw new Error('ECONNRESET'); return run(); };
		setCronPlatform(platform);
		await expect(live.forget('alice', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		redis.flushall();
		await vi.advanceTimersByTimeAsync(130_000);
		expect(await names(platform, 'scrub')).toEqual(['bob']);
		redis.state.onRoom = null;
		expect((await live.forget('alice', { tenantId: null })).ok).toBe(true);
		expect(await host(platform, 'scrub')).toBe('bob');
	});
});
