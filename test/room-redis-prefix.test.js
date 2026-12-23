import { afterEach, expect, it, vi } from 'vitest';
import { live, _presenceRefForTest } from '../src/server.js';
import {
	_clusterPresenceAcquire, _clusterPresenceList, _clusterPresenceRelease, _setMemberFields,
	_cursorPublisherActive, _purgePresenceUser, _removeCursorIfDeparted
} from '../src/server/presence.js';
import { _ownerGet, _ownerOnJoin, _ownerOnLeave, _ownerTransfer, _resetOwnerForTests } from '../src/server/room-owner.js';
import { createRoomRedis, roomFields } from './helpers/room-redis.js';

const topic = 'board:general';
const roster = '__live-presence:' + topic;
const owner = '__live-room-owner:' + topic;
const directory = '__live-rooms:board';

function harness() {
	const client = createRoomRedis({ keyPrefix: 'tb:' });
	const raw = client.redis;
	const room = live.room({
		topic: (ctx, id) => 'board:' + id, topicArgs: 1,
		init: async () => [], meta: id => ({ id }),
		presence: ctx => ({ name: ctx.user.id }), owner: true
	});
	room.__setEnumId('board');
	const ctx = (id, redis) => ({ user: { id }, platform: { redis }, publish() {}, _publishWire() {} });
	const join = c => room.__dataStream.__onSubscribe(c, topic, ['general']);
	const leave = c => room.__dataStream.__onUnsubscribe(c, topic, ['general']);
	return { room, raw, client, ctx, join, leave };
}

afterEach(() => {
	_presenceRefForTest().clear();
	_resetOwnerForTests();
});

it('isolates room hashes by the client key builder while raw clients keep their original keys', async () => {
	const { room, raw, client, ctx, join, leave } = harness();
	const alice = ctx('alice', client);
	const bob = ctx('bob', { redis: raw, key: name => 'other:' + name });
	const carol = ctx('carol', raw);
	await join(alice);
	for (const name of [roster, owner, directory]) {
		expect(await raw.hgetall(name)).toEqual({});
		expect(await raw.hgetall('tb:tb:' + name)).toEqual({});
	}
	await join(bob);
	await join(carol);
	for (const [reader, prefix, id] of [[alice, 'tb:', 'alice'], [bob, 'other:', 'bob'], [carol, '', 'carol']]) {
		expect(await raw.hget(prefix + roster, 'c:' + id)).toBe('1');
		expect(await raw.hget(prefix + owner, 'o')).toBe(id);
		expect(await raw.hget(prefix + directory, 'c:' + topic)).toBe('1');
		expect(await room.__presenceStream(reader, 'general')).toEqual([{ key: id, data: { name: id } }]);
		expect(await _ownerGet(reader.platform, topic)).toBe(id);
		expect(await room.__roomsStream(reader)).toEqual([{ topic, args: ['general'], count: 1, meta: { id: 'general' } }]);
	}
	await _setMemberFields(alice.platform, topic, 'alice', { selection: 42 }, {});
	expect(await _clusterPresenceList(alice.platform, topic)).toEqual([{ key: 'alice', data: { name: 'alice' }, selection: 42 }]);
	expect(await _clusterPresenceList(carol.platform, topic)).toEqual([{ key: 'carol', data: { name: 'carol' } }]);
	// Erasure follows the platform that acquired this member, even if a different one initiates it.
	await _purgePresenceUser(bob.platform, null, 'alice', () => {});
	await leave(alice);
	for (const name of [roster, owner, directory]) expect(await roomFields(raw, 'tb:' + name)).toEqual({});
	expect(await _ownerGet(bob.platform, topic)).toBe('bob');
	expect(await room.__roomsStream(carol)).toHaveLength(1);
});

it('checks prefixed cursor and owner lifetimes before removing a cursor', async () => {
	const { client, raw } = harness();
	const platform = { redis: client };
	const cursor = '\0cursors:' + topic;
	const publish = vi.fn();
	await _clusterPresenceAcquire(platform, cursor, 'alice', null);
	expect(await _cursorPublisherActive(platform, topic, 'alice')).toBe(true);
	expect(await _cursorPublisherActive({ redis: raw }, topic, 'alice')).toBe(false);
	await _clusterPresenceRelease(platform, cursor, 'alice');
	await _ownerOnJoin(platform, topic, 'alice');
	await _ownerOnJoin(platform, topic, 'bob');
	await _ownerTransfer(platform, topic, 'alice', 'bob');
	expect(await raw.hget('tb:' + owner, 'o')).toBe('bob');
	await _removeCursorIfDeparted(platform, topic, 'alice', publish);
	expect(publish).not.toHaveBeenCalled();
	await _ownerOnLeave(platform, topic, 'alice');
	await _removeCursorIfDeparted(platform, topic, 'alice', publish);
	expect(publish).toHaveBeenCalledOnce();
});
