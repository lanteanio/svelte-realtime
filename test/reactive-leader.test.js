import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	__registerAggregate,
	__registerDerived,
	__registerEffect,
	__registerWebhookOut,
	_activateDerived,
	_prepareHmr,
	configureCron,
	live,
	setBus,
	setOperationalEventSink
} from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';

describe('leaderOnly multi-node gating for reactive watchers', () => {
	afterEach(() => {
		_prepareHmr();
		configureCron(null);
		vi.useRealTimers();
	});

	// First, because the note comes once per process.
	it('says once that events of a worker that is not the leader go nowhere without a bus', () => {
		const events = [];
		setOperationalEventSink((event) => events.push(event.event));
		try {
			const platform = mockPlatform();
			const notes = () => events.filter((event) => event === 'reactive.leader.no-bus').length;
			__registerEffect('effects/plain', live.effect(['stock'], () => {}));
			__registerEffect('effects/notify', live.effect(['orders'], () => {}, { leaderOnly: true }));
			_activateDerived(platform);
			let isLeader = true;
			configureCron({ leader: () => isLeader, bus: { wrap: (target) => target } });
			isLeader = false;
			platform.publish('orders', 'created', 1);
			expect(notes()).toBe(0);
			setBus(null);
			isLeader = true;
			platform.publish('orders', 'created', 2);
			isLeader = false;
			platform.publish('stock', 'created', 3);
			expect(notes()).toBe(0);
			platform.publish('orders', 'created', 4);
			platform.publish('orders', 'created', 5);
			expect(notes()).toBe(1);
		} finally { setOperationalEventSink(null); setBus(null); }
	});

	it('rejects non-boolean leaderOnly on effect, derived, and aggregate', () => {
		expect(() => live.effect(['orders'], () => {}, { leaderOnly: /** @type {any} */ ('yes') })).toThrow(/leaderOnly must be a boolean/);
		expect(() => live.derived(['orders'], () => 1, { leaderOnly: /** @type {any} */ (1) })).toThrow(/leaderOnly must be a boolean/);
		expect(() => live.aggregate('orders', { n: { init: () => 0 } }, { topic: 'agg', leaderOnly: /** @type {any} */ ('true') })).toThrow(/leaderOnly must be a boolean/);
	});

	it('gates live.effect execution on the configured leader and fails closed on throw', async () => {
		let isLeader = false;
		let shouldThrow = false;
		const seen = [];
		const platform = mockPlatform();
		const fx = live.effect(['orders'], async (event, data) => {
			seen.push({ event, data });
		}, { leaderOnly: true });
		__registerEffect('effects/notify', fx);
		_activateDerived(platform);

		// Without a configured leader, single-node execution runs normally.
		platform.publish('orders', 'created', { id: 1 });
		await vi.waitFor(() => expect(seen).toHaveLength(1));

		// With leader configured, follower skips; leader runs; throwing leader fails closed.
		configureCron({ leader: () => { if (shouldThrow) throw new Error('election unavailable'); return isLeader; } });

		platform.publish('orders', 'created', { id: 2 });
		await Promise.resolve();
		await Promise.resolve();
		expect(seen).toHaveLength(1);

		shouldThrow = true;
		platform.publish('orders', 'created', { id: 3 });
		await Promise.resolve();
		await Promise.resolve();
		expect(seen).toHaveLength(1);

		shouldThrow = false;
		isLeader = Promise.resolve(true);
		platform.publish('orders', 'created', { id: 3 });
		await Promise.resolve();
		await Promise.resolve();
		expect(seen).toHaveLength(1);

		isLeader = true;
		platform.publish('orders', 'created', { id: 4 });
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen.map((entry) => entry.data.id)).toEqual([1, 4]);
	});

	it('refuses combinations that leave the subscribers of other workers with an old value', () => {
		const reducers = { n: { init: () => 0, reduce: (n) => n + 1 } };
		expect(() => live.derived((room) => ['room:' + room], () => 1, { leaderOnly: true })).toThrow(/cannot combine leaderOnly with a source function/);
		expect(() => live.aggregate('orders', reducers, { topic: 'total', leaderOnly: true, relayOutput: false })).toThrow(/cannot combine leaderOnly with relayOutput: false/);
		const local = { debounce: 4, leaderOnly: false };
		const derived = live.derived((room) => ['room:' + room], () => 1, local);
		expect(derived()).toBe(1);
		local.leaderOnly = true;
		expect(() => live.derived((room) => ['room:' + room], () => 1, local)).toThrow(/cannot combine leaderOnly with a source function/);
		live.aggregate('orders', reducers, { topic: 'total', leaderOnly: false, relayOutput: false });
	});

	it('reports a throwing leader once until it answers again, also for outbound webhooks', async () => {
		const events = [];
		setOperationalEventSink((event) => events.push(event.event));
		const sent = [];
		try {
			const platform = mockPlatform();
			__registerWebhookOut('hooks/orders', live.webhooks.outbound(['orders'], { url: 'https://example.com/hook', urlMode: 'off', transform: (_event, data) => { sent.push(data); return null; } }));
			_activateDerived(platform);
			let broken = true;
			configureCron({ leader: () => { if (broken) throw new Error('lease unknown'); return true; } });
			const failures = () => events.filter((event) => event === 'reactive.leader.failed').length;
			platform.publish('orders', 'created', 1);
			platform.publish('orders', 'created', 2);
			expect(failures()).toBe(1);
			broken = false;
			platform.publish('orders', 'created', 3);
			await vi.waitFor(() => expect(sent).toEqual([3]));
			broken = true;
			platform.publish('orders', 'created', 4);
			expect(failures()).toBe(2);
			configureCron({ leader: () => { throw new Error('another election'); } });
			platform.publish('orders', 'created', 5);
			expect(failures()).toBe(3);
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(sent).toEqual([3]);
		} finally { setOperationalEventSink(null); }
	});

	it('says that webhooks may be missing when it leads after it has left events to somebody else', async () => {
		const events = [];
		setOperationalEventSink((event) => events.push(event));
		const sent = [];
		try {
			const platform = mockPlatform();
			__registerEffect('effects/plain', live.effect(['stock'], () => {}, { leaderOnly: true }));
			__registerWebhookOut('hooks/orders', live.webhooks.outbound(['orders'], { url: 'https://example.com/hook', urlMode: 'off', transform: (_event, data) => { sent.push(data); return null; } }));
			_activateDerived(platform);
			const notes = () => events.filter(({ event }) => event === 'webhook.leader.taken-over');
			let isLeader = true;
			configureCron({ leader: () => isLeader, bus: { wrap: (target) => target } });
			platform.publish('orders', 'created', 1);
			// An earlier test of this file may have left events to a leader.
			events.length = 0;
			isLeader = false;
			// Events without a webhook lose nothing.
			platform.publish('stock', 'created', 2);
			isLeader = true;
			platform.publish('orders', 'created', 3);
			expect(notes()).toEqual([]);
			isLeader = false;
			platform.publish('orders', 'created', 4);
			platform.publish('orders', 'created', 5);
			expect(notes()).toEqual([]);
			isLeader = true;
			platform.publish('orders', 'created', 6);
			platform.publish('orders', 'created', 7);
			expect(notes()).toEqual([expect.objectContaining({ severity: 'warn', component: 'server.reactive' })]);
			isLeader = false;
			platform.publish('orders', 'created', 8);
			isLeader = true;
			platform.publish('orders', 'created', 9);
			expect(notes()).toHaveLength(2);
			await vi.waitFor(() => expect(sent).toEqual([1, 3, 6, 7, 9]));
		} finally { setOperationalEventSink(null); setBus(null); }
	});

	it.each([['effect'], ['derived']])('runs a debounced %s on the worker that leads when the wait ends', async (kind) => {
		vi.useFakeTimers();
		let isLeader = false, runs = 0, asked = 0;
		const platform = mockPlatform();
		const run = () => { runs++; };
		if (kind === 'effect') __registerEffect('w/late', live.effect(['orders'], run, { debounce: 50, leaderOnly: true }));
		else __registerDerived('w/late', live.derived(['orders'], run, { debounce: 50, leaderOnly: true }));
		_activateDerived(platform);
		configureCron({ leader: () => { asked++; return isLeader; } });
		platform.publish('orders', 'created', 1);
		await vi.advanceTimersByTimeAsync(20);
		isLeader = true;
		await vi.advanceTimersByTimeAsync(40);
		expect([runs, asked]).toEqual([1, 1]);
	});

	it('re-checks leadership after live.effect debounce before running', async () => {
		vi.useFakeTimers();
		let isLeader = true;
		const seen = [];
		const platform = mockPlatform();
		__registerEffect('effects/debounced', live.effect(['orders'], async (_event, data) => {
			seen.push(data.id);
		}, { debounce: 50, leaderOnly: true }));
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		platform.publish('orders', 'created', { id: 1 });
		// Lose leadership before debounce fires.
		isLeader = false;
		await vi.advanceTimersByTimeAsync(60);
		expect(seen).toEqual([]);

		// Regain leadership and verify debounced run executes.
		isLeader = true;
		platform.publish('orders', 'created', { id: 2 });
		await vi.advanceTimersByTimeAsync(60);
		expect(seen).toEqual([2]);
	});

	it('gates live.derived recomputation on the configured leader and re-checks after debounce', async () => {
		vi.useFakeTimers();
		let isLeader = false;
		let computes = 0;
		const platform = mockPlatform();
		__registerDerived('derived/summary', live.derived(['orders'], async () => {
			computes++;
			return { total: computes };
		}, { debounce: 30, leaderOnly: true }));
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		// Follower skips recomputation completely.
		platform.publish('orders', 'created', { id: 1 });
		await vi.advanceTimersByTimeAsync(50);
		expect(computes).toBe(0);

		// Start debounce while leader, lose leadership before firing: skips recompute.
		isLeader = true;
		platform.publish('orders', 'created', { id: 2 });
		isLeader = false;
		await vi.advanceTimersByTimeAsync(50);
		expect(computes).toBe(0);

		// Stay leader through debounce: computes and publishes once.
		isLeader = true;
		platform.publish('orders', 'created', { id: 3 });
		await vi.advanceTimersByTimeAsync(50);
		expect(computes).toBe(1);
		expect(platform.published.filter((p) => p.topic === 'derived/summary')).toHaveLength(1);
	});

	it('keeps follower live.aggregate state warm while publishing only from the elected leader', async () => {
		let isLeader = false;
		const platform = mockPlatform();
		const agg = live.aggregate('sales', {
			count: { init: () => 0, reduce: (n) => n + 1 }
		}, { topic: 'sales:stats', leaderOnly: true, replay: true });
		__registerAggregate('agg/sales', agg);
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		// Follower folds incoming events locally without publishing onto the cluster bus.
		platform.publish('sales', 'created', { amount: 10 });
		platform.publish('sales', 'created', { amount: 20 });
		expect(platform.published.filter((p) => p.topic === 'sales:stats')).toEqual([]);

		// On failover to leader, next event publishes the full warm count (3), never a cold 1.
		isLeader = true;
		platform.publish('sales', 'created', { amount: 30 });
		const outputs = platform.published.filter((p) => p.topic === 'sales:stats');
		expect(outputs).toHaveLength(1);
		expect(outputs[0].data).toEqual({ count: 3 });
	});

	it('preserves leaderOnly across live.scoped wrappers for derived and aggregate streams', async () => {
		let isLeader = false;
		let computes = 0;
		const platform = mockPlatform();
		const wrappedDerived = live.scoped(() => true, live.derived(['orders'], () => ++computes, { leaderOnly: true }));
		const wrappedAgg = live.scoped(() => true, live.aggregate('sales', {
			count: { init: () => 0, reduce: (n) => n + 1 }
		}, { topic: 'sales:wrapped', leaderOnly: true }));
		__registerDerived('derived/wrapped', wrappedDerived);
		__registerAggregate('agg/wrapped', wrappedAgg);
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		platform.publish('orders', 'created', { id: 1 });
		platform.publish('sales', 'created', { id: 1 });
		await Promise.resolve();
		await Promise.resolve();
		expect(computes).toBe(0);
		expect(platform.published.filter((p) => p.topic === 'sales:wrapped')).toEqual([]);

		isLeader = true;
		platform.publish('orders', 'created', { id: 2 });
		platform.publish('sales', 'created', { id: 2 });
		await vi.waitFor(() => expect(computes).toBe(1));
		const aggOut = platform.published.filter((p) => p.topic === 'sales:wrapped');
		expect(aggOut).toHaveLength(1);
		expect(aggOut[0].data).toEqual({ count: 2 });
	});

	it('finishes accepted calls after the lease has moved to another worker', async () => {
		let isLeader = true;
		const ran = [], waiting = [];
		const hold = () => new Promise((resolve) => { waiting.push(resolve); });
		const platform = mockPlatform();
		__registerEffect('effects/queued', live.effect(['orders'], async (_event, data) => {
			ran.push(data.id);
			await hold();
		}, { leaderOnly: true, maxConcurrent: 1, maxQueued: 4 }));
		let computes = 0;
		__registerDerived('orders/summary', live.derived(['orders'], async () => {
			const n = ++computes;
			await hold();
			return n;
		}, { leaderOnly: true }));
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		platform.publish('orders', 'created', { id: 1 });
		platform.publish('orders', 'created', { id: 2 });
		await vi.waitFor(() => expect(ran).toEqual([1]));
		isLeader = false;
		platform.publish('orders', 'created', { id: 3 });
		await vi.waitFor(() => {
			for (const resolve of waiting.splice(0)) resolve();
			expect(ran).toEqual([1, 2]);
			expect(platform.published.filter((p) => p.topic === 'orders/summary').map((p) => p.data)).toEqual([2]);
		});
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(ran).toEqual([1, 2]);
		expect(computes).toBe(2);
	});

	it('gates windowed live.aggregate publishes on leadership while keeping follower windows warm', async () => {
		vi.useFakeTimers();
		let isLeader = false;
		const platform = mockPlatform();
		const agg = live.aggregate('hits', {
			count: { init: () => 0, reduce: (n) => n + 1 }
		}, {
			topic: 'hits:win',
			windows: {
				total: { type: 'lifetime' },
				'1s': { type: 'tumbling', durationMs: 1000 }
			},
			leaderOnly: true
		});
		__registerAggregate('agg/hits', agg);
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		platform.publish('hits', 'inc', {});
		platform.publish('hits', 'inc', {});
		await vi.advanceTimersByTimeAsync(1100);
		expect(platform.published.filter((p) => p.topic.startsWith('hits:win'))).toEqual([]);

		isLeader = true;
		platform.publish('hits', 'inc', {});
		const totalOut = platform.published.filter((p) => p.topic === 'hits:win:total');
		const tumblingOut = platform.published.filter((p) => p.topic === 'hits:win:1s');
		expect(totalOut).toHaveLength(1);
		expect(totalOut[0].data).toEqual({ count: 3 });
		expect(tumblingOut).toHaveLength(1);
		expect(tumblingOut[0].data).toEqual({ count: 1 });
	});
});
