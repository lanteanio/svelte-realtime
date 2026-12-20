// The transient spatial index behind area-of-interest relevancy: distance-
// squared radius cull, the deliver-all clamp, always-visible passthrough, and
// the load-bearing invariant that the indexed cull returns exactly the same set
// as the flat cull (so the INDEX_CROSSOVER switch never changes WHO is relevant,
// only the cost).

import { describe, it, expect } from 'vitest';
import { createSpatialIndex, cellSlot, INDEX_CROSSOVER } from '../src/server/spatial.js';
import { coordinates } from './helpers/coordinates.js';

/** Resolve a query result (entry indices) to a sorted key set for comparison. */
function keysOf(indices, keys) {
	return indices.map((i) => keys[i]).sort();
}

describe('spatial index (relevancy grid)', () => {
	it.each([
		[8192, 0], [0, 8192], [3610, 0], [0, 3620], [2 ** 32, 0], [0, 2 ** 32],
		[33928, 14744], [20955, 135697]
	])(
		'keeps linear probes short for cells separated by (%i, %i)', (dx, dy) => {
			const n = 3000;
			const points = coordinates(Array.from({ length: n }, (_, i) => ({ x: i * dx, y: i * dy })));
			const index = createSpatialIndex({ cell: 1 });
			index.buildSoA(...points);
			// Count probes for this insertion order without timing the test or
			// adding counters to every lookup in a running world.
			const capacity = 2 ** Math.ceil(Math.log2(2 * n));
			const used = new Uint8Array(capacity);
			let probes = 0;
			for (let i = n - 1; i >= 0; i--) {
				let slot = cellSlot(i * dx, i * dy, 32 - Math.log2(capacity));
				while (used[slot]) { probes++; slot = (slot + 1) & (capacity - 1); }
				used[slot] = 1;
				if (i % 6 === 0) {
					const expected = index.cullDirectSoA(i * dx, i * dy, 1, ...points, []).slice();
					expect(index.cullIndexedSoA(i * dx, i * dy, 1, ...points, [])).toEqual(expected);
				}
			}
			expect(probes).toBeLessThan(n * 2);
		}
	);

	it('keeps positions beyond the grid domain available to a flat query', () => {
		const index = createSpatialIndex({ cell: 1 });
		const x = 2 ** 64;
		const points = coordinates([{ x, y: 0 }, { x: 2 * x, y: 0 }, null]);
		index.buildSoA(...points);
		expect(index.cullIndexedSoA(x, 0, 1, ...points, [2])).toEqual([2, 0]);
		expect(index.cullIndexedSoA(0, 0, 1, ...points, [2])).toEqual([2]);
		index.release();
		expect(index.cullIndexedSoA(x, 0, 1, ...points, [2])).toEqual([2]);
	});

	it.each([false, true])('clears stale chains at generation rollover (release: %s)', release => {
		const index = createSpatialIndex({ cell: 16, generationLimit: 3 });
		const points = coordinates(Array.from({ length: 8 }, (_, x) => ({ x: x + 1, y: 8 })));
		index.buildSoA(...points);
		if (release) {
			index.buildSoA(...points);
			index.release();
		} else {
			// Leave the first generation's stamp untouched until the wrap.
			index.buildSoA(...coordinates([]));
		}
		index.buildSoA(...points);
		// Stop a cyclic list immediately even when the generation clear is broken.
		let reads = 0;
		const xs = new Proxy(points[0], {
			get(target, key) {
				if (++reads > 8) throw new Error('repeated grid entry');
				return target[key];
			}
		});
		expect(index.cullIndexedSoA(5, 8, 5, xs, points[1], points[2], 8, []))
			.toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
	});

	it('the flat scan returns entities within the radius (distance-squared) plus always-visible', () => {
		const idx = createSpatialIndex({ cell: 256 });
		const positions = [
			{ x: 0, y: 0 }, // 0: at center
			{ x: 30, y: 40 }, // 1: dist 50 - inside r=100
			{ x: 100, y: 0 }, // 2: dist 100 - exactly on the boundary (inclusive)
			{ x: 101, y: 0 }, // 3: dist 101 - just outside
			null // 4: always-visible
		];
		const keys = ['a', 'b', 'c', 'd', 'ALWAYS'];
		const res = idx.cullDirectSoA(0, 0, 100, ...coordinates(positions), [4]);
		expect(keysOf(res, keys)).toEqual(['ALWAYS', 'a', 'b', 'c']); // d excluded, ALWAYS always in
	});

	it('the grid matches the flat scan across radii and centers (the crossover invariant)', () => {
		const idx = createSpatialIndex({ cell: 64 });
		const keys = [];
		const positions = [];
		// A deterministic spread of 200 entities over a 2000x2000 board (no RNG - determinism seam).
		for (let i = 0; i < 200; i++) {
			keys.push('e' + i);
			positions.push({ x: (i * 137) % 2000, y: (i * 311) % 2000 });
		}
		const alwaysVisible = [];
		const points = coordinates(positions);
		idx.buildSoA(...points);
		for (const [cx, cy, r] of [
			[0, 0, 100],
			[1000, 1000, 300],
			[500, 1500, 64],
			[1999, 1999, 500],
			[250, 250, 1] // tiny radius
		]) {
			const direct = keysOf(idx.cullDirectSoA(cx, cy, r, ...points, alwaysVisible), keys);
			const indexed = keysOf(idx.cullIndexedSoA(cx, cy, r, ...points, alwaysVisible), keys);
			expect(indexed).toEqual(direct);
		}
	});

	it('the deliver-all clamp returns everything when the radius spans more cells than there are entities', () => {
		const idx = createSpatialIndex({ cell: 16 }); // tiny cells -> a big radius spans many
		const positions = [
			{ x: 0, y: 0 },
			{ x: 500, y: 500 },
			{ x: -500, y: -500 }
		];
		const keys = ['a', 'b', 'c'];
		const points = coordinates(positions);
		idx.buildSoA(...points);
		// radius 2000 over 16-unit cells spans ~250x250 = 62500 cells >> 3 entities -> deliver-all path,
		// and every entity is in fact within 2000 of the origin so the result is everything anyway.
		const res = idx.cullIndexedSoA(0, 0, 2000, ...points, []);
		expect(keysOf(res, keys)).toEqual(['a', 'b', 'c']);
	});

	it('build/release recycles buckets without leaking or mixing ticks', () => {
		const idx = createSpatialIndex({ cell: 100 });
		const a = [{ x: 0, y: 0 }, { x: 50, y: 50 }];
		const aPoints = coordinates(a);
		idx.buildSoA(...aPoints);
		expect(keysOf(idx.cullIndexedSoA(0, 0, 100, ...aPoints, []), ['a', 'b'])).toEqual(['a', 'b']);
		// A second tick with a different population must not see the first tick's entries.
		const b = [{ x: 1000, y: 1000 }];
		const bPoints = coordinates(b);
		idx.buildSoA(...bPoints);
		expect(idx.cullIndexedSoA(0, 0, 100, ...bPoints, [])).toEqual([]); // far away, none in radius
	});

	it('INDEX_CROSSOVER is the documented 512 default', () => {
		expect(INDEX_CROSSOVER).toBe(512);
	});

	it('typed-array SoA grid handles large coordinates, 3000+ entities, non-power-of-two cells, and O(1) release cleanly', () => {
		const idx = createSpatialIndex({ cell: 100 });
		const n = 3200;
		const xs = new Float64Array(n);
		const ys = new Float64Array(n);
		const hasPos = new Uint8Array(n);
		const keys = new Array(n);
		const alwaysVisible = [];
		// Include coordinates past |cx| >= 52 and non-power-of-two exact cell edges (e.g. 2900 / 100 === 29).
		const baseOffset = 1_000_000;
		for (let i = 0; i < n; i++) {
			keys[i] = 'e' + i;
			if (i % 500 === 0) {
				hasPos[i] = 0;
				alwaysVisible.push(i);
			} else {
				hasPos[i] = 1;
				xs[i] = baseOffset + ((i * 73) % 10000) - 5000;
				ys[i] = -baseOffset + ((i * 137) % 10000) - 5000;
			}
		}
		xs[1] = 2900; ys[1] = 2900; hasPos[1] = 1;
		idx.buildSoA(xs, ys, hasPos, n);
		for (const [cx, cy, r] of [
			[baseOffset, -baseOffset, 350],
			[baseOffset + 2500, -baseOffset - 2500, 600],
			[2900, 2900, 10]
		]) {
			const direct = keysOf(idx.cullDirectSoA(cx, cy, r, xs, ys, hasPos, n, alwaysVisible), keys);
			const indexed = keysOf(idx.cullIndexedSoA(cx, cy, r, xs, ys, hasPos, n, alwaysVisible), keys);
			expect(indexed).toEqual(direct);
		}
		idx.release();
		expect(keysOf(idx.cullIndexedSoA(2900, 2900, 10, xs, ys, hasPos, n, alwaysVisible), keys))
			.toEqual(keysOf(alwaysVisible, keys));
	});
});
