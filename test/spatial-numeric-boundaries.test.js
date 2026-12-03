import { describe, expect, it } from 'vitest';
import { createSpatialIndex, INDEX_CROSSOVER } from '../src/server/spatial.js';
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
	for (const mode of ['direct', 'indexed']) {
		it.each(cases)('keeps axial boundaries and excludes outside points for $label through ' + mode, ({ radius, outside }) => {
			const positions = [{ x: 0, y: 0 }, { x: radius, y: 0 }, { x: -radius, y: 0 },
				{ x: outside, y: 0 }, { x: radius, y: radius }, ...Array(INDEX_CROSSOVER).fill(null)];
			const always = positions.length - 1;
			const index = createSpatialIndex();
			index.build(positions, positions.length);
			const visible = mode === 'indexed'
				? index.cullIndexed(0, 0, radius, positions, positions.length, [always])
				: index.cullDirect(0, 0, radius, positions, positions.length, [always]);
			// The expected set follows the axis and diagonal geometry directly.
			expect([...visible].sort((a, b) => a - b)).toEqual([0, 1, 2, always]);
		});

		it('preserves a zero-radius point query through ' + mode, () => {
			const positions = [{ x: 0, y: 0 }, { x: Number.MIN_VALUE, y: 0 },
				{ x: 0, y: -Number.MIN_VALUE }, null];
			const index = createSpatialIndex();
			index.build(positions, positions.length);
			const visible = mode === 'indexed'
				? index.cullIndexed(0, 0, 0, positions, positions.length, [3])
				: index.cullDirect(0, 0, 0, positions, positions.length, [3]);
			expect([...visible].sort((a, b) => a - b)).toEqual([0, 3]);
		});

		it('does not admit a finite outside diagonal at the largest finite radius through ' + mode, () => {
			const radius = Number.MAX_VALUE;
			const positions = [{ x: 0, y: 0 }, { x: radius, y: 0 }, { x: -radius, y: 0 }, { x: radius, y: radius }];
			const index = createSpatialIndex();
			index.build(positions, positions.length);
			const visible = mode === 'indexed'
				? index.cullIndexed(0, 0, radius, positions, positions.length, [])
				: index.cullDirect(0, 0, radius, positions, positions.length, []);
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
		index.build(positions, positions.length);
		const first = index.cullDirect(0, 0, 10, positions, positions.length, []);
		expect([...first]).toEqual([0, 1]);
		const next = index.cullDirect(20, 0, 1, positions, positions.length, []);
		expect(next).toBe(first);
		expect([...next]).toEqual([2]);
	});
});
