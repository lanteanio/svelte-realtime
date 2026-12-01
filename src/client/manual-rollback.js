// @ts-check
import { microtask } from '../client-runtime.js';

/** @typedef {{event: string, data: any}} Change */
/** @typedef {{change: Change | null, key: any, arrival: number, position: number, fixed: boolean}} Entry */

/**
 * Store the ordinary server window and the manual edits that can still affect
 * a rollback. A discarded handle commits its edit to the bounded local window.
 * @param {any} value
 * @param {Map<any, number>} index
 * @param {string} keyField
 * @param {boolean} prepend
 * @param {string} merge
 * @param {number} max
 */
export function createManualRollbacks(value, index, keyField, prepend, merge, max) {
	const base = { value: Array.isArray(value) ? value.slice() : value, index: new Map(index) };
	/** @type {Set<Entry>} */
	const edits = new Set();
	const positions = new Map(index);
	let first = 0, last = index.size, arrivals = 0;
	const position = () => prepend ? --first : ++last;
	let scheduled = false;
	let hasFixed = false;
	const finalizers = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry(entry => {
		if (!edits.has(entry)) return;
		entry.fixed = true;
		hasFixed = true;
		if (!scheduled) {
			scheduled = true;
			microtask(() => { scheduled = false; compact(); });
		}
	}) : null;

	function remove(entry) {
		if (!edits.delete(entry)) return false;
		finalizers?.unregister(entry);
		entry.change = null;
		return true;
	}

	// Once a handle is discarded, its effect is fixed. Keep the newest fixed
	// effect per key, plus only the rows that can enter the configured window
	// when any of the still-owned edits are rolled back.
	function compact() {
		const fixed = new Map();
		const liveKeys = new Set();
		const samples = [];
		for (const entry of edits) {
			if (!entry.fixed) { liveKeys.add(entry.key); continue; }
			if (merge === 'latest') { samples.push(entry); continue; }
			const prior = fixed.get(entry.key);
			if (prior) remove(prior);
			fixed.set(entry.key, entry);
		}
		if (merge === 'crud') {
			for (const entry of fixed.values()) {
				if (base.index.has(entry.key) || liveKeys.has(entry.key)) continue;
				if (entry.change.event === 'deleted') remove(entry);
				else samples.push(entry);
			}
			samples.sort((a, b) => prepend ? b.position - a.position : a.position - b.position);
		}
		if (max > 0) for (let i = 0; i < samples.length - max; i++) remove(samples[i]);
	}

	return {
		base,
		get active() { return edits.size > 0; },
		/** @param {Change} change @param {any} key @param {object} handle @param {boolean} present */
		add(change, key, handle, present) {
			if (merge === 'crud' && (key === undefined || (change.event !== 'created' &&
				(!present || (change.event !== 'updated' && change.event !== 'deleted'))))) return null;
			let rank = positions.get(key);
			if (merge === 'crud' && present) {
				for (const entry of edits) if (entry.key === key) rank = entry.position;
			}
			if (rank === undefined || !present) rank = position();
			const entry = { change, key, arrival: arrivals, position: rank, fixed: false };
			edits.add(entry);
			finalizers?.register(handle, entry, entry);
			return entry;
		},
		/** Keep the accepted rows' positions through insertion, eviction and swap-delete. */
		row(event, key, formerLast, evicted) {
			if (event === 'deleted' && positions.has(key)) {
				if (formerLast !== key) positions.set(formerLast, positions.get(key));
				positions.delete(key);
			} else if (base.index.has(key) && !positions.has(key)) {
				positions.set(key, position());
			}
			if (evicted !== undefined && !base.index.has(evicted)) positions.delete(evicted);
		},
		/** A paged or user-supplied array may add and remove several rows at once. */
		reindex() {
			for (const key of positions.keys()) if (!base.index.has(key)) positions.delete(key);
			const rows = base.value;
			if (!Array.isArray(rows)) return;
			for (let i = 0; i < rows.length; i++) {
				const key = rows[prepend ? rows.length - 1 - i : i]?.[keyField];
				if (key !== undefined && !positions.has(key)) positions.set(key, position());
			}
		},
		confirm(key) {
			let found = false;
			for (const entry of edits) if (entry.key === key) { remove(entry); found = true; }
			return found;
		},
		append(count) {
			arrivals += count;
			if (max > 0) for (const entry of edits) {
				if (arrivals - entry.arrival < max) break;
				remove(entry);
			}
		},
		remove(entry) {
			const removed = remove(entry);
			if (removed && hasFixed) compact();
			return removed;
		},
		clear() {
			for (const entry of edits) remove(entry);
			positions.clear();
			base.value = undefined;
			base.index.clear();
		},
		display() {
			const model = { value: Array.isArray(base.value) ? base.value.slice() : base.value, index: new Map(base.index) };
			if (!edits.size) return model;
			if (merge === 'latest') {
				const server = model.value ?? [];
				const start = arrivals - server.length;
				let pos = 0;
				const visible = [];
				for (const entry of edits) {
					const at = Math.min(server.length, entry.arrival - start);
					while (pos < at) visible.push(server[pos++]);
					visible.push(entry.change.data);
				}
				while (pos < server.length) visible.push(server[pos++]);
				model.value = max > 0 ? visible.slice(-max) : visible;
			} else if (merge === 'crud') {
				const rows = new Map((model.value ?? []).map(row => [row[keyField], row]));
				const order = new Map(positions);
				for (const entry of edits) {
					if (entry.change.event === 'deleted') rows.delete(entry.key);
					else { rows.set(entry.key, entry.change.data); order.set(entry.key, entry.position); }
				}
				let visible = Array.from(rows.values()).sort((a, b) => order.get(a[keyField]) - order.get(b[keyField]));
				if (max && visible.length > max) visible = prepend ? visible.slice(0, max) : visible.slice(-max);
				model.value = visible;
				model.index.clear();
				for (let i = 0; i < visible.length; i++) model.index.set(visible[i][keyField], i);
			} else {
				for (const entry of edits) model.value = entry.change.data;
			}
			return model;
		}
	};
}
