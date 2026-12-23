import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _presenceRef } from '../src/server/state.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createRoomRedis, otherServer } from './helpers/room-redis.js';

// What the presence function of a room returns reaches every viewer: the data of
// the newest connection counts, and data that cannot be sent stays out.

describe.each([['one server', false], ['platform.redis', true]])('presence data of a room with %s', (_name, shared) => {
	let env, redis, board, plain;
	const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
	const open = (path, user, watch = true) => {
		const tab = env.connect(user);
		tab.data = tab.subscribe(path + '/__data', '1');
		if (watch) tab.people = tab.subscribe(path + '/__presence', '1');
		return tab;
	};
	const shows = (tab) => Object.fromEntries((tab.people.value ?? []).map(({ key, data }) => [key, data]));

	beforeEach(() => {
		vi.useFakeTimers();
		env = createTestEnv();
		if (shared) redis = env.platform.redis = createRoomRedis();
		board = live.multiplayer({
			topic: (ctx, id) => 'board:' + id, topicArgs: 1, init: async () => [],
			presence: (ctx) => ({ name: ctx.user.name, ...(ctx.user.color && { color: ctx.user.color }) }),
			typing: true, locks: ['title'], selections: true
		});
		plain = live.room({
			topic: (ctx, id) => 'plain:' + id, topicArgs: 1, init: async () => [],
			presence: (ctx) => { if (ctx.user.fail) throw new Error('secret of ' + ctx.user.id); return ctx.user.value ?? { name: ctx.user.id }; }
		});
		env.register('app', { board, plain });
	});
	afterEach(() => {
		env.cleanup();
		for (const ref of _presenceRef.values()) if (ref.timer) clearTimeout(ref.timer);
		_presenceRef.clear();
		_resetOwnerForTests();
		vi.useRealTimers();
	});

	it('shows the new name everywhere after a reload', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		const old = open('app/board', { id: 'bob', name: 'Bob', color: 'red' });
		await settle();
		expect(shows(ann).bob).toEqual({ name: 'Bob', color: 'red' });
		old.disconnect();
		await settle(300);
		const bob = open('app/board', { id: 'bob', name: 'Robert' });
		await settle(1_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		for (const tab of [ann, bob, late]) expect(shows(tab)).toEqual({ ann: { name: 'Ann' }, bob: { name: 'Robert' }, ...(tab.people.value.length === 3 && { cid: { name: 'Cid' } }) });
	});

	it('takes the data of a second tab and keeps selection, lock and typing', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		const first = open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		await first.call('app/board/__presence/update', '1', { selection: { start: 1, end: 3 }, 'lock:title': true, typing: true });
		await settle();
		const held = { selection: { start: 1, end: 3 }, 'lock:title': true };
		expect(ann.people.value.find(({ key }) => key === 'bob')).toMatchObject({ ...held, typing: true, data: { name: 'Bob' } });
		const second = open('app/board', { id: 'bob', name: 'Robert' });
		await settle(1_000);
		expect(ann.people.value.find(({ key }) => key === 'bob')).toMatchObject({ ...held, typing: true, data: { name: 'Robert' } });
		for (const tab of [second, open('app/board', { id: 'cid', name: 'Cid' })]) {
			await settle();
			expect(tab.people.value.find(({ key }) => key === 'bob')).toEqual({ key: 'bob', ...held, data: { name: 'Robert' } });
		}
	});

	it('sends and stores nothing when the data is the same', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		const first = open('app/board', { id: 'bob', name: 'Bob', color: 'red' });
		await settle();
		await first.call('app/board/__presence/update', '1', { selection: { start: 1, end: 3 } });
		await settle();
		ann.people.events.length = 0;
		const version = () => redis.data.get('__live-presence:board:1').value.get('#');
		const before = shared && version();
		open('app/board', { id: 'bob', name: 'Bob', color: 'red' }, false);
		await settle(1_000);
		expect(ann.people.events).toEqual([]);
		if (shared) expect(version()).toBe(before);
	});

	it.each([
		['a BigInt', { name: 'Evelyn', dbId: 90210n }, 'dbId'],
		['a cycle', (() => { const value = { name: 'Evelyn' }; value.self = value; return value; })(), 'self'],
		['a function', () => 1, null]
	])('leaves out a member whose data is %s, and says where', async (_what, value, location) => {
		const events = [];
		const restore = setOperationalEventSink((record) => events.push(record));
		const ann = open('app/plain', { id: 'ann' });
		await settle();
		const eve = open('app/plain', { id: 'eve', value });
		await settle();
		const dan = open('app/plain', { id: 'dan' });
		await settle(1_000);
		restore();
		expect(eve.data.value).toEqual([]);
		for (const tab of [ann, eve, dan]) {
			expect(tab.people.error ?? null).toBe(null);
			expect(Object.keys(shows(tab)).sort()).toEqual(['ann', 'dan']);
		}
		const failed = events.filter(({ event }) => event === 'room.presence.failed');
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({ severity: 'error', attributes: { path: 'app/plain', ...(location && { location }) } });
		expect(JSON.stringify(failed)).not.toMatch(/Evelyn|90210|"eve"/);
		expect(events.map(({ event }) => event)).not.toContain('publish.deferred.failed');
		if (shared) expect(JSON.stringify([...redis.data.get('__live-presence:plain:1').value])).not.toContain('eve');
	});

	it('reports a presence function that throws, and keeps the member of the other tab', async () => {
		const events = [];
		const restore = setOperationalEventSink((record) => events.push(record));
		const ann = open('app/plain', { id: 'ann' });
		open('app/plain', { id: 'bob' });
		await settle();
		open('app/plain', { id: 'bob', fail: true });
		open('app/plain', { id: 'eve', fail: true });
		await settle(1_000);
		restore();
		expect(Object.keys(shows(ann)).sort()).toEqual(['ann', 'bob']);
		const failed = events.filter(({ event }) => event === 'room.presence.failed');
		expect(failed).toHaveLength(2);
		expect(JSON.stringify(failed)).not.toMatch(/secret|"eve"|"bob"/);
	});

	if (shared) it('shows the newest name of a user whose older tab is on another server, also when Redis was away at the join', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		await settle();
		await otherServer(redis, 'presence', 'board:1', 'bob', 1, { data: '{"name":"Bob"}', leaseMs: 600_000 });
		redis.state.down = true;
		open('app/board', { id: 'bob', name: 'Robert' });
		await settle(3_000);
		redis.state.down = false;
		await settle(20_000);
		expect(shows(ann).bob).toEqual({ name: 'Robert' });
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		expect(shows(late).bob).toEqual({ name: 'Robert' });
	});

	if (shared) it('keeps the newest name when the server of the older tab writes first after Redis came back empty', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		// The newer tab is on another server.
		env.platform.publish('board:1:presence', 'update', { key: 'bob', data: { name: 'Robert' }, __roomVersion: Number(await redis.hget('__live-presence:board:1', '#')) + 1 });
		await settle();
		expect(shows(ann).bob).toEqual({ name: 'Robert' });
		redis.state.down = true;
		await settle(60_000);
		redis.flushall();
		redis.state.down = false;
		await settle(60_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		expect(shows(late).bob).toEqual({ name: 'Robert' });
	});

	if (shared) it('writes the newest data again after Redis came back empty', async () => {
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		open('app/board', { id: 'bob', name: 'Robert' });
		await settle(1_000);
		redis.state.down = true;
		await settle(60_000);
		redis.flushall();
		redis.state.down = false;
		await settle(60_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		expect(shows(late).bob).toEqual({ name: 'Robert' });
	});

	if (shared) it('sends only the newest of the names Redis did not take', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		redis.state.down = true;
		open('app/board', { id: 'bob', name: 'Robert' }, false);
		await settle(1_000);
		open('app/board', { id: 'bob', name: 'Rob' }, false);
		await settle(2_000);
		redis.state.down = false;
		ann.people.events.length = 0;
		await settle(20_000);
		expect(ann.people.events.filter(({ event }) => event === 'update').map(({ data }) => data.data)).toEqual([{ name: 'Rob' }]);
		expect(shows(ann).bob).toEqual({ name: 'Rob' });
	});

	if (shared) it('keeps the newest name when Redis goes away right after it took the one before', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		let writes = 0;
		redis.state.onRoom = async (op, run) => {
			if (op.mode !== 'data') return run();
			if (++writes === 1) {
				const reply = run();
				await new Promise((resolve) => setTimeout(resolve, 20));
				return reply;
			}
			if (writes > 2) return run();
			await new Promise((resolve) => setTimeout(resolve, 50));
			redis.state.down = true;
			throw new Error('Connection is closed.');
		};
		open('app/board', { id: 'bob', name: 'Robert' }, false);
		open('app/board', { id: 'bob', name: 'Bobby' }, false);
		await settle(20_000);
		expect(redis.state.down).toBe(true);
		redis.state.down = false;
		await settle(60_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		for (const tab of [ann, late]) expect(shows(tab).bob).toEqual({ name: 'Bobby' });
	});

	if (shared) it('takes over the data of a newer tab on another server', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		const bob = open('app/board', { id: 'bob', name: 'b'.repeat(16_000) });
		await settle();
		await bob.call('app/board/__presence/update', '1', { 'lock:title': 'v'.repeat(900) });
		await settle();
		expect(ann.people.value.find(({ key }) => key === 'bob')).not.toHaveProperty('lock:title');
		redis.state.down = true;
		open('app/board', { id: 'bob', name: 'c'.repeat(16_000) }, false);
		await settle(100);
		await bob.call('app/board/__presence/update', '1', { 'lock:title': 'v'.repeat(900) });
		env.platform.publish('board:1:presence', 'update', { key: 'bob', data: { name: 'Robert' }, __roomVersion: Date.now() + 1 });
		await settle(20_000);
		// The large name does not count any more.
		await bob.call('app/board/__presence/update', '1', { 'lock:title': 'v'.repeat(900) });
		await settle();
		expect(ann.people.value.find(({ key }) => key === 'bob')).toHaveProperty('lock:title');
		redis.state.down = false;
		// Neither the tab that waited for Redis nor a restore brings the older data back.
		await settle(60_000);
		redis.flushall();
		await settle(120_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		for (const tab of [ann, late]) expect(shows(tab).bob).toEqual({ name: 'Robert' });
	});

	if (shared) it('takes over a newer name from another server after it has stored one of its own', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		open('app/board', { id: 'bob', name: 'Robert' }, false);
		await settle(100);
		env.platform.publish('board:1:presence', 'update', { key: 'bob', data: { name: 'Bobby' }, __roomVersion: Number(await redis.hget('__live-presence:board:1', '#')) + 1 });
		await settle();
		redis.state.down = true;
		await settle(60_000);
		redis.flushall();
		redis.state.down = false;
		await settle(60_000);
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		for (const tab of [ann, late]) expect(shows(tab).bob).toEqual({ name: 'Bobby' });
	});

	if (shared) it('keeps a selection the presence function returned', async () => {
		const start = { start: 0 };
		env.register('app', { picks: live.multiplayer({
			topic: (ctx, id) => 'picks:' + id, topicArgs: 1, init: async () => [], selections: true,
			presence: (ctx) => ({ name: ctx.user.name, selection: start })
		}) });
		const ann = open('app/picks', { id: 'ann', name: 'Ann' });
		open('app/picks', { id: 'bob', name: 'Bob' });
		await settle();
		open('app/picks', { id: 'bob', name: 'Robert' });
		await settle(100);
		redis.flushall();
		await settle(120_000);
		const late = open('app/picks', { id: 'cid', name: 'Cid' });
		await settle();
		expect(late.people.value.find(({ key }) => key === 'bob')).toEqual({ key: 'bob', data: { name: 'Robert' }, selection: start });
		expect(shows(ann).bob).toEqual({ name: 'Robert' });
	});

	it('counts the newest data towards the size of the entry', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		const tab = open('app/board', { id: 'bob', name: 'b'.repeat(16_000) });
		await tab.call('app/board/__presence/update', '1', { 'lock:title': true });
		await settle();
		await tab.call('app/board/__presence/update', '1', { selection: { text: 's'.repeat(900) } });
		await settle(1_000);
		const bob = ann.people.value.find(({ key }) => key === 'bob');
		expect(bob).toHaveProperty('lock:title', true);
		expect(bob).not.toHaveProperty('selection');
	});

	it('shows a new tab its own data at once', async () => {
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		if (shared) redis.state.onRoom = async (_op, run) => { await new Promise((resolve) => setTimeout(resolve, 2_000)); return run(); };
		const tab = open('app/board', { id: 'bob', name: 'Robert' });
		await settle(100);
		expect(shows(tab)).toEqual({ bob: { name: 'Robert' } });
	});

	if (shared) it('brings new data to Redis that it did not take at first', async () => {
		const ann = open('app/board', { id: 'ann', name: 'Ann' });
		open('app/board', { id: 'bob', name: 'Bob' });
		await settle();
		redis.state.down = true;
		const again = open('app/board', { id: 'bob', name: 'Robert' }, false);
		await settle(12_000);
		expect(again.data.value).toEqual([]);
		expect(shows(ann).bob).toEqual({ name: 'Bob' });
		redis.state.down = false;
		await settle(8_000);
		expect(shows(ann).bob).toEqual({ name: 'Robert' });
		const late = open('app/board', { id: 'cid', name: 'Cid' });
		await settle();
		expect(shows(late).bob).toEqual({ name: 'Robert' });
	});
});
