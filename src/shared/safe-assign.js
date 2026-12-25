// @ts-check

/**
 * Defense-in-depth helpers for sanitizing user-supplied object data
 * before it lands in framework-owned reactive state.
 *
 * JSON.parse turns a `__proto__`, `constructor` or `prototype` key into an
 * ordinary own data property; it only becomes dangerous when code copies it
 * with assignment semantics (`Object.assign`, `target[key] = value`). Keyed
 * rows lose these keys at the top level on every ingress path. Nested values
 * stay exactly as parsed: the client never merges row data into existing
 * objects by assignment.
 *
 * @module svelte-realtime/shared/safe-assign
 */

/**
 * Keys that mutate `Object.prototype` (or shadow built-ins) when
 * assigned to a plain object. Frozen so a contributor cannot add a
 * "safe" key here later without thinking about the implication.
 */
export const PROTO_POLLUTION_KEYS = /* @__PURE__ */ Object.freeze(['__proto__', 'constructor', 'prototype']);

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
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		/** @type {any} */ (dst)[k] = /** @type {any} */ (src)[k];
	}
	return dst;
}

const hasOwn = /* @__PURE__ */ Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const getProto = Object.getPrototypeOf;
const getDesc = Object.getOwnPropertyDescriptor;
const objProto = Object.prototype;
const ObjectCtor = Object;

/**
 * Cheap pre-filter: three inline-cached loads. A plain object without an own
 * reserved key always answers false. True only means "check precisely": a
 * null-prototype object, a class instance or an own reserved key. Reads the
 * three names with [[Get]], so an own accessor of that name runs; JSON never
 * produces accessors.
 * @param {any} row
 */
function mayHaveReservedKey(row) {
	return row.constructor !== ObjectCtor || row.__proto__ !== objProto || row.prototype !== undefined;
}

/**
 * True when `row` has an own `__proto__`, `constructor` or `prototype` key
 * whose value differs from the one the row inherits under that name. An own
 * key that repeats the inherited value (`constructor: Object`, `prototype:
 * undefined`) passes the pre-filter: it changes nothing, and JSON cannot
 * produce it.
 * @param {object} row
 */
export function hasReservedKey(row) {
	return mayHaveReservedKey(row) && (hasOwn(row, '__proto__') || hasOwn(row, 'constructor') || hasOwn(row, 'prototype'));
}

/** @param {any} row */
function sanitizeRow(row) {
	if (typeof row !== 'object' || row === null || Array.isArray(row) || !hasReservedKey(row)) return row;
	const proto = getProto(row);
	if (proto !== objProto && proto !== null) return row;
	// Copy descriptors: accessors stay accessors and no inherited setter runs.
	const clone = Object.create(proto);
	for (const k of Object.keys(row)) {
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		Object.defineProperty(clone, k, /** @type {PropertyDescriptor} */ (getDesc(row, k)));
	}
	return clone;
}

/**
 * Return a keyed row, or an array of rows, without own `__proto__`,
 * `constructor` and `prototype` keys at the row's top level. A clean row
 * or array is returned as is. A dirty plain row is replaced by a copy; the
 * input is never modified. Nested values and non-plain rows are left alone.
 * @template T
 * @param {T} data
 * @returns {T}
 */
export function sanitizeRowData(data) {
	if (!Array.isArray(data)) return sanitizeRow(data);
	let out = null;
	for (let i = 0; i < data.length; i++) {
		const row = data[i];
		const clean = sanitizeRow(row);
		if (clean !== row) (out ??= data.slice())[i] = clean;
	}
	return /** @type {any} */ (out ?? data);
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
