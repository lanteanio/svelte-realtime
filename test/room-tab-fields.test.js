import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { close, live, unsubscribe } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _presenceRef } from '../src/server/state.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { _resetRoomInstancesForTests, _shareField } from '../src/server/room-instances.js';
import { ROOM_LEASES, ROOM_MEMBERSHIP } from '../src/server/room-membership-script.js';
import { createRoomRedis, otherServer } from './helpers/room-redis.js';

// Typing, a selection and a lock go with the tab that set them, while the user
// stays in the room with another tab.

const PEOPLE = 'board:1:presence', ROSTER = '__live-presence:board:1';
let env, redis, sockets;
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Open the room in a tab. */
function open(id, watch = true) {
	const tab = env.connect({ id });
	tab.data = tab.subscribe('app/board/__data', '1');
	if (watch) tab.people = tab.subscribe('app/board/__presence', '1');
	tab.set = (fields) => tab.call('app/board/__presence/update', '1', fields);
	return tab;
}
/** What others see of bob. */
const shown = (viewer) => viewer.people.value.find(({ key }) => key === 'bob');
async function late(id = 'late') {
	const tab = open(id);
	await settle();
	return shown(tab);
}
/** The frames about bob since the last call. */
function frames(viewer) {
	return viewer.people.events.splice(0).filter(({ data }) => data?.key === 'bob').map(({ event, data: { _p, _n, ...data } }) => [event, data]);
}
const BOB = { key: 'bob', data: { name: 'bob' } };
const range = (start) => ({ start, end: start + 1 });

function start(shared) {
	vi.useFakeTimers();
	sockets = new Map();
	env = createTestEnv({ hooks: { unsubscribe } });
	redis = shared ? env.platform.redis = createRoomRedis() : null;
	env.register('app', {
		board: live.multiplayer({
			topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [],
			presence: (ctx) => { sockets.set(ctx.user.id, ctx.ws); return ctx.user.id === 'blank' ? {} : { name: ctx.user.id }; },
			typing: true, locks: true, selections: true
		})
	});
}
afterEach(() => {
	env.cleanup();
	for (const ref of _presenceRef.values()) if (ref.timer) clearTimeout(ref.timer);
	_presenceRef.clear();
	_resetOwnerForTests();
	_resetRoomInstancesForTests();
	vi.useRealTimers();
});

describe.each([['one server', false], ['platform.redis', true]])('fields of a closed tab with %s', (_name, shared) => {
	beforeEach(() => start(shared));

	it('clears them for everybody 5 s after the tab has gone', async () => {
		const ann = open('ann'), first = open('bob');
		open('bob', false);
		await settle();
		await first.set({ typing: true, selection: range(1), 'lock:title': true });
		await settle();
		expect(shown(ann)).toEqual({ ...BOB, typing: true, selection: range(1), 'lock:title': true });
		frames(ann);
		first.disconnect();
		await settle(4_900);
		expect(frames(ann)).toEqual([]);
		expect(await late()).toEqual({ ...BOB, selection: range(1), 'lock:title': true });
		await settle(200);
		expect(frames(ann)).toEqual([['update', { key: 'bob', typing: null, selection: null, 'lock:title': null }]]);
		expect(await late('later')).toEqual(BOB);
	});

	it('clears what a page left behind when it is loaded again, but not what the new page has set', async () => {
		const ann = open('ann'), old = open('bob');
		await settle();
		await old.set({ typing: true, selection: range(1), 'lock:title': true, 'lock:body': true });
		old.disconnect();
		await settle(300);
		const page = open('bob');
		await settle();
		await page.set({ 'lock:body': true });
		await settle();
		frames(ann);
		await settle(5_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', typing: null, selection: null, 'lock:title': null }]]);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true });
	});

	it('keeps a lock and a selection that another tab holds too', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true, selection: range(1) });
		await second.set({ 'lock:title': true, selection: range(2) });
		await first.set({ 'lock:title': true });
		await settle();
		frames(ann);
		first.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true, selection: range(2) });
	});

	it('goes back to the selection of the tab that set one before', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ selection: range(1) });
		await second.set({ selection: range(2) });
		await first.set({ selection: range(3) });
		await settle();
		frames(ann);
		first.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', selection: range(2) }]]);
		expect(await late()).toEqual({ ...BOB, selection: range(2) });
		second.disconnect();
		open('bob');
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', selection: null }]]);
	});

	it('sends only the leave when all tabs close', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true, typing: true });
		await second.set({ selection: range(1) });
		await settle();
		frames(ann);
		first.disconnect();
		second.disconnect();
		await settle(8_000);
		expect(frames(ann)).toEqual([['leave', { key: 'bob' }]]);
		open('bob');
		await settle();
		expect(await late()).toEqual(BOB);
	});

	it('sends nothing when a tab is back in time and sets its fields again', async () => {
		const ann = open('ann'), first = open('bob');
		open('bob', false);
		await settle();
		await first.set({ 'lock:title': true, selection: range(1), typing: true });
		first.disconnect();
		await settle(4_990);
		const back = open('bob');
		await settle();
		frames(ann);
		if (shared) redis.state.onRoom = async (op, run) => { if (op.mode === 'fields') await new Promise((resolve) => setTimeout(resolve, 40)); return run(); };
		const again = back.set({ 'lock:title': true, selection: range(1), typing: true });
		await settle(100);
		await again;
		await settle(6_000);
		expect(frames(ann).filter(([, data]) => Object.values(data).includes(null))).toEqual([]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true, selection: range(1) });
	});

	it.each([4403, 4410])('clears them at once when the connection was closed with %i', async (code) => {
		const ann = open('ann'), first = open('bob');
		await settle();
		const socket = sockets.get('bob');
		await first.set({ 'lock:title': true, typing: true });
		open('bob', false);
		await settle();
		frames(ann);
		close(socket, { platform: env.platform, code, subscriptions: new Set(['board:1', PEOPLE]) });
		await settle(100);
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:title': null, typing: null }]]);
		expect(await late()).toEqual(BOB);
	});

	it.each(['closes', 'closes without having joined', 'closes, was in another room and not joined', 'leaves the room'])('sets nothing for a tab that %s while the guard of the room still runs', async (how) => {
		env.register('app', { board: live.multiplayer({
			topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [], typing: true, locks: true, selections: true,
			guard: () => new Promise((resolve) => setTimeout(resolve, 300)),
			presence: (ctx) => { sockets.set(ctx.user.id, ctx.ws); return { name: ctx.user.id }; }
		}) });
		const ann = open('ann'), first = how.endsWith('joined') ? env.connect({ id: 'bob' }) : open('bob');
		first.set ??= (fields) => first.call('app/board/__presence/update', '1', fields);
		if (how.includes('another')) first.subscribe('app/board/__data', '2');
		await settle(1_000);
		const socket = sockets.get('bob');
		open('bob', false);
		await settle(1_000);
		frames(ann);
		first.set({ typing: true, selection: range(1), 'lock:title': true }).catch(() => {});
		await settle(50);
		if (how.startsWith('closes')) first.disconnect();
		else for (const topic of ['board:1', PEOPLE]) env.platform.unsubscribe(socket, topic);
		await settle(10_000);
		expect(frames(ann)).toEqual([]);
		const viewer = open('late');
		await settle(1_000);
		expect(shown(viewer)).toEqual(BOB);
	});

	it('keeps the fields of an open tab when a second stream of the room fails', async () => {
		let fail = false;
		env.register('app', { board: live.multiplayer({
			topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => { if (fail) throw new Error('no data'); return []; },
			presence: (ctx) => ({ name: ctx.user.id }), typing: true, locks: true, selections: true
		}) });
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ typing: true, 'lock:title': true });
		await settle();
		frames(ann);
		fail = true;
		expect((await new Promise((resolve) => { const again = bob.subscribe('app/board/__data', '1'); setTimeout(() => resolve(again), 100); vi.advanceTimersByTimeAsync(200); })).error).toBeTruthy();
		await settle(10_000);
		expect(frames(ann)).toEqual([]);
		expect(await late()).toMatchObject({ 'lock:title': true });
	});

	it('does not let the values of many tabs come back beyond 16 KB', async () => {
		const ann = open('ann'), small = open('bob');
		await settle();
		const names = Array.from({ length: 6 }, (_, tab) => Array.from({ length: 12 }, (_, i) => 'lock:' + tab + '-' + i));
		for (const list of names) {
			const tab = open('bob', false);
			await settle();
			await tab.set(Object.fromEntries(list.map((name) => [name, 'v'.repeat(900)])));
			await small.set(Object.fromEntries(list.map((name) => [name, true])));
		}
		small.disconnect();
		await settle(6_000);
		const size = (entry) => Buffer.byteLength(JSON.stringify(entry));
		expect(size(await late())).toBeLessThanOrEqual(16_500);
		expect(size(Object.fromEntries(Object.entries(shown(ann)).filter(([, value]) => value !== null)))).toBeLessThanOrEqual(16_500);
	});

	it('keeps two rooms of one connection apart', async () => {
		const ann = open('ann'), bob = open('bob');
		bob.subscribe('app/board/__data', '2');
		await settle();
		await bob.set({ typing: true, 'lock:one': true });
		await bob.call('app/board/__presence/update', '2', { typing: true, 'lock:two': true });
		await bob.set({ 'lock:three': true });
		await settle();
		expect(await late()).toEqual({ ...BOB, 'lock:one': true, 'lock:three': true });
		const other = env.connect({ id: 'cid' }).subscribe('app/board/__presence', '2');
		await settle();
		expect(other.value).toEqual([{ ...BOB, 'lock:two': true }]);
		// Leaving one of them ends only what was set there.
		const socket = sockets.get('bob');
		env.connect({ id: 'bob' }).subscribe('app/board/__data', '2');
		await settle();
		env.platform.unsubscribe(socket, 'board:2');
		await settle(6_000);
		expect(other.value).toEqual([{ ...BOB, 'lock:two': null, typing: null }]);
		expect(shown(ann)).toMatchObject({ typing: true, 'lock:one': true, 'lock:three': true });
	});

	it('takes the releases of a tab that has left, and nothing new', async () => {
		const ann = open('ann'), bob = open('bob'), second = open('bob', false);
		await settle();
		const socket = sockets.get('bob');
		await bob.set({ 'lock:both': true });
		await second.set({ 'lock:both': true, typing: true });
		await settle();
		env.platform.unsubscribe(socket, 'board:1');
		await settle();
		frames(ann);
		await second.set({ 'lock:both': null, typing: false, 'lock:new': true });
		await settle();
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:both': null, typing: false }]]);
		await second.set({ typing: true });
		await settle(10_000);
		expect(frames(ann).filter(([, data]) => data.typing)).toEqual([]);
		expect(await late()).toEqual(BOB);
	});

	it.each([['and never joined this room', 1], ['twenty other rooms', 20]])('takes the fields of a second tab that has left %s', async (_name, rooms) => {
		const ann = open('ann');
		open('bob');
		await settle();
		const other = env.connect({ id: 'bob' });
		for (let i = 0; i < rooms; i++) {
			other.subscribe('app/board/__data', 'other-' + i);
			await settle();
			env.platform.unsubscribe(sockets.get('bob'), 'board:other-' + i);
			await settle();
		}
		await other.call('app/board/__presence/update', '1', { typing: true, 'lock:title': true });
		await settle();
		expect(shown(ann)).toEqual({ ...BOB, typing: true, 'lock:title': true });
		other.disconnect();
		await settle(6_000);
		expect(await late()).toEqual(BOB);
	});

	it.each([['ignores a new field from a tab that has just left the room', false, false], ['takes a new field from a tab that left the room before twenty others', true, true]])('%s', async (_name, before, taken) => {
		const ann = open('ann');
		open('bob');
		await settle();
		const other = env.connect({ id: 'bob' });
		const visit = async (room) => {
			other.subscribe('app/board/__data', room);
			await settle();
			env.platform.unsubscribe(sockets.get('bob'), 'board:' + room);
			await settle();
		};
		if (before) await visit('1');
		for (let i = 0; i < 20; i++) await visit('other-' + i);
		if (!before) await visit('1');
		await other.call('app/board/__presence/update', '1', { 'lock:title': true });
		await settle();
		expect(shown(ann)).toEqual(taken ? { ...BOB, 'lock:title': true } : BOB);
	});

	it('takes an entry of exactly 16 KB beside empty data', async () => {
		const tab = open('blank');
		await settle();
		const fields = {};
		for (let i = 0; i < 16; i++) fields['lock:' + i] = 'v'.repeat(1_000);
		const size = () => Buffer.byteLength(JSON.stringify(fields));
		fields['lock:x'] = '';
		fields['lock:x'] = 'v'.repeat(16384 - size());
		await tab.set(fields);
		const stored = async (id) => { const viewer = open(id); await settle(); return viewer.people.value.find(({ key }) => key === 'blank'); };
		expect(await stored('late')).toEqual({ key: 'blank', data: {}, ...fields });
		await tab.set({ 'lock:x': fields['lock:x'] + 'v' });
		expect(await stored('later')).toEqual({ key: 'blank', data: {}, ...fields });
	});

	it('clears them when a tab closes that never joined itself, but set them as a tab of the user', async () => {
		const ann = open('ann');
		open('bob');
		await settle();
		const extra = env.connect({ id: 'bob' });
		await extra.call('app/board/__presence/update', '1', { 'lock:title': true, typing: true });
		await settle();
		expect(shown(ann)).toMatchObject({ 'lock:title': true, typing: true });
		frames(ann);
		extra.disconnect();
		await settle(5_100);
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:title': null, typing: null }]]);
		expect(await late()).toEqual(BOB);
	});

	it('clears them when the user comes back after the tab was given up, but before the user was', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true });
		await second.set({ 'lock:body': true });
		first.disconnect();
		await settle(3_000);
		second.disconnect();
		await settle(3_000);
		frames(ann);
		const back = open('bob');
		await settle();
		expect(await back.set({ 'lock:body': true })).toBeUndefined();
		await settle(6_000);
		expect(frames(ann).filter(([, data]) => 'lock:title' in data)).toEqual([['update', { key: 'bob', 'lock:title': null }]]);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true });
	});

	it('releases a field for all tabs, and says nothing more when they close', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true, selection: range(1), typing: true });
		await second.set({ 'lock:title': null, selection: null, typing: false });
		await settle();
		expect(await late()).toEqual(BOB);
		frames(ann);
		first.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([]);
	});

	it('ends the first visit when the same connection leaves the room and comes back', async () => {
		const ann = open('ann'), tab = open('bob');
		await settle();
		await tab.set({ 'lock:title': true });
		const socket = sockets.get('bob');
		env.platform.unsubscribe(socket, 'board:1');
		env.platform.unsubscribe(socket, PEOPLE);
		await settle(1_000);
		tab.subscribe('app/board/__data', '1');
		await settle();
		await tab.set({ 'lock:body': true });
		await settle(5_000);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true });
		expect(shown(ann)).toMatchObject({ 'lock:body': true });
		expect(shown(ann)['lock:title'] ?? null).toBeNull();
	});
});

describe('fields of a closed tab on several servers', () => {
	beforeEach(() => start(true));

	/** A tab of bob on another server. */
	async function elsewhere(changes) {
		await otherServer(redis, 'presence', 'board:1', 'bob');
		if (changes) expect((await redis.eval(ROOM_MEMBERSHIP, 1, ROSTER, 'presence', 'fields', 'other-server', 'bob', _shareField('bob'), JSON.stringify(changes), 16384))[1]).toBe('');
	}

	it('keeps a lock that a tab on another server holds, and clears it when that server is gone', async () => {
		const ann = open('ann'), bob = open('bob');
		open('cid');
		await settle();
		await bob.set({ 'lock:title': true, selection: range(1), typing: true });
		await elsewhere([['lock:title', 'true', 20], ['lock:far', 'true', 18]]);
		await settle();
		frames(ann);
		bob.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', selection: null, typing: null }]]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true, 'lock:far': true });
		open('bob');
		await settle(20_000);
		frames(ann);
		await settle(60_000);
		const sent = frames(ann);
		expect(sent.map(([event, data]) => [event, Object.keys(data).sort(), Object.values(data).filter((value) => value !== 'bob')]))
			.toEqual([['update', ['key', 'lock:far', 'lock:title'], [null, null]]]);
		expect(await late('later')).toEqual(BOB);
	});

	it('says nothing about a lock that a tab on another server holds, while a second tab stays here', async () => {
		const ann = open('ann'), first = open('bob');
		open('bob', false);
		await settle();
		await first.set({ 'lock:title': true, 'lock:here': true });
		await elsewhere([['lock:title', 'true', 20]]);
		await settle();
		frames(ann);
		first.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:here': null }]]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true });
	});

	it('sends nothing for the people of a dead server who hold no field', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:title': true });
		await elsewhere();
		await settle();
		frames(ann);
		await settle(90_000);
		expect(frames(ann)).toEqual([]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true });
	});

	it('clears a selection when the server that set it last lets go of it', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await elsewhere([['selection', JSON.stringify(range(7)), 40]]);
		await bob.set({ selection: range(1) });
		await settle();
		frames(ann);
		bob.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', selection: null }]]);
		expect(await late()).toEqual(BOB);
	});

	it('keeps fields when this server gets a new lease', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:title': true, selection: range(1) });
		await elsewhere([['lock:title', 'true', 20]]);
		await settle();
		frames(ann);
		redis.state.down = true;
		await settle(50_000);
		redis.state.down = false;
		await settle(90_000);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true, selection: range(1) });
		// The tab still holds them, under the new id.
		open('bob');
		await settle();
		frames(ann);
		bob.disconnect();
		await settle(6_000);
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:title': null, selection: null }]]);
		expect(await late('later')).toEqual(BOB);
	});

	it.each([['with what it had', false], ['empty', true]])('clears the fields of a tab that closed while Redis was away and came back %s', async (_name, empty) => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true });
		await second.set({ 'lock:body': true });
		await settle();
		redis.state.down = true;
		await settle(1_000);
		first.disconnect();
		await settle(8_000);
		if (empty) redis.flushall();
		redis.state.down = false;
		await settle(90_000);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true });
		expect(shown(ann)).toMatchObject({ 'lock:body': true });
		expect(shown(ann)['lock:title'] ?? null).toBeNull();
	});

	it('shows the fields of a member whose join Redis took only later', async () => {
		const ann = open('ann');
		await settle();
		redis.state.down = true;
		const bob = open('bob');
		await settle(100);
		bob.set({ 'lock:title': true });
		await settle(500);
		redis.state.down = false;
		await settle(10_000);
		expect(shown(ann)).toMatchObject({ ...BOB, 'lock:title': true });
		expect(frames(ann).filter(([event]) => event === 'join').at(-1)).toEqual(['join', { ...BOB, 'lock:title': true }]);
		expect(await late()).toEqual({ ...BOB, 'lock:title': true });
	});

	it('sends nothing after the leave when Redis answers the end of a tab only then', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true });
		redis.state.onRoom = async (op, run) => { const reply = run(); if (op.mode === 'fields') await new Promise((resolve) => setTimeout(resolve, 9_000)); return reply; };
		first.disconnect();
		await settle(6_000);
		second.disconnect();
		await settle(20_000);
		expect(frames(ann).at(-1)).toEqual(['leave', { key: 'bob' }]);
	});

	it('leaves nothing behind when the tab closes before Redis has answered', async () => {
		const ann = open('ann'), first = open('bob');
		open('bob', false);
		await settle();
		redis.state.onRoom = async (op, run) => { const reply = run(); if (op.mode === 'fields') await new Promise((resolve) => setTimeout(resolve, 7_000)); return reply; };
		first.set({ 'lock:title': true }).catch(() => {});
		await settle(10);
		first.disconnect();
		await settle(20_000);
		expect(shown(ann)).not.toHaveProperty('lock:title', true);
		expect(await late()).toEqual(BOB);
	});

	it('does not bring back a lock that a tab on another server has released', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:title': true, 'lock:body': true });
		await elsewhere([['lock:title']]);
		const version = Number(await redis.hget(ROSTER, '#'));
		env.platform.publish(PEOPLE, 'update', { key: 'bob', 'lock:title': null, __fieldVersion: version });
		await settle();
		// A lock on its way to Redis is set after the release.
		redis.state.onRoom = async (op, run) => { if (op.mode === 'fields') await new Promise((resolve) => setTimeout(resolve, 500)); return run(); };
		const setting = bob.set({ 'lock:new': true });
		await settle(10);
		env.platform.publish(PEOPLE, 'update', { key: 'bob', 'lock:new': null, __fieldVersion: version + 1 });
		await settle(1_000);
		await setting;
		redis.state.onRoom = null;
		// This server now writes everything it holds again.
		redis.state.down = true;
		await settle(50_000);
		redis.flushall();
		redis.state.down = false;
		await settle(90_000);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true, 'lock:new': true });
		expect(shown(ann)['lock:title'] ?? null).toBeNull();
	});

	it('orders the changes of each field when frames of two servers cross', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:title': true });
		const version = Number(await redis.hget(ROSTER, '#'));
		await settle();
		frames(ann);
		const receive = (fields, __fieldVersion) => env.platform.publish(PEOPLE, 'update', { key: 'bob', ...fields, __fieldVersion });
		receive({ 'lock:title': null }, version + 2);
		receive({ 'lock:title': true, 'lock:body': true }, version + 1);
		receive({ 'lock:body': true }, version - 5);
		expect(frames(ann)).toEqual([['update', { key: 'bob', 'lock:title': null }], ['update', { key: 'bob', 'lock:body': true }]]);
		// A list read later knows more than what comes in late.
		env.platform.publish(PEOPLE, 'resync', { __roomVersion: 1 });
		await settle(5_000);
		frames(ann);
		receive({ 'lock:old': true }, version - 1);
		expect(frames(ann)).toEqual([]);
	});

	it('puts a release into a list that was read before it', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:title': true, 'lock:body': true });
		const { hgetall } = redis;
		redis.hgetall = async (...args) => { const reply = await hgetall(...args); await new Promise((resolve) => setTimeout(resolve, 1_000)); return reply; };
		env.platform.publish(PEOPLE, 'resync', { __roomVersion: 1 });
		await settle(1_500);
		const loaded = Number(await redis.hget(ROSTER, '#'));
		redis.hgetall = hgetall;
		await bob.set({ 'lock:title': null });
		await settle(10_000);
		expect(ann.people.events.map(({ event }) => event)).toContain('set');
		expect(shown(ann)).toEqual({ ...BOB, 'lock:body': true });
		// The lock comes in late, after its release.
		env.platform.publish(PEOPLE, 'update', { key: 'bob', 'lock:title': true, __fieldVersion: loaded + 1 });
		expect(shown(ann)).toEqual({ ...BOB, 'lock:body': true });
	});

	it('lets no tab grow the entry of its user beyond 16 KB while Redis is away', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await elsewhere([['lock:far', JSON.stringify('v'.repeat(900)), 912]]);
		redis.state.down = true;
		for (let i = 0; i < 100; i++) await bob.set({ ['lock:' + i]: 'v'.repeat(900) });
		await settle(3_000);
		expect(Object.keys(shown(ann)).filter((name) => name.startsWith('lock:'))).toHaveLength(17);
		redis.state.down = false;
		await settle(20_000);
		const { key, data, ...fields } = await late();
		expect({ key, data }).toEqual(BOB);
		expect(fields).toHaveProperty('lock:far');
		expect(fields).toHaveProperty('lock:0');
		const size = Buffer.byteLength(JSON.stringify({ ...data, ...fields }));
		expect(size).toBeGreaterThan(15_000);
		expect(size).toBeLessThanOrEqual(16384);
	});

	const size = (entry) => Buffer.byteLength(JSON.stringify(Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null))));
	const locks = (count, value) => Object.fromEntries(Array.from({ length: count }, (_, i) => ['lock:' + value[0] + i, value]));

	it('collects no more with every outage', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:zero': true });
		for (let outage = 0; outage < 4; outage++) {
			redis.state.down = true;
			for (let i = 0; i < 30; i++) await bob.set({ ['lock:' + (9 - outage) + '-' + i]: 'v'.repeat(900) });
			await settle(1_000);
			expect(size(shown(ann))).toBeLessThanOrEqual(33_000);
			redis.state.down = false;
			await settle(60_000);
			const { fields } = _presenceRef.get('board:1\0bob');
			expect([...fields.values()].flat().reduce((sum, held) => sum + held.bytes, 0)).toBeLessThanOrEqual(16_384);
			const stored = await late('late' + outage);
			expect(size(stored)).toBeLessThanOrEqual(16_500);
			expect(shown(ann)).toEqual(stored);
			// What was there before the outages goes first.
			expect(stored).toHaveProperty('lock:zero', true);
			expect(stored).toHaveProperty('lock:9-0');
		}
		bob.disconnect();
	});

	it.each([['Redis was away', false], ['this server lost its lease', true]])('keeps a lock that fits after %s, although an older tab here still holds larger values', async (_name, lease) => {
		const ann = open('ann'), first = open('bob', false), second = open('bob', false);
		await settle();
		const large = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['lock:a' + i, 'v'.repeat(900)]));
		await first.set(large);
		await elsewhere(Object.keys(large).map((name) => [name, 'true', 14]));
		await otherServer(redis, 'presence', 'board:1', 'bob', 1, { leaseMs: 600_000 });
		await second.set({ 'lock:mine': 'm'.repeat(1_000) });
		await settle();
		expect(await late('before')).toHaveProperty('lock:mine');
		if (lease) redis.data.delete('__live-inst:leases');
		else redis.state.down = true;
		await settle(60_000);
		redis.state.down = false;
		await settle(60_000);
		const stored = await late();
		expect(stored).toHaveProperty('lock:mine', 'm'.repeat(1_000));
		expect(shown(ann)).toEqual(stored);
	});

	it('ends a lock with its tab that did not fit after an outage and was set again before Redis answered', async () => {
		const bob = open('bob');
		open('bob', false);
		await settle();
		await bob.set(locks(17, 'v'.repeat(900)));
		redis.state.down = true;
		await bob.set({ 'lock:zoe': 'z'.repeat(900) });
		await settle(3_000);
		let restores = 0;
		redis.state.onRoom = async (op, run) => {
			const reply = await run();
			if (op.mode === 'set' && ++restores === 1) await new Promise((resolve) => setTimeout(resolve, 2_000));
			return reply;
		};
		redis.state.down = false;
		while (!restores) await settle(100);
		bob.set({ 'lock:v0': null });
		bob.set({ 'lock:zoe': 'z'.repeat(900) });
		await settle(10_000);
		expect(await late()).toHaveProperty('lock:zoe');
		bob.disconnect();
		await settle(6_000);
		expect(await late('later')).toEqual(BOB);
	});

	it('keeps 16 KB when a tab closes after an outage and an older one held larger values', async () => {
		const ann = open('ann'), first = open('bob', false), second = open('bob', false), third = open('bob', false);
		await settle();
		const large = locks(12, 'v'.repeat(900));
		await first.set(large);
		await second.set(Object.fromEntries(Object.keys(large).map((name) => [name, true])));
		await settle();
		redis.state.down = true;
		await settle(60_000);
		redis.flushall();
		redis.state.down = false;
		await settle(60_000);
		await third.set(locks(12, 'w'.repeat(900)));
		await settle();
		second.disconnect();
		await settle(6_000);
		for (const entry of [await late(), shown(ann)]) expect(entry).toEqual({ ...BOB, ...large });
	});

	it('counts the largest value of the tabs that are left when the newest one closes', async () => {
		const ann = open('ann'), first = open('bob', false), second = open('bob', false), third = open('bob', false);
		await settle();
		const large = locks(12, 'v'.repeat(900)), names = Object.keys(large);
		await first.set(large);
		await second.set(Object.fromEntries(names.map((name) => [name, true])));
		await third.set(Object.fromEntries(names.map((name) => [name, 3])));
		third.disconnect();
		await settle(6_000);
		const fourth = open('bob', false);
		await settle();
		await fourth.set(locks(12, 'w'.repeat(900)));
		await settle();
		second.disconnect();
		await settle(6_000);
		for (const entry of [await late(), shown(ann)]) expect(entry).toEqual({ ...BOB, ...large });
	});

	it('shows what is stored when the values of an older tab do not fit any more', async () => {
		const ann = open('ann'), first = open('bob', false), second = open('bob', false), third = open('bob', false);
		await settle();
		const large = locks(12, 'v'.repeat(900)), names = Object.keys(large);
		await first.set(large);
		await second.set(Object.fromEntries(names.map((name) => [name, true])));
		await elsewhere(names.map((name) => [name, 'true', 14]));
		await elsewhere(names.map((name) => [name, false]));
		await third.set(locks(12, 'w'.repeat(900)));
		await settle();
		second.disconnect();
		await settle(6_000);
		const stored = await late();
		expect(size(stored)).toBeLessThanOrEqual(16_500);
		expect(shown(ann)).toEqual(stored);
	});

	it('refuses a lock whose name is half a surrogate pair, and keeps storing the others', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ 'lock:\ud800': true, 'lock:title': true });
		await settle();
		expect(shown(ann)).toEqual({ ...BOB, 'lock:title': true });
		expect(await late()).toEqual({ ...BOB, 'lock:title': true });
	});

	it('takes a lock that was released and taken again before Redis answered', async () => {
		const ann = open('ann'), first = open('bob'), second = open('bob');
		await settle();
		await first.set({ 'lock:title': true });
		await settle();
		// All answers arrive together, as in one packet.
		const { eval: run } = redis;
		let deliver;
		const packet = new Promise((resolve) => { deliver = resolve; });
		redis.eval = (...args) => { const reply = run(...args); return packet.then(() => reply); };
		const both = [first.set({ 'lock:title': null }), first.set({ 'lock:title': true }), second.set({ 'lock:body': null }), second.set({ 'lock:body': true })];
		await settle(100);
		redis.eval = run;
		deliver();
		await Promise.all(both);
		await settle();
		expect(await late()).toEqual({ ...BOB, 'lock:title': true, 'lock:body': true });
		first.disconnect();
		await settle(6_000);
		expect(await late('later')).toEqual({ ...BOB, 'lock:body': true });
		expect(shown(ann)['lock:title']).toBeNull();
	});

	it('does not bring back a released lock that Redis took only after an outage', async () => {
		const bob = open('bob');
		await settle();
		redis.state.down = true;
		await bob.set({ 'lock:title': true, 'lock:body': true });
		redis.state.down = false;
		await settle(10_000);
		await elsewhere([['lock:title']]);
		env.platform.publish(PEOPLE, 'update', { key: 'bob', 'lock:title': null, __fieldVersion: Number(await redis.hget(ROSTER, '#')) });
		redis.state.down = true;
		await settle(50_000);
		redis.flushall();
		redis.state.down = false;
		await settle(90_000);
		expect(await late()).toEqual({ ...BOB, 'lock:body': true });
	});

	it('takes a lock that fits, although an older tab here still holds larger values', async () => {
		const bob = open('bob');
		await settle();
		const names = Array.from({ length: 17 }, (_, i) => 'lock:' + i);
		await bob.set(Object.fromEntries(names.map((name) => [name, 'v'.repeat(900)])));
		await elsewhere(names.map((name) => [name, 'true', 14]));
		await bob.set({ 'lock:new': 'v'.repeat(1_000) });
		expect(await late()).toHaveProperty('lock:new');
	});

	it('forgets the fields of a user whom a forget store deleted within a minute, with the tab still open', async () => {
		const bob = open('bob');
		open('ann');
		await settle();
		await bob.set({ 'lock:secret-name': true, selection: { text: 'private' } });
		await redis.hdel(ROSTER, 'c:bob', 'd:bob');
		await settle(70_000);
		expect(JSON.stringify([...redis.data.get(ROSTER).value])).not.toMatch(/secret-name|private/);
		await settle(120_000);
		expect(await late()).toBeUndefined();
	});

	it('clears typing at once when the connection was closed with 4403 and the user stays on another server', async () => {
		const ann = open('ann'), bob = open('bob');
		await settle();
		await bob.set({ typing: true });
		await elsewhere();
		await settle();
		frames(ann);
		close(sockets.get('bob'), { platform: env.platform, code: 4403, subscriptions: new Set(['board:1', PEOPLE]) });
		await settle(100);
		expect(frames(ann)).toEqual([['update', { key: 'bob', typing: null }]]);
	});

	it('keeps the limit of an entry apart from what is stored about the servers', async () => {
		const bob = open('bob');
		await settle();
		const fields = {};
		for (let i = 0; i < 15; i++) fields['lock:' + i] = 'v'.repeat(1_000);
		const size = () => Buffer.byteLength(JSON.stringify({ name: 'bob', ...fields }));
		fields['lock:x'] = 'v'.repeat(900);
		fields['lock:y'] = '';
		fields['lock:y'] = 'v'.repeat(16384 - size());
		expect(size()).toBe(16384);
		await bob.set(fields);
		await settle();
		expect(await late()).toEqual({ ...BOB, ...fields });
		await bob.set({ 'lock:z': true });
		expect(await late('later')).toEqual({ ...BOB, ...fields });
		// A release goes through beside a value that does not fit.
		await bob.set({ 'lock:0': null, 'lock:big': 'v'.repeat(1_000), 'lock:bigger': 'v'.repeat(1_000) });
		delete fields['lock:0'];
		expect(await late('released')).toEqual({ ...BOB, ...fields });
		// What was refused is not written after an outage either.
		redis.state.down = true;
		await settle(50_000);
		redis.state.down = false;
		await settle(20_000);
		expect(await late('last')).toEqual({ ...BOB, ...fields });
	});
});
