// @ts-check

const MAX_BYTES = 4096;
const MAX_NODES = 128;
const MAX_DEPTH = 8;
const encoder = new TextEncoder();
const EMPTY = Object.freeze({});

/**
 * Snapshot explicitly supplied public metadata without invoking getters or
 * toJSON. Invalid metadata is omitted so the original error still reaches peers.
 * @param {unknown} value
 * @returns {import('./error-metadata.js').ErrorMetadata}
 */
export function copyErrorMetadata(value) {
	if (!value || typeof value !== 'object') return EMPTY;
	try {
		const params = Object.getOwnPropertyDescriptor(value, 'params');
		const details = Object.getOwnPropertyDescriptor(value, 'details');
		const retryAfter = Object.getOwnPropertyDescriptor(value, 'retryAfter');
		if (!params && !details && !retryAfter) return EMPTY;
		let nodes = 0;
		const seen = new Set();
		const clone = (item, depth) => {
			if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw 0;
			if (item === null || typeof item === 'boolean') return item;
			if (typeof item === 'number' && Number.isFinite(item)) return item;
			if (typeof item === 'string' && item.length <= MAX_BYTES) return item;
			if (!item || typeof item !== 'object' || seen.has(item)) throw 0;
			const array = Array.isArray(item);
			const prototype = Object.getPrototypeOf(item);
			if (!array && prototype !== Object.prototype && prototype !== null) throw 0;
			if (array && item.length > MAX_NODES) throw 0;
			if (Object.getOwnPropertySymbols(item).length) throw 0;
			seen.add(item);
			const result = array ? [] : {};
			for (const key of Object.keys(item)) {
				if (key.length > MAX_BYTES) throw 0;
				if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) throw 0;
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw 0;
				const descriptor = Object.getOwnPropertyDescriptor(item, key);
				if (!descriptor || !('value' in descriptor)) throw 0;
				result[key] = clone(descriptor.value, depth + 1);
			}
			if (array && Object.keys(result).length !== item.length) throw 0;
			seen.delete(item);
			return Object.freeze(result);
		};
		const result = {};
		for (const key of ['params', 'details']) {
			const descriptor = key === 'params' ? params : details;
			if (!descriptor) continue;
			if (!('value' in descriptor)) throw 0;
			if (descriptor.value !== undefined) result[key] = clone(descriptor.value, 0);
		}
		if ('params' in result && (!result.params || typeof result.params !== 'object' || Array.isArray(result.params))) return EMPTY;
		if (retryAfter) {
			if (!('value' in retryAfter)) return EMPTY;
			if (retryAfter.value !== undefined) {
				if (typeof retryAfter.value !== 'number' || !Number.isFinite(retryAfter.value) || retryAfter.value < 0) return EMPTY;
				result.retryAfter = retryAfter.value;
			}
		}
		if (encoder.encode(JSON.stringify(result)).byteLength > MAX_BYTES) return EMPTY;
		return result;
	} catch {
		return EMPTY;
	}
}

const _PROTOCOL_MISMATCH_REASONS = new Set(['missing', 'invalid', 'too-old', 'too-new']);
const _PROTOCOL_MISMATCH_ACTIONS = new Set(['notify', 'reject']);

/**
 * Read an own data descriptor without invoking getters or prototype lookups.
 * @param {object} obj
 * @param {string} key
 */
function _ownData(obj, key) {
	const desc = Object.getOwnPropertyDescriptor(obj, key);
	if (!desc || !('value' in desc)) return { ok: false, value: undefined };
	return { ok: true, value: desc.value };
}

/**
 * Read an own array `issues` property without invoking getters or traversing
 * prototypes. Invalid or throwing values return undefined so errors still
 * reach peers cleanly.
 * @param {unknown} value
 * @returns {any[] | undefined}
 */
export function copyErrorIssues(value) {
	if (!value || typeof value !== 'object') return undefined;
	try {
		const desc = Object.getOwnPropertyDescriptor(value, 'issues');
		if (!desc || !('value' in desc)) return undefined;
		return Array.isArray(desc.value) ? desc.value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Snapshot a wire protocol-mismatch descriptor into a frozen plain object
 * without invoking getters or traversing prototypes. Invalid values return
 * undefined.
 * @param {unknown} value
 * @returns {import('./error-metadata.js').ProtocolMismatchMetadata | undefined}
 */
export function copyProtocolMismatch(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	try {
		const codeDesc = Object.getOwnPropertyDescriptor(value, 'code');
		if (codeDesc) {
			if (!('value' in codeDesc) || (codeDesc.value !== undefined && codeDesc.value !== 'PROTOCOL_MISMATCH')) return undefined;
		}
		const reasonField = _ownData(value, 'reason');
		if (!reasonField.ok || !_PROTOCOL_MISMATCH_REASONS.has(reasonField.value)) return undefined;
		const serverField = _ownData(value, 'server');
		const srv = serverField.value;
		if (!serverField.ok || !srv || typeof srv !== 'object' || Array.isArray(srv)) return undefined;
		const curField = _ownData(srv, 'current');
		const minField = _ownData(srv, 'minimum');
		if (!curField.ok || !minField.ok) return undefined;
		const current = curField.value;
		const minimum = minField.value;
		if (!Number.isSafeInteger(current) || current < 0) return undefined;
		if (!Number.isSafeInteger(minimum) || minimum < 0) return undefined;
		if (minimum > current) return undefined;
		const clientField = _ownData(value, 'client');
		if (!clientField.ok) return undefined;
		const client = clientField.value === null
			? null
			: (Number.isSafeInteger(clientField.value) && clientField.value >= 0 ? clientField.value : undefined);
		if (client === undefined) return undefined;
		/** @type {any} */
		const result = {
			code: 'PROTOCOL_MISMATCH',
			reason: reasonField.value,
			server: Object.freeze({ current, minimum }),
			client
		};
		const actionDesc = Object.getOwnPropertyDescriptor(value, 'action');
		if (actionDesc) {
			if (!('value' in actionDesc)) return undefined;
			if (actionDesc.value !== undefined) {
				if (!_PROTOCOL_MISMATCH_ACTIONS.has(actionDesc.value)) return undefined;
				result.action = actionDesc.value;
			}
		}
		return Object.freeze(result);
	} catch {
		return undefined;
	}
}
