// @ts-check
import { microtask } from '../client-runtime.js';

/** @typedef {{event: string, data: any}} Change */
/** @typedef {{change: Change | null, key: any, arrival: number, position: number, start: number, fixed: boolean, whole: boolean, seeded: boolean}} Entry */
/** @typedef {{onEmpty?: () => void, rowVersion?: string | null}} ManualRollbackOptions */

/**
 * Store the ordinary server window and the manual edits that can still affect
 * a rollback. A discarded handle commits its edit to the bounded local window,
 * and once no live handle remains the tracker clears so future server events
 * return to the single-merge fast path.
 * @param {any} value
 * @param {Map<any, number>} index
 * @param {string} keyField
 * @param {boolean} prepend
 * @param {string} merge
 * @param {number} max
 * @param {ManualRollbackOptions | null} [options]
 */
export function createManualRollbacks(value, index, keyField, prepend, merge, max, options = null) {
	const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
	const onEmpty = options?.onEmpty || null;
	const hasRowVersion = Boolean(options?.rowVersion);
	const base = { value: Array.isArray(value) ? value.slice() : value, index: new Map(index) };
	/** @type {Set<Entry>} */
	const edits = new Set();
	/** @type {Map<any, Set<Entry>>} */
	const byKey = new Map();
	const positions = new Map(index);
	/** @type {Map<any, number>} */
	const rowArrival = new Map();
	let first = 0, last = index.size, arrivals = 0, liveCount = 0, wholeCount = 0;
	const position = () => prepend ? --first : ++last;
	let scheduled = false;
	let hasFixed = false;

	/** @param {Entry} entry */
	function indexAdd(entry) {
		let set = byKey.get(entry.key);
		if (!set) { set = new Set(); byKey.set(entry.key, set); }
		set.add(entry);
	}

	/** @param {Entry} entry */
	function indexDelete(entry) {
		const set = byKey.get(entry.key);
		if (!set) return;
		set.delete(entry);
		if (set.size === 0) byKey.delete(entry.key);
	}

	/** @param {Entry} entry */
	function finalize(entry) {
		if (!edits.has(entry) || entry.fixed) return false;
		entry.fixed = true;
		liveCount--;
		hasFixed = true;
		if (!scheduled) {
			scheduled = true;
			microtask(() => { scheduled = false; compact(); });
		}
		return true;
	}

	const finalizers = typeof FinalizationRegistry === 'function'
		? new FinalizationRegistry(entry => { finalize(/** @type {Entry} */ (entry)); })
		: null;

	/** @param {Entry | null | undefined} entry */
	function remove(entry) {
		if (!entry || !edits.delete(entry)) return false;
		finalizers?.unregister(entry);
		if (!entry.fixed) liveCount--;
		if (entry.whole) wholeCount--;
		else if (keyed) indexDelete(entry);
		entry.change = null;
		return true;
	}

	/** @param {any} key */
	function hasLocalCreate(key) {
		if (!keyed) return false;
		const set = byKey.get(key);
		if (!set) return false;
		let created = false;
		for (const entry of set) {
			const ev = entry.change?.event;
			if (ev === 'created' || ev === 'join' || (merge === 'cursor' && ev === 'update') ||
				(merge === 'presence' && ev === 'update' && entry.seeded)) {
				created = true;
			} else if (ev === 'deleted' || ev === 'leave' || ev === 'remove') {
				created = false;
			}
		}
		return created;
	}

	/**
	 * Fold one permanently committed keyed edit into an uncapped base window.
	 * Keeps `base.value` in `positions` order and `base.index` aligned.
	 * @param {Entry} entry
	 */
	function foldKeyedIntoBase(entry) {
		const change = entry.change;
		if (!change) return;
		if (!Array.isArray(base.value)) { base.value = []; base.index.clear(); }
		const ev = change.event;
		const idx = base.index.get(entry.key);
		if (ev === 'deleted' || ev === 'leave' || ev === 'remove') {
			if (idx !== undefined) {
				base.value.splice(idx, 1);
				base.index.delete(entry.key);
				positions.delete(entry.key);
				for (let i = idx; i < base.value.length; i++) base.index.set(base.value[i][keyField], i);
			}
			return;
		}
		if (idx !== undefined) {
			base.value[idx] = (merge === 'presence' && ev === 'update')
				? { ...base.value[idx], ...change.data }
				: change.data;
			return;
		}
		if (ev === 'created' || ev === 'join' || (merge === 'cursor' && ev === 'update') ||
			(merge === 'presence' && ev === 'update' && entry.seeded)) {
			positions.set(entry.key, entry.position);
			let at = base.value.length;
			while (at > 0 && (positions.get(base.value[at - 1]?.[keyField]) ?? 0) > entry.position) at--;
			base.value.splice(at, 0, change.data);
			for (let i = at; i < base.value.length; i++) base.index.set(base.value[i][keyField], i);
		}
	}

	function clear() {
		for (const entry of [...edits]) remove(entry);
		byKey.clear();
		positions.clear();
		rowArrival.clear();
		base.value = undefined;
		base.index.clear();
		hasFixed = false;
	}

	// Once a handle is discarded, its effect is fixed. When no live handle
	// remains at all, clear the tracker so future server events take the
	// single-merge fast path. Otherwise keep only the newest fixed effect per
	// key (folding into base on uncapped streams) and bound fixed rows to max.
	function compact() {
		if (!edits.size) return 0;
		if (liveCount === 0) {
			clear();
			onEmpty?.();
			return 0;
		}
		const fixed = new Map();
		const liveKeys = new Set();
		const samples = [];
		/** @type {Entry | null} */
		let lastFixedWhole = null;
		for (const entry of edits) {
			if (!entry.fixed) {
				if (!entry.whole) liveKeys.add(entry.key);
				continue;
			}
			if (entry.whole) {
				if (lastFixedWhole) remove(lastFixedWhole);
				lastFixedWhole = entry;
				continue;
			}
			if (merge === 'latest') { samples.push(entry); continue; }
			const prior = fixed.get(entry.key);
			if (prior) {
				if (merge === 'presence' && entry.change?.event === 'update') {
					if (!liveKeys.has(entry.key) && (prior.change?.event === 'update' || prior.change?.event === 'join')) {
						entry.change = { event: prior.change.event, data: { ...prior.change.data, ...entry.change.data } };
						if (prior.seeded) entry.seeded = true;
						remove(prior);
						fixed.set(entry.key, entry);
					}
					continue;
				}
				remove(prior);
			}
			fixed.set(entry.key, entry);
		}
		if (keyed) {
			for (const entry of fixed.values()) {
				if (!edits.has(entry) || liveKeys.has(entry.key)) continue;
				if (max === 0 && wholeCount === 0 && !hasRowVersion) {
					const keyEntries = byKey.get(entry.key);
					if (keyEntries) {
						for (const item of [...keyEntries]) {
							foldKeyedIntoBase(item);
							remove(item);
						}
					}
					continue;
				}
				if (base.index.has(entry.key)) continue;
				const ev = entry.change?.event;
				const isRemove = ev === 'deleted' || ev === 'leave' || ev === 'remove';
				const isMissingUpdate = (merge === 'crud' && ev === 'updated') ||
					(merge === 'presence' && ev === 'update' && !entry.seeded);
				if (isRemove || isMissingUpdate) remove(entry);
				else samples.push(entry);
			}
			samples.sort((a, b) => prepend ? b.position - a.position : a.position - b.position);
		}
		if (max > 0) for (let i = 0; i < samples.length - max; i++) remove(samples[i]);
		if (!edits.size) {
			clear();
			onEmpty?.();
		}
		return edits.size;
	}

	return {
		base,
		get active() { return edits.size > 0; },
		get size() { return edits.size; },
		get hasLive() { return liveCount > 0; },
		hasLocalCreate,
		/** @param {Change} change @param {any} key @param {object} handle @param {boolean} present */
		add(change, key, handle, present) {
			const isWhole = merge !== 'set' && (change.event === 'refreshed' ||
				((merge === 'presence' || merge === 'cursor') && change.event === 'set'));
			if (isWhole) {
				const count = Array.isArray(change.data) ? Math.max(1, change.data.length) : 1;
				let start;
				let rank;
				if (prepend) {
					first -= count;
					start = first;
					rank = start;
				} else {
					start = last;
					last += count;
					rank = last - 1;
				}
				const entry = { change, key: undefined, arrival: arrivals, position: rank, start, fixed: false, whole: true, seeded: false };
				edits.add(entry);
				liveCount++;
				wholeCount++;
				finalizers?.register(handle, entry, entry);
				return entry;
			}
			if (merge === 'crud') {
				if (key === undefined || (change.event !== 'created' &&
					(!present || (change.event !== 'updated' && change.event !== 'deleted')))) return null;
			} else if (merge === 'presence') {
				if (key === undefined || (change.event !== 'join' && change.event !== 'update' &&
					(change.event !== 'leave' || !present))) return null;
			} else if (merge === 'cursor') {
				if (key === undefined || (change.event !== 'update' &&
					(change.event !== 'remove' || !present))) return null;
			}
			let rank = positions.get(key);
			if (keyed && present) {
				const set = byKey.get(key);
				if (set) for (const entry of set) rank = entry.position;
			}
			if (rank === undefined || !present) rank = position();
			const seeded = merge === 'presence' && change.event === 'update' && !present;
			const entry = { change, key, arrival: arrivals, position: rank, start: rank, fixed: false, whole: false, seeded };
			edits.add(entry);
			liveCount++;
			if (keyed) indexAdd(entry);
			finalizers?.register(handle, entry, entry);
			return entry;
		},
		/** Keep the accepted rows' positions through insertion, eviction and swap-delete. */
		row(event, key, formerLast, evicted) {
			arrivals++;
			const isRemove = event === 'deleted' || event === 'leave' || event === 'remove';
			if (isRemove && positions.has(key)) {
				if (formerLast !== key && formerLast !== undefined && base.index.has(formerLast)) {
					positions.set(formerLast, positions.get(key));
				}
				positions.delete(key);
				if (wholeCount > 0) rowArrival.delete(key);
			} else if (base.index.has(key)) {
				if (!positions.has(key)) positions.set(key, position());
				if (wholeCount > 0) rowArrival.set(key, arrivals);
			}
			if (evicted !== undefined && !base.index.has(evicted)) {
				positions.delete(evicted);
				if (wholeCount > 0) rowArrival.delete(evicted);
				// Evicted server rows must not reappear through a surviving local update or delete.
				if (!hasLocalCreate(evicted)) {
					const set = byKey.get(evicted);
					if (set) for (const entry of [...set]) remove(entry);
				}
			}
		},
		/** A paged or user-supplied array may add and remove several rows at once. */
		reindex() {
			arrivals++;
			for (const key of [...positions.keys()]) {
				if (!base.index.has(key)) {
					positions.delete(key);
					if (wholeCount > 0) rowArrival.delete(key);
				}
			}
			const rows = base.value;
			if (!Array.isArray(rows)) return;
			for (let i = 0; i < rows.length; i++) {
				const key = rows[prepend ? rows.length - 1 - i : i]?.[keyField];
				if (key !== undefined && !positions.has(key)) {
					positions.set(key, position());
					if (wholeCount > 0) rowArrival.set(key, arrivals);
				}
			}
		},
		confirm(key) {
			if (keyed) {
				const set = byKey.get(key);
				if (!set || set.size === 0) return false;
				for (const entry of [...set]) remove(entry);
				return true;
			}
			let found = false;
			for (const entry of [...edits]) if (!entry.whole && entry.key === key) { remove(entry); found = true; }
			return found;
		},
		append(count) {
			arrivals += count;
			if (max > 0) for (const entry of [...edits]) {
				if (arrivals - entry.arrival < max) break;
				remove(entry);
			}
		},
		/** Remove an edit. Call `display()` before `compact()` if a rollback still needs the view. */
		remove(entry) {
			const removed = remove(entry);
			if (removed && hasFixed && liveCount > 0) compact();
			return removed;
		},
		/** Test seam and post-display compaction hook. */
		compact,
		/** Test seam to mark an entry as discarded (equivalent to its finalizer firing). */
		finalize,
		clear,
		display() {
			const model = { value: Array.isArray(base.value) ? base.value.slice() : base.value, index: new Map(base.index) };
			if (!edits.size) return model;
			if (merge === 'latest') {
				const server = model.value ?? [];
				const start = arrivals - server.length;
				let pos = 0;
				let visible = [];
				for (const entry of edits) {
					const at = Math.max(0, Math.min(server.length, entry.arrival - start));
					if (entry.whole) {
						visible = Array.isArray(entry.change?.data) ? entry.change.data.slice() : [];
						pos = at;
					} else {
						while (pos < at) visible.push(server[pos++]);
						visible.push(entry.change?.data);
					}
				}
				while (pos < server.length) visible.push(server[pos++]);
				model.value = max > 0 ? visible.slice(-max) : visible;
			} else if (keyed) {
				const baseRows = new Map((model.value ?? []).map(row => [row[keyField], row]));
				let rows = new Map(baseRows);
				let order = new Map(positions);
				for (const entry of edits) {
					const change = entry.change;
					if (!change) continue;
					if (entry.whole) {
						rows = new Map();
						order = new Map();
						let rank = entry.start;
						if (Array.isArray(change.data)) {
							for (const row of change.data) {
								const k = row?.[keyField];
								if (k !== undefined) { rows.set(k, row); order.set(k, rank++); }
							}
						}
						for (const [k, row] of baseRows) {
							if ((rowArrival.get(k) ?? 0) > entry.arrival) {
								rows.set(k, row);
								order.set(k, positions.get(k) ?? rank++);
							}
						}
						continue;
					}
					const ev = change.event;
					if (ev === 'deleted' || ev === 'leave' || ev === 'remove') {
						rows.delete(entry.key);
					} else if (ev === 'created' || ev === 'join' || (merge === 'cursor' && ev === 'update')) {
						rows.set(entry.key, change.data);
						order.set(entry.key, entry.position);
					} else if (merge === 'presence' && ev === 'update') {
						if (rows.has(entry.key)) {
							rows.set(entry.key, { ...rows.get(entry.key), ...change.data });
						} else if (entry.seeded) {
							rows.set(entry.key, change.data);
							order.set(entry.key, entry.position);
						}
					} else if (ev === 'updated' && rows.has(entry.key)) {
						rows.set(entry.key, change.data);
						order.set(entry.key, entry.position);
					}
				}
				let visible = Array.from(rows.values()).sort((a, b) => (order.get(a[keyField]) ?? 0) - (order.get(b[keyField]) ?? 0));
				if (max && visible.length > max) visible = prepend ? visible.slice(0, max) : visible.slice(-max);
				model.value = visible;
				model.index.clear();
				for (let i = 0; i < visible.length; i++) model.index.set(visible[i][keyField], i);
			} else {
				for (const entry of edits) model.value = entry.change?.data;
			}
			return model;
		}
	};
}
