import { describe, it, expect } from 'vitest';
import { envelopeWeight, WAITING_WEIGHT_MAX } from '../src/client/payload-weight.js';

const BIG = 1e9;

/** A value nested `depth` objects deep below the value holding it. */
function nest(depth) {
	let v = { leaf: true };
	for (let i = 0; i < depth; i++) v = { n: v };
	return v;
}

describe('envelopeWeight (received payload estimate)', () => {
	it('charges the envelope, the event name, string lengths and every key, element and value', () => {
		// 64 + 1 for the envelope and its name; 16 for the object; per key 24 plus
		// the key's length plus a string's length; per array element 24 plus a
		// string's length.
		expect(envelopeWeight({ event: 'e', data: { a: 'xy', b: [1, 'z'], c: null } }, BIG)).toBe(65 + 16 + 27 + 25 + 25 + 49);
		expect(envelopeWeight({ event: 'e', data: 'abc' }, BIG)).toBe(65 + 19);
		expect(envelopeWeight({ event: 5, data: 1 }, BIG)).toBe(80 + 16);
	});

	it('charges the whole buffer behind a view and the entries of a Map or a Set', () => {
		expect(envelopeWeight({ event: 'e', data: new Uint8Array(new ArrayBuffer(1000), 0, 1) }, BIG)).toBe(65 + 16 + 1000);
		expect(envelopeWeight({ event: 'e', data: new ArrayBuffer(1000) }, BIG)).toBe(65 + 16 + 1000);
		expect(envelopeWeight({ event: 'e', data: new Map([['k', 'vv']]) }, BIG)).toBe(65 + 16 + 24 + 25 + 26);
		expect(envelopeWeight({ event: 'e', data: new Set(['abc', 5]) }, BIG)).toBe(65 + 16 + 27 + 24);
	});

	it('measures a deep payload by what it holds, at any depth', () => {
		// 25 per level for the key `n`, 28 for the key `leaf`.
		expect(envelopeWeight({ event: 'e', data: nest(40) }, WAITING_WEIGHT_MAX)).toBe(65 + 16 + 40 * 25 + 28);
		expect(envelopeWeight({ event: 'e', data: nest(10000) }, WAITING_WEIGHT_MAX)).toBe(65 + 16 + 10000 * 25 + 28);
	});

	it('stops just past the budget for an array, an object and a payload that refers back to itself', () => {
		const array = envelopeWeight({ event: 'e', data: new Array(1000000).fill(0) }, WAITING_WEIGHT_MAX);
		expect(array).toBeGreaterThan(WAITING_WEIGHT_MAX);
		expect(array).toBeLessThanOrEqual(WAITING_WEIGHT_MAX + 24);
		const wide = {};
		for (let i = 0; i < 200000; i++) wide['k' + i] = 0;
		const object = envelopeWeight({ event: 'e', data: wide }, WAITING_WEIGHT_MAX);
		expect(object).toBeGreaterThan(WAITING_WEIGHT_MAX);
		expect(object).toBeLessThanOrEqual(WAITING_WEIGHT_MAX + 24 + 7);
		const cyclic = { x: 1 };
		cyclic.self = cyclic;
		const cycle = envelopeWeight({ event: 'e', data: cyclic }, 1000);
		expect(cycle).toBeGreaterThan(1000);
		expect(cycle).toBeLessThanOrEqual(1000 + 25 + 28);
		// What still waits to be walked once the total passes the budget is not measured.
		const buffer = new ArrayBuffer(100000);
		const queued = envelopeWeight({ event: 'e', data: [new Uint8Array(buffer), new Uint8Array(buffer), { a: 'x'.repeat(1000) }] }, 1000);
		expect(queued).toBe(65 + 16 + 3 * 24 + 25 + 1000);
	});

	it('weighs a payload that throws when read as Infinity', () => {
		expect(envelopeWeight({ event: 'e', data: { get note() { throw new Error('unreadable'); } } }, BIG)).toBe(Infinity);
		const proxy = new Proxy({}, { ownKeys() { throw new Error('unreadable'); } });
		expect(envelopeWeight({ event: 'e', data: { nested: proxy } }, BIG)).toBe(Infinity);
	});
});
