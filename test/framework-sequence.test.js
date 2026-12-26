import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	live,
	realtime,
	__registerCron,
	__registerAggregate,
	_tickCron,
	_clearCron,
	_activateDerived,
	_resetAggregates,
	_prepareHmr,
	setCronPlatform,
	configureForget,
	_resetForget
} from '../src/server.js';
import { _throttles, _debounces } from '../src/server/publish-helpers.js';
import { state, _presenceRef } from '../src/server/state.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { _purgePresenceUser, _releaseCursorPublisherTopic } from '../src/server/presence.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { createTestEnv } from '../src/testing.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { enforceClusterPublishPolicy } from './helpers/cluster-publish-policy.js';
import { createRoomRedis } from './helpers/room-redis.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 30));
let env;
afterEach(() => { env?.cleanup(); env = undefined; });

describe('framework frames on a multi-worker adapter', () => {
	/** @param {number} totalWorkers */
	async function publishAs(totalWorkers) {
		const worker = new Worker(new URL('./helpers/cluster-publish-worker.mjs', import.meta.url), { workerData: { totalWorkers } });
		try {
			const [result] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) });
			return result;
		} finally { await worker.terminate(); }
	}

	it('delivers every form of publish without an option and keeps one worker as it was', async () => {
		const [one, two] = await Promise.all([publishAs(1), publishAs(2)]);
		for (const [workers, options] of [[one, undefined], [two, { seq: false }]]) {
			for (const [form, { ok, frames }] of Object.entries(workers.forms)) {
				expect(ok, form).toBe(true);
				const values = form === 'plain' ? [1, 2] : [form === 'transformed' ? 2 : 1];
				expect(frames, form).toEqual(values.map(value => [value, options]));
			}
			for (const [form, { ok, frames }] of Object.entries(workers.unwrapped)) {
				expect([ok, frames], 'without init: ' + form).toEqual([true, [[1, options]]]);
			}
			// Two events of one turn share a frame.
			expect(workers.plainFrames).toBe(2);
			expect(workers.reportsOfPlain).toEqual([]);
		}
		expect(one.explicit).toEqual([undefined, { seq: true }, { seq: 7 }, { seq: 7n, epoch: 3 }, { seq: false }, { seq: 7, relay: false }]);
		expect(two.explicit).toEqual([{ seq: false }, { seq: false }, { seq: false }, { seq: false, epoch: 3 }, { seq: false }, { seq: 7, relay: false }]);
		expect(one.reportsOfCounter).toEqual([]);
		expect(two.reportsOfCounter).toEqual(['publish.sequence.unrelayed']);
		// What numbers events above the adapter still sees that nobody chose.
		for (const { busNumbers } of [one, two]) {
			expect(busNumbers).toEqual({ toBus: [undefined], frames: [[1, { seq: 1, relay: false }]] });
		}
		expect(two.oversized).toMatchObject({ ok: false, code: 'VALIDATION', frames: [] });
		expect(two.oversized.error).toContain('9007199254740991');
	}, 20000);

	it('gives a page a replay cursor only where every worker gets the numbers', async () => {
		const [one, two] = await Promise.all([publishAs(1), publishAs(2)]);
		for (const { added, opened, resumed, beta } of [one.alone, one.withBus, two.withBus]) {
			expect(added.frames).toEqual([['new', expect.objectContaining({ seq: 1, epoch: 9 })]]);
			expect(opened).toMatchObject({ data: ['loaded'], seq: 1, epoch: 9 });
			expect(resumed).toMatchObject({ replay: true, data: [{ seq: 1, data: 'new' }] });
			expect(beta).toMatchObject({ replay: true, seq: 1, data: [{ seq: 1, data: true }] });
		}
		// Without a bus the event still arrives, and a reconnect loads the list.
		const { added, opened, resumed, beta } = two.alone;
		expect(added).toMatchObject({ ok: true, frames: [['new', { seq: false, epoch: 9 }]] });
		for (const answer of [opened, resumed]) {
			expect(answer).toMatchObject({ ok: true, data: ['loaded'] });
			expect(answer.replay).not.toBe(true);
			expect(answer.seq).toBeUndefined();
			expect(answer.epoch).toBeUndefined();
		}
		expect(beta).toMatchObject({ ok: true, data: true });
		expect(beta.seq).toBeUndefined();
		expect(one.reports).not.toContain('publish.sequence.unrelayed');
		expect(two.reports.filter(event => event === 'publish.sequence.unrelayed')).toHaveLength(1);
		// A stream whose last event wins is reported when it is declared, once.
		expect(one.ordering).toEqual({ ofOrdered: 0, ofFlag: 0, ofUnordered: 0 });
		expect(two.ordering).toEqual({ ofOrdered: 0, ofFlag: 1, ofUnordered: 1 });
	}, 20000);

	it('delivers user signals without a per-worker sequence counter', () => {
		const platform = mockPlatform();
		enforceClusterPublishPolicy(platform);
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		expect(ctx.signal('alice', 'notice', { unread: 2 })).toBe(true);
		expect(platform.published).toEqual([{
			topic: '__signal:alice', event: 'notice', data: { unread: 2 }, options: { seq: false }
		}]);
	});

	it('delivers room membership, cursor, presence fields and reactions to peers', async () => {
		env = createTestEnv();
		enforceClusterPublishPolicy(env.platform);
		env.register('collab', { board: live.multiplayer({
			topic: (ctx, id) => 'board:' + id, topicArgs: 1,
			init: async () => [], presence: ctx => ({ name: ctx.user.name }),
			cursors: true, typing: true, reactions: true, owner: true,
			actions: {
				handoff: (ctx, id, to) => ctx.transferOwner(to),
				write: ctx => ctx.publish('created', { id: 'note' })
			}
		}) });
		const alice = env.connect({ id: 'alice', name: 'Alice' });
		const bob = env.connect({ id: 'bob', name: 'Bob' });
		const roster = bob.subscribe('collab/board/__presence', 'a');
		const cursors = bob.subscribe('collab/board/__cursors', 'a');
		const reactions = bob.subscribe('collab/board/__reactions', 'a');
		const owner = bob.subscribe('collab/board/__owner', 'a');
		await settle();
		const data = alice.subscribe('collab/board/__data', 'a');
		await settle();
		expect(roster.value.map(row => row.key)).toEqual(['alice']);
		expect(owner.value.key).toBe('alice');
		await alice.call('collab/board/__action/write', 'a');
		await settle();
		expect(data.value).toEqual([{ id: 'note' }]);
		await alice.call('collab/board/__cursor/move', 'a', { x: 4, y: 8 });
		await alice.call('collab/board/__presence/update', 'a', { typing: true });
		await alice.call('collab/board/__reaction/emit', 'a', 'wave');
		await settle();
		expect(cursors.value).toEqual([expect.objectContaining({ key: 'alice', x: 4, y: 8 })]);
		expect(roster.value).toEqual([expect.objectContaining({ key: 'alice', typing: true })]);
		expect(reactions.value).toEqual([expect.objectContaining({ key: 'alice', token: 'wave' })]);
		bob.subscribe('collab/board/__data', 'a');
		await settle();
		await alice.call('collab/board/__action/handoff', 'a', 'bob');
		await settle();
		expect(owner.value).toEqual({ key: 'bob', reason: 'transferred' });
		await _purgePresenceUser(env.platform, null, 'bob', _getCtxHelpers(env.platform).publish);
		await settle();
		expect(roster.value.map(row => row.key)).toEqual(['alice']);
		expect(owner.value.key).toBe('alice');
	});

	it('delivers feature flag values without a replay extension', async () => {
		env = createTestEnv();
		enforceClusterPublishPolicy(env.platform);
		const enabled = live.flag('feature:enabled', false);
		env.register('flags', { enabled });
		const value = env.connect({ id: 'alice' }).subscribe('flags/enabled');
		await settle();
		expect(value.value).toBe(false);
		enabled.set(true);
		await settle();
		expect(value.value).toBe(true);
	});
});

describe('framework-owned publishes declare no sequence', () => {
	const optionsFor = (platform, topic) => platform.published.filter(p => p.topic === topic).map(p => p.options);

	afterEach(() => {
		_clearCron();
		setCronPlatform(null);
		_resetAggregates();
		_prepareHmr();
		_throttles.clear();
		_debounces.clear();
		vi.useRealTimers();
		resetRuntimeEnv();
	});

	function enforcedPlatform() {
		const platform = mockPlatform();
		enforceClusterPublishPolicy(platform);
		return platform;
	}

	it('publishes a cron tick result', async () => {
		// Registering arms the real timer for the next minute. Half a minute away,
		// it cannot publish a second tick before the assertion.
		const minute = Math.floor(Date.now() / 60_000) * 60_000;
		setRuntimeEnv({ clock: { wallEpoch: () => minute + 30_000 } });
		const platform = enforcedPlatform();
		setCronPlatform(platform);
		__registerCron('seq/tick', live.cron('* * * * *', 'seq:cron', () => ({ n: 1 })));
		await _tickCron();
		await settle();
		expect(optionsFor(platform, 'seq:cron')).toEqual([{ seq: false }]);
	});

	for (const debounce of [0, 20]) {
		it('publishes aggregate recomputes and window boundaries (debounce ' + debounce + ')', async () => {
			vi.useFakeTimers();
			const platform = enforcedPlatform();
			const reducers = { count: { init: () => 0, reduce: acc => acc + 1 } };
			__registerAggregate('seq/agg', live.aggregate('seq:src', reducers, { topic: 'seq:agg', debounce }));
			__registerAggregate('seq/win', live.aggregate('seq:src', reducers, {
				topic: 'seq:win', debounce, windows: { m: { type: 'tumbling', period: 'minute' } }
			}));
			_activateDerived(platform);
			setCronPlatform(platform);
			platform.publish('seq:src', 'add', {}, { seq: false });
			await vi.advanceTimersByTimeAsync(debounce);
			expect(optionsFor(platform, 'seq:agg')).toEqual([{ seq: false }]);
			expect(optionsFor(platform, 'seq:win:m')).toEqual([{ seq: false }]);
			// The window boundary publishes from its own timer.
			await vi.advanceTimersByTimeAsync(60_000);
			expect(optionsFor(platform, 'seq:win:m').length).toBeGreaterThan(1);
			expect(optionsFor(platform, 'seq:win:m').every(o => o?.seq === false && o?.relay === undefined)).toBe(true);
		});
	}

	it('publishes the clean value of an aggregate reset by erasure', async () => {
		const platform = enforcedPlatform();
		const reducers = { users: { init: () => ({}), reduce: (acc, _event, value) => ({ ...acc, [value.id]: true }) } };
		__registerAggregate('seq/erase', live.aggregate('seq:people', reducers, { topic: 'seq:erase', forget: 'reset' }));
		_activateDerived(platform);
		setCronPlatform(platform);
		configureForget({ platform, store: { purgeUser: async () => 0 } });
		try {
			platform.publish('seq:people', 'added', { id: 'alice' }, { seq: false });
			await live.forget('alice', { tenantId: null });
			expect(platform.published.filter(p => p.topic === 'seq:erase').map(p => [p.data, p.options]))
				.toEqual([[{ users: { alice: true } }, { seq: false }], [{ users: {} }, { seq: false, relay: false }]]);
		} finally {
			_resetForget();
		}
	});

	for (const debounce of [0, 20]) {
		it('delivers derived recomputes (debounce ' + debounce + ')', async () => {
			let value = 0;
			env = createTestEnv();
			enforceClusterPublishPolicy(env.platform);
			env.register('stats', { total: live.derived(['seq:source'], () => value, { debounce }) });
			const stream = env.connect().subscribe('stats/total');
			await stream.waitFor(v => v === 0);
			value = 5;
			env.platform.publish('seq:source', 'set', 5, { seq: false });
			await stream.waitFor(v => v === 5);
		});
	}

	it('delivers invalidateOn reloads', async () => {
		let loads = 0;
		env = createTestEnv();
		enforceClusterPublishPolicy(env.platform);
		env.register('feed', {
			read: live.stream('seq:feed', async () => ({ loads: ++loads }), { merge: 'set', invalidateOn: 'seq:control' }),
			touch: live(ctx => ctx.publish('seq:control', 'changed', {}, { seq: false }))
		});
		const client = env.connect();
		const stream = client.subscribe('feed/read');
		await stream.waitFor(v => v?.loads === 1);
		await client.call('feed/touch');
		await stream.waitFor(v => v?.loads === 2);
	});

	it('delivers staleAfterMs reloads', async () => {
		vi.useFakeTimers();
		let loads = 0;
		env = createTestEnv();
		enforceClusterPublishPolicy(env.platform);
		env.register('feed', { read: live.stream('seq:stale', async () => ({ loads: ++loads }), { merge: 'set', staleAfterMs: 1000 }) });
		const stream = env.connect().subscribe('feed/read');
		await vi.advanceTimersByTimeAsync(0);
		expect(stream.value).toEqual({ loads: 1 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(stream.value).toEqual({ loads: 2 });
	});

	it('publishes inbound webhook events', async () => {
		const platform = enforcedPlatform();
		const hook = live.webhook('seq:payments', {
			verify: ({ body }) => JSON.parse(body),
			transform: event => ({ event: 'paid', data: event })
		});
		expect(await hook.handle({ body: '{"id":1}', headers: {}, platform })).toMatchObject({ status: 200 });
		expect(optionsFor(platform, 'seq:payments')).toEqual([{ seq: false }]);
	});

	it('publishes throttled leading and trailing edges', async () => {
		vi.useFakeTimers();
		const platform = enforcedPlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publishThrottled('seq:throttle', 'set', 1, 50);
		ctx.publishThrottled('seq:throttle', 'set', 2, 50);
		await vi.advanceTimersByTimeAsync(50);
		expect(platform.published.filter(p => p.topic === 'seq:throttle').map(p => [p.data, p.options]))
			.toEqual([[1, { seq: false }], [2, { seq: false }]]);
	});

	it('publishes debounced trailing edges', async () => {
		vi.useFakeTimers();
		const platform = enforcedPlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publishDebounced('seq:debounce', 'set', 1, 50);
		ctx.publishDebounced('seq:debounce', 'set', 2, 50);
		await vi.advanceTimersByTimeAsync(50);
		expect(platform.published.filter(p => p.topic === 'seq:debounce').map(p => [p.data, p.options]))
			.toEqual([[2, { seq: false }]]);
	});

	it('publishes immediately at throttle and debounce capacity', () => {
		const platform = enforcedPlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		for (let i = 0; i < 5000; i++) {
			_throttles.set('fill' + i, { timer: null });
			_debounces.set('fill' + i, { timer: null });
		}
		ctx.publishThrottled('seq:full', 'set', 1, 50);
		ctx.publishDebounced('seq:full', 'set', 2, 50);
		expect(platform.published.filter(p => p.topic === 'seq:full').map(p => [p.data, p.options]))
			.toEqual([[1, { seq: false }], [2, { seq: false }]]);
	});
});

describe('room frames on a multi-worker adapter', () => {
	afterEach(() => vi.useRealTimers());

	for (const redis of [false, true]) {
		it('delivers rooms list created, updated and deleted deltas (' + (redis ? 'redis' : 'single replica') + ')', async () => {
			env = createTestEnv();
			if (redis) env.platform.redis = createRoomRedis();
			enforceClusterPublishPolicy(env.platform);
			env.register('lobby', { room: live.room({ topic: (ctx, id) => 'seq-room:' + id, topicArgs: 1, init: async () => [], enumerable: true }) });
			const lobby = env.connect({ id: 'viewer' }).subscribe('lobby/room/__rooms');
			await settle();
			const alice = env.connect({ id: 'alice' });
			const bob = env.connect({ id: 'bob' });
			alice.subscribe('lobby/room/__data', 'a');
			await settle();
			expect(lobby.value).toEqual([expect.objectContaining({ topic: 'seq-room:a', count: 1 })]);
			bob.subscribe('lobby/room/__data', 'a');
			await settle();
			expect(lobby.value).toEqual([expect.objectContaining({ topic: 'seq-room:a', count: 2 })]);
			bob.disconnect();
			await settle();
			expect(lobby.value).toEqual([expect.objectContaining({ topic: 'seq-room:a', count: 1 })]);
			alice.disconnect();
			await settle();
			expect(lobby.value).toEqual([]);
		});
	}

	it('delivers the presence leave after the grace period', async () => {
		vi.useFakeTimers();
		env = createTestEnv();
		enforceClusterPublishPolicy(env.platform);
		env.register('chat', { room: live.room({ topic: (ctx, id) => 'seq-chat:' + id, topicArgs: 1, init: async () => [], presence: ctx => ({ name: ctx.user.id }) }) });
		const bob = env.connect({ id: 'bob' });
		const roster = bob.subscribe('chat/room/__presence', 'a');
		const alice = env.connect({ id: 'alice' });
		alice.subscribe('chat/room/__data', 'a');
		await vi.advanceTimersByTimeAsync(10);
		expect(roster.value.map(row => row.key)).toEqual(['alice']);
		alice.disconnect();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(roster.value).toEqual([]);
	});

	it('delivers the presence leave of a departing member evicted at the presence cap', async () => {
		vi.useFakeTimers();
		_presenceRef.clear();
		const cap = state.maxPresenceRef;
		state.maxPresenceRef = 1;
		try {
			env = createTestEnv();
			enforceClusterPublishPolicy(env.platform);
			env.register('chat', { room: live.room({ topic: (ctx, id) => 'seq-cap:' + id, topicArgs: 1, init: async () => [], presence: ctx => ({ name: ctx.user.id }) }) });
			const bob = env.connect({ id: 'bob' });
			const roster = bob.subscribe('chat/room/__presence', 'a');
			const alice = env.connect({ id: 'alice' });
			alice.subscribe('chat/room/__data', 'a');
			await vi.advanceTimersByTimeAsync(10);
			expect(roster.value.map(row => row.key)).toEqual(['alice']);
			alice.disconnect();
			await vi.advanceTimersByTimeAsync(0);
			// A newcomer in another room needs the slot, so alice's grace ends early.
			env.connect({ id: 'carol' }).subscribe('chat/room/__data', 'b');
			await vi.advanceTimersByTimeAsync(10);
			expect(roster.value).toEqual([]);
		} finally {
			state.maxPresenceRef = cap;
			state.presenceRefWarnFired = false;
			await vi.advanceTimersByTimeAsync(10_000);
		}
	});

	it('evicting a grace-period entry runs the evicted room onLeave and tenant-scoped onOwnerChange, never the evicting room callbacks', async () => {
		vi.useFakeTimers();
		_presenceRef.clear();
		const cap = state.maxPresenceRef;
		state.maxPresenceRef = 1;
		_setTenantResolver((u) => u?.org ?? null);
		const roomALeaves = [];
		const roomBLeaves = [];
		const roomAOwnerChanges = [];
		const roomBOwnerChanges = [];
		try {
			env = createTestEnv({ hooks: realtime({ subscribe: () => true }) });
			env.register('rooms', {
				roomA: live.room({
					topic: (_ctx, id) => 'room-a:' + id,
					topicArgs: 1,
					init: async () => [],
					presence: (ctx) => ({ name: ctx.user.id }),
					owner: true,
					onOwnerChange: (info) => roomAOwnerChanges.push(info),
					onLeave: (ctx, topic) => roomALeaves.push({ user: ctx.user.id, tenantId: ctx.tenantId, topic })
				}),
				roomB: live.room({
					topic: (_ctx, id) => 'room-b:' + id,
					topicArgs: 1,
					init: async () => [],
					presence: (ctx) => ({ name: ctx.user.id }),
					owner: true,
					onOwnerChange: (info) => roomBOwnerChanges.push(info),
					onLeave: (ctx, topic) => roomBLeaves.push({ user: ctx.user.id, tenantId: ctx.tenantId, topic })
				})
			});

			const alice = env.connect({ id: 'alice', org: 'tenantA' });
			alice.subscribe('rooms/roomA/__data', 'one');
			await vi.advanceTimersByTimeAsync(10);
			expect(roomAOwnerChanges).toEqual([{ topic: 'room-a:one', owner: 'alice', previous: null, reason: 'claimed' }]);

			// Alice disconnects cleanly -> enters 5s grace period in _presenceRef.
			alice.disconnect();
			await vi.advanceTimersByTimeAsync(0);
			expect(roomALeaves).toEqual([]);

			// Bob in Tenant B joins Room B at cap=1 -> evicts Alice's Room A grace entry.
			const bob = env.connect({ id: 'bob', org: 'tenantB' });
			bob.subscribe('rooms/roomB/__data', 'two');
			await vi.advanceTimersByTimeAsync(10);

			// Room A's own onLeave ran with Tenant A's ctx (never Room B's onLeave or Tenant B's ctx).
			expect(roomBLeaves).toEqual([]);
			expect(roomALeaves).toHaveLength(1);
			expect(roomALeaves[0]).toMatchObject({ user: 'alice', tenantId: 'tenantA' });
			expect(roomALeaves[0].topic).toContain('room-a:one');

			// Room A's onOwnerChange received the stripped logical topic (never raw @t/tenantA/...).
			expect(roomAOwnerChanges).toEqual([
				{ topic: 'room-a:one', owner: 'alice', previous: null, reason: 'claimed' },
				{ topic: 'room-a:one', owner: null, previous: 'alice', reason: 'vacated' }
			]);
			expect(roomBOwnerChanges).toEqual([
				{ topic: 'room-b:two', owner: 'bob', previous: null, reason: 'claimed' }
			]);
		} finally {
			_resetTenantResolver();
			_presenceRef.clear();
			_resetOwnerForTests();
			state.maxPresenceRef = cap;
			state.presenceRefWarnFired = false;
			await vi.advanceTimersByTimeAsync(10_000);
			vi.useRealTimers();
		}
	});

	it('caps cursor-only publishers per socket and to 25% of maxPresenceRef while releasing slots on unsubscribe', async () => {
		const cap = state.maxPresenceRef;
		_presenceRef.clear();
		try {
			const cursorsOnly = live.multiplayer({
				topic: (_ctx, id) => 'pad:' + id,
				topicArgs: 1,
				init: async () => [],
				cursors: true
			});

			// 1. Per-socket cap (64) bounds distinct cursor-only rooms per connection (both move and reportViewport).
			const published = [];
			const platform = mockPlatform();
			const floodWs = mockWs({ id: 'flood' });
			const floodCtx = { user: { id: 'flood' }, ws: floodWs, platform, publish: (t) => published.push(t) };
			for (let i = 0; i < 80; i++) {
				if (i % 2 === 0) await cursorsOnly.__cursorMove(floodCtx, 'r-' + i, { x: 1, y: 2 });
				else await cursorsOnly.__cursorReportViewport(floodCtx, 'r-' + i, { x: 0, y: 0, width: 100, height: 100 });
			}
			expect(published).toHaveLength(64);
			expect(_presenceRef.cursorPublisherCount).toBe(64);

			// 2. Releasing a room topic on unsubscribe frees the slot immediately so an SPA switching > 64 rooms is never locked out.
			_releaseCursorPublisherTopic(floodWs, 'pad:r-0:cursors', platform);
			await settle();
			expect(_presenceRef.cursorPublisherCount).toBe(63);
			await cursorsOnly.__cursorMove(floodCtx, 'r-next', { x: 3, y: 4 });
			expect(published).toHaveLength(65);
			expect(_presenceRef.cursorPublisherCount).toBe(64);

			// 3. Global cursor-only share cap (25% of maxPresenceRef) prevents cursor floods from starving presence/owner rooms.
			_presenceRef.clear();
			state.maxPresenceRef = 12; // 25% share = 3 cursor-only refs, 9 reserved for presence/owner.
			let admitted = 0;
			for (let i = 0; i < 10; i++) {
				const ctx = { user: { id: 'c' + i }, ws: mockWs({ id: 'c' + i }), platform, publish: () => { admitted++; } };
				await cursorsOnly.__cursorMove(ctx, 'room-' + i, { x: i, y: i });
			}
			expect(admitted).toBe(3);
			expect(_presenceRef.cursorPublisherCount).toBe(3);
			expect(_presenceRef.size).toBe(3);
		} finally {
			_presenceRef.clear();
			state.maxPresenceRef = cap;
			state.presenceRefWarnFired = false;
		}
	});
});
