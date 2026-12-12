// @ts-check
//
// Benchmarks for area-of-interest relevancy. Run with: node bench/interest.mjs
//
// Two questions a number, not an assertion, has to answer:
//
//   1. The mega-lobby win: how much does the per-tick relevancy pass cut what each
//      subscriber is delivered, and what does that pass cost, as the entity count
//      climbs from one arena to a whole lobby.
//
//   2. The performance merge blocker: turning interest OFF must cost nothing. The
//      publish loop gains exactly one `rec.interest && updates.length > 0` gate
//      (false) and one `if (relevancy)` gate (false) per tick, plus one extra
//      falsy check per update. This measures that the interest-off publish loop is
//      within noise of the ungated broadcast-all loop.

import { createInterestState } from '../src/server/interest.js';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';

function formatNs(ns) {
	if (ns < 1000) return ns.toFixed(1) + 'ns';
	if (ns < 1e6) return (ns / 1000).toFixed(2) + 'us';
	return (ns / 1e6).toFixed(2) + 'ms';
}

/**
 * A deterministic catalog of `n` entities moving over a square board (no RNG): a
 * fresh array of fresh state objects each tick, every entity stepped by a stable
 * per-entity velocity. Because the relevancy pass is delta-gated (it delivers an
 * entity only when its state changed since last sent), this models the realistic
 * "everyone is moving" load - the worst case for delivered bandwidth.
 */
function makeMovingCatalog(n, board, t) {
	const catalog = new Array(n);
	for (let i = 0; i < n; i++) {
		const x0 = (i * 1103515245 + 12345) % board;
		const y0 = (i * 1664525 + 1013904223) % board;
		const vx = ((i * 31 + 7) % 17) - 8; // stable per-entity velocity in [-8, 8]
		const vy = ((i * 13 + 3) % 17) - 8;
		catalog[i] = { key: 'e' + i, state: { x: (x0 + vx * t + board) % board, y: (y0 + vy * t + board) % board } };
	}
	return catalog;
}

function bestMedian(fn, trials) {
	const samples = [];
	for (let t = 0; t < trials; t++) {
		const start = performance.now();
		fn();
		samples.push(performance.now() - start);
	}
	samples.sort((a, b) => a - b);
	return { best: samples[0], median: samples[Math.floor(samples.length / 2)] };
}

// --- 1. Mega-lobby cull effectiveness + cost ---------------------------------
//
// A square board scaled with the population so the local density (and the AoI
// radius's reach) stays roughly constant - the realistic case where each player
// sees a bounded neighbourhood no matter how big the lobby grows.

function benchCull() {
	console.log('--- area-of-interest cull (each subscriber centred on its own entity) ---');
	console.log('entities |   compute/tick   | delivered/subscriber | bandwidth saved');
	console.log('-'.repeat(72));
	for (const n of [48, 256, 1024, 4096, 16384]) {
		// Density held ~constant: board area grows with n, radius fixed. With ~n/area
		// density and a radius reach, each subscriber sees a bounded neighbourhood.
		const board = Math.round(Math.sqrt(n) * 220);
		const radius = 500;
		const subscribers = makeMovingCatalog(n, board, 0).map((e) => e.key); // every owner is a subscriber
		const lod = [{ within: 150, rate: 1 }, { within: 320, rate: 3 }, { within: 500, rate: 8 }];
		const state = createInterestState({ radius, position: (s) => ({ x: s.x, y: s.y }), lod });

		// Warm + settle LOD bands across a few moving ticks.
		for (let t = 0; t < 8; t++) state.compute(makeMovingCatalog(n, board, t), subscribers, t);

		// Measure the delivered fraction over a window of MOVING ticks (LOD throttling
		// makes it vary tick to tick; average it).
		let delivered = 0;
		const window = 8;
		for (let t = 8; t < 8 + window; t++) {
			const rel = state.compute(makeMovingCatalog(n, board, t), subscribers, t);
			for (const set of rel.values()) delivered += set.size;
		}
		const avgDeliveredPerSub = delivered / (window * subscribers.length);
		const savedPct = (1 - avgDeliveredPerSub / n) * 100;

		let tick = 100;
		const { best, median } = bestMedian(() => {
			for (let i = 0; i < 5; i++) { state.compute(makeMovingCatalog(n, board, tick), subscribers, tick); tick++; }
		}, 25);
		const perTickBest = (best * 1e6) / 5; // ns per compute() call (includes catalog rebuild)

		console.log(
			String(n).padStart(8) + ' | ' +
			(formatNs(perTickBest) + ' best').padStart(16) + ' | ' +
			(avgDeliveredPerSub.toFixed(1) + ' of ' + n).padStart(20) + ' | ' +
			savedPct.toFixed(2).padStart(6) + '%'
		);
		void median;
	}
	console.log();
}

// --- 2. hot path: interest-OFF publish loop is free --------------------------
//
// Replicates the exact shape of _smoothTick's update fan-out for an interest-off
// topic (rec.interest === null, single instance), with and without the interest gate,
// over a representative tick's worth of updates. A no-op "publish" stands in for
// the real publishWire so the loop overhead is what is measured, not the wire.

function benchInterestOffGate() {
	console.log('--- interest-off publish loop overhead (gate must be free) ---');
	const recOff = { interest: null, noEcho: true };
	const cluster = false;
	const updates = [];
	for (let i = 0; i < 64; i++) updates.push({ key: 'e' + i, state: { x: i, y: 0 }, ws: { id: i }, commanded: i % 2 === 0 });

	let sink = 0;
	const publish = (u) => { sink += u.key.length; };

	// The actual interest-off path: the gate computes null, the per-update else
	// runs the unchanged broadcast, the trailing cull loop is skipped.
	function withGate() {
		for (let r = 0; r < 20000; r++) {
			const relevancy = (recOff.interest && updates.length > 0) ? {} : null;
			for (let i = 0; i < updates.length; i++) {
				const u = updates[i];
				if (cluster) { /* unreached */ }
				else if (relevancy) { /* unreached */ }
				else publish(u);
			}
			if (relevancy) { /* unreached */ }
		}
	}
	// The ungated baseline: the same fan-out with no gate at all.
	function baseline() {
		for (let r = 0; r < 20000; r++) {
			for (let i = 0; i < updates.length; i++) publish(updates[i]);
		}
	}

	withGate(); baseline(); // warm
	const g = bestMedian(withGate, 25);
	const b = bestMedian(baseline, 25);
	const perCallG = (g.best * 1e6) / (20000 * updates.length);
	const perCallB = (b.best * 1e6) / (20000 * updates.length);
	const overheadPct = ((g.best - b.best) / b.best) * 100;
	console.log(`with interest gate: ${formatNs(perCallG)}/update    baseline: ${formatNs(perCallB)}/update`);
	console.log(`overhead:           ${overheadPct.toFixed(2)}%  (target: within measurement noise)`);
	console.log(`(sink ${sink} - keeps the loop from being optimised away)`);
	console.log();
}

// Optional paired comparison. Copy the baseline interest.js and spatial.js
// together, then run node --expose-gc --max-semi-space-size=32
// bench/interest.mjs --compare path/to/baseline/interest.js
/** @param {string} file */
async function compare(file) {
	const baseline = (await import(pathToFileURL(file).href)).createInterestState;
	/** @param {number[]} rows */
	const median = rows => rows.sort((a, b) => a - b)[rows.length >> 1];
	const turn = () => new Promise(resolve => setImmediate(resolve));
	let collections = 0;
	const observer = new PerformanceObserver(list => { collections += list.getEntries().length; });
	observer.observe({ entryTypes: ['gc'] });
	const lod = [{ within: 150, rate: 1 }, { within: 320, rate: 3 }, { within: 500, rate: 8 }];
	/** @type {[string, number, number][]} */
	const scenarios = [
		['small', 48, 1500], ['idle', 200, 1500], ['moving', 200, 1500],
		['budget', 200, 1500], ['churn', 200, 1500], ['indexed', 1024, 7000], ['whole', 200, 1500]
	];
	for (const [mode, n, board] of scenarios) {
		const frames = Array.from({ length: 16 }, (_, tick) => makeMovingCatalog(n, board, mode === 'budget' ? 0 : tick));
		if (mode === 'churn') {
			for (const [i, frame] of frames.entries()) {
				for (let j = n / 2; j < n; j++) frame[j].key += '-' + i;
			}
		}
		const subs = frames[0].map(row => mode === 'whole' ? 'viewer-' + row.key : row.key);
		if (mode === 'churn') subs.length = n / 2;
		/** @type {Parameters<typeof createInterestState>[0]} */
		const config = { radius: 500, position: state => state, lod: mode === 'whole' ? undefined : lod };
		const cap = mode === 'budget' ? () => 10 : undefined;
		/** @type {Array<{ state: ReturnType<typeof createInterestState>, us: number[], bytes: number[], delta: number }>} */
		const order = [baseline, createInterestState].map(create => ({ state: create(config), us: [], bytes: [], delta: 0 }));
		const [before, after] = order;
		/** @param {typeof before} run @param {number} tick */
		const step = (run, tick) => run.state.compute(frames[mode === 'idle' ? 0 : tick % frames.length], subs, tick, cap);
		let tick = 0;
		for (; tick < 32; tick++) assert.deepEqual(step(after, tick), step(before, tick));
		const visible = subs.reduce((sum, id) => sum + Array.from(before.state.getCandidates(id) ?? []).length, 0);
		const count = n < 100 ? 100 : n > 500 ? 3 : 8;
		// Interleave elapsed-time trials with normal GC, outside catalog creation.
		for (let trial = 0; trial < 31; trial++) {
			for (const run of order.reverse()) {
				const start = performance.now();
				for (let i = 0; i < count; i++) step(run, tick + i);
				if (trial >= 6) run.us.push((performance.now() - start) * 1000 / count);
			}
			tick += count;
		}
		// Only compare heap deltas for a matched pair without a collection.
		if (global.gc) {
			for (let trial = 0; trial < 48 && before.bytes.length < 11; trial++) {
				global.gc();
				await turn(); await turn();
				const start = collections;
				for (const run of order.reverse()) {
					const heap = process.memoryUsage().heapUsed;
					step(run, tick);
					run.delta = process.memoryUsage().heapUsed - heap;
				}
				tick++;
				await turn(); await turn();
				if (collections === start && before.delta >= 0 && after.delta >= 0) {
					for (const run of order) run.bytes.push(run.delta);
				}
			}
			assert.equal(before.bytes.length, 11);
		}
		const us = [before, after].map(run => +median(run.us).toFixed(2));
		const bytes = global.gc ? [before, after].map(run => median(run.bytes)) : undefined;
		console.log(JSON.stringify({ mode, n, visible, us, bytes, changePct: +((us[1] / us[0] - 1) * 100).toFixed(1) }));
	}
	observer.disconnect();
}

if (process.argv[2] === '--compare') await compare(process.argv[3]);
else {
	console.log('svelte-realtime area-of-interest benchmark');
	console.log('='.repeat(72));
	console.log();
	benchCull();
	benchInterestOffGate();
	console.log('Done.');
}
