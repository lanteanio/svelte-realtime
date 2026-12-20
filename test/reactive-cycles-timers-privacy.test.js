import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live,
	combineMax,
	combineMin,
	combineSum,
	configureAlarm,
	setOperationalEventSink,
	__registerDerived,
	__registerEffect,
	__registerAggregate,
	_activateDerived,
	_prepareHmr,
	_restoreHmr,
	_resetStaleWatch
} from '../src/server.js';
import { _purgeAggregateCohorts } from '../src/server/reactive.js';
import { _applyAggregatePrivacy, _resetNoiseBlockCache } from '../src/server/differential-privacy.js';
import { createTestEnv } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';

function createMockPlatform() {
	const platform = mockPlatform();
	return { platform, published: platform.published };
}

const tick = () => new Promise((r) => setImmediate(r));
// Each async cycle below yields at least once per hop.
async function advanceTicks(count) {
	for (let i = 0; i < count; i++) await tick();
}

beforeEach(() => {
	_prepareHmr();
	_resetStaleWatch();
	_resetNoiseBlockCache();
	configureAlarm(null);
});

afterEach(() => {
	_prepareHmr();
	_resetStaleWatch();
	_resetNoiseBlockCache();
	configureAlarm(null);
});

describe('async reactive cycle guards', () => {
	it('breaks async live.derived cycles instead of looping indefinitely and preserves later independent publishes', async () => {
		const { platform, published } = createMockPlatform();
		let countA = 0;
		let countB = 0;

		const dA = live.derived(['cyc:b'], async () => {
			countA++;
			await tick();
			return { a: countA };
		});
		const dB = live.derived(['cyc:a'], async () => {
			countB++;
			await tick();
			return { b: countB };
		});
		__registerDerived('cyc:a', dA);
		__registerDerived('cyc:b', dB);
		_activateDerived(platform);

		platform.publish('cyc:a', 'created', { seed: 1 });
		await advanceTicks(12);
		expect([countA, countB]).toEqual([4, 5]);
		expect(published).toHaveLength(10);
		expect(published.at(-1)).toMatchObject({ topic: 'cyc:b', data: { b: 5 } });

		// A fresh independent root publish still triggers normally.
		platform.publish('cyc:a', 'created', { seed: 2 });
		await advanceTicks(12);
		expect([countA, countB]).toEqual([8, 10]);
		expect(published).toHaveLength(20);
	});

	it('breaks async live.effect cycles instead of looping indefinitely', async () => {
		const { platform } = createMockPlatform();
		let hitsA = 0;
		let hitsB = 0;

		__registerEffect('fx/a', live.effect(['fx:a'], async (_ev, _data, p) => {
			hitsA++;
			await tick();
			p.publish('fx:b', 'ping', { n: hitsA });
		}));
		__registerEffect('fx/b', live.effect(['fx:b'], async (_ev, _data, p) => {
			hitsB++;
			await tick();
			p.publish('fx:a', 'pong', { n: hitsB });
		}));
		_activateDerived(platform);

		platform.publish('fx:a', 'start', { n: 0 });
		await advanceTicks(12);
		expect([hitsA, hitsB]).toEqual([5, 4]);

		// Independent publish still fires afterwards.
		platform.publish('fx:a', 'fresh', { n: 1 });
		await advanceTicks(12);
		expect([hitsA, hitsB]).toEqual([10, 8]);
	});

	it('publishes the last synchronous aggregate hop and lets a fresh event continue from there', () => {
		const { platform, published } = createMockPlatform();
		const topics = Array.from({ length: 12 }, (_, i) => 'step:' + i);
		for (let i = 1; i < topics.length; i++) {
			__registerAggregate('steps/' + i, live.aggregate(topics[i - 1], {
				n: { init: () => 0, reduce: (_n, _event, data) => data.n + 1 }
			}, { topic: topics[i] }));
		}
		_activateDerived(platform);

		platform.publish(topics[0], 'seed', { n: 0 });
		expect(published.map(item => item.topic)).toEqual(topics.slice(0, 10));
		expect(published.at(-1).data).toEqual({ n: 9 });

		platform.reset();
		platform.publish(topics[9], 'seed', { n: 9 });
		expect(published.map(item => item.topic)).toEqual(topics.slice(9));
		expect(published.at(-1).data).toEqual({ n: 11 });
	});

	it('breaks debounced live.aggregate cycles without poisoning independent root publishes', async () => {
		const { platform } = createMockPlatform();
		let reducesA = 0;
		let reducesB = 0;

		const aggA = live.aggregate('dagg:b', {
			n: { init: () => 0, reduce: (acc) => { reducesA++; return acc + 1; } }
		}, { topic: 'dagg:a', debounce: 1 });
		const aggB = live.aggregate('dagg:a', {
			n: { init: () => 0, reduce: (acc) => { reducesB++; return acc + 1; } }
		}, { topic: 'dagg:b', debounce: 1 });

		__registerAggregate('dagg/a', aggA);
		__registerAggregate('dagg/b', aggB);
		_activateDerived(platform);

		// Every hop waits on a debounce timer. Windows rounds 1 ms up to its
		// 15.6 ms tick, so the hops run on fake time instead of a wall clock.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			platform.publish('dagg:a', 'seed', { x: 1 });
			await vi.advanceTimersByTimeAsync(300);

			expect([reducesA, reducesB]).toEqual([4, 5]);

			// Fresh independent publish is not poisoned by the earlier stopped cycle.
			platform.publish('dagg:a', 'seed', { x: 2 });
			await vi.advanceTimersByTimeAsync(300);
			expect([reducesA, reducesB]).toEqual([8, 10]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('32-bit timer cap and finite window spec validation', () => {
	const OVER_INT32 = 2147483648;

	it('rejects staleAfterMs above 32-bit timer max or non-finite', () => {
		expect(() => live.stream('t', async () => [], { staleAfterMs: OVER_INT32 })).toThrow(/positive/);
		expect(() => live.stream('t', async () => [], { staleAfterMs: Infinity })).toThrow(/positive/);
		expect(() => live.stream('t', async () => [], { staleAfterMs: 2147483647 })).not.toThrow();
	});

	it('rejects Infinity tumbling/sliding window specs and slideMs > 2147483647 while preserving 30-day finite tumbling', () => {
		const reducers = { total: { init: () => 0, reduce: (s, _e, d) => s + d, combine: combineSum } };

		expect(() => live.aggregate('src', reducers, {
			topic: 'out:inf-slide',
			windows: { s: { type: 'sliding', durationMs: Infinity, slideMs: Infinity } }
		})).toThrow(/positive 'durationMs'/);

		expect(() => live.aggregate('src', reducers, {
			topic: 'out:over-slide',
			windows: { s: { type: 'sliding', durationMs: 3e9, slideMs: OVER_INT32 } }
		})).toThrow(/2147483647/);

		expect(() => live.aggregate('src', reducers, {
			topic: 'out:inf-tumble',
			windows: { t: { type: 'tumbling', durationMs: Infinity } }
		})).toThrow(/durationMs/);

		expect(() => live.aggregate('src', reducers, {
			topic: 'out:subms-slide',
			windows: { s: { type: 'sliding', durationMs: 100, slideMs: 1e-308 } }
		})).toThrow(/positive 'slideMs'/);

		// Finite 30-day tumbling window remains supported via chunked boundary timer hops.
		const entry = live.aggregate('src', reducers, {
			topic: 'out:30d-tumble',
			windows: { t: { type: 'tumbling', durationMs: 30 * 86_400_000 } }
		});
		expect(entry).toBeTypeOf('function');
	});

	it('rejects configureAlarm pollMs > 2147483647 and non-finite/overflow debounce values', () => {
		expect(() => configureAlarm({ pollMs: OVER_INT32 })).toThrow(/2147483647/);
		expect(() => configureAlarm({ pollMs: Infinity })).toThrow(/pollMs/);
		expect(() => configureAlarm({ pollMs: 2147483647 })).not.toThrow();

		expect(() => live.derived(['a'], async () => 1, { debounce: OVER_INT32 })).toThrow(/debounce/);
		expect(() => live.effect(['a'], async () => {}, { debounce: Infinity })).toThrow(/debounce/);
		expect(() => live.aggregate('a', { n: { init: () => 0, reduce: (s) => s } }, { topic: 'b', debounce: -1 })).toThrow(/debounce/);
		expect(() => live.aggregate('a', { n: { init: () => 0, reduce: (s) => s } }, {
			topic: 'b',
			windows: { w: { type: 'lifetime', debounce: OVER_INT32 } }
		})).toThrow(/debounce/);
	});
});

describe('reactive delivery across multiple sources', () => {
	const values = (published, topic) => published.filter(item => item.topic === topic).map(item => item.data);

	afterEach(() => {
		vi.useRealTimers();
	});

	it('delivers each aggregate event in breadth-first order and recomputes once with settled state', async () => {
		const { platform, published } = createMockPlatform();
		const aggB = live.aggregate('dia:a', {
			x: { init: () => 0, reduce: (_s, _e, d) => d.v * 2 }
		}, { topic: 'dia:b' });
		const aggC = live.aggregate('dia:a', {
			y: { init: () => 0, reduce: (_s, _e, d) => d.v * 3 }
		}, { topic: 'dia:c' });
		const aggD = live.aggregate('dia:b', {
			z: { init: () => 0, reduce: (_s, _e, d) => d.x + 1 }
		}, { topic: 'dia:d' });

		const sources = ['dia:b', 'dia:c', 'dia:d'];
		const snapshot = () => Promise.all([aggB({}), aggC({}), aggD({})]);
		const compute = vi.fn(snapshot);
		const observed = [];
		__registerAggregate('dia/b', aggB);
		__registerAggregate('dia/c', aggC);
		__registerAggregate('dia/d', aggD);
		__registerDerived('dia:summary', live.derived(sources, compute));
		__registerEffect('dia/log', live.effect(sources, async (event, data) => {
			observed.push({ event, data, state: await snapshot() });
		}));
		_activateDerived(platform);

		platform.publish('dia:a', 'set', { v: 10 });
		expect(published.map(item => item.topic)).toEqual(['dia:a', 'dia:b', 'dia:c', 'dia:d']);
		await tick();

		const state = [{ x: 20 }, { y: 30 }, { z: 21 }];
		expect(observed).toEqual(state.map(data => ({ event: 'set', data, state })));
		expect(compute).toHaveBeenCalledTimes(1);
		expect(values(published, 'dia:summary')).toEqual([state]);
	});

	it('discards an aggregate output queued before another reducer resets it', () => {
		const { platform, published } = createMockPlatform();
		__registerAggregate('stats/count', live.aggregate('orders', {
			n: { init: () => 0, reduce: n => n + 1 }
		}, { topic: 'count', forget: 'reset' }));
		__registerAggregate('stats/total', live.aggregate('orders', {
			total: { init: () => 0, reduce: (n, event) => {
				// The count has folded this event. Its output is still queued.
				if (event === 'reset') _purgeAggregateCohorts('person', platform);
				return n + 1;
			} }
		}, { topic: 'total', forget: 'retain' }));
		_activateDerived(platform);

		platform.publish('orders', 'add', {});
		platform.publish('orders', 'reset', {});
		platform.publish('orders', 'add', {});
		expect(values(published, 'count')).toEqual([{ n: 1 }, { n: 0 }, { n: 1 }]);
		expect(values(published, 'total')).toEqual([{ total: 1 }, { total: 2 }, { total: 3 }]);
	});

	it.each([false, true])('updates downstream streams before a slow sibling settles (failure: %s)', async fail => {
		const { platform, published } = createMockPlatform();
		const slow = Promise.withResolvers();
		let fastValue = 0;
		let slowValue = 0;
		__registerDerived('branch:fast', live.derived(['input'], async () => ++fastValue));
		__registerDerived('branch:slow', live.derived(['input'], async () => {
			await slow.promise;
			if (fail) throw new Error('slow branch failed');
			return ++slowValue;
		}));
		__registerDerived('summary', live.derived(['branch:fast', 'branch:slow'], () => [fastValue, slowValue]));
		__registerAggregate('stats/history', live.aggregate('summary', {
			last: { init: () => null, reduce: (_s, _e, data) => data }
		}, { topic: 'history' }));
		_activateDerived(platform);

		platform.publish('input', 'go', {});
		await tick();
		expect(values(published, 'history')).toEqual([{ last: [1, 0] }]);

		slow.resolve();
		await tick();
		const expected = fail ? [[1, 0]] : [[1, 0], [1, 1]];
		expect(values(published, 'summary')).toEqual(expected);
		expect(values(published, 'history')).toEqual(expected.map(last => ({ last })));
	});

	it('keeps delivering fast updates while new input repeatedly supersedes a slow computation', async () => {
		const env = createTestEnv();
		const releases = [];
		const seen = [];
		let revision = 0;
		const sources = ['stats/fast', 'stats/slow'];
		try {
			env.register('stats', {
				fast: live.derived(['input'], async () => revision),
				slow: live.derived(['input'], () => {
					const start = revision;
					return new Promise(resolve => releases.push(() => resolve('slow-' + start)));
				}),
				summary: live.derived(sources, () => revision),
				log: live.effect(sources, (_event, data) => { seen.push(data); })
			});
			const stream = env.connect().subscribe('stats/summary');
			await stream.waitFor(value => value === 0);

			const revisions = Array.from({ length: 24 }, (_, i) => i + 1);
			for (const next of revisions) {
				revision = next;
				env.platform.publish('input', 'set', revision);
				await tick();
				if (next % 3 === 0) {
					// The old result is stale. Only the latest input should be retried.
					expect(releases).toHaveLength(1);
					releases.shift()();
					await tick();
				}
			}
			expect(stream.events.map(event => event.data)).toEqual(revisions);
			expect(seen).toEqual(revisions);

			expect(releases).toHaveLength(1);
			releases.shift()();
			await tick();
			expect(seen).toEqual([...revisions, 'slow-24']);
			expect(stream.events.map(event => event.data)).toEqual([...revisions, 24]);
			expect(releases).toHaveLength(0);
		} finally {
			env.cleanup();
		}
	});

	it('keeps processing fast results while a sibling is stalled after two timeouts', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { platform, published } = createMockPlatform();
		const pending = [];
		const timeouts = [];
		const restore = setOperationalEventSink(event => {
			if (event.event === 'reactive.derived.timeout') timeouts.push(event.attributes.path);
		});
		try {
			let revision = 0;
			__registerDerived('slow', live.derived(['input'], () => {
				const run = Promise.withResolvers();
				pending.push({ revision, resolve: run.resolve });
				return run.promise;
			}, { timeoutMs: 100 }));
			__registerDerived('fast', live.derived(['input'], () => revision));
			__registerDerived('summary', live.derived(['fast', 'slow'], () => revision));
			_activateDerived(platform);

			for (const next of [1, 2, 3, 4]) {
				revision = next;
				platform.publish('input', 'set', next);
				await tick();
				expect(values(published, 'summary').at(-1)).toBe(next);
				if (next <= 2) await vi.advanceTimersByTimeAsync(100);
			}
			expect(timeouts).toEqual(['slow', 'slow']);
			expect(pending.map(run => run.revision)).toEqual([1, 2]);

			pending[0].resolve(1);
			await tick();
			expect(pending.map(run => run.revision)).toEqual([1, 2, 4]);
			pending[2].resolve(4);
			pending[1].resolve(2);
			await tick();
			expect(values(published, 'slow')).toEqual([4]);
			expect(values(published, 'summary')).toEqual([1, 2, 3, 4, 4]);
		} finally {
			restore();
		}
	});

	it('resets the debounce of one branch without deferring effects or derived streams on the other', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { platform, published } = createMockPlatform();
		const seen = [];
		let runs = 0;
		const sources = ['branch:fast', 'branch:slow'];
		__registerDerived('branch:fast', live.derived(['first'], async () => 'fast'));
		__registerDerived('branch:slow', live.derived(['first', 'second'], () => 'slow', { debounce: 15 }));
		__registerDerived('summary', live.derived(sources, () => ++runs));
		__registerEffect('stats/log', live.effect(sources, (_event, data) => { seen.push(data); }));
		_activateDerived(platform);

		platform.publish('first', 'go', {});
		await vi.advanceTimersByTimeAsync(5);
		platform.publish('second', 'go', {});
		await vi.advanceTimersByTimeAsync(14);
		expect(values(published, 'summary')).toEqual([1]);
		expect(seen).toEqual(['fast']);

		await vi.advanceTimersByTimeAsync(1);
		expect(values(published, 'summary')).toEqual([1, 2]);
		expect(seen).toEqual(['fast', 'slow']);
	});

	it('skips an obsolete result when a late source invalidates a debounced computation mid-run', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { platform, published } = createMockPlatform();
		const late = Promise.withResolvers();
		const held = Promise.withResolvers();
		let runs = 0;
		const seen = [];
		__registerDerived('late', live.derived(['first'], () => late.promise));
		__registerDerived('slow', live.derived(['late', 'second'], () => {
			if (++runs === 1) return held.promise;
			return 'fresh';
		}, { debounce: 35 }));
		__registerDerived('fast', live.derived(['second'], async () => 'fast'));
		__registerEffect('stats/log', live.effect(['slow', 'fast'], (_event, data) => { seen.push(data); }));
		_activateDerived(platform);

		platform.publish('first', 'go', {});
		platform.publish('second', 'go', {});
		await vi.advanceTimersByTimeAsync(35);
		expect(runs).toBe(1);
		expect(seen).toEqual(['fast']);

		late.resolve('changed');
		await tick();
		held.resolve('obsolete');
		await vi.advanceTimersByTimeAsync(34);
		expect(runs).toBe(1);
		expect(values(published, 'slow')).toEqual([]);
		expect(seen).toEqual(['fast']);

		await vi.advanceTimersByTimeAsync(1);
		expect(runs).toBe(2);
		expect(values(published, 'slow')).toEqual(['fresh']);
		expect(seen).toEqual(['fast', 'fresh']);
	});

	it('delivers independent completions from overlapping roots in publication order', async () => {
		const { platform, published } = createMockPlatform();
		const first = Promise.withResolvers();
		const second = Promise.withResolvers();
		const sources = ['first:slow', 'second:slow', 'second:fast'];
		const seen = [];
		let runs = 0;
		__registerDerived('first:slow', live.derived(['first'], () => first.promise));
		__registerDerived('second:slow', live.derived(['second'], () => second.promise));
		__registerDerived('second:fast', live.derived(['second'], async () => 'fast'));
		__registerDerived('summary', live.derived(sources, () => ++runs));
		__registerEffect('stats/log', live.effect(sources, (_event, data) => { seen.push(data); }));
		_activateDerived(platform);

		platform.publish('first', 'go', {});
		platform.publish('second', 'go', {});
		await tick();
		expect(seen).toEqual(['fast']);

		first.resolve('first');
		await tick();
		expect(seen).toEqual(['fast', 'first']);
		expect(values(published, 'summary')).toEqual([1, 2]);

		second.resolve('second');
		await tick();
		expect(seen).toEqual(['fast', 'first', 'second']);
		expect(values(published, 'summary')).toEqual([1, 2, 3]);
	});

	it('invalidates a derived result when it republishes its source before returning', async () => {
		const { platform, published } = createMockPlatform();
		const seen = [];
		let revision = 1;
		__registerDerived('primary', live.derived(['input'], () => {
			const start = revision;
			if (start === 1) {
				revision = 2;
				platform.publish('input', 'set', revision);
			}
			return start;
		}));
		__registerDerived('sibling', live.derived(['input'], () => revision));
		__registerEffect('stats/log', live.effect(['input'], (_event, data) => { seen.push(data); }));
		_activateDerived(platform);

		platform.publish('input', 'set', revision);
		await tick();
		revision = 3;
		platform.publish('input', 'set', revision);
		await tick();
		expect(seen).toEqual([1, 2, 3]);
		expect(values(published, 'primary')).toEqual([2, 3]);
		expect(values(published, 'sibling')).toEqual([2, 3]);
	});

	it('delivers synchronous aggregate updates triggered by a synchronous publish inside live.derived', async () => {
		const { platform } = createMockPlatform();
		const aggSeen = [];

		const dA = live.derived(['syncp:in'], async () => {
			platform.publish('syncp:mid', 'created', { v: 42 });
			await tick();
			return 'done';
		});
		const agg = live.aggregate('syncp:mid', {
			last: { init: () => 0, reduce: (_s, _e, d) => { aggSeen.push(d.v); return d.v; } }
		}, { topic: 'syncp:out' });

		__registerDerived('syncp:d', dA);
		__registerAggregate('syncp/agg', agg);
		_activateDerived(platform);

		platform.publish('syncp:in', 'go', {});
		await tick();
		expect(aggSeen).toEqual([42]);
		expect(values(platform.published, 'syncp:out')).toEqual([{ last: 42 }]);
		expect((await agg({})).last).toBe(42);
	});

	it('cancels debounces and ignores stale sibling results across HMR restore', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { platform, published } = createMockPlatform();
		const slow = Promise.withResolvers();
		const sources = ['hmr:fast', 'hmr:slow'];
		const seen = [];
		let revision = 1;
		__registerDerived('hmr:fast', live.derived(['input'], () => revision));
		__registerDerived('hmr:slow', live.derived(['input'], () => revision === 1 ? slow.promise : 'fresh'));
		__registerDerived('hmr:summary', live.derived(sources, () => revision, { debounce: 10 }));
		__registerEffect('hmr/log', live.effect(sources, (_event, data) => { seen.push(data); }, { debounce: 10 }));
		_activateDerived(platform);

		platform.publish('input', 'go', {});
		await tick();
		expect(values(published, 'hmr:fast')).toEqual([1]);

		const snap = _prepareHmr();
		_restoreHmr(snap);
		slow.resolve('stale');
		await vi.advanceTimersByTimeAsync(20);
		expect(values(published, 'hmr:slow')).toEqual([]);
		expect(values(published, 'hmr:summary')).toEqual([]);
		expect(seen).toEqual([]);

		revision = 2;
		platform.publish('input', 'go', {});
		await vi.advanceTimersByTimeAsync(10);
		expect(values(published, 'hmr:fast')).toEqual([1, 2]);
		expect(values(published, 'hmr:slow')).toEqual(['fresh']);
		expect(values(published, 'hmr:summary')).toEqual([2]);
		expect(seen).toEqual(['fresh']);
	});

	it('breaks mutual derived cycles triggered by a common root without deadlocking', async () => {
		const { platform } = createMockPlatform();
		let runsB = 0;
		let runsC = 0;

		const dB = live.derived(['mcyc:a', 'mcyc:c'], async () => { runsB++; await tick(); return runsB; });
		const dC = live.derived(['mcyc:a', 'mcyc:b'], async () => { runsC++; await tick(); return runsC; });
		__registerDerived('mcyc:b', dB);
		__registerDerived('mcyc:c', dC);
		_activateDerived(platform);

		platform.publish('mcyc:a', 'go', {});
		await advanceTicks(24);

		const total = runsB + runsC;
		expect(runsB).toBeGreaterThan(0);
		expect(runsC).toBeGreaterThan(0);
		expect(total).toBeLessThanOrEqual(20);
		await advanceTicks(2);
		expect(runsB + runsC).toBe(total);
	});
});

describe('per-field privacy noise stability and NaN-commutative combineMax/combineMin', () => {
	it('keeps a field noise draw invariant when earlier fields toggle null/NaN or dynamic keys appear', () => {
		const cfg = { k: 1, epsilon: 1, delta: 1e-5, sensitivity: 1, noise: 'laplace', strategy: 'perturb', contributor: null, fields: null };
		const seed = ' stats 1000';
		const secret = 'test-privacy-secret-key';

		const r1 = _applyAggregatePrivacy({ a: null, b: 100 }, 10, seed, cfg, secret);
		const r2 = _applyAggregatePrivacy({ a: 50, b: 100 }, 10, seed, cfg, secret);
		const r3 = _applyAggregatePrivacy({ a: Number.NaN, b: 100 }, 10, seed, cfg, secret);
		const r4 = _applyAggregatePrivacy({ aa: 1, a: 50, b: 100 }, 10, seed, cfg, secret);
		const r5 = _applyAggregatePrivacy({ b: 100 }, 10, seed, cfg, secret);

		expect(r1.suppress).toBe(false);
		if (!r1.suppress && !r2.suppress && !r3.suppress && !r4.suppress && !r5.suppress) {
			expect(r2.value.b).toBe(r1.value.b);
			expect(r3.value.b).toBe(r1.value.b);
			expect(r4.value.b).toBe(r1.value.b);
			expect(r5.value.b).toBe(r1.value.b);
			// Different fields still get distinct noise draws (not identical offsets).
			expect(r2.value.a - 50).not.toBe(r2.value.b - 100);
		}

		// Gaussian per-field invariance and secret invalidation.
		const gCfg = { ...cfg, noise: 'gaussian' };
		const g1 = _applyAggregatePrivacy({ a: null, b: 100 }, 10, seed, gCfg, secret);
		const g2 = _applyAggregatePrivacy({ a: 50, b: 100 }, 10, seed, gCfg, secret);
		const g3 = _applyAggregatePrivacy({ a: 50, b: 100 }, 10, seed, gCfg, 'different-privacy-secret');
		if (!g1.suppress && !g2.suppress && !g3.suppress) {
			expect(g2.value.b).toBe(g1.value.b);
			expect(g3.value.b).not.toBe(g2.value.b);
		}
	});

	it('makes combineMax and combineMin commutative across NaN and null buckets', () => {
		expect(combineMax(Number.NaN, 5)).toBe(5);
		expect(combineMax(5, Number.NaN)).toBe(5);
		expect(combineMin(Number.NaN, 5)).toBe(5);
		expect(combineMin(5, Number.NaN)).toBe(5);

		expect(combineMax(Number.NaN, -3, null)).toBe(-3);
		expect(combineMax(-3, null, Number.NaN)).toBe(-3);
		expect(combineMin(Number.NaN, -3, null)).toBe(-3);
		expect(combineMin(-3, null, Number.NaN)).toBe(-3);

		expect(combineMax(Number.NaN, Number.NaN)).toBe(0);
		expect(combineMin(Number.NaN, Number.NaN)).toBe(0);
	});
});
