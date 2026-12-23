import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, __registerEffect, _activateDerived } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _presenceRef } from '../src/server/state.js';
import { _resetRoomOrderForTests } from '../src/server/room-order.js';
import { _tickRoomsForTests } from '../src/server/room-instances.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createRoomRedis, otherServer } from './helpers/room-redis.js';

// Changes of one room that several servers made reach this one in any order.
// The version Redis gave each of them decides which one the viewers keep.

const NOW = 1_800_000_000_000;
let env, redis, bob, roster, owner, lobby;
const settle = () => vi.advanceTimersByTimeAsync(0);
/** A frame another server published, as the bus hands it over. */
const receive = (topic, event, data) => env.platform.publish(topic, event, data, { relay: false, seq: false });
const keys = () => roster.value.map((entry) => entry.key).sort();

beforeEach(async () => {
	vi.useFakeTimers({ now: NOW });
	_resetOwnerForTests();
	_resetRoomOrderForTests();
	env = createTestEnv();
	redis = env.platform.redis = createRoomRedis();
	env.register('game', { room: live.room({
		topic: (ctx, id) => 'order:' + id, topicArgs: 1, init: async () => [],
		presence: (ctx) => ({ name: ctx.user.id }), owner: true, enumerable: true
	}) });
	bob = env.connect({ id: 'bob' });
	bob.subscribe('game/room/__data', '1');
	roster = bob.subscribe('game/room/__presence', '1');
	owner = bob.subscribe('game/room/__owner', '1');
	lobby = bob.subscribe('game/room/__rooms');
	await settle();
});
afterEach(() => {
	env.cleanup();
	for (const ref of _presenceRef.values()) if (ref.timer) clearTimeout(ref.timer);
	_presenceRef.clear();
	_resetOwnerForTests();
	vi.useRealTimers();
});

describe('changes of a room from several servers', () => {
	it('never shows the version to a client', async () => {
		env.connect({ id: 'carol' }).subscribe('game/room/__data', '1');
		await settle();
		receive('order:1:presence', 'join', { key: 'alice', data: {}, __roomVersion: NOW + 10 });
		expect(keys()).toEqual(['alice', 'bob', 'carol']);
		const seen = JSON.stringify([roster, owner, lobby].map((stream) => [stream.value, stream.events]));
		expect(seen).toContain('carol');
		expect(seen).not.toContain('__roomVersion');
	});

	it('keeps a member whose older leave arrives after the newer join', () => {
		receive('order:1:presence', 'join', { key: 'alice', data: { tab: 2 }, __roomVersion: NOW + 20 });
		receive('order:1:presence', 'leave', { key: 'alice', __roomVersion: NOW + 10 });
		expect(keys()).toEqual(['alice', 'bob']);
		// Another member's change of that time still counts.
		receive('order:1:presence', 'join', { key: 'dora', data: {}, __roomVersion: NOW + 5 });
		receive('order:1:presence', 'leave', { key: 'alice', __roomVersion: NOW + 30 });
		expect(keys()).toEqual(['bob', 'dora']);
	});

	it('keeps the newest host and the newest count', () => {
		receive('order:1:owner', 'set', { key: 'zoe', reason: 'succeeded', __roomVersion: NOW + 20 });
		receive('order:1:owner', 'set', { key: 'yan', reason: 'succeeded', __roomVersion: NOW + 10 });
		expect(owner.value).toEqual({ key: 'zoe', reason: 'succeeded' });
		const list = 'rooms-enum:game/room';
		receive(list, 'updated', { topic: 'order:1', args: ['1'], count: 3, meta: {}, __roomVersion: NOW + 20 });
		receive(list, 'updated', { topic: 'order:1', args: ['1'], count: 2, meta: {}, __roomVersion: NOW + 10 });
		receive(list, 'deleted', { topic: 'order:1', __roomVersion: NOW + 15 });
		expect(lobby.value.map(({ count }) => count)).toEqual([3]);
	});

	it.each(['publish', 'publishBatched', 'deliverReceived', 'deliverReceivedBatch'])('orders what comes in through %s, and still runs the watchers for all of it', async (way) => {
		const sent = [], watched = [];
		const platform = {
			publish(topic, event, data) { sent.push([topic, event, data]); return true; },
			publishBatched(batch) { for (const { topic, event, data } of batch) sent.push([topic, event, data]); },
			deliverReceived(topic, event, data) { sent.push([topic, event, data]); return true; },
			deliverReceivedBatch(batch) { for (const { topic, event, data } of batch) sent.push([topic, event, data]); }
		};
		__registerEffect('order/effect', live.effect(['way:presence', 'way:other'], (event, data) => { watched.push([event, data]); }));
		_activateDerived(platform);
		const own = { key: 'app', _v: 5 };
		const items = [
			['way:presence', 'join', { key: 'alice', data: {}, __roomVersion: NOW + 20 }],
			['way:presence', 'leave', { key: 'alice', __roomVersion: NOW + 10 }],
			['way:other', 'set', { __roomVersion: 1 }],
			['way:presence', 'update', own],
			['way:presence', 'resync', { __roomVersion: 1 }]
		];
		if (way.endsWith('ed') && way !== 'deliverReceived' || way.endsWith('Batch')) platform[way](items.map(([topic, event, data]) => ({ topic, event, data })));
		else for (const item of items) platform[way](...item);
		await settle();
		expect(sent).toEqual([
			['way:presence', 'join', { key: 'alice', data: {} }], ['way:other', 'set', { __roomVersion: 1 }], ['way:presence', 'update', own]
		]);
		expect(sent[2][2]).toBe(own);
		expect(watched).toEqual([
			['join', { key: 'alice', data: {} }], ['leave', { key: 'alice' }], ['set', { __roomVersion: 1 }], ['update', own]
		]);
	});

	it('leaves the frames of an app alone', () => {
		for (const event of ['set', 'set', 'resync']) receive('order:1:owner', event, { key: 'app', _v: 1 });
		expect(owner.events.slice(-3).map(({ event, data }) => [event, data])).toEqual(['set', 'set', 'resync'].map((event) => [event, { key: 'app', _v: 1 }]));
	});

	it('shows somebody again who left here while Redis was away and has a tab elsewhere', async () => {
		const alice = env.connect({ id: 'alice' });
		alice.subscribe('game/room/__data', '1');
		await settle();
		await otherServer(redis, 'presence', 'order:1', 'alice', 1, { leaseMs: 600_000 });
		redis.state.down = true;
		await alice.disconnect();
		await vi.advanceTimersByTimeAsync(6_000);
		expect(keys()).toEqual(['bob']);
		redis.state.down = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(keys()).toEqual(['alice', 'bob']);
	});

	it('looks at a room only while somebody watches it', async () => {
		const carol = env.connect({ id: 'carol' });
		carol.subscribe('game/room/__presence', '2');
		await settle();
		const looks = [];
		redis.state.before = (name, [key]) => { if (name === 'hmget' && key === '__live-presence:order:2') looks.push(Date.now()); };
		await vi.advanceTimersByTimeAsync(130_000);
		expect(looks).toHaveLength(2);
		await carol.disconnect();
		await vi.advanceTimersByTimeAsync(5_000);
		looks.length = 0;
		await vi.advanceTimersByTimeAsync(130_000);
		expect(looks).toEqual([]);
	});

	it('loads the room again when another server asks for it', async () => {
		await otherServer(redis, 'presence', 'order:1', 'late', 1, { data: '{"name":"late"}' });
		await otherServer(redis, 'rooms', 'game/room', 'order:1', 1);
		expect(keys()).toEqual(['bob']);
		for (const topic of ['order:1:presence', 'rooms-enum:game/room']) receive(topic, 'resync', { __roomVersion: 1 });
		await vi.advanceTimersByTimeAsync(2_000);
		expect(keys()).toEqual(['bob', 'late']);
		expect(lobby.value.map(({ count }) => count)).toEqual([2]);
		expect(roster.events.map(({ event }) => event)).not.toContain('resync');
	});

	it('puts a change that comes in while a list is read into that list', async () => {
		const failures = [];
		const restore = setOperationalEventSink((record) => failures.push(record.event));
		let release;
		redis.state.before = (name) => name === 'hgetall' && !release ? new Promise((resolve) => { release = resolve; }) : undefined;
		receive('order:1:presence', 'resync', { __roomVersion: 1 });
		await vi.advanceTimersByTimeAsync(1_000);
		expect(release).toBeTypeOf('function');
		// The change comes in while the older list is on its way.
		await otherServer(redis, 'presence', 'order:1', 'alice', 1, { data: '{}' });
		const read = redis.data.get('__live-presence:order:1').value;
		const version = Number(read.get('#'));
		receive('order:1:presence', 'join', { key: 'alice', data: {}, __roomVersion: version });
		read.set('#', String(version - 1));
		read.delete('d:alice');
		release();
		await settle();
		expect(keys()).toEqual(['alice', 'bob']);
		expect(roster.events.at(-1).event).toBe('set');
		// Older than the change in the list.
		receive('order:1:presence', 'leave', { key: 'alice', __roomVersion: version - 1 });
		expect(keys()).toEqual(['alice', 'bob']);
		read.set('#', String(version));
		read.set('d:alice', '{}');
		await vi.advanceTimersByTimeAsync(5_000);
		expect(keys()).toEqual(['alice', 'bob']);
		restore();
		expect(failures).not.toContain('room.store.failed');
	});

	it('shows a room whose first change arrives last', () => {
		const list = 'rooms-enum:game/room';
		const card = (n, count) => ({ topic: 'order:' + n, args: [String(n)], count, meta: {} });
		receive(list, 'updated', { ...card(2, 2), __roomVersion: NOW + 20 });
		receive(list, 'updated', { ...card(2, 3), __roomVersion: NOW + 25 });
		receive(list, 'created', { ...card(2, 1), __roomVersion: NOW + 10 });
		expect(lobby.value.map(({ topic, count }) => [topic, count])).toEqual([['order:1', 1], ['order:2', 3]]);
		receive(list, 'deleted', { topic: 'order:2', __roomVersion: NOW + 30 });
		receive(list, 'updated', { ...card(2, 2), __roomVersion: NOW + 50 });
		receive(list, 'created', { ...card(2, 1), __roomVersion: NOW + 40 });
		expect(lobby.value.map(({ topic, count }) => [topic, count])).toEqual([['order:1', 1], ['order:2', 2]]);
		// Closed for good: an opening that comes now is an old one.
		receive(list, 'updated', { ...card(3, 2), __roomVersion: NOW + 70 });
		receive(list, 'deleted', { topic: 'order:3', __roomVersion: NOW + 80 });
		receive(list, 'created', { ...card(3, 1), __roomVersion: NOW + 60 });
		expect(lobby.value.map(({ topic }) => topic)).toEqual(['order:1', 'order:2']);
	});

	it('loads a room again when a change was never announced', async () => {
		// alice is in, and her server takes her out again without a word.
		await otherServer(redis, 'presence', 'order:1', 'alice', 1, { leaseMs: 600_000 });
		const { '#': version } = await redis.hgetall('__live-presence:order:1');
		receive('order:1:presence', 'join', { key: 'alice', data: {}, __roomVersion: Number(version) });
		await vi.advanceTimersByTimeAsync(61_000);
		await otherServer(redis, 'presence', 'order:1', 'alice', 0, { leaseMs: 600_000 });
		expect(keys()).toEqual(['alice', 'bob']);
		await vi.advanceTimersByTimeAsync(65_000);
		expect(keys()).toEqual(['bob']);
		// Changes that came through, and those nobody has to hear of, load nothing.
		roster.events.length = lobby.events.length = owner.events.length = 0;
		env.connect({ id: 'carol' }).subscribe('game/room/__data', '1');
		await otherServer(redis, 'presence', 'order:1', 'bob', 1, { leaseMs: 600_000 });
		await vi.advanceTimersByTimeAsync(180_000);
		expect(roster.events.map(({ event }) => event)).toEqual(['join']);
		expect(lobby.events.map(({ event }) => event)).toEqual(['updated']);
		expect(owner.events).toEqual([]);
	});

	it('loads it within two ticks when another server is gone', async () => {
		await otherServer(redis, 'owner', 'order:1', 'zoe');
		await otherServer(redis, 'presence', 'order:1', 'zoe');
		const { '#': version } = await redis.hgetall('__live-presence:order:1');
		receive('order:1:presence', 'join', { key: 'zoe', data: {}, __roomVersion: Number(version) });
		await vi.advanceTimersByTimeAsync(30_000);
		await otherServer(redis, 'presence', 'order:1', 'zoe', 0, { leaseMs: 1 });
		await vi.advanceTimersByTimeAsync(11_500);
		expect(keys()).toEqual(['bob']);
	});

	it('takes changes again after the clock of Redis went back', () => {
		receive('order:1:presence', 'join', { key: 'alice', data: {}, __roomVersion: NOW + 3_600_000 });
		receive('order:1:presence', 'join', { key: 'dora', data: {}, __roomVersion: NOW });
		receive('order:1:presence', 'leave', { key: 'alice', __roomVersion: NOW + 1 });
		expect(keys()).toEqual(['bob', 'dora']);
	});

	it('keeps the versions of two servers in one process apart', () => {
		const sent = [];
		const second = { publish(topic, event, data) { sent.push([event, data]); return true; } };
		_activateDerived(second);
		const frame = { key: 'alice', data: {}, __roomVersion: NOW + 20 };
		receive('order:1:presence', 'join', frame);
		second.publish('order:1:presence', 'join', frame);
		expect(sent).toEqual([['join', { key: 'alice', data: {} }]]);
	});

	it('forgets versions after a minute', async () => {
		receive('order:1:presence', 'join', { key: 'alice', data: {}, __roomVersion: NOW + 1_000 });
		await vi.advanceTimersByTimeAsync(61_000);
		receive('order:1:presence', 'join', { key: 'dora', data: {}, __roomVersion: NOW + 62_000 });
		await _tickRoomsForTests(env.platform);
		receive('order:1:presence', 'leave', { key: 'alice', __roomVersion: NOW + 500 });
		expect(keys()).not.toContain('alice');
	});
});
