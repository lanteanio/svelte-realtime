// @ts-check
import { microtask } from '../client-runtime.js';

/** @typedef {{event: string, data: any}} Change */
/** @typedef {{rows: Map<any, any>, order: Map<any, number>}} KeyedSnapshot */
/** @typedef {{change: Change | null, key: any, arrival: number, position: number, fixed: boolean, whole: boolean, seeded: boolean, handle: any, snapshot?: KeyedSnapshot}} Entry */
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
	/** @type {Set<KeyedSnapshot>} */
	const wholeSnapshots = new Set();
	const positions = new Map(index);
	let first = 0, last = index.size, arrivals = 0, liveCount = 0, wholeCount = 0, fixedCount = 0;
	let removals = 0, needsDisplay = false;
	const position = () => prepend ? --first : ++last;
	let scheduled = false;

	/** @param {Entry} entry */
	function indexAdd(entry) {
		if (isRemoval(entry.change?.event)) removals++;
		let set = byKey.get(entry.key);
		if (!set) { set = new Set(); byKey.set(entry.key, set); }
		set.add(entry);
	}

	/** @param {Entry} entry */
	function indexDelete(entry) {
		if (isRemoval(entry.change?.event)) removals--;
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
		fixedCount++;
		if (!scheduled) {
			scheduled = true;
			microtask(() => { scheduled = false; compact(); });
		}
		return true;
	}

	/** @param {Entry | null | undefined} entry */
	function remove(entry) {
		if (!entry || !edits.delete(entry)) return false;
		if (entry.fixed) fixedCount--;
		else liveCount--;
		if (entry.whole) {
			wholeCount--;
			if (entry.snapshot) wholeSnapshots.delete(entry.snapshot);
		} else if (keyed) indexDelete(entry);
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
			if (createsRow(entry)) created = true;
			else if (isRemoval(ev)) created = false;
		}
		return created;
	}

	/** @param {Entry} entry */
	function createsRow(entry) {
		const ev = entry.change?.event;
		return ev === 'created' || ev === 'join' ||
			(ev === 'update' && (merge === 'cursor' || (merge === 'presence' && entry.seeded)));
	}

	/**
	 * Fold one permanently committed create into an uncapped CRUD window.
	 * Keeps `base.value` in `positions` order and `base.index` aligned.
	 * @param {Entry} entry
	 */
	function foldCreateIntoBase(entry) {
		const change = entry.change;
		if (!change) return;
		if (!Array.isArray(base.value)) { base.value = []; base.index.clear(); }
		positions.set(entry.key, entry.position);
		let at = base.value.length;
		while (at > 0 && (positions.get(base.value[at - 1]?.[keyField]) ?? 0) > entry.position) at--;
		base.value.splice(at, 0, change.data);
		for (let i = at; i < base.value.length; i++) base.index.set(base.value[i][keyField], i);
	}

	function clear() {
		for (const entry of [...edits]) remove(entry);
		byKey.clear();
		positions.clear();
		base.value = undefined;
		base.index.clear();
	}

	/**
	 * Only presence and cursor move the last row into the deleted slot.
	 * @param {KeyedSnapshot} snapshot
	 * @param {any} key
	 */
	function removeRow(snapshot, key) {
		if (!snapshot.rows.delete(key)) return;
		const rank = /** @type {number} */ (snapshot.order.get(key));
		snapshot.order.delete(key);
		if (merge === 'crud') return;
		let lastKey;
		let lastRank = rank;
		for (const [other, at] of snapshot.order) {
			if (at > lastRank) { lastRank = at; lastKey = other; }
		}
		if (lastKey !== undefined) snapshot.order.set(lastKey, rank);
	}

	/** @param {any} key */
	function evictRow(key) {
		positions.delete(key);
		for (const snapshot of wholeSnapshots) {
			snapshot.rows.delete(key);
			snapshot.order.delete(key);
		}
		if (!hasLocalCreate(key)) {
			const set = byKey.get(key);
			if (set) for (const entry of set) remove(entry);
		}
	}

	/** @param {any} key @param {any} data @param {boolean} mayInsert @param {number} [rank] @param {any} [fields] */
	function updateWholeRows(key, data, mayInsert, rank, fields) {
		for (const snapshot of wholeSnapshots) {
			if (snapshot.rows.has(key)) {
				snapshot.rows.set(key, fields ? { ...snapshot.rows.get(key), ...fields } : data);
			} else if (mayInsert) {
				rank ??= position();
				snapshot.rows.set(key, fields ?? data);
				snapshot.order.set(key, rank);
			}
		}
	}

	// Once a handle is discarded, its effect is fixed. When no live handle
	// remains, clear the tracker so server events take the single-merge path.
	// Within each run of fixed edits, combine consecutive writes to a key.
	// Live edits to that key and whole-list replacements split those runs.
	function compact() {
		if (!edits.size) return 0;
		if (liveCount === 0) {
			clear();
			onEmpty?.();
			return 0;
		}
		// Folding a creation and a later swap-delete can change row order.
		// The stream still shows the pre-compaction order until it next merges.
		if (merge === 'presence' || merge === 'cursor') needsDisplay = true;
		const fixed = new Map();
		const liveKeys = new Set();
		const samples = [];
		let hasRemoval = false;
		/** @type {Entry | null} */
		let lastFixedWhole = null;
		for (const entry of edits) {
			if (entry.whole) {
				fixed.clear();
				if (entry.fixed) {
					if (lastFixedWhole) remove(lastFixedWhole);
					lastFixedWhole = entry;
				}
				continue;
			}
			if (!entry.fixed) {
				liveKeys.add(entry.key);
				if (keyed && isRemoval(entry.change?.event)) {
					hasRemoval = true;
					fixed.clear();
				} else fixed.delete(entry.key);
				continue;
			}
			if (merge === 'latest') { samples.push(entry); continue; }
			const prior = fixed.get(entry.key);
			// A swap-delete can move another key. Keep edits on opposite
			// sides of it in their original order.
			if (keyed && isRemoval(entry.change?.event)) {
				hasRemoval = true;
				fixed.clear();
			}
			if (prior) {
				if (merge === 'crud' && prior.change?.event === 'created' && entry.change?.event === 'updated') {
					prior.change = { event: 'created', data: entry.change.data };
					remove(entry);
					continue;
				} else if (merge === 'presence' && entry.change?.event === 'update') {
					if (prior.change?.event === 'update' || prior.change?.event === 'join') {
						prior.change = { event: prior.change.event, data: { ...prior.change.data, ...entry.change.data } };
						remove(entry);
						continue;
					} else if (prior.change?.event === 'leave') {
						// Keep the leave before a seed so the old row and
						// its position cannot survive the new presence.
						fixed.set(entry.key, entry);
						continue;
					}
				}
				remove(prior);
			}
			fixed.set(entry.key, entry);
		}
		if (keyed && wholeCount === 0) {
			const localRows = new Set();
			for (const entry of edits) {
				if (!entry.fixed || liveKeys.has(entry.key) || base.index.has(entry.key)) continue;
				const ev = entry.change?.event;
				if (merge === 'crud' && max === 0 && !hasRemoval && !hasRowVersion && ev === 'created') {
					foldCreateIntoBase(entry);
					remove(entry);
					continue;
				}
				const isRemove = isRemoval(ev);
				const isMissingUpdate = (merge === 'crud' && ev === 'updated') ||
					(merge === 'presence' && ev === 'update' && !entry.seeded);
				if (isRemove || isMissingUpdate) {
					if (!localRows.has(entry.key)) remove(entry);
					else if (isRemove) localRows.delete(entry.key);
				} else {
					localRows.add(entry.key);
					samples.push(entry);
				}
			}
			samples.sort((a, b) => prepend ? b.position - a.position : a.position - b.position);
		}
		if (max > 0 && wholeCount === 0 && !hasRemoval) {
			for (let i = 0; i < samples.length - max; i++) remove(samples[i]);
		}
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
		get hasWhole() { return wholeCount > 0; },
		// A new key may cause an eviction or move into a pending deletion's slot.
		canPatchRoster(key, slot) {
			return !needsDisplay && !wholeCount && !byKey.has(key) && (slot !== undefined || (!max && !removals));
		},
		hasLocalCreate,
		/** The edits in order, each with its handle. */
		pending: () => Array.from(edits, ({ change, handle }) => ({ change, handle })),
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
				/** @type {Entry} */
				const entry = { change, key: undefined, arrival: arrivals, position: rank, fixed: false, whole: true, seeded: false, handle };
				if (keyed) {
					const snapshot = { rows: new Map(), order: new Map() };
					if (Array.isArray(change.data)) {
						for (const row of change.data) {
							const k = row?.[keyField];
							if (k !== undefined) {
								snapshot.rows.set(k, row);
								snapshot.order.set(k, start++);
							}
						}
					}
					entry.snapshot = snapshot;
					wholeSnapshots.add(snapshot);
				}
				edits.add(entry);
				liveCount++;
				wholeCount++;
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
			// A local join can inherit fields from an early presence update.
			// A capped view can also treat a hidden server row as a new one.
			if (max || (merge === 'presence' && change.event === 'join' && present)) needsDisplay = true;
			let rank = positions.get(key);
			if (keyed && present) {
				const set = byKey.get(key);
				if (set) for (const entry of set) rank = entry.position;
			}
			if (rank === undefined || !present) rank = position();
			const seeded = merge === 'presence' && change.event === 'update' && !present;
			const entry = { change, key, arrival: arrivals, position: rank, fixed: false, whole: false, seeded, handle };
			edits.add(entry);
			liveCount++;
			if (keyed) indexAdd(entry);
			return entry;
		},
		/** Keep the accepted rows' positions through insertion, eviction and deletion. */
		row(event, key, formerLast, evicted, data, fields) {
			arrivals++;
			const isRemove = isRemoval(event);
			if (isRemove) {
				if (merge !== 'crud' && positions.has(key) && formerLast !== key && formerLast !== undefined && base.index.has(formerLast)) {
					positions.set(formerLast, positions.get(key));
				}
				positions.delete(key);
				for (const snapshot of wholeSnapshots) removeRow(snapshot, key);
			} else {
				const idx = base.index.get(key);
				let rank;
				if (idx !== undefined && !positions.has(key)) {
					rank = position();
					positions.set(key, rank);
				}
				if (wholeSnapshots.size > 0) {
					updateWholeRows(key, idx === undefined ? data : base.value[idx], event !== 'updated', rank, fields);
				}
			}
			if (evicted !== undefined && !base.index.has(evicted)) {
				evictRow(evicted);
			}
		},
		/**
		 * A page or successful mutator can change several keys at once.
		 * @param {any} [prior] The base window before a user-supplied mutation.
		 * @param {any[] | null} [page] The accepted rows of a page.
		 */
		reindex(prior, page = null) {
			arrivals++;
			for (const key of positions.keys()) if (!base.index.has(key)) evictRow(key);
			const rows = base.value;
			if (!Array.isArray(rows)) return;
			const inserted = wholeSnapshots.size > 0 ? new Map() : null;
			for (let i = 0; i < rows.length; i++) {
				const key = rows[prepend ? rows.length - 1 - i : i]?.[keyField];
				if (key !== undefined && !positions.has(key)) {
					const rank = position();
					positions.set(key, rank);
					inserted?.set(key, rank);
				}
			}
			// A user mutator may reorder rows. Assign their ranks in base order
			// so materializing the surviving local edits keeps that order.
			const ranks = rows.map(row => positions.get(row[keyField]));
			if (ranks.some((rank, index) => index > 0 && rank < ranks[index - 1])) {
				ranks.sort((a, b) => a - b);
				for (let i = 0; i < rows.length; i++) positions.set(rows[i][keyField], ranks[i]);
			}
			if (!inserted) return;
			if (page) {
				for (const row of page) {
					const key = row[keyField];
					const i = base.index.get(key);
					if (i !== undefined) updateWholeRows(key, rows[i], true, inserted.get(key));
				}
			} else {
				const previous = new Map((Array.isArray(prior) ? prior : []).map(row => [row?.[keyField], row]));
				for (const row of rows) {
					const key = row[keyField];
					if (row !== previous.get(key)) updateWholeRows(key, row, true, inserted.get(key));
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
			if (removed && fixedCount > 0 && liveCount > 0) compact();
			return removed;
		},
		/** Test seam and post-display compaction hook. */
		compact,
		/** Test seam to mark an entry as discarded (equivalent to its finalizer firing). */
		finalize,
		/** @param {number} nextMax */
		setMax(nextMax) {
			if (max !== nextMax) needsDisplay = true;
			max = nextMax;
		},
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
				let rows = new Map((model.value ?? []).map(row => [row[keyField], row]));
				let order = new Map(positions);
				for (const entry of edits) {
					const change = entry.change;
					if (!change) continue;
					if (entry.snapshot) {
						rows = new Map(entry.snapshot.rows);
						order = new Map(entry.snapshot.order);
						continue;
					}
					const ev = change.event;
					if (isRemoval(ev)) {
						removeRow({ rows, order }, entry.key);
					} else if (ev === 'created' || ev === 'join' || (merge === 'cursor' && ev === 'update')) {
						if (!rows.has(entry.key)) order.set(entry.key, entry.position);
						rows.set(entry.key, change.data);
					} else if (merge === 'presence' && ev === 'update') {
						if (rows.has(entry.key)) {
							rows.set(entry.key, { ...rows.get(entry.key), ...change.data });
						} else if (entry.seeded) {
							rows.set(entry.key, change.data);
							order.set(entry.key, entry.position);
						}
					} else if (ev === 'updated' && rows.has(entry.key)) {
						rows.set(entry.key, change.data);
					}
				}
				let visible = Array.from(rows.values()).sort((a, b) => (order.get(a[keyField]) ?? 0) - (order.get(b[keyField]) ?? 0));
				if (max && visible.length > max) visible = prepend ? visible.slice(0, max) : visible.slice(-max);
				model.value = visible;
				model.index.clear();
				for (let i = 0; i < visible.length; i++) model.index.set(visible[i][keyField], i);
				needsDisplay = false;
			} else {
				for (const entry of edits) model.value = entry.change?.data;
			}
			return model;
		}
	};
}

/** Nobody holds the function that takes this edit back any more. @param {any} handle */
export function settleHandle(handle) {
	handle.discarded = true;
	handle.owner?.finalize(handle.entry);
}

/** @param {string | undefined} event */
function isRemoval(event) {
	return event === 'deleted' || event === 'leave' || event === 'remove';
}
