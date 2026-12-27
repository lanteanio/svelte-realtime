import { expect, it } from 'vitest';
import { sawCounterRestart } from './kit-compat/counter.mjs';

it('matches both ticks to the counter reset that the server confirmed', () => {
	const start = { generation: 3, value: 0 };
	const one = { generation: 3, value: 1 };
	const other = { generation: 2, value: 1 };
	expect(sawCounterRestart(start, [other, { ...start }, one])).toBe(true);
	expect(sawCounterRestart(start, [start, other])).toBe(false);
	expect(sawCounterRestart(start, [{ generation: 2, value: 0 }, one])).toBe(false);
	expect(sawCounterRestart(start, [one, start])).toBe(false);
	expect(sawCounterRestart(start, [0, 1])).toBe(false);
	expect(() => sawCounterRestart({ value: 0 }, [0, 1])).toThrow('Invalid counter reset reply');
});

it('still requires zero and then one from a demo that sends numbers', () => {
	const start = { count: 0 };
	expect(sawCounterRestart(start, [8, 0, 1])).toBe(true);
	expect(sawCounterRestart(start, [1, 0])).toBe(false);
	expect(sawCounterRestart(start, [0, 2])).toBe(false);
});
