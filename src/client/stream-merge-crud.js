// @ts-check
// Merge kind `crud`: rows with a key, created, updated and deleted one by one.
import { isStaleRow } from '../shared/merge.js';
import { sanitizeRowData } from '../shared/safe-assign.js';
import { CrudIndex } from './crud-index.js';

// A frame closes the gaps of deleted rows at the latest after this many.
const _GAPS_MAX = 1024;

/** @param {any} core What a stream shows its parts, see `rows` in stream.js. */
export function __mergeCrud(core) {
	const { shape } = core;
	/** @type {DeletedRows} Rows deleted from the pending browser display */
	const frameDeletes = { first: 0, count: 0 };

	/** @typedef {{ first: number, count: number }} DeletedRows */

	/**
	 * Only an unpublished browser frame can have gaps. Move the surviving
	 * suffix once before anyone can see the array.
	 * @param {any[]} value
	 * @param {CrudIndex} index
	 * @param {DeletedRows} gaps
	 */
	function _compactCrud(value, index, gaps) {
		index.compact(value, gaps.first, gaps.count);
		gaps.count = 0;
	}

	/**
	 * Release the keys of rows [from, to) that the index still maps to them.
	 * A surviving duplicate of a released key needs a rebuild afterwards.
	 * @param {any[]} value
	 * @param {CrudIndex} index
	 * @param {number} from
	 * @param {number} to
	 */
	function _releaseEvicted(value, index, from, to) {
		let mapped = false;
		for (let i = from; i < to; i++) {
			const ek = value[i][shape.key];
			if (index.map.get(ek) === index.ranks[i]) {
				index.map.delete(ek);
				mapped = true;
			}
		}
		return mapped && index.hasDuplicates;
	}

	/**
	 * Apply one CRUD row event (`created`, `updated`, `deleted`) in place.
	 * Preserves row order across deletions and caps without O(N) Map reindexing.
	 * @param {any[]} value
	 * @param {any} index
	 * @param {string} event
	 * @param {any} data
	 * @param {boolean} local
	 * @param {DeletedRows | null} gaps
	 * @returns {boolean}
	 */
	function _writeCrudRow(value, index, event, data, local, gaps) {
		const { key, prepend, max, rowVersion } = shape;
		if (data == null || typeof data !== 'object' || data[key] === undefined) {
			core.warnMissingKey();
			return false;
		}
		const k = data[key];
		const idx = index.get(k);
		// With a rowVersion, a write that is not newer than the held row
		// is dropped: replicas can deliver two writes to one row in either
		// order, and the arrival order is not the order they happened in.
		// The client's own optimistic changes apply as given.
		if (rowVersion && !local && idx !== undefined && isStaleRow(rowVersion, data, value[idx], event === 'deleted')) {
			return false;
		}
		if (event === 'created') {
			if (idx !== undefined) {
				value[idx] = data;
			} else if (prepend) {
				if (gaps?.count) _compactCrud(value, index, gaps);
				value.unshift(data);
				if (index instanceof CrudIndex) {
					index.unshiftKey(k, value, key);
					if (max && value.length > max) {
						const rebuild = _releaseEvicted(value, index, max, value.length);
						value.length = max;
						index.truncate(max);
						if (rebuild) index.rebuild(value, key);
					}
				} else {
					for (const [ek, i] of index) index.set(ek, i + 1);
					index.set(k, 0);
					if (max && value.length > max) {
						const hadDuplicates = index.size < value.length;
						const removed = value.splice(max);
						for (const item of removed) index.delete(item[key]);
						if (hadDuplicates) core.rebuildIndexFn(value, index);
					}
				}
			} else {
				value.push(data);
				if (index instanceof CrudIndex) {
					index.pushKey(k, value, key);
					if (max && value.length - (gaps?.count || 0) > max) {
						if (gaps?.count) _compactCrud(value, index, gaps);
						const drop = value.length - max;
						if (drop > 0) {
							const rebuild = _releaseEvicted(value, index, 0, drop);
							value.splice(0, drop);
							index.dropFront(drop);
							if (rebuild) index.rebuild(value, key);
						}
					}
				} else {
					index.set(k, value.length - 1);
					if (max && value.length > max) {
						const removed = value.splice(0, value.length - max);
						for (const item of removed) index.delete(item[key]);
						core.rebuildIndexFn(value, index);
					}
				}
			}
		} else if (event === 'updated') {
			if (idx !== undefined) value[idx] = data;
		} else if (event === 'deleted') {
			if (idx !== undefined) {
				if (index instanceof CrudIndex) {
					if (idx === value.length - 1) {
						value.pop();
						index.removeAt(idx, k);
					} else if (gaps) {
						// A keyed row is never null. Release it now and keep
						// every other index valid until the frame is published.
						index.map.delete(k);
						value[idx] = null;
						if (!gaps.count || idx < gaps.first) gaps.first = idx;
						if (++gaps.count === _GAPS_MAX) _compactCrud(value, index, gaps);
					} else {
						value.splice(idx, 1);
						index.removeAt(idx, k);
					}
					if (index.hasDuplicates) {
						for (let j = value.length - 1; j >= 0; j--) {
							const row = value[j];
							if (row != null && row[key] === k) {
								index.map.set(k, index.ranks[j]);
								break;
							}
						}
					}
				} else {
					const hadDuplicates = index.size < value.length;
					index.delete(k);
					value.splice(idx, 1);
					for (let i = idx; i < value.length; i++) index.set(value[i][key], i);
					if (hadDuplicates && !index.has(k)) {
						for (let j = idx - 1; j >= 0; j--) {
							const row = value[j];
							if (row != null && row[key] === k) {
								index.set(k, j);
								break;
							}
						}
					}
				}
			}
		}
		return true;
	}

	return {
		keyed: true,
		newIndex: () => new CrudIndex(),
		/** @param {any} value @param {any} index @param {string} event @param {any} data @param {boolean} local */
		merge(value, index, event, data, local) {
			const rows = Array.isArray(value) ? value : [];
			if (rows !== value) index.clear();
			const modified = _writeCrudRow(rows, index, event, data, local, null);
			return { value: modified ? rows : value, replaced: false, modified };
		},
		/** @param {any[]} value @param {any} index @param {{ event: string, data: any }} envelope @param {any} rollbacks - of edits made by hand */
		frame(value, index, envelope, rollbacks) {
			if (envelope.event === 'refreshed') return undefined;
			// Optimistic snapshots need dense arrays. Starting a local edit
			// drains any earlier frame before taking a snapshot.
			const gaps = rollbacks ? null : frameDeletes;
			return _writeCrudRow(value, index, envelope.event, sanitizeRowData(envelope.data), false, gaps) ? false : null;
		},
		/** @param {any} value @param {CrudIndex} index */
		publish(value, index) {
			if (frameDeletes.count && Array.isArray(value)) _compactCrud(value, index, frameDeletes);
			return value;
		},
		dropFrame() { frameDeletes.count = 0; }
	};
}
