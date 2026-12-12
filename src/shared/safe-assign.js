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

/** @param {unknown} value */
function rowContainer(value) {
	if (!value || typeof value !== 'object') return false;
	if (Array.isArray(value)) return true;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** @param {string} key */
function reserved(key) {
	return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** @param {object} value */
function hasReserved(value) {
	return Object.hasOwn(value, '__proto__') || Object.hasOwn(value, 'constructor') || Object.hasOwn(value, 'prototype');
}

// Inspect data properties without executing application getters. JSON payloads
// always contain data properties. Store/hydrate callers can also pass accessors.
const lookupGetter = /** @type {any} */ (Object.prototype).__lookupGetter__
	?? /** @this {object} @param {PropertyKey} key */ function (key) {
		const desc = Object.getOwnPropertyDescriptor(this, key);
		return !desc || desc.get;
	};

/**
 * JSON trees need one scan and no bookkeeping objects. Bound recursion and
 * container visits separately since hydration can supply cycles or repeated
 * references to a subtree. A negative result selects the iterative graph walk.
 * @param {any} value
 * @param {number} depth
 * @param {number} remaining
 * @returns {number}
 */
function scan(value, depth, remaining) {
	if (depth === 0 || --remaining < 0 || hasReserved(value)) return -1;
	if (Array.isArray(value)) {
		// Indexed iteration avoids building an enumeration of every page key.
		for (let i = 0; i < value.length; i++) {
			if (!Object.hasOwn(value, i) || lookupGetter.call(value, i)) continue;
			const child = value[i];
			if (!rowContainer(child)) continue;
			remaining = scan(child, depth - 1, remaining);
			if (remaining < 0) return -1;
		}
	} else {
		for (const key in value) {
			if (lookupGetter.call(value, key)) continue;
			const child = value[key];
			if (!rowContainer(child) || !Object.hasOwn(value, key)) continue;
			remaining = scan(child, depth - 1, remaining);
			if (remaining < 0) return -1;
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
	if (!rowContainer(data)) return data;
	// Allow large pages proportionally more work than a single row.
	const budget = Array.isArray(data) ? Math.max(65536, data.length * 64) : 65536;
	if (scan(data, 64, budget) >= 0) return data;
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
		if (!copies.has(value)) copies.set(value, Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value)));
	}
	for (const node of nodes) {
		if (hasReserved(node)) copyNode(node);
		for (const key of Object.keys(node)) {
			if (reserved(key)) continue;
			const child = Object.getOwnPropertyDescriptor(node, key)?.value;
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
			const desc = Object.getOwnPropertyDescriptor(node, key);
			if (!desc) continue;
			if ('value' in desc) copy[key] = copies.get(desc.value) ?? desc.value;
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
