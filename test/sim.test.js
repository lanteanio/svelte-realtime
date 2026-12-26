import { describe, it, expect } from 'vitest';
import { runLiveSim, replayLiveSim, runLiveSimSwarm } from '../src/sim.js';

describe('runLiveSim', () => {
	it('runs the default scenario clean: RPC echo + stream fan-out converge', async () => {
		const r = await runLiveSim({ seed: 'clean-1', clients: 3, events: 4 });
		expect(r.invariantViolations).toEqual([]);
		expect(r.metrics.clients).toBe(3);
		expect(r.metrics.rpcChecks).toBe(3);
		expect(r.metrics.authoritativeChecks).toBe(3);
		expect(r.metrics.completeSubscribers).toBe(3);
		expect(r.finalState.topics).toEqual(['feed']);
		// Every subscriber received the same 4 events.
		expect(r.clientFrames.map((f) => f.length)).toEqual([4, 4, 4]);
		expect(JSON.stringify(r.clientFrames[1])).toBe(JSON.stringify(r.clientFrames[0]));
		expect(JSON.stringify(r.clientFrames[2])).toBe(JSON.stringify(r.clientFrames[0]));
	});

	it('flags an RPC mismatch as an invariant violation', async () => {
		const scenario = async (api, opts) => {
			const c = api.connect({ userId: 'u0' });
			const v = await c.call('sim/echo', { n: 1 });
			api.expect(v, { n: 999 }, 'wrong-on-purpose'); // deliberately wrong expectation
			void opts;
		};
		const r = await runLiveSim({ seed: 'mismatch', scenario });
		expect(r.invariantViolations.some((v) => v.category === 'live.rpc-mismatch')).toBe(true);
	});

	it('is deterministic: two runs of a seed produce identical state and frames', async () => {
		const a = await runLiveSim({ seed: 'det-1', clients: 4, events: 6 });
		const b = await runLiveSim({ seed: 'det-1', clients: 4, events: 6 });
		expect(b.finalState).toEqual(a.finalState);
		expect(b.clientFrames).toEqual(a.clientFrames);
		expect(b.metrics).toEqual(a.metrics);
	});

	it('replayLiveSim reproduces a clean run', async () => {
		const original = await runLiveSim({ seed: 'replay-1' });
		expect((await replayLiveSim(original)).reproduced).toBe(true);
	});

	it('recovers every subscriber to authoritative state after total publish loss', async () => {
		const r = await runLiveSim({ seed: 'chaos-1', clients: 3, events: 5, chaos: { dropRate: 1 } });
		// Every incremental publish was dropped, then the fault was cleared and a
		// full authoritative snapshot recovered all subscribers.
		expect(r.metrics.chaosDropped).toBe(5);
		expect(r.metrics.recoveryPublishes).toBe(1);
		expect(r.metrics.completeSubscribers).toBe(3);
		expect(r.clientFrames.map((f) => f.length)).toEqual([1, 1, 1]);
		expect(r.clientFrames[0][0]).toEqual({
			event: 'refreshed',
			data: Array.from({ length: 5 }, (_, id) => ({ id, n: id }))
		});
		expect(r.invariantViolations).toEqual([]);
		expect((await replayLiveSim(r)).reproduced).toBe(true);
	});

	it('rejects equal staleness when total loss is not followed by recovery', async () => {
		const r = await runLiveSim({
			seed: 'chaos-no-recovery',
			clients: 3,
			events: 5,
			chaos: { dropRate: 1 },
			recoverAfterFault: false
		});
		expect(r.clientFrames.map((f) => f.length)).toEqual([0, 0, 0]);
		expect(r.metrics.authoritativeChecks).toBe(3);
		expect(r.metrics.completeSubscribers).toBe(0);
		expect(r.invariantViolations).toHaveLength(3);
		expect(r.invariantViolations.every((v) => v.category === 'live.stream-incomplete')).toBe(true);
	});

	it.each([['numbers', 9, 10], ['text', '9', '10']])('drops stale rows by the stream rowVersion when checking completeness (%s)', async (_kind, older, newer) => {
		const { live } = await import('../src/server.js');
		const module = () => ({
			rows: live.stream('rows', async () => [], { merge: 'crud', key: 'id', rowVersion: 'v' })
		});
		const scenario = async (api) => {
			const c = api.connect({ userId: 'u0' });
			c.subscribe('sim/rows');
			await api.flush();
			api.publish('rows', 'created', { id: 1, v: newer, name: 'new' });
			api.publish('rows', 'updated', { id: 1, v: older, name: 'old' });
			api.publish('rows', 'deleted', { id: 1, v: older });
			await api.flush();
			api.authoritative('rows', [{ id: 1, v: newer, name: 'new' }], { rowVersion: 'v' });
		};
		const r = await runLiveSim({ seed: 'row-version', module, scenario });
		expect(r.metrics.authoritativeChecks).toBe(1);
		expect(r.metrics.completeSubscribers).toBe(1);
		expect(r.invariantViolations).toEqual([]);
	});

	it('reproduces a partially-chaotic run bit-for-bit', async () => {
		const r = await runLiveSim({ seed: 'chaos-2', clients: 3, events: 12, chaos: { dropRate: 0.5 } });
		expect(r.invariantViolations).toEqual([]); // convergence holds under partial drop
		expect((await replayLiveSim(r)).reproduced).toBe(true);
	});

	it('replays CRUD overwrites, accepted updates, accepted deletes, set scalars, and null state', async () => {
		const { live } = await import('../src/server.js');
		const module = () => ({
			items: live.stream('items', async () => [], { merge: 'crud', key: 'id' }),
			counter: live.stream('counter', async () => null, { merge: 'set' })
		});
		const scenario = async (api) => {
			const c = api.connect({ userId: 'u0' });
			c.subscribe('sim/items');
			c.subscribe('sim/counter');
			await api.flush();
			api.publish('items', 'created', { id: 1, v: 1 });
			api.publish('items', 'created', { id: 1, v: 2 });
			api.publish('items', 'created', { id: 2, v: 1 });
			api.publish('items', 'updated', { id: 2, v: 2 });
			api.publish('items', 'deleted', { id: 1 });
			api.publish('counter', 'set', 42);
			api.publish('counter', 'set', null);
			await api.flush();
			api.authoritative('items', [{ id: 2, v: 2 }]);
			api.authoritative('counter', null);
		};
		const r = await runLiveSim({ seed: 'crud-full', module, scenario });
		expect(r.invariantViolations).toEqual([]);
		expect(r.metrics.authoritativeChecks).toBe(2);
		expect(r.metrics.completeSubscribers).toBe(2);
		expect(r.finalState.perTopic.find((t) => t.topic === 'counter')?.authoritativeItems).toBe(0);
	});

	it('flags stream divergence when subscribers on the same topic observe different sequences', async () => {
		const scenario = async (api) => {
			const a = api.connect({ userId: 'u0' });
			const b = api.connect({ userId: 'u1' });
			a.subscribe('sim/feed');
			b.subscribe('sim/feed');
			await api.flush();
			api.publish('feed', 'created', { id: 1 });
			b.disconnect();
			api.publish('feed', 'created', { id: 2 });
			await api.flush();
		};
		const r = await runLiveSim({ seed: 'diverge-1', scenario });
		expect(r.invariantViolations).toContainEqual({
			category: 'live.stream-divergence',
			context: { topic: 'feed', subscriber: 1 }
		});
	});

	it('deduplicates identical invariant violations and exposes deterministic seam clock and rng', async () => {
		const { now, monotonicNow, wallEpoch, randomFloat, randomU32, randomUuid, randomBytes } = await import('../src/shared/runtime.js');
		const { live } = await import('../src/server.js');
		const module = () => ({
			probe: live(async () => ({
				now: now(),
				mono: monotonicNow(),
				wall: wallEpoch(),
				f: randomFloat(),
				u: randomU32(),
				id: randomUuid(),
				bytes: Array.from(randomBytes(4))
			}))
		});
		const observed = [];
		const scenario = async (api) => {
			const c = api.connect({ userId: 'u0' });
			const res = await c.call('sim/probe');
			observed.push({ apiNow: api.now(), apiDraw: api.rng(), res });
			api.expect(1, 2, 'dup');
			api.expect(1, 2, 'dup');
		};
		const first = await runLiveSim({ seed: 'seam-det', module, scenario });
		const second = await runLiveSim({ seed: 'seam-det', module, scenario });
		expect(first.invariantViolations).toHaveLength(1);
		expect(observed[1]).toEqual(observed[0]);
		expect(observed[0].res.id).toMatch(/^sim-[0-9a-f]{8}$/);
		expect(second.metrics).toEqual(first.metrics);
	});
});

describe('runLiveSimSwarm', () => {
	it('runs a clean swarm and reports all passed', async () => {
		const { summary, runs } = await runLiveSimSwarm({ count: 6, startSeed: 1 });
		expect(summary.total).toBe(6);
		expect(summary.passed).toBe(6);
		expect(summary.failed).toBe(0);
		expect(summary.firstFailingSeed).toBeNull();
		expect(summary.ok).toBe(true);
		expect(runs.map((r) => r.seed)).toEqual(['1', '2', '3', '4', '5', '6']);
		for (const r of runs) expect(r.fingerprint).toMatch(/^[0-9a-f]{8}$/);
	});

	it('is deterministic across two swarms', async () => {
		const a = await runLiveSimSwarm({ count: 4, startSeed: 10 });
		const b = await runLiveSimSwarm({ count: 4, startSeed: 10 });
		expect(b.runs).toEqual(a.runs);
		expect(b.summary).toEqual(a.summary);
	});

	it('faultMode:on enables a chaos drop yet convergence still holds; fingerprints change', async () => {
		const on = await runLiveSimSwarm({ count: 4, startSeed: 1, faultMode: 'on', faultProfile: { dropRate: 0.5 } });
		const off = await runLiveSimSwarm({ count: 4, startSeed: 1 });
		expect(on.runs.every((r) => r.faulted)).toBe(true);
		expect(on.summary.ok).toBe(true);
		expect(on.runs.some((r, i) => r.fingerprint !== off.runs[i].fingerprint)).toBe(true);
	});

	it('faultMode:random faults a reproducible, non-trivial subset', async () => {
		const a = await runLiveSimSwarm({ count: 16, startSeed: 1, faultMode: 'random', faultProfile: { dropRate: 0.5 }, faultProbability: 0.5 });
		const b = await runLiveSimSwarm({ count: 16, startSeed: 1, faultMode: 'random', faultProfile: { dropRate: 0.5 }, faultProbability: 0.5 });
		expect(a.summary.faulted).toBeGreaterThan(0);
		expect(a.summary.faulted).toBeLessThan(16);
		expect(b.runs.map((r) => r.faulted)).toEqual(a.runs.map((r) => r.faulted));
		expect(a.summary.ok).toBe(true);
	});

	it('re-checks determinism at checkRatio 1 and all reproduce', async () => {
		const { summary, runs } = await runLiveSimSwarm({ count: 4, startSeed: 1, checkRatio: 1 });
		expect(summary.determinismChecks).toBe(4);
		expect(summary.determinismFailures).toBe(0);
		expect(runs.every((r) => r.reproduced === true)).toBe(true);
	});

	it('supports explicit seeds, onResult callback, failing seeds, and determinism failures', async () => {
		const callbacks = [];
		const explicit = await runLiveSimSwarm({
			seeds: ['alpha', 'beta'],
			onResult: (run, index) => callbacks.push({ seed: run.seed, index })
		});
		expect(explicit.summary.ok).toBe(true);
		expect(callbacks).toEqual([{ seed: 'alpha', index: 0 }, { seed: 'beta', index: 1 }]);

		const failing = await runLiveSimSwarm({
			seeds: ['fail-1', 'fail-2'],
			base: {
				scenario: async (api) => {
					const c = api.connect({ userId: 'u0' });
					const v = await c.call('sim/echo', 1);
					api.expect(v, 2, 'forced-mismatch');
				}
			}
		});
		expect(failing.summary.ok).toBe(false);
		expect(failing.summary.failed).toBe(2);
		expect(failing.summary.firstFailingSeed).toBe('fail-1');
		expect(failing.summary.failingSeeds).toEqual(['fail-1', 'fail-2']);
		expect(failing.runs[0].violationCategories).toEqual(['live.rpc-mismatch']);

		let counter = 0;
		const nondet = await runLiveSimSwarm({
			seeds: ['nd-1'],
			checkRatio: 1,
			base: {
				scenario: async (api) => {
					const c = api.connect({ userId: 'u0' });
					c.subscribe('sim/feed');
					await api.flush();
					api.publish('feed', 'created', { id: ++counter });
					await api.flush();
				}
			}
		});
		expect(nondet.summary.ok).toBe(false);
		expect(nondet.summary.determinismChecks).toBe(1);
		expect(nondet.summary.determinismFailures).toBe(1);
		expect(nondet.summary.determinismFailingSeeds).toEqual(['nd-1']);
		expect(nondet.runs[0].reproduced).toBe(false);
	});
});
