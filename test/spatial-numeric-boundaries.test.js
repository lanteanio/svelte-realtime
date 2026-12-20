import { describe, expect, it } from 'vitest';
import { createSpatialIndex, INDEX_CROSSOVER } from '../src/server/spatial.js';
import { coordinates } from './helpers/coordinates.js';
import { createInterestState } from '../src/server/interest.js';

const cases = [
	{ label: 'zero-square underflow', radius: Number.MIN_VALUE, outside: 2 * Number.MIN_VALUE },
	{ label: 'minimum nonzero square', radius: 1.6e-162, outside: 1.92e-162 },
	{ label: 'rounded minimum nonzero square', radius: 2e-162, outside: 2.4e-162 },
	{ label: 'larger subnormal square', radius: 1e-154, outside: 1.2e-154 },
	{ label: 'small normal square', radius: 2e-154, outside: 2.4e-154 },
	{ label: 'large normal square', radius: 1e154, outside: 1.2e154 },
	{ label: 'overflowing square', radius: 1e200, outside: 1.2e200 }
];
const position = state => state.global ? null : state;
const catalogFor = ({ radius, outside }) => [
	{ key: 'viewer', state: { x: 0, y: 0 } },
	{ key: 'positive', state: { x: radius, y: 0 } },
	{ key: 'negative', state: { x: -radius, y: 0 } },
	{ key: 'outside', state: { x: outside, y: 0 } },
	{ key: 'diagonal', state: { x: radius, y: radius } },
	{ key: 'flag', state: { global: true } }
];

describe('spatial radius comparisons at numeric boundaries', () => {
	it.each([
		{ cell: 0.1, center: 0.8, radius: 0.5, boundary: 0.3, outside: 0.299 },
		{ cell: 256, center: 500, radius: 500, boundary: -1e-14, outside: -1e-12 }
	])('keeps the inclusive boundary when subtraction rounds into an adjacent cell of size $cell',
		({ cell, center, radius, boundary, outside }) => {
			const index = createSpatialIndex({ cell });
			const points = coordinates([{ x: boundary, y: 0 }, { x: outside, y: 0 },
				{ x: center, y: boundary - center }, ...Array(INDEX_CROSSOVER).fill(null)]);
			index.buildSoA(...points);
			expect(index.cullDirectSoA(center, 0, radius, ...points, [])).toEqual([0, 2]);
			expect(index.cullIndexedSoA(center, 0, radius, ...points, []).slice().sort()).toEqual([0, 2]);
		});

	for (const mode of ['direct', 'indexed']) {
		it.each(cases)('keeps axial boundaries and excludes outside points for $label through ' + mode, ({ radius, outside }) => {
			const positions = [{ x: 0, y: 0 }, { x: radius, y: 0 }, { x: -radius, y: 0 },
				{ x: outside, y: 0 }, { x: radius, y: radius }, ...Array(INDEX_CROSSOVER).fill(null)];
			const always = positions.length - 1;
			const index = createSpatialIndex();
			const points = coordinates(positions);
			index.buildSoA(...points);
			const visible = mode === 'indexed'
				? index.cullIndexedSoA(0, 0, radius, ...points, [always])
				: index.cullDirectSoA(0, 0, radius, ...points, [always]);
			// The expected set follows the axis and diagonal geometry directly.
			expect([...visible].sort((a, b) => a - b)).toEqual([0, 1, 2, always]);
		});

		it('preserves a zero-radius point query through ' + mode, () => {
			const positions = [{ x: 0, y: 0 }, { x: Number.MIN_VALUE, y: 0 },
				{ x: 0, y: -Number.MIN_VALUE }, null];
			const index = createSpatialIndex();
			const points = coordinates(positions);
			index.buildSoA(...points);
			const visible = mode === 'indexed'
				? index.cullIndexedSoA(0, 0, 0, ...points, [3])
				: index.cullDirectSoA(0, 0, 0, ...points, [3]);
			expect([...visible].sort((a, b) => a - b)).toEqual([0, 3]);
		});

		it('does not admit a finite outside diagonal at the largest finite radius through ' + mode, () => {
			const radius = Number.MAX_VALUE;
			const positions = [{ x: 0, y: 0 }, { x: radius, y: 0 }, { x: -radius, y: 0 }, { x: radius, y: radius }];
			const index = createSpatialIndex();
			const points = coordinates(positions);
			index.buildSoA(...points);
			const visible = mode === 'indexed'
				? index.cullIndexedSoA(0, 0, radius, ...points, [])
				: index.cullDirectSoA(0, 0, radius, ...points, []);
			expect([...visible].sort((a, b) => a - b)).toEqual([0, 1, 2]);
		});
	}

	it.each(cases)('uses the same geometric boundary for a cold join snapshot with $label', input => {
		const state = createInterestState({ radius: input.radius, position });
		expect(state.snapshotFor('viewer', catalogFor(input)).map(entry => entry.key).sort())
			.toEqual(['flag', 'negative', 'positive', 'viewer']);
	});

	it('excludes a finite outside diagonal from a maximum-radius join snapshot', () => {
		const radius = Number.MAX_VALUE;
		const state = createInterestState({ radius, position });
		const catalog = [{ key: 'viewer', state: { x: 0, y: 0 } }, { key: 'boundary', state: { x: radius, y: 0 } },
			{ key: 'outside', state: { x: radius, y: radius } }];
		expect(state.snapshotFor('viewer', catalog).map(entry => entry.key)).toEqual(['viewer', 'boundary']);
	});

	it.each([cases[1], cases[6]])('keeps tick delivery and retained candidates correct for $label after a join snapshot', input => {
		const state = createInterestState({ radius: input.radius, position });
		const catalog = catalogFor(input);
		expect([...state.compute(catalog, ['viewer'], 0).get('viewer')].sort())
			.toEqual(['flag', 'negative', 'positive', 'viewer']);
		expect(state.candidatesAt(0, 0, input.radius).sort()).toEqual(['negative', 'positive', 'viewer']);
		state.snapshotFor('viewer', [{ key: 'viewer', state: { x: 0, y: 0 } }, { key: 'new', state: { x: 0, y: 0 } }]);
		expect(state.candidatesAt(0, 0, input.radius).sort()).toEqual(['negative', 'positive', 'viewer']);
	});

	it('retains the reusable query buffer for ordinary radii', () => {
		const index = createSpatialIndex();
		const positions = [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 20, y: 0 }];
		const points = coordinates(positions);
		index.buildSoA(...points);
		const first = index.cullDirectSoA(0, 0, 10, ...points, []);
		expect([...first]).toEqual([0, 1]);
		const next = index.cullDirectSoA(20, 0, 1, ...points, []);
		expect(next).toBe(first);
		expect([...next]).toEqual([2]);
	});
});
