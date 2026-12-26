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

/** A whole number, or its text. Above 2^53 a number is no longer exact. @param {any} version */
const digitsOnly = (version) => Number.isSafeInteger(version) || (typeof version === 'string' && /^\d+$/.test(version));

/**
 * Whether a crud row is older than the row held at its key, by the stream's
 * `rowVersion` field. Two numbers, or two texts of one length, compare as they
 * are. Otherwise whole numbers compare by value, also as text: database drivers
 * return a 64-bit column as text. Two other texts compare by character, and a
 * row without a comparable version is never stale. A write (`created` /
 * `updated`) must be newer than the held row; a delete is stale only below the
 * held version.
 *
 * @param {string | null | undefined} field - the stream's `rowVersion`
 * @param {any} incoming - the event's row
 * @param {any} held - the row currently held at its key
 * @param {boolean} [isDelete]
 * @returns {boolean}
 */
export function isStaleRow(field, incoming, held, isDelete = false) {
	if (!field || incoming == null || held == null) return false;
	let next = incoming[field];
	let prev = held[field];
	const type = typeof next;
	if (type !== 'number' && type !== 'string') return false;
	if (type !== typeof prev || next.length !== prev.length) {
		if (digitsOnly(next) && digitsOnly(prev)) {
			next = BigInt(next);
			prev = BigInt(prev);
		} else if (type !== typeof prev) return false;
	}
	// A comparison with NaN is false.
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

/** The events that change the rows of a keyed stream. A client ignores any other. @type {Record<string, string[]>} */
const ROW_EVENTS = {
	crud: ['created', 'updated', 'deleted'],
	presence: ['join', 'update', 'leave', 'set'],
	cursor: ['update', 'remove', 'set']
};

/** @param {string} event @param {string} merge */
export const changesRows = (event, merge) => ROW_EVENTS[merge]?.includes(event) ?? true;

/** The JSON of a value, the same for every order of its fields. @param {any} value */
function sortedJson(value) {
	return JSON.stringify(value, (_, held) => held === null || typeof held !== 'object' || Array.isArray(held) ? held
		: Object.fromEntries(Object.keys(held).sort().map(name => [name, held[name]])));
}

/**
 * Put published events on top of the rows of a loader, with the result that a
 * client gets when it merges them one by one into those rows. The client cuts
 * the list to `max` itself.
 * @param {any} value
 * @param {{ event: string, json: string }[]} events The data as it went out
 * @param {{ merge: string, key?: string, prepend?: boolean, rowVersion?: string | null }} options
 * @returns {any}
 */
export function mergeEvents(value, events, { merge, key = 'id', prepend = false, rowVersion = null }) {
	if (events.length === 0) return value;
	if (merge === 'set') return JSON.parse(events[events.length - 1].json);
	if (merge === 'latest') {
		// Nothing but its content tells whether the loader has read an event.
		const read = new Map();
		const rows = Array.isArray(value) ? value.slice() : [];
		for (const row of rows) {
			const content = sortedJson(row);
			read.set(content, (read.get(content) ?? 0) + 1);
		}
		for (const { json } of events) {
			const data = JSON.parse(json);
			const content = sortedJson(data);
			const left = read.get(content);
			if (left) read.set(content, left - 1);
			else rows.push(data);
		}
		return rows;
	}
	const field = mergeKeyField(merge, key);
	/** @type {Map<any, any>} */
	const rows = new Map();
	/** @type {Map<any, any>} */
	const front = new Map();
	/** Presence entries that an update made before their join. */
	const early = new Set();
	const fill = (/** @type {any} */ list) => {
		rows.clear();
		early.clear();
		if (Array.isArray(list)) for (const row of list) if (row?.[field] !== undefined) rows.set(row[field], row);
	};
	fill(value);
	for (const { event, json } of events) {
		if (!changesRows(event, merge)) continue;
		const data = JSON.parse(json);
		if (event === 'set') { fill(data); continue; }
		const id = data?.[field];
		if (id === undefined) continue;
		const list = front.has(id) ? front : rows;
		const held = list.get(id);
		if (event === 'deleted' || event === 'leave' || event === 'remove') {
			if (merge !== 'crud' || !isStaleRow(rowVersion, data, held, true)) { list.delete(id); early.delete(id); }
		} else if (merge === 'crud') {
			if (isStaleRow(rowVersion, data, held)) continue;
			if (held !== undefined) list.set(id, data);
			else if (event === 'created') (prepend ? front : rows).set(id, data);
		} else if (merge === 'presence' && event === 'update') {
			// The publisher and its count order the updates and are no fields of the entry.
			const { _p, _n, ...fields } = data;
			if (held === undefined) early.add(id);
			rows.set(id, { ...held, ...fields });
		} else rows.set(id, early.delete(id) ? { ...data, ...held } : data);
	}
	return Array.from(front.values()).reverse().concat(Array.from(rows.values()));
}
