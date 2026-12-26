import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	__registerAggregate,
	__registerDerived,
	__registerEffect,
	_activateDerived,
	_prepareHmr,
	configureCron,
	live
} from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';

let env;

describe('leaderOnly multi-node gating for reactive watchers', () => {
	afterEach(() => {
		env?.cleanup();
		env = null;
		_prepareHmr();
		configureCron(null);
		vi.useRealTimers();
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

	it('gates dynamic live.derived and skips coalesced retries after leadership loss', async () => {
		let isLeader = true;
		let computes = 0;
		let releaseFirst;
		const derived = live.derived((room) => ['room:' + room], () => {
			computes++;
			if (computes === 1) return 0;
			if (computes === 2) return new Promise((resolve) => { releaseFirst = resolve; });
			return computes;
		}, { leaderOnly: true });

		env = createTestEnv();
		env.register('stats', { derived });
		configureCron({ leader: () => isLeader });
		const stream = env.connect().subscribe('stats/derived', 'alpha');
		await stream.waitFor((v) => v === 0);
		expect(computes).toBe(1);

		// First source event starts recompute while leader; second queues behind it.
		env.platform.publish('room:alpha', 'tick', 1);
		await vi.waitFor(() => expect(computes).toBe(2));
		env.platform.publish('room:alpha', 'tick', 2);

		// Leadership drops before first recompute settles: coalesced retry must NOT launch.
		isLeader = false;
		releaseFirst(2);
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(computes).toBe(2);
	});

	it('skips queued live.effect lane entries when leadership drops before execution', async () => {
		let isLeader = true;
		let releaseFirst;
		const ran = [];
		const platform = mockPlatform();
		const fx = live.effect(['orders'], async (_event, data) => {
			ran.push(data.id);
			if (data.id === 1) await new Promise((resolve) => { releaseFirst = resolve; });
		}, { leaderOnly: true, maxConcurrent: 1, maxQueued: 4 });
		__registerEffect('effects/queued', fx);
		_activateDerived(platform);
		configureCron({ leader: () => isLeader });

		platform.publish('orders', 'created', { id: 1 });
		await vi.waitFor(() => expect(ran).toEqual([1]));
		platform.publish('orders', 'created', { id: 2 });

		// Lose leadership while item 2 is queued in the effect lane.
		isLeader = false;
		releaseFirst();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(ran).toEqual([1]);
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
