// @ts-check

/**
 * Helpers shared by client.js (`_applyMergeFn`) and test.js (`_applyTestMerge`)
 * that touch the merge-strategy taxonomy. The full apply-merge logic itself
 * is intentionally NOT shared:
 *
 *  - client.js mutates a caller-supplied value/index pair in place for the
 *    reactive store hot path (O(1) Map lookups, no per-event allocation).
 *  - test.js returns fresh arrays via findIndex so user-written tests can
 *    eyeball the result without an index Map leaking into their fixtures.
 *
 * Forcing both paths through one implementation would either regress the
 * hot path or leak indexing internals into the test harness DX. Instead,
 * the small primitives that DO recur literally (key-field selection,
 * index rebuild) live here.
 *
 * @module svelte-realtime/shared/merge
 */

import { sanitizeRowData, hasReservedKey } from './safe-assign.js';

/** @param {any} value @param {string} merge @param {number} max @param {boolean} prepend */
export function limitRows(value, merge, max, prepend) {
	if (!Array.isArray(value) || merge === 'set' || !max || value.length <= max) return value;
	return prepend && merge === 'crud' ? value.slice(0, max) : value.slice(-max);
}

/**
 * Collapse duplicate keys (first position kept, last non-stale value wins)
 * and drop keyless/non-object entries from a keyed snapshot array.
 * @param {any[]} value
 * @param {string} field
 * @param {string | null | undefined} rowVersion
 */
export function dedupeRows(value, field, rowVersion) {
	const deduped = [];
	const pos = new Map();
	for (let i = 0; i < value.length; i++) {
		const row = value[i];
		if (row == null || typeof row !== 'object' || row[field] === undefined) continue;
		const kv = row[field];
		const prevIdx = pos.get(kv);
		if (prevIdx !== undefined) {
			if (isStaleRow(rowVersion, row, deduped[prevIdx])) continue;
			deduped[prevIdx] = row;
		} else {
			pos.set(kv, deduped.length);
			deduped.push(row);
		}
	}
	return deduped;
}

/**
 * Validate array ingress without modifying the caller's snapshot.
 * @param {any} value
 * @param {string} merge
 * @param {string} key
 * @param {string | null | undefined} rowVersion
 * @param {number} max
 * @param {boolean} prepend
 * @param {boolean} sanitized
 * @param {() => void} [warnMissingKey]
 */
export function prepareRows(value, merge, key, rowVersion, max, prepend, sanitized, warnMissingKey) {
	if (!Array.isArray(value)) return !sanitized && (merge === 'crud' || merge === 'presence' || merge === 'cursor') ? sanitizeRowData(value) : value;
	if (merge !== 'set' && merge !== 'latest') {
		const field = mergeKeyField(merge, key);
		let hasMissing = false;
		let hasDuplicate = false;
		let hasReserved = false;
		const seen = new Set();
		for (let i = 0; i < value.length; i++) {
			const row = value[i];
			if (row == null || typeof row !== 'object' || row[field] === undefined) {
				hasMissing = true;
				continue;
			}
			if (!sanitized && hasReservedKey(row)) hasReserved = true;
			const kv = row[field];
			if (seen.has(kv)) hasDuplicate = true;
			else seen.add(kv);
		}
		if (hasReserved) value = sanitizeRowData(value);
		if (hasMissing) warnMissingKey?.();
		if (hasMissing || hasDuplicate) value = dedupeRows(value, field, merge === 'crud' ? rowVersion : null);
	}
	return limitRows(value, merge, max, prepend);
}

/** A loader can return a page with any merge strategy. @param {any} value */
export function isPage(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && 'data' in value && 'hasMore' in value;
}

/**
 * Resolve the field on each item that identifies its slot in the indexed
 * value. `presence` and `cursor` strategies always use `'key'` (their data
 * shape is `{ key, ... }`); `crud` uses the user-supplied key.
 *
 * @param {string} merge - merge strategy
 * @param {string} defaultKey - the user-configured key (used for `crud`)
 * @returns {string}
 */
export function mergeKeyField(merge, defaultKey) {
	return (merge === 'presence' || merge === 'cursor') ? 'key' : defaultKey;
}

/**
 * Whether a crud row is older than the row held at its key, by the stream's
 * `rowVersion` field. Versions compare when both are numbers or both are
 * strings; a row without a comparable version is never stale. A write
 * (`created` / `updated`) must be newer than the held row; a delete is
 * stale only below the held version.
 *
 * @param {string | null | undefined} field - the stream's `rowVersion`
 * @param {any} incoming - the event's row
 * @param {any} held - the row currently held at its key
 * @param {boolean} [isDelete]
 * @returns {boolean}
 */
export function isStaleRow(field, incoming, held, isDelete = false) {
	if (!field || incoming == null || held == null) return false;
	const next = incoming[field];
	const prev = held[field];
	if (typeof next !== typeof prev) return false;
	if (typeof next === 'number') {
		if (Number.isNaN(next) || Number.isNaN(prev)) return false;
	} else if (typeof next !== 'string') return false;
	return isDelete ? next < prev : next <= prev;
}

/**
 * Rebuild a key->index lookup Map from the given array. No-op for merge
 * strategies that do not maintain an index (`set`, `latest`).
 * Returns flags: 1 when an entry has no key or is not an object, 2 when a key repeats.
 *
 * @param {any} value - the array to index (or non-array, in which case we just clear)
 * @param {Map<any, number>} index - the Map to rebuild in place
 * @param {string} merge - merge strategy
 * @param {string} defaultKey - the user-configured key
 * @returns {number}
 */
export function rebuildIndex(value, index, merge, defaultKey) {
	index.clear();
	if (!Array.isArray(value)) return 0;
	if (merge === 'set' || merge === 'latest') return 0;
	const k = mergeKeyField(merge, defaultKey);
	let flags = 0;
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (item != null && typeof item === 'object' && item[k] !== undefined) {
			const kv = item[k];
			if (index.has(kv)) flags |= 2;
			index.set(kv, i);
		} else {
			flags |= 1;
		}
	}
	return flags;
}
