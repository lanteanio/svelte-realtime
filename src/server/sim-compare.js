// @ts-check
// How a simulation compares two values. JSON text cannot decide it: a Map, an
// Error and a promise all read `{}` there, and NaN reads `null`.
import { inspect } from 'node:util';
import * as types from 'node:util/types';

/**
 * A value as it is sent: what its `toJSON` returns (a Date is its ISO string, as
 * the browser receives it), and the primitive inside a boxed one. An invalid
 * Date would be sent as `null` and stays what it is.
 * @param {any} value
 */
function sent(value) {
	const type = typeof value;
	if (value === null || (type !== 'object' && type !== 'function' && type !== 'bigint')) return value;
	if (typeof value.toJSON === 'function' && !(types.isDate(value) && Number.isNaN(value.getTime()))) value = value.toJSON('');
	return types.isBoxedPrimitive(value) ? value.valueOf() : value;
}

/** The fields that are sent, as they are sent. @param {any} value */
function fieldsOf(value) {
	/** @type {Map<string, any>} */
	const fields = new Map();
	for (const name of Object.keys(value)) {
		const field = sent(value[name]);
		if (field !== undefined && typeof field !== 'function' && typeof field !== 'symbol') fields.set(name, field);
	}
	return fields;
}

/** @param {any} value */
function isPlain(value) {
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || Object.getPrototypeOf(prototype) === null;
}

const elementKind = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)).get;

/**
 * What kind of object this is. The checks read what the engine knows, which no
 * name, tag or field can imitate. An instance of a class counts as an object if
 * it has fields. Otherwise nothing of it can be seen, as with a promise.
 * @param {any} value
 */
function kindOf(value) {
	if (Array.isArray(value)) return 'array';
	if (types.isMap(value)) return 'map';
	if (types.isSet(value)) return 'set';
	if (types.isNativeError(value) || value instanceof Error) return 'error';
	if (types.isDate(value)) return 'invalid date';
	if (types.isRegExp(value)) return 'regexp';
	if (types.isAnyArrayBuffer(value)) return 'buffer';
	if (types.isDataView(value)) return 'view';
	if (types.isTypedArray(value)) return /** @type {() => string} */ (elementKind).call(value);
	if (types.isPromise(value) || types.isWeakMap(value) || types.isWeakSet(value) || typeof value === 'function') return 'opaque';
	return isPlain(value) || fieldsOf(value).size > 0 ? 'object' : 'opaque';
}

/**
 * @param {any} a - both as they are sent
 * @param {any} b
 * @param {(a: any, b: any) => boolean} sameOpaque - decides for two values that cannot be looked into
 * @param {Array<[any, any]>} path - the pairs around this one, which a cycle comes back to
 * @returns {boolean}
 */
function same(a, b, sameOpaque, path) {
	if (a === b || (a !== a && b !== b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (typeof a === 'symbol') return sameOpaque(a, b);
	if (typeof a !== 'object' && typeof a !== 'function') return false;
	const kind = kindOf(a);
	if (kind !== kindOf(b)) return false;
	if (kind === 'opaque') return sameOpaque(a, b);
	if (path.some(([x, y]) => x === a && y === b)) return true;
	path.push([a, b]);
	try {
		return sameContent(kind, a, b, (x, y) => same(x, y, sameOpaque, path));
	} finally {
		path.pop();
	}
}

/**
 * @param {string} kind
 * @param {any} a
 * @param {any} b
 * @param {(a: any, b: any) => boolean} equal
 */
function sameContent(kind, a, b, equal) {
	const sameEntry = (/** @type {any} */ x, /** @type {any} */ y) => equal(sent(x), sent(y));
	switch (kind) {
		case 'object': case 'invalid date': break;
		case 'array':
			if (a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) if (!sameEntry(a[i], b[i])) return false;
			return true;
		case 'map': if (!inAnyOrder(a, b, ([key, value], [otherKey, other]) => sameEntry(key, otherKey) && sameEntry(value, other))) return false; break;
		case 'set': if (!inAnyOrder(a, b, sameEntry)) return false; break;
		case 'error': if (!['name', 'message', 'cause', 'errors'].every((name) => (name in a) === (name in b) && sameEntry(a[name], b[name]))) return false; break;
		case 'regexp': if (a.source !== b.source || a.flags !== b.flags) return false; break;
		case 'buffer': if (!sameNumbers(new Uint8Array(a), new Uint8Array(b))) return false; break;
		case 'view': if (!sameNumbers(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), new Uint8Array(b.buffer, b.byteOffset, b.byteLength))) return false; break;
		default: return sameNumbers(a, b);
	}
	const fields = fieldsOf(a), others = fieldsOf(b);
	if (fields.size !== others.size) return false;
	for (const [name, field] of fields) if (!others.has(name) || !equal(field, others.get(name))) return false;
	return true;
}

/** @param {any} a @param {any} b two typed arrays of one kind */
function sameNumbers(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && (a[i] === a[i] || b[i] === b[i])) return false;
	return true;
}

/**
 * @param {Map<any, any> | Set<any>} a
 * @param {Map<any, any> | Set<any>} b
 * @param {(a: any, b: any) => boolean} equal
 */
function inAnyOrder(a, b, equal) {
	if (a.size !== b.size) return false;
	const left = [...b];
	for (const entry of a) {
		const at = left.findIndex((other) => equal(entry, other));
		if (at === -1) return false;
		left.splice(at, 1);
	}
	return true;
}

/**
 * Whether two values are of one kind and carry the same data. The order of
 * fields is no part of it, and neither is a field that is not sent. A value that
 * cannot be looked into, such as a promise, equals only itself.
 * @param {any} a
 * @param {any} b
 */
export function sameData(a, b) {
	return same(sent(a), sent(b), () => false, []);
}

/**
 * Whether two runs, or two subscribers of one run, got the same. Here the order
 * of fields counts too. Each run makes promises and functions of its own, so
 * these need only be of one kind.
 * @param {any} a
 * @param {any} b
 */
export function sameOutcome(a, b) {
	return JSON.stringify(a) === JSON.stringify(b) &&
		same(sent(a), sent(b), (x, y) => Object.prototype.toString.call(x) === Object.prototype.toString.call(y), []);
}

/**
 * A copy that later changes to `value` do not reach. Every value in it keeps its
 * kind, which a copy by way of JSON would lose.
 * @param {any} value
 */
export function snapshot(value) {
	/** @type {Map<any, any>} */
	const copies = new Map();
	return copyOf(sent(value));

	/** @param {any} source - as it is sent */
	function copyOf(source) {
		if (source === null || typeof source !== 'object') return source;
		if (copies.has(source)) return copies.get(source);
		const kind = kindOf(source);
		if (kind === 'error' || kind === 'opaque') return source;
		const copy = kind === 'array' ? [] : kind === 'map' ? new Map() : kind === 'set' ? new Set() : kind === 'object' ? {} : structuredClone(source);
		copies.set(source, copy);
		if (kind === 'array') {
			for (let i = 0; i < source.length; i++) copy.push(copyOf(sent(source[i])));
			return copy;
		}
		if (kind === 'map') for (const [key, entry] of source) copy.set(copyOf(sent(key)), copyOf(sent(entry)));
		else if (kind === 'set') for (const entry of source) copy.add(copyOf(sent(entry)));
		// Not assigned, because a field can be named __proto__.
		if (!types.isTypedArray(source)) for (const [name, field] of fieldsOf(source)) Object.defineProperty(copy, name, { value: copyOf(field), enumerable: true, configurable: true, writable: true });
		return copy;
	}
}

/**
 * The same fields, with text in place of those that JSON cannot write at all.
 * @param {Record<string, any>} context
 */
export function printable(context) {
	const writes = (/** @type {any} */ value) => { try { JSON.stringify(value); return true; } catch { return false; } };
	if (writes(context)) return context;
	return Object.fromEntries(Object.entries(context).map(([name, value]) => [name, writes(value) ? value : inspect(value)]));
}
