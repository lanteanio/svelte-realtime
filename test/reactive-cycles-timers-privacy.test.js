import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	live,
	combineMax,
	combineMin,
	combineSum,
	configureAlarm,
	realtime,
	__registerDerived,
	__registerEffect,
	__registerAggregate,
	_activateDerived,
	_prepareHmr,
	_resetStaleWatch
} from '../src/server.js';
import { _applyAggregatePrivacy, _resetNoiseBlockCache } from '../src/server/differential-privacy.js';
import { mockPlatform } from './helpers/mock-platform.js';

function createMockPlatform() {
	const platform = mockPlatform();
	return { platform, published: platform.published };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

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
		await wait(60);

		const afterFirstA = countA;
		const afterFirstB = countB;
		expect(afterFirstA).toBeGreaterThan(0);
		expect(afterFirstB).toBeGreaterThan(0);
		expect(afterFirstA + afterFirstB).toBeLessThanOrEqual(12);

		// Confirm loop truly terminated (no further increments after settling).
		await wait(40);
		expect(countA).toBe(afterFirstA);
		expect(countB).toBe(afterFirstB);

		// A fresh independent root publish still triggers normally.
		platform.publish('cyc:a', 'created', { seed: 2 });
		await wait(60);
		expect(countB).toBeGreaterThan(afterFirstB);
		expect(published.length).toBeGreaterThan(0);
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
		await wait(60);

		const total = hitsA + hitsB;
		expect(total).toBeGreaterThan(0);
		expect(total).toBeLessThanOrEqual(12);

		await wait(40);
		expect(hitsA + hitsB).toBe(total);

		// Independent publish still fires afterwards.
		platform.publish('fx:a', 'fresh', { n: 1 });
		await wait(60);
		expect(hitsA + hitsB).toBeGreaterThan(total);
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

			const total = reducesA + reducesB;
			expect(total).toBeGreaterThan(0);
			expect(total).toBeLessThanOrEqual(12);

			await vi.advanceTimersByTimeAsync(60);
			expect(reducesA + reducesB).toBe(total);

			// Fresh independent publish is not poisoned by the earlier stopped cycle.
			platform.publish('dagg:a', 'seed', { x: 2 });
			await vi.advanceTimersByTimeAsync(300);
			expect(reducesA + reducesB).toBeGreaterThan(total);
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

describe('reactive diamond glitch elimination', () => {
	it('fires live.effect once with settled state on a synchronous aggregate diamond A -> B, C -> D', async () => {
		const { platform } = createMockPlatform();
		const aggB = live.aggregate('dia:a', {
			x: { init: () => 0, reduce: (_s, _e, d) => d.v * 2 }
		}, { topic: 'dia:b' });
		const aggC = live.aggregate('dia:a', {
			y: { init: () => 0, reduce: (_s, _e, d) => d.v * 3 }
		}, { topic: 'dia:c' });

		const observed = [];
		__registerAggregate('dia/b', aggB);
		__registerAggregate('dia/c', aggC);
		__registerEffect('dia/d', live.effect(['dia:b', 'dia:c'], async () => {
			observed.push({ b: (await aggB({})).x, c: (await aggC({})).y });
		}));
		_activateDerived(platform);

		platform.publish('dia:a', 'set', { v: 10 });
		await wait(20);

		expect(observed).toEqual([{ b: 20, c: 30 }]);
	});

	it('waits for both async derived branches in a diamond before firing downstream derived and aggregate', async () => {
		const { platform } = createMockPlatform();
		let valB = 0;
		let valC = 0;
		const mRuns = [];
		const aggSnapshots = [];

		const dB = live.derived(['adia:a'], async () => {
			await wait(5);
			valB += 1;
			return valB;
		});
		const dC = live.derived(['adia:a'], async () => {
			await wait(25);
			valC += 1;
			return valC;
		});
		const dM = live.derived(['adia:b', 'adia:c'], async () => {
			const snap = { b: valB, c: valC };
			mRuns.push(snap);
			return snap;
		});
		const aggE = live.aggregate('adia:m', {
			last: { init: () => null, reduce: (_s, _e, d) => { aggSnapshots.push(d); return d; } }
		}, { topic: 'adia:e' });

		__registerDerived('adia:b', dB);
		__registerDerived('adia:c', dC);
		__registerDerived('adia:m', dM);
		__registerAggregate('adia/e', aggE);
		_activateDerived(platform);

		platform.publish('adia:a', 'tick', { n: 1 });
		await wait(80);

		// M must run ONCE with (1, 1), never with torn (1, 0), and E must fold ONCE.
		expect(mRuns).toEqual([{ b: 1, c: 1 }]);
		expect(aggSnapshots).toEqual([{ b: 1, c: 1 }]);
	});

	it('does not hang downstream diamond waiters when one sibling derived throws', async () => {
		const { platform } = createMockPlatform();
		let valB = 0;
		const mRuns = [];

		const dB = live.derived(['edia:a'], async () => {
			await wait(5);
			valB += 1;
			return valB;
		});
		const dC = live.derived(['edia:a'], async () => {
			await wait(20);
			throw new Error('branch C failed');
		});
		const dM = live.derived(['edia:b', 'edia:c'], async () => {
			mRuns.push(valB);
			return valB;
		});

		__registerDerived('edia:b', dB);
		__registerDerived('edia:c', dC);
		__registerDerived('edia:m', dM);
		_activateDerived(platform);

		platform.publish('edia:a', 'tick', {});
		await wait(70);

		expect(mRuns).toEqual([1]);
	});

	it('does not release wave 2 diamond waiters prematurely when overlapping wave 1 settles', async () => {
		const { platform } = createMockPlatform();
		let valB = 0;
		let valC = 0;
		const resolversC = [];
		const mRuns = [];

		const dB = live.derived(['ov:a'], async () => {
			await tick();
			valB += 1;
			return valB;
		});
		const dC = live.derived(['ov:a'], async () => {
			await new Promise((r) => resolversC.push(r));
			valC += 1;
			return valC;
		});
		const dM = live.derived(['ov:b', 'ov:c'], async () => {
			const snap = { b: valB, c: valC };
			mRuns.push(snap);
			return snap;
		});
		__registerDerived('ov:b', dB);
		__registerDerived('ov:c', dC);
		__registerDerived('ov:m', dM);
		_activateDerived(platform);

		// The first wave starts B (fast) and C (held).
		platform.publish('ov:a', 'tick', { w: 1 });
		await wait(20);
		expect(valB).toBe(1);
		expect(valC).toBe(0);
		expect(mRuns).toEqual([]);

		// The second wave arrives while C's wave 1 run is still in flight.
		platform.publish('ov:a', 'tick', { w: 2 });
		await wait(20);
		expect(valB).toBe(2);
		expect(mRuns).toEqual([]);

		// Completing C's stale wave 1 run must NOT prematurely wake M for wave 2!
		resolversC.shift()();
		await wait(20);
		expect(mRuns).toEqual([]);

		// Completing C's wave 2 run wakes M once with settled (2, 2).
		resolversC.shift()();
		await wait(30);
		expect(mRuns).toEqual([{ b: 2, c: 2 }]);
	});

	it('does not double-fire a downstream effect or derived for stale wave 1 when wave 2 supersedes blocker C', async () => {
		const { platform } = createMockPlatform();
		const fxEvents = [];
		const mRuns = [];
		let cVal = 0;

		const dB = live.derived(['sup:a1'], async () => { await tick(); return 'b1'; });
		const dC = live.derived(['sup:a1', 'sup:a2'], async () => { cVal++; return 'c' + cVal; }, { debounce: 15 });
		const dM = live.derived(['sup:b', 'sup:c'], async () => { mRuns.push(cVal); return cVal; });
		__registerDerived('sup:b', dB);
		__registerDerived('sup:c', dC);
		__registerDerived('sup:m', dM);
		__registerEffect('sup/fx', live.effect(['sup:b', 'sup:c'], async (_ev, data) => { fxEvents.push(data); }));
		_activateDerived(platform);

		// The first wave triggers B (fast) and C (debounced 15ms) -> M and fx defer on C for wave 1.
		platform.publish('sup:a1', 'go', {});
		await wait(5);
		// The second wave resets C's debounce under wave 2 -> when C finishes, M and fx must fire ONCE (not twice!).
		platform.publish('sup:a2', 'go', {});
		await wait(60);

		expect(mRuns).toEqual([1]);
		expect(fxEvents).toEqual(['c1']);
	});

	// D settles before B arrives at C, or after it when the machine stalls.
	it.each([0, 20])('does not downgrade wave 2 on blocker C when a slower wave 1 branch arrives (success and error paths, D after %i ms)', async (dDelay) => {
		const { platform } = createMockPlatform();
		const mRuns = [];
		let cCalls = 0;
		let failC = false;

		const dB = live.derived(['mono:a1'], async () => { await wait(15); return 'b1'; });
		const dC = live.derived(['mono:b', 'mono:a2'], async () => {
			cCalls++;
			if (failC) throw new Error('c failed');
			return 'c' + cCalls;
		}, { debounce: 25 });
		const dD = live.derived(['mono:a2'], async () => { await (dDelay ? wait(dDelay) : tick()); return 'd2'; });
		const dM = live.derived(['mono:c', 'mono:d'], async () => { mRuns.push(cCalls); return cCalls; });

		__registerDerived('mono:b', dB);
		__registerDerived('mono:c', dC);
		__registerDerived('mono:d', dD);
		__registerDerived('mono:m', dM);
		_activateDerived(platform);

		// Real timers do not keep this order on a loaded machine.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'] });
		try {
			// Success path: wave 1 starts slow B; wave 2 starts debounced C + fast D (M defers on C for wave 2);
			// wave 1's B arrives at C mid-debounce -> C must retain wave 2 and fire M once without leaking waiters.
			platform.publish('mono:a1', 'go', {});
			await vi.advanceTimersByTimeAsync(5);
			platform.publish('mono:a2', 'go', {});
			await vi.advanceTimersByTimeAsync(80);
			expect(mRuns).toEqual([1]);

			// Error path: wave 3 starts slow B, wave 4 starts debounced failing C + fast D ->
			// M must still wake once (not hang!) and must NOT spuriously re-fire wave 2.
			failC = true;
			platform.publish('mono:a1', 'go', {});
			await vi.advanceTimersByTimeAsync(5);
			platform.publish('mono:a2', 'go', {});
			await vi.advanceTimersByTimeAsync(80);
			expect(mRuns).toEqual([1, 2]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps wave 2 deferred when a debounced blocker is invalidated mid-compute by stale wave 1', async () => {
		const { platform } = createMockPlatform();
		const mRuns = [];
		let releaseB;
		const releasesC = [];
		let cFinished = 0;

		const dB = live.derived(['midc:a1'], async () => {
			await new Promise((r) => { releaseB = r; });
			return 'b1';
		});
		const dC = live.derived(['midc:b', 'midc:a2'], async () => {
			if (releasesC.length === 0) {
				await new Promise((r) => releasesC.push(r));
			}
			cFinished++;
			return 'c' + cFinished;
		}, { debounce: 35 });
		const dD = live.derived(['midc:a2'], async () => { await tick(); return 'd2'; });
		const dM = live.derived(['midc:c', 'midc:d'], async () => { mRuns.push(cFinished); return cFinished; });

		__registerDerived('midc:b', dB);
		__registerDerived('midc:c', dC);
		__registerDerived('midc:d', dD);
		__registerDerived('midc:m', dM);
		_activateDerived(platform);

		// The first wave starts held B. The second wave starts debounced C (35ms) + fast D (M defers on C for wave 2).
		platform.publish('midc:a1', 'go', {});
		platform.publish('midc:a2', 'go', {});
		// Wait for C's 35ms debounce to fire so C is actively computing wave 2 mid-await.
		await wait(55);
		expect(releasesC.length).toBe(1);
		expect(mRuns).toEqual([]);

		// Release wave 1 B -> invalidates C mid-compute and arms a fresh 35ms debounce timer (C.timer !== null).
		releaseB();
		await tick();
		// Release C's invalidated wave 2 compute while C.timer is still armed -> must NOT wake M yet!
		releasesC[0]();
		await tick();
		expect(mRuns).toEqual([]);

		// Once C's debounced rerun completes, M runs ONCE with settled state [2].
		await wait(70);
		expect(mRuns).toEqual([2]);
	});

	it('does not let stale wave 1 run M early while M is deferred on a wave 2 blocker', async () => {
		const { platform } = createMockPlatform();
		const mRuns = [];
		let cDone = false;
		let releaseC;

		const dB = live.derived(['stlm:a1'], async () => { await wait(15); return 'b1'; });
		const dC = live.derived(['stlm:a2'], async () => {
			await new Promise((r) => { releaseC = r; });
			cDone = true;
			return 'c2';
		});
		const dD = live.derived(['stlm:a2'], async () => { await tick(); return 'd2'; });
		const dM = live.derived(['stlm:b', 'stlm:c', 'stlm:d'], async () => { mRuns.push(cDone); return cDone; });

		__registerDerived('stlm:b', dB);
		__registerDerived('stlm:c', dC);
		__registerDerived('stlm:d', dD);
		__registerDerived('stlm:m', dM);
		_activateDerived(platform);

		// The first wave starts slow B (15ms). The second wave starts held C + fast D -> M defers on C for wave 2.
		platform.publish('stlm:a1', 'go', {});
		platform.publish('stlm:a2', 'go', {});
		// Wait for slow wave 1 B to arrive at M while C is still held -> M must NOT run early!
		await wait(35);
		expect(mRuns).toEqual([]);

		// Release C -> M runs ONCE with cDone === true.
		releaseC();
		await wait(30);
		expect(mRuns).toEqual([true]);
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
		await wait(20);
		expect(aggSeen).toEqual([42]);
		expect((await agg({})).last).toBe(42);
	});

	it('does not invoke deferred derived or effect waiters during _prepareHmr teardown', async () => {
		const { platform } = createMockPlatform();
		const releases = [];
		let mCalls = 0;
		let fxCalls = 0;

		const dB = live.derived(['hmr:a'], async () => { await tick(); return 1; });
		const dC = live.derived(['hmr:a'], async () => { await new Promise((r) => releases.push(r)); return 1; });
		const dM = live.derived(['hmr:b', 'hmr:c'], async () => { mCalls++; return 1; });
		__registerDerived('hmr:b', dB);
		__registerDerived('hmr:c', dC);
		__registerDerived('hmr:m', dM);
		__registerEffect('hmr/fx', live.effect(['hmr:b', 'hmr:c'], async () => { fxCalls++; }));
		_activateDerived(platform);

		platform.publish('hmr:a', 'go', {});
		await wait(20);
		expect(mCalls).toBe(0);
		expect(fxCalls).toBe(0);

		// Teardown while M and fx are deferred waiting on C must not fire either one.
		_prepareHmr();
		for (const r of releases) r();
		await wait(30);
		expect(mCalls).toBe(0);
		expect(fxCalls).toBe(0);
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
		await wait(60);

		const total = runsB + runsC;
		expect(runsB).toBeGreaterThan(0);
		expect(runsC).toBeGreaterThan(0);
		expect(total).toBeLessThanOrEqual(20);
		await wait(40);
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
