import { describe, it, expect } from 'vitest';
import {
	PROTO_POLLUTION_KEYS,
	safeAssign,
	sanitizeRowData,
	assertSafeMergeKey
} from '../src/shared/safe-assign.js';

describe('shared/safe-assign', () => {
	describe('PROTO_POLLUTION_KEYS', () => {
		it('contains exactly the three dangerous keys', () => {
			expect(PROTO_POLLUTION_KEYS).toEqual(['__proto__', 'constructor', 'prototype']);
		});

		it('is frozen so a future contributor cannot widen it', () => {
			expect(Object.isFrozen(PROTO_POLLUTION_KEYS)).toBe(true);
		});
	});

	describe('safeAssign', () => {
		it('copies own enumerable properties from src into dst', () => {
			const dst = { existing: 1 };
			const src = { a: 1, b: 2 };
			const result = safeAssign(dst, src);
			expect(result).toBe(dst);
			expect(dst).toEqual({ existing: 1, a: 1, b: 2 });
		});

		it('skips __proto__ as own property', () => {
			const dst = {};
			const src = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
			safeAssign(dst, src);
			expect(dst).toEqual({ safe: 1 });
			// Proof: Object.prototype was not polluted.
			expect(({}).polluted).toBeUndefined();
		});

		it('skips constructor and prototype keys', () => {
			const dst = {};
			const src = { constructor: 'evil', prototype: 'also evil', safe: 1 };
			safeAssign(dst, src);
			expect(Object.prototype.hasOwnProperty.call(dst, 'constructor')).toBe(false);
			expect(Object.prototype.hasOwnProperty.call(dst, 'prototype')).toBe(false);
			expect(dst).toEqual({ safe: 1 });
		});

		it('overrides existing values on dst (last-write-wins semantics)', () => {
			const dst = { a: 1, b: 2 };
			safeAssign(dst, { b: 99, c: 3 });
			expect(dst).toEqual({ a: 1, b: 99, c: 3 });
		});
	});

	describe('sanitizeRowData', () => {
		it('returns primitives unchanged', () => {
			expect(sanitizeRowData(42)).toBe(42);
			expect(sanitizeRowData('hello')).toBe('hello');
			expect(sanitizeRowData(true)).toBe(true);
			expect(sanitizeRowData(null)).toBe(null);
			expect(sanitizeRowData(undefined)).toBe(undefined);
		});

		it('returns clean plain objects by reference (no allocation when safe)', () => {
			const data = { id: 'a', name: 'Alice', payload: { nested: true } };
			const result = sanitizeRowData(data);
			expect(result).toBe(data);
		});

		it('strips __proto__ from plain objects, returning a clone', () => {
			const data = JSON.parse('{"id":"a","__proto__":{"polluted":true}}');
			const result = sanitizeRowData(data);
			expect(result).not.toBe(data);
			expect(result.id).toBe('a');
			expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(false);
		});

		it('strips constructor as own property', () => {
			const data = { id: 'a', constructor: 'evil' };
			const result = sanitizeRowData(data);
			expect(result).not.toBe(data);
			expect(Object.prototype.hasOwnProperty.call(result, 'constructor')).toBe(false);
			expect(result.id).toBe('a');
		});

		it('strips prototype as own property', () => {
			const data = { id: 'a', prototype: 'evil' };
			const result = sanitizeRowData(data);
			expect(result).not.toBe(data);
			expect(Object.prototype.hasOwnProperty.call(result, 'prototype')).toBe(false);
			expect(result.id).toBe('a');
		});

		it('keeps clean GeoJSON pages intact and only copies branches that need filtering', () => {
			const rows = Array.from({ length: 1000 }, (_, id) => ({
				id, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
			}));
			expect(sanitizeRowData(rows)).toBe(rows);
			// A later edit to the same page must still be inspected.
			rows[500].attributes = [JSON.parse('{"name":"plot","prototype":1,"__proto__":2,"constructor":3}')];
			const result = sanitizeRowData(rows);
			expect(result).not.toBe(rows);
			expect(result[499]).toBe(rows[499]);
			expect(result[500].geometry).toBe(rows[500].geometry);
			expect(result[500].attributes).toEqual([{ name: 'plot' }]);
			expect(Object.keys(rows[500].attributes[0])).toHaveLength(4);
		});

		it('preserves array holes, null prototypes and accessors when filtering dirty rows', () => {
			const get = () => { throw new Error('unexpected getter'); };
			const detail = Object.create(null);
			detail.constructor = 'reserved';
			Object.defineProperty(detail, 'computed', { enumerable: true, get });
			const list = new Array(3);
			list[0] = detail;
			Object.defineProperty(list, '2', { enumerable: true, get });
			// Reserved key on list[0] triggers filterGraph before list[2] is visited;
			// array holes, null prototypes, and accessor descriptors are preserved.
			const filtered = sanitizeRowData(list);
			expect(1 in filtered).toBe(false);
			expect(Object.getPrototypeOf(filtered[0])).toBeNull();
			expect(Object.getOwnPropertyDescriptor(filtered[0], 'computed').get).toBe(get);
			expect(Object.hasOwn(filtered[0], 'constructor')).toBe(false);
			expect(Object.getOwnPropertyDescriptor(filtered, '2').get).toBe(get);
		});

		it('keeps shared references, cycles and clean branches when filtering nested row metadata', () => {
			const clean = { label: 'unchanged' }, detail = { label: 'detail' };
			const row = { detail, other: [detail], clean };
			detail.row = row;
			expect(sanitizeRowData(row)).toBe(row);
			detail.prototype = 'reserved';
			const result = sanitizeRowData(row);
			expect(result.clean).toBe(clean);
			expect(result.detail).toBe(result.other[0]);
			expect(result.detail.row).toBe(result);
			expect(Object.hasOwn(result.detail, 'prototype')).toBe(false);
			expect(detail.prototype).toBe('reserved');
		});

		it('handles deeply nested clean and filtered metadata without recursion limits', () => {
			const root = {};
			let leaf = root;
			for (let i = 0; i < 12000; i++) leaf = leaf.next = {};
			expect(sanitizeRowData(root)).toBe(root);
			leaf.prototype = 'reserved';
			let cleaned = sanitizeRowData(root);
			for (let i = 0; i < 12000; i++) cleaned = cleaned.next;
			expect(Object.hasOwn(cleaned, 'prototype')).toBe(false);
		});

		it('processes arrays element-by-element', () => {
			const data = [
				{ id: 'a' },
				JSON.parse('{"id":"b","__proto__":{"x":1}}'),
				{ id: 'c' }
			];
			const result = sanitizeRowData(data);
			expect(result).not.toBe(data);
			expect(result[0]).toBe(data[0]);
			expect(result[1]).not.toBe(data[1]);
			expect(Object.prototype.hasOwnProperty.call(result[1], '__proto__')).toBe(false);
			expect(result[2]).toBe(data[2]);
		});

		it('returns the original array if no element needs sanitizing', () => {
			const data = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
			const result = sanitizeRowData(data);
			expect(result).toBe(data);
		});

		it('leaves Date, Map, Set unchanged (non-plain objects)', () => {
			const d = new Date('2026-01-01');
			const m = new Map([['a', 1]]);
			const s = new Set([1, 2, 3]);
			expect(sanitizeRowData(d)).toBe(d);
			expect(sanitizeRowData(m)).toBe(m);
			expect(sanitizeRowData(s)).toBe(s);
		});

		it('leaves Object.create(null) objects unchanged (still safe to spread)', () => {
			const ud = Object.create(null);
			ud.id = 'a';
			expect(sanitizeRowData(ud)).toBe(ud);
		});

		it('does not crash on objects containing all three danger keys', () => {
			const data = JSON.parse('{"id":"a","__proto__":{},"constructor":"x","prototype":"y","name":"Alice"}');
			const result = sanitizeRowData(data);
			expect(result.id).toBe('a');
			expect(result.name).toBe('Alice');
			expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(false);
			expect(Object.prototype.hasOwnProperty.call(result, 'constructor')).toBe(false);
			expect(Object.prototype.hasOwnProperty.call(result, 'prototype')).toBe(false);
		});

		it('blocks a prototype-pollution payload end-to-end', () => {
			// A target object that a future Object.assign might use.
			const target = {};
			// Wire-shape envelope an attacker could send via a CRUD created event.
			const wireBytes = '{"id":"victim","__proto__":{"polluted":"yes"}}';
			const parsed = JSON.parse(wireBytes);

			const sanitized = sanitizeRowData(parsed);
			Object.assign(target, sanitized);
			expect(target.polluted).toBeUndefined();
			// Sanity: nothing else leaked into Object.prototype.
			expect(({}).polluted).toBeUndefined();
		});

		it('never invokes reserved-name getters or setter-only accessors and preserves sibling accessors on dirty objects', () => {
			let getterCalls = 0;
			let setterCalls = 0;
			const getter = () => { getterCalls++; throw new Error('getter must not run'); };
			const setter = () => { setterCalls++; throw new Error('setter must not run'); };

			const clean = { id: 'a', nested: { ok: true } };
			Object.defineProperty(clean, 'writeOnly', { enumerable: true, set: setter });
			expect(sanitizeRowData(clean)).toBe(clean);
			expect(setterCalls).toBe(0);

			// Dirty node with sibling accessors: reserved key is detected before
			// iterating keys, so filterGraph preserves sibling accessors untouched.
			const dirtyWithAccessors = JSON.parse('{"id":"b","__proto__":{"polluted":1},"ok":true}');
			Object.defineProperty(dirtyWithAccessors, 'lazy', { enumerable: true, get: getter });
			Object.defineProperty(dirtyWithAccessors, 'writeOnly', { enumerable: true, set: setter });
			const cleaned = sanitizeRowData(dirtyWithAccessors);
			expect(cleaned === dirtyWithAccessors).toBe(false);
			expect(Object.hasOwn(cleaned, '__proto__')).toBe(false);
			expect(cleaned.id).toBe('b');
			expect(cleaned.ok).toBe(true);
			expect(Object.getOwnPropertyDescriptor(cleaned, 'lazy').get).toBe(getter);
			expect(Object.getOwnPropertyDescriptor(cleaned, 'writeOnly').set).toBe(setter);
			expect(getterCalls).toBe(0);
			expect(setterCalls).toBe(0);

			// Reserved keys defined as getters are stripped without invoking the getter.
			for (const name of PROTO_POLLUTION_KEYS) {
				const withReservedGetter = { id: 'c' };
				Object.defineProperty(withReservedGetter, name, { enumerable: true, get: getter });
				const stripped = sanitizeRowData(withReservedGetter);
				expect(stripped === withReservedGetter).toBe(false);
				expect(Object.hasOwn(stripped, name)).toBe(false);
				expect(stripped.id).toBe('c');
			}
			expect(getterCalls).toBe(0);
		});

		it('strips unicode-escaped reserved keys parsed from JSON at nested depths', () => {
			const payload = JSON.parse(
				'{"id":"esc","items":[{"\\u005f_proto__":{"polluted":true},"deep":{"\\u0063onstructor":"bad","\\u0070rototype":"bad","keep":1}}]}'
			);
			const result = sanitizeRowData(payload);
			expect(result).not.toBe(payload);
			expect(Object.hasOwn(result.items[0], '__proto__')).toBe(false);
			expect(Object.hasOwn(result.items[0].deep, 'constructor')).toBe(false);
			expect(Object.hasOwn(result.items[0].deep, 'prototype')).toBe(false);
			expect(result.items[0].deep).toEqual({ keep: 1 });
		});

		it('strips non-enumerable reserved own keys and reserved own keys on arrays', () => {
			const nonEnum = { id: 'ne' };
			Object.defineProperty(nonEnum, 'constructor', { value: 'evil', enumerable: false });
			const cleanedObj = sanitizeRowData(nonEnum);
			expect(cleanedObj).not.toBe(nonEnum);
			expect(Object.hasOwn(cleanedObj, 'constructor')).toBe(false);
			expect(cleanedObj).toEqual({ id: 'ne' });

			const dirtyArray = [{ id: 1 }, { id: 2 }];
			dirtyArray.prototype = 'evil';
			const cleanedArr = sanitizeRowData(dirtyArray);
			expect(cleanedArr).not.toBe(dirtyArray);
			expect(Object.hasOwn(cleanedArr, 'prototype')).toBe(false);
			expect(cleanedArr[0]).toBe(dirtyArray[0]);
			expect(cleanedArr[1]).toBe(dirtyArray[1]);
		});

		it('preserves nested non-plain objects by identity alongside clean and filtered branches', () => {
			class Box { constructor(v) { this.v = v; } }
			const date = new Date('2026-01-01');
			const map = new Map([['k', 1]]);
			const set = new Set([1, 2]);
			const bytes = new Uint8Array([1, 2, 3]);
			const box = new Box(42);
			const clean = { id: 1, date, map, set, bytes, box };
			expect(sanitizeRowData(clean)).toBe(clean);

			const dirty = {
				id: 2,
				date,
				map,
				set,
				bytes,
				box,
				meta: JSON.parse('{"__proto__":{"x":1},"ok":true}')
			};
			const cleaned = sanitizeRowData(dirty);
			expect(cleaned).not.toBe(dirty);
			expect(cleaned.date).toBe(date);
			expect(cleaned.map).toBe(map);
			expect(cleaned.set).toBe(set);
			expect(cleaned.bytes).toBe(bytes);
			expect(cleaned.box).toBe(box);
			expect(Object.hasOwn(cleaned.meta, '__proto__')).toBe(false);
			expect(cleaned.meta).toEqual({ ok: true });
		});

		it('ignores inherited prototype getters, array hole prototypes, and polluted descriptors safely', () => {
			let protoGetterCalls = 0;
			const protoGetter = () => { protoGetterCalls++; throw new Error('proto getter must not run'); };
			const customArrProto = Object.create(Array.prototype);
			customArrProto[0] = JSON.parse('{"__proto__":{"polluted":1}}');
			const sparseCustom = new Array(2);
			sparseCustom[1] = { id: 'ok' };
			Object.setPrototypeOf(sparseCustom, customArrProto);
			expect(sanitizeRowData(sparseCustom)).toBe(sparseCustom);

			let rowKept, sparseKept, dirtyChanged, dirtyChild;
			try {
				Object.defineProperty(Array.prototype, '0', {
					configurable: true, enumerable: false, get: protoGetter
				});
				const sparse = new Array(2);
				sparse[1] = { id: 'item' };
				sparseKept = sanitizeRowData(sparse) === sparse;
			} finally {
				delete Array.prototype[0];
			}
			try {
				Object.defineProperty(Object.prototype, '__rtTestGetter__', {
					configurable: true, enumerable: true, get: protoGetter
				});
				Object.defineProperty(Object.prototype, 'prototype', {
					configurable: true, enumerable: false, value: 'inherited'
				});
				Object.defineProperty(Object.prototype, 'value', {
					configurable: true, enumerable: false, value: JSON.parse('{"__proto__":{"polluted":1}}')
				});
				const row = { id: 'clean' };
				Object.defineProperty(row, 'acc', Object.assign(Object.create(null), { enumerable: true, get: protoGetter }));
				rowKept = sanitizeRowData(row) === row;

				const dirty = { id: 'dirty', child: JSON.parse('{"prototype":"bad","keep":1}') };
				const cleaned = sanitizeRowData(dirty);
				dirtyChanged = cleaned !== dirty;
				dirtyChild = cleaned.child;
			} finally {
				delete Object.prototype.__rtTestGetter__;
				delete Object.prototype.prototype;
				delete Object.prototype.value;
			}
			expect(rowKept).toBe(true);
			expect(sparseKept).toBe(true);
			expect(dirtyChanged).toBe(true);
			expect(dirtyChild).toEqual({ keep: 1 });
			expect(protoGetterCalls).toBe(0);
		});
	});

	describe('assertSafeMergeKey', () => {
		it('passes for safe string keys', () => {
			expect(() => assertSafeMergeKey('a')).not.toThrow();
			expect(() => assertSafeMergeKey('user-123')).not.toThrow();
			expect(() => assertSafeMergeKey('')).not.toThrow();
		});

		it('passes for non-string keys (numbers, etc.)', () => {
			expect(() => assertSafeMergeKey(42)).not.toThrow();
			expect(() => assertSafeMergeKey(null)).not.toThrow();
			expect(() => assertSafeMergeKey(undefined)).not.toThrow();
		});

		it('throws for the three danger strings', () => {
			expect(() => assertSafeMergeKey('__proto__')).toThrow('unsafe merge key');
			expect(() => assertSafeMergeKey('constructor')).toThrow('unsafe merge key');
			expect(() => assertSafeMergeKey('prototype')).toThrow('unsafe merge key');
		});
	});
});
