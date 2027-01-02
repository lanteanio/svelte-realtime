import { describe, it, expect } from 'vitest';
import { runLiveSim, replayLiveSim, runLiveSimSwarm, runSmoothSimSwarm, buildSimGoldens, checkSimGoldens } from '../src/sim.js';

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

	it('reports an expected state that no subscriber was compared with', async () => {
		const r = await runLiveSim({ seed: 'unobserved', scenario: async (api) => {
			api.connect({ userId: 'u0' }).subscribe('sim/feed');
			await api.flush();
			api.authoritative('feeds', [{ id: 1 }]);
		} });
		expect(r.metrics.authoritativeChecks).toBe(0);
		expect(r.invariantViolations).toEqual([{ category: 'live.stream-unobserved', context: { topic: 'feeds' } }]);
	});

	it('takes rows and results with the same fields in another order as equal', async () => {
		const scenario = async (api) => {
			const c = api.connect({ userId: 'u0' });
			api.expect(await c.call('sim/echo', { a: 1, b: { c: 2, d: 3 } }), { b: { d: 3, c: 2 }, a: 1 }, 'echo');
			c.subscribe('sim/feed');
			await api.flush();
			api.publish('feed', 'created', { n: 1, id: 1, at: { x: 1, y: 2 } });
			api.authoritative('feed', [{ id: 1, at: { y: 2, x: 1 }, n: 1 }]);
		};
		const r = await runLiveSim({ seed: 'field-order', scenario });
		expect(r.metrics.completeSubscribers).toBe(1);
		expect(r.invariantViolations).toEqual([]);
		const other = await runLiveSim({ seed: 'array-order', scenario: async (api) => api.expect([1, 2], [2, 1], 'arrays') });
		expect(other.invariantViolations).toHaveLength(1);
	});

	it('counts the rows a subscriber got from the loader', async () => {
		const { live } = await import('../src/server.js');
		const module = () => ({ rows: live.stream('rows', async () => [{ id: 0 }], { merge: 'crud', key: 'id' }) });
		const expecting = (state) => runLiveSim({ seed: 'loaded-rows', module, scenario: async (api) => {
			api.connect({ userId: 'u0' }).subscribe('sim/rows');
			await api.flush();
			api.publish('rows', 'created', { id: 1 });
			await api.flush();
			api.authoritative('rows', state);
		} });
		expect((await expecting([{ id: 0 }, { id: 1 }])).invariantViolations).toEqual([]);
		for (const wrong of [[{ id: 1 }], [{ id: 0 }], [], [{ id: 1 }, { id: 0 }], [{ id: 0 }, { id: 1 }, { id: 2 }]]) {
			const r = await expecting(wrong);
			expect(r.invariantViolations).toEqual([{ category: 'live.stream-incomplete', context: { topic: 'rows', subscriber: 0, expectedItems: wrong.length, actualItems: 2 } }]);
		}
	});

	it('does not take two values as equal because JSON hides what differs', async () => {
		const pairs = [
			[new Map([['a', 1]]), new Map([['a', 2]])], [new Set([1]), new Set([2])], [new Error('a'), new Error('b')],
			[Object.assign(new Error('a'), { code: 1 }), Object.assign(new Error('b'), { code: 1 })], [new Map(), {}],
			[Promise.resolve(1), Promise.resolve(2)], [Promise.resolve(1), {}], [new ArrayBuffer(1), new ArrayBuffer(2)]
		];
		const r = await runLiveSim({ seed: 'hidden', scenario: async (api) => pairs.forEach(([a, b], i) => api.expect(a, b, 'pair-' + i)) });
		expect(r.invariantViolations.map((v) => v.context.label)).toEqual(pairs.map((_pair, i) => 'pair-' + i));
		const same = await runLiveSim({ seed: 'shown', scenario: async (api) => {
			api.expect(new Map([['a', { x: 1, y: 2 }]]), new Map([['a', { y: 2, x: 1 }]]), 'map');
			api.expect(new Error('a'), new Error('a'), 'error');
			api.expect(pairs[5][0], pairs[5][0], 'the same promise');
			api.expect({ a: undefined, d: new Date(0) }, { d: new Date(0) }, 'as JSON writes it');
		} });
		expect(same.invariantViolations).toEqual([]);
	});

	it('reports a result of another kind that reads like the expected one', async () => {
		const { live } = await import('../src/server.js');
		const module = () => ({ echo: live((_ctx, value) => value) });
		const pairs = [
			[['[object Set]', 1, 2], new Set([1, 2])], [['[object Map]', ['x', 1]], new Map([['x', 1]])], [['[object Error]', 'Error', 'failed'], new Error('failed')],
			[[['x', 1]], new Map([['x', 1]])], [[], new Set()], [{}, new Map()], [{ name: 'Error', message: 'failed' }, new Error('failed')],
			[{ 0: 1 }, [1]], [{ 0: 1 }, new Uint8Array([1])], ['/a/', /a/], ['1n', 1n], ['1', 1], [null, NaN], [null, new Date(NaN)], [{}, Promise.resolve(1)]
		];
		const base = { module, scenario: async (api) => {
			const c = api.connect({ userId: 'ann' });
			for (const [i, [sent, other]] of pairs.entries()) {
				const actual = await c.call('sim/echo', sent);
				api.expect(actual, sent, 'the same');
				api.expect(actual, other, 'pair-' + i);
				api.expect({ rows: [actual] }, { rows: [other] }, 'inside-' + i);
			}
		} };
		const r = await runLiveSim({ seed: 'kinds', ...base });
		expect(r.checks).toBe(3 * pairs.length);
		expect(r.invariantViolations.map((v) => v.context.label)).toEqual(pairs.flatMap((_pair, i) => ['pair-' + i, 'inside-' + i]));
		const { summary } = await runLiveSimSwarm({ seeds: ['old', 'new'], checkRatio: 1, base });
		expect(summary).toMatchObject({ ok: false, failingSeeds: ['old', 'new'], determinismFailures: 0 });
	});

	it('compares what is inside a map, a set, an error and binary data, in any order of entries', async () => {
		class Money { #amount; constructor(amount) { this.#amount = amount; } get amount() { return this.#amount; } }
		class Row { constructor(id) { this.id = id; } }
		const loop = (id) => { const row = { id }; row.self = row; return row; };
		const bytes = (...values) => new Uint8Array(values);
		const different = [
			[new Map([[1, 'a']]), new Map([['1', 'a']])], [new Map([[{ id: 1 }, 1], [{ id: 2 }, 2]]), new Map([[{ id: 1 }, 2], [{ id: 2 }, 1]])],
			[new Map([['a', undefined]]), new Map([['a', null]])], [new Set([{ id: 1 }]), new Set([{ id: 2 }])],
			[new Error('a'), new TypeError('a')], [new Error('a', { cause: 1 }), new Error('a', { cause: 2 })], [new AggregateError([1], 'a'), new AggregateError([2], 'a')],
			[Object.assign(new Error('a'), { code: 1 }), Object.assign(new Error('a'), { code: 2 })],
			[bytes(1), bytes(2)], [bytes(1), new Int8Array([1])], [bytes(1).buffer, bytes(2).buffer], [new DataView(bytes(1).buffer), new DataView(bytes(2).buffer)],
			[/a/g, /a/i], [loop(1), loop(2)], [new Money(1), new Money(2)], [new URLSearchParams('a=1'), new URLSearchParams('a=2')],
			[{ [Symbol.toStringTag]: 'Map' }, new Map()], [JSON.parse('{"__proto__":1}'), {}], [[undefined], [null]], [[1], [1, undefined]]
		];
		const r = await runLiveSim({ seed: 'inside', scenario: async (api) => different.forEach(([a, b], i) => { api.expect(a, b, 'pair-' + i); api.expect(b, a, 'back-' + i); }) });
		expect(r.invariantViolations.map((v) => v.context.label)).toEqual(different.flatMap((_pair, i) => ['pair-' + i, 'back-' + i]));
		const alike = [
			[new Map([[1, 1], [2, 2]]), new Map([[2, 2], [1, 1]])], [new Set([{ id: 1 }, { id: 2 }]), new Set([{ id: 2 }, { id: 1 }])],
			[new Error('a', { cause: 1 }), new Error('a', { cause: 1 })], [bytes(1).buffer, bytes(1).buffer], [/a/g, /a/g], [loop(1), loop(1)], [NaN, NaN], [1n, 1n], [0, -0],
			[new Row(1), { id: 1 }], [{ at: new Date(0) }, { at: '1970-01-01T00:00:00.000Z' }], [new URL('http://a/'), 'http://a/']
		];
		const same = await runLiveSim({ seed: 'alike', scenario: async (api) => alike.forEach(([a, b], i) => { api.expect(a, b, 'pair-' + i); api.expect(b, a, 'back-' + i); }) });
		expect(same.invariantViolations).toEqual([]);
	});

	it('keeps the kinds of an expected state, as it was when it was named', async () => {
		const rows = () => [{ id: 1, tags: new Map([['a', 1]]), load: NaN, at: new Date(0) }];
		const expecting = (change) => runLiveSim({ seed: 'state-kinds', scenario: async (api) => {
			api.connect({ userId: 'u0' }).subscribe('sim/feed');
			await api.flush();
			api.publish('feed', 'refreshed', rows());
			const state = change(rows());
			api.authoritative('feed', state);
			state[0].tags.clear?.();
			state.length = 0;
		} });
		expect(await expecting((state) => state)).toMatchObject({ invariantViolations: [], metrics: { completeSubscribers: 1 } });
		for (const wrong of [{ tags: new Map([['a', 2]]) }, { tags: [['a', 1]] }, { load: null }, { at: null }]) {
			expect((await expecting((state) => [{ ...state[0], ...wrong }])).invariantViolations).toMatchObject([{ category: 'live.stream-incomplete' }]);
		}
		await expect(expecting(() => undefined)).rejects.toThrow(/the state for "feed" is undefined/);
	});

	it('reports two values that JSON cannot write', async () => {
		const loop = { id: 1n };
		loop.self = loop;
		const scenario = async (api) => { api.expect(loop, { id: 2n }, 'loop'); api.expect(1n, 2n, 'number'); };
		const r = await runLiveSim({ seed: 'unwritable', scenario });
		expect(r.invariantViolations.map((v) => v.context)).toMatchObject([{ label: 'loop', expected: '{ id: 2n }' }, { label: 'number', expected: '2n', actual: '1n' }]);
		expect((await replayLiveSim(r)).reproduced).toBe(true);
	});

	it('does not reproduce a run whose maps differ, and reproduces one with a promise', async () => {
		let runs = 0;
		const counted = await runLiveSim({ seed: 'maps', scenario: async (api) => api.expect(new Map([['run', ++runs]]), null, 'map') });
		expect((await replayLiveSim(counted)).reproduced).toBe(false);
		const pending = await runLiveSim({ seed: 'pending', scenario: async (api) => api.expect(Promise.resolve(1), 1, 'no await') });
		expect(pending.invariantViolations).toHaveLength(1);
		expect((await replayLiveSim(pending)).reproduced).toBe(true);
	});

	it('refuses a check that comes after the run has ended', async () => {
		let late;
		const r = await runLiveSim({ seed: 'late', scenario: async (api) => { late = api; } });
		expect(r).toMatchObject({ checks: 0, invariantViolations: [] });
		expect(() => late.expect(1, 2, 'late')).toThrow(/after the run had ended/);
		expect(() => late.authoritative('feed', [])).toThrow(/after the run had ended/);
		expect(r.invariantViolations).toEqual([]);
	});

	it('counts the subscriptions that were not answered', async () => {
		const { live } = await import('../src/server.js');
		const module = () => ({
			rows: live.stream('rows', async (ctx) => { if (ctx.user.userId === 'u1') throw new Error('no'); return []; }, { merge: 'crud', key: 'id' })
		});
		const r = await runLiveSim({ seed: 'refused', module, scenario: async (api) => {
			for (const userId of ['u0', 'u1']) api.connect({ userId }).subscribe('sim/rows');
			await api.flush();
			api.authoritative('rows', []);
		} });
		expect(r.unansweredStreams).toBe(1);
		expect((await runLiveSim({ seed: 'answered' })).unansweredStreams).toBe(0);
	});

	it('does not pass a swarm without a seed', async () => {
		expect((await runLiveSimSwarm({ seeds: [] })).summary).toMatchObject({ total: 0, ok: false });
		expect((await runSmoothSimSwarm({ count: 0 })).summary).toMatchObject({ total: 0, ok: false });
	});

	it('does not pass a new seed whose replay differs', async () => {
		let calls = 0;
		const scenario = async (api) => api.expect(1, ++calls === 4 ? 2 : 1, 'fourth');
		const baseline = buildSimGoldens(await runLiveSimSwarm({ seeds: ['a'], base: { scenario: async (api) => api.expect(1, 1, 'fourth') } }));
		const fresh = await runLiveSimSwarm({ seeds: ['a', 'b'], checkRatio: 1, base: { scenario } });
		expect(fresh.summary.determinismFailingSeeds).toEqual(['b']);
		expect(checkSimGoldens(baseline, fresh)).toMatchObject({ ok: false, counts: { added: 1 }, newFailures: [{ seed: 'b', reproduced: false }] });
	});

	it('says how much a run compared, without changing its fingerprint fields', async () => {
		const r = await runLiveSim({ seed: 'checks', clients: 3, events: 2 });
		// Three echoes, two pairs of subscribers and three of them with the expected rows.
		expect(r.checks).toBe(8);
		expect(r.metrics).not.toHaveProperty('checks');
		const { summary, runs } = await runLiveSimSwarm({ seeds: ['a', 'b'], base: { scenario: async (api) => {
			api.connect({ userId: 'u0' }).subscribe('sim/feed');
			await api.flush();
			api.publish('feed', 'created', { id: 1 });
		} } });
		expect(runs.map((run) => run.checks)).toEqual([0, 0]);
		expect(summary).toMatchObject({ ok: true, passed: 2, uncheckedSeeds: ['a', 'b'] });
		expect((await runLiveSimSwarm({ count: 2 })).summary.uncheckedSeeds).toEqual([]);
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
