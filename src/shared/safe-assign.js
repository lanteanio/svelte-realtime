// @ts-check

/**
 * Defense-in-depth helpers for sanitizing user-supplied object data
 * before it lands in framework-owned reactive state.
 *
 * JSON can contain ordinary own properties named `__proto__`, `constructor`
 * or `prototype`. Keep those names out of keyed rows and snapshot copies
 * before application code uses the data in property assignments.
 *
 * @module svelte-realtime/shared/safe-assign
 */

/**
 * Keys that mutate `Object.prototype` (or shadow built-ins) when
 * assigned to a plain object. Frozen so a contributor cannot add a
 * "safe" key here later without thinking about the implication.
 */
export const PROTO_POLLUTION_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/**
 * Copy own enumerable properties from `src` into `dst`, skipping
 * `__proto__`, `constructor`, and `prototype`. Used to hydrate
 * snapshot state from an external source (Redis cache, JSON payload,
 * etc.) without giving the snapshot a path to set Object.prototype
 * properties via `Object.assign`. Returns `dst`.
 *
 * @template T
 * @param {T} dst
 * @param {Record<string, any>} src
 * @returns {T}
 */
export function safeAssign(dst, src) {
	for (const k of Object.keys(src)) {
		if (reserved(k)) continue;
		/** @type {any} */ (dst)[k] = /** @type {any} */ (src)[k];
	}
	return dst;
}

const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const getDesc = Object.getOwnPropertyDescriptor;
const getProto = Object.getPrototypeOf;
const objProto = Object.prototype;
const arrProto = Array.prototype;
const isArray = Array.isArray;
const emptyObj = {};

/** @param {unknown} value */
function rowContainer(value) {
	if (typeof value !== 'object' || value === null) return false;
	if (isArray(value)) return true;
	const proto = getProto(value);
	return proto === objProto || proto === null;
}

/** @param {string} key */
function reserved(key) {
	return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** @param {object} value */
function hasReserved(value) {
	return ('prototype' in value && hasOwn(value, 'prototype'))
		|| hasOwn(value, '__proto__')
		|| hasOwn(value, 'constructor');
}

/**
 * True when `Object.prototype` carries no enumerable properties, so `for..in`
 * on a plain object only visits own enumerable keys without touching inherited
 * getters.
 */
function hasCleanObjectProto() {
	for (const _ in emptyObj) return false;
	return true;
}

/**
 * Slow descriptor-based array scan used when `Object.prototype` has enumerable
 * properties or an array uses a custom prototype.
 * @param {any[]} arr
 * @param {number} depth
 * @param {number} remaining
 * @returns {number}
 */
function scanArraySlow(arr, depth, remaining) {
	if (depth === 0 || --remaining < 0) return -1;
	if (('prototype' in arr && hasOwn(arr, 'prototype')) || hasOwn(arr, '__proto__') || hasOwn(arr, 'constructor')) return -1;
	for (let i = 0, len = arr.length; i < len; i++) {
		if (!hasOwn(arr, i)) continue;
		const desc = getDesc(arr, i);
		if (!desc || !hasOwn(desc, 'value')) continue;
		const child = desc.value;
		if (typeof child !== 'object' || child === null) continue;
		if (isArray(child)) {
			remaining = scanArraySlow(child, depth - 1, remaining);
			if (remaining < 0) return -1;
		} else {
			const proto = getProto(child);
			if (proto === objProto || proto === null) {
				remaining = scanObjectSlow(child, depth - 1, remaining);
				if (remaining < 0) return -1;
			}
		}
	}
	return remaining;
}

/**
 * Slow descriptor-based plain-object scan used when `Object.prototype` has
 * enumerable properties so inherited getters never run.
 * @param {Record<string, any>} obj
 * @param {number} depth
 * @param {number} remaining
 * @returns {number}
 */
function scanObjectSlow(obj, depth, remaining) {
	if (depth === 0 || --remaining < 0) return -1;
	if (('prototype' in obj && hasOwn(obj, 'prototype')) || hasOwn(obj, '__proto__') || hasOwn(obj, 'constructor')) return -1;
	for (const key in obj) {
		const desc = getDesc(obj, key);
		if (desc === undefined || !hasOwn(desc, 'value')) continue;
		const child = desc.value;
		if (typeof child !== 'object' || child === null) continue;
		if (isArray(child)) {
			remaining = scanArraySlow(child, depth - 1, remaining);
			if (remaining < 0) return -1;
		} else {
			const proto = getProto(child);
			if (proto === objProto || proto === null) {
				remaining = scanObjectSlow(child, depth - 1, remaining);
				if (remaining < 0) return -1;
			}
		}
	}
	return remaining;
}

/**
 * Fast array scan for clean plain JSON/row payloads. Skips holes via `hasOwn`
 * so `Array.prototype` or custom-prototype getters on missing indices never run.
 * Returns negative when a reserved key is found or when the depth/node budget
 * is exhausted so the caller falls back to `filterGraph`.
 * @param {any[]} arr
 * @param {number} depth
 * @param {number} remaining
 * @returns {number}
 */
function scanArray(arr, depth, remaining) {
	if (depth === 0 || --remaining < 0) return -1;
	if (('prototype' in arr && hasOwn(arr, 'prototype')) || hasOwn(arr, '__proto__') || hasOwn(arr, 'constructor')) return -1;
	if (getProto(arr) !== arrProto) return scanArraySlow(arr, depth, remaining + 1);
	for (let i = 0, len = arr.length; i < len; i++) {
		if (i in arrProto && !hasOwn(arr, i)) continue;
		const child = arr[i];
		if (typeof child !== 'object' || child === null) continue;
		if (isArray(child)) {
			remaining = scanArray(child, depth - 1, remaining);
			if (remaining < 0) return -1;
		} else {
			const proto = getProto(child);
			if (proto === objProto || proto === null) {
				remaining = scanObject(child, depth - 1, remaining);
				if (remaining < 0) return -1;
			}
		}
	}
	return remaining;
}

/**
 * Fast plain-object scan for clean JSON/row payloads when `Object.prototype`
 * has no enumerable properties. Checks reserved own keys first before reading
 * any property values so reserved-name getters are stripped without running.
 * @param {Record<string, any>} obj
 * @param {number} depth
 * @param {number} remaining
 * @returns {number}
 */
function scanObject(obj, depth, remaining) {
	if (depth === 0 || --remaining < 0) return -1;
	if (('prototype' in obj && hasOwn(obj, 'prototype')) || hasOwn(obj, '__proto__') || hasOwn(obj, 'constructor')) return -1;
	for (const key in obj) {
		const child = obj[key];
		if (typeof child !== 'object' || child === null) continue;
		if (isArray(child)) {
			remaining = scanArray(child, depth - 1, remaining);
			if (remaining < 0) return -1;
		} else {
			const proto = getProto(child);
			if (proto === objProto || proto === null) {
				remaining = scanObject(child, depth - 1, remaining);
				if (remaining < 0) return -1;
			}
		}
	}
	return remaining;
}

/**
 * Remove reserved own keys throughout plain row objects and array elements. Preserve
 * untouched branches, shared references, cycles and non-plain values.
 * @template T
 * @param {T} data
 * @returns {T}
 */
export function sanitizeRowData(data) {
	if (typeof data !== 'object' || data === null) return data;
	if (isArray(data)) {
		// Allow large pages proportionally more work than a single row.
		const budget = data.length > 1024 ? data.length * 64 : 65536;
		const ok = hasCleanObjectProto()
			? scanArray(data, 64, budget) >= 0
			: scanArraySlow(data, 64, budget) >= 0;
		if (ok) return data;
		return filterGraph(data);
	}
	const proto = getProto(data);
	if (proto !== objProto && proto !== null) return data;
	const ok = hasCleanObjectProto()
		? scanObject(/** @type {Record<string, any>} */ (data), 64, 65536) >= 0
		: scanObjectSlow(/** @type {Record<string, any>} */ (data), 64, 65536) >= 0;
	if (ok) return data;
	return filterGraph(data);
}

/** @param {any} data */
function filterGraph(data) {
	const nodes = [data];
	/** @type {Map<object, object[]>} */
	const parents = new Map([[data, []]]);
	const copies = new Map();
	/** @param {any} value */
	function copyNode(value) {
		if (!copies.has(value)) copies.set(value, isArray(value) ? new Array(value.length) : Object.create(getProto(value)));
	}
	for (const node of nodes) {
		if (hasReserved(node)) copyNode(node);
		for (const key of Object.keys(node)) {
			if (reserved(key)) continue;
			const desc = getDesc(node, key);
			if (!desc || !hasOwn(desc, 'value')) continue;
			const child = desc.value;
			if (!rowContainer(child)) continue;
			let refs = parents.get(child);
			if (!refs) {
				parents.set(child, refs = []);
				nodes.push(child);
			}
			refs.push(node);
		}
	}
	// Copy only affected ancestors. Map iteration includes newly added parents.
	for (const node of copies.keys()) {
		for (const parent of parents.get(node) ?? []) copyNode(parent);
	}
	for (const [node, copy] of copies) {
		for (const key of Object.keys(node)) {
			if (reserved(key)) continue;
			const desc = getDesc(node, key);
			if (!desc) continue;
			if (hasOwn(desc, 'value')) copy[key] = copies.get(desc.value) ?? desc.value;
			else Object.defineProperty(copy, key, desc);
		}
	}
	return copies.get(data) ?? data;
}

/**
 * Throws when the supplied key value (the resolved `data[keyField]`
 * used as a Map / index slot) equals one of the prototype-pollution
 * strings. Map keys themselves are not exploitable - the Map stores
 * `'__proto__'` as a string key without mutating any prototype - but
 * a downstream `obj[mapKey] = value` assignment would, so callers that
 * use this value in BOTH a Map AND a plain-object assignment should
 * gate it through this assert.
 *
 * @param {unknown} keyValue
 */
export function assertSafeMergeKey(keyValue) {
	if (keyValue === '__proto__' || keyValue === 'constructor' || keyValue === 'prototype') {
		throw new Error(`unsafe merge key "${String(keyValue)}" - prototype-pollution shapes are filtered at envelope ingress`);
	}
}
