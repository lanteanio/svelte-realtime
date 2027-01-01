// @ts-check

const MAX_BYTES = 4096;
const MAX_NODES = 128;
const MAX_DEPTH = 8;
const encoder = new TextEncoder();
const EMPTY = Object.freeze({});

/**
 * An own data property, or undefined without one. Reads no prototype, and
 * throws instead of running a getter.
 * @param {object} object
 * @param {string} key
 * @returns {any}
 */
function ownValue(object, key) {
	const descriptor = Object.getOwnPropertyDescriptor(object, key);
	if (descriptor && !('value' in descriptor)) throw 0;
	return descriptor?.value;
}

/**
 * `ownValue` for metadata of any kind: undefined where it cannot be read.
 * @param {unknown} object
 * @param {string} key
 * @returns {any}
 */
export function readOwn(object, key) {
	try { return object && typeof object === 'object' ? ownValue(object, key) : undefined; } catch { return undefined; }
}

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Snapshot explicitly supplied public metadata without invoking getters or
 * toJSON. Invalid metadata is omitted so the original error still reaches peers.
 * @param {unknown} value
 * @returns {import('./error-metadata.js').ErrorMetadata}
 */
export function copyErrorMetadata(value) {
	if (!value || typeof value !== 'object') return EMPTY;
	try {
		const params = ownValue(value, 'params'), details = ownValue(value, 'details'), retryAfter = ownValue(value, 'retryAfter');
		if (params === undefined && details === undefined && retryAfter === undefined) return EMPTY;
		let nodes = 0;
		const seen = new Set();
		/** @param {any} item @param {number} depth @returns {any} */
		const clone = (item, depth) => {
			if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw 0;
			if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)) || (typeof item === 'string' && item.length <= MAX_BYTES)) return item;
			if (typeof item !== 'object' || seen.has(item) || Object.getOwnPropertySymbols(item).length) throw 0;
			const array = Array.isArray(item);
			if (array && item.length > MAX_NODES) throw 0;
			const prototype = Object.getPrototypeOf(item);
			if (!array && prototype !== Object.prototype && prototype !== null) throw 0;
			const keys = Object.keys(item);
			// An array without holes and without names has exactly these keys.
			if (array && (keys.length !== item.length || keys.some((key, i) => key !== String(i)))) throw 0;
			seen.add(item);
			/** @type {any} */
			const copy = array ? [] : {};
			for (const key of keys) {
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw 0;
				copy[key] = clone(ownValue(item, key), depth + 1);
			}
			seen.delete(item);
			return Object.freeze(copy);
		};
		/** @type {any} */
		const result = {};
		if (params !== undefined) {
			if (!isRecord(params)) return EMPTY;
			result.params = clone(params, 0);
		}
		if (details !== undefined) result.details = clone(details, 0);
		if (retryAfter !== undefined) {
			if (!Number.isFinite(retryAfter) || retryAfter < 0) return EMPTY;
			result.retryAfter = retryAfter;
		}
		return encoder.encode(JSON.stringify(result)).byteLength > MAX_BYTES ? EMPTY : result;
	} catch {
		return EMPTY;
	}
}

/**
 * Read an own array `issues` property without invoking getters or traversing
 * prototypes. Invalid or throwing values return undefined so errors still
 * reach peers cleanly.
 * @param {unknown} value
 * @returns {any[] | undefined}
 */
export function copyErrorIssues(value) {
	const issues = readOwn(value, 'issues');
	return Array.isArray(issues) ? issues : undefined;
}

/** @param {any} value */
const isVersion = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Snapshot a wire protocol-mismatch descriptor into a frozen plain object
 * without invoking getters or traversing prototypes. Invalid values return
 * undefined.
 * @param {unknown} value
 * @returns {import('./error-metadata.js').ProtocolMismatchMetadata | undefined}
 */
export function copyProtocolMismatch(value) {
	try {
		if (!isRecord(value)) return undefined;
		const code = ownValue(value, 'code'), reason = ownValue(value, 'reason'), server = ownValue(value, 'server');
		const client = ownValue(value, 'client'), action = ownValue(value, 'action');
		if ((code !== undefined && code !== 'PROTOCOL_MISMATCH') || !['missing', 'invalid', 'too-old', 'too-new'].includes(reason) || !isRecord(server)) return undefined;
		const current = ownValue(server, 'current'), minimum = ownValue(server, 'minimum');
		if (!isVersion(current) || !isVersion(minimum) || minimum > current || (client !== null && !isVersion(client))) return undefined;
		if (action !== undefined && action !== 'notify' && action !== 'reject') return undefined;
		return Object.freeze({ code: 'PROTOCOL_MISMATCH', reason, server: Object.freeze({ current, minimum }), client, ...(action && { action }) });
	} catch {
		return undefined;
	}
}
