// @ts-check
// Edits made with `optimistic()`, each of which returns a function that takes it
// back: the tracker of those edits, and how it goes together with the calls
// in flight. stream-edits.js creates this part with the first one.
import { mergeKeyField, isStaleRow } from '../shared/merge.js';
import { sanitizeRowData } from '../shared/safe-assign.js';
import { _devtoolsStreamEvent } from './devtools-instrument.js';
import { createManualRollbacks, settleHandle } from './manual-rollback.js';
import { createEdits } from './stream-edits.js';
import { pageParts } from './stream-page-parts.js';

/** @param {any} rows @param {string} keyField @returns {Map<any, number>} */
function _denseMap(rows, keyField) {
	const m = new Map();
	if (Array.isArray(rows)) {
		for (let i = 0; i < rows.length; i++) {
			const item = rows[i];
			if (item != null && item[keyField] !== undefined) m.set(item[keyField], i);
		}
	}
	return m;
}

/**
 * Apply one event to the rows of the tracker, whose index maps each key to
 * its position. `_writeCrudRow` in stream-merge-crud.js does the same for the
 * rows of the page, whose index keeps ranks.
 * @param {any} shape
 * @param {any[]} value
 * @param {Map<any, number>} index
 * @param {string} event
 * @param {any} data
 * @param {any} core
 * @returns {boolean} whether the event may have changed a row
 */
function writeRow(shape, value, index, event, data, core) {
	const { key, prepend, max, rowVersion } = shape;
	if (data == null || typeof data !== 'object' || data[key] === undefined) {
		core.warnMissingKey();
		return false;
	}
	const k = data[key];
	const idx = index.get(k);
	if (rowVersion && idx !== undefined && isStaleRow(rowVersion, data, value[idx], event === 'deleted')) return false;
	if (event === 'created') {
		if (idx !== undefined) value[idx] = data;
		else if (prepend) {
			value.unshift(data);
			for (const [ek, i] of index) index.set(ek, i + 1);
			index.set(k, 0);
			if (max && value.length > max) {
				const hadDuplicates = index.size < value.length;
				const removed = value.splice(max);
				for (const item of removed) index.delete(item[key]);
				if (hadDuplicates) core.rebuildIndexFn(value, index);
			}
		} else {
			value.push(data);
			index.set(k, value.length - 1);
			if (max && value.length > max) {
				const removed = value.splice(0, value.length - max);
				for (const item of removed) index.delete(item[key]);
				core.rebuildIndexFn(value, index);
			}
		}
	} else if (idx !== undefined) {
		if (event === 'updated') value[idx] = data;
		else if (event === 'deleted') {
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
	return true;
}

/**
 * @param {any} core What a stream shows its parts, see `core` in stream.js.
 * @param {any} edits The calls in flight, see `byHand` in stream-edits.js.
 */
export function createByHand(core, edits) {
	const { view, shape, path, store, prepareRows, applyNow, drainReceivedFrames } = core;
	/** @type {ReturnType<typeof createManualRollbacks> | null} */
	let rollbacks = null;
	let manualSnapshot = 0;
	/** Tells when the app has dropped the function that takes an edit back. @type {FinalizationRegistry<any> | undefined} */
	let handles;

	function replaceSnapshot() {
		rollbacks?.clear();
		manualSnapshot++;
		rollbacks = null;
	}

	/** @param {any} value @param {any} index @returns {Map<any, number>} */
	function denseIndex(value, index) {
		return index.rebuild ? _denseMap(value, shape.key) : index;
	}

	/** Make a display model of the tracker the server state. @param {{ value: any, index: Map<any, number> }} model */
	function adopt(model) {
		const index = core.newIndex();
		if (index.rebuild) index.rebuild(model.value, shape.key);
		edits.replace(model.value, index.rebuild ? index : model.index);
	}

	/**
	 * @param {any[]} value
	 * @param {any} index
	 * @param {{ event: string, data: any }} envelope
	 * @param {{ data?: any } | null} [presenceDelta]
	 */
	function mergeBase(value, index, envelope, presenceDelta = null) {
		if (shape.merge !== 'crud' || envelope.event === 'refreshed') return core.applyMergeFn(value, index, envelope, false, presenceDelta);
		const rows = Array.isArray(value) ? value : [];
		if (rows !== value) index.clear();
		const modified = writeRow(shape, rows, index, envelope.event, sanitizeRowData(envelope.data), core);
		return { value: modified ? rows : value, replaced: false, modified };
	}

	/**
	 * Put an edit, or an event of the server, into the tracker.
	 * @param {{ event: string, data: any, seq?: number }} envelope
	 * @param {any} manual - the edit, or null for an event of the server
	 * @param {boolean} frame
	 * @param {boolean} [materialize]
	 * @returns {any} null when the event changes nothing, true when it is on the
	 *   page already, otherwise the rows to show if merging cannot give them
	 */
	function track(envelope, manual, frame, materialize = false) {
		const { merge, key, prepend, max, rowVersion } = shape;
		let rollback = rollbacks;
		let corrected;
		let stale = false;
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		const keyField = keyed ? mergeKeyField(merge, key) : key;
		if (manual) {
			if (manual.cancelled || manual.snapshot !== manualSnapshot) return null;
			if (!rollback) {
				const { queued } = edits;
				const baseVal = queued ? edits.value : view.value;
				const created = createManualRollbacks(
					baseVal,
					denseIndex(baseVal, queued ? edits.index : view.index),
					keyField, merge === 'crud' && prepend, merge, max,
					{
						rowVersion,
						onEmpty: () => { if (rollbacks === created) rollbacks = null; }
					}
				);
				rollback = created;
				rollbacks = rollback;
			}
			const isWhole = envelope.event === 'refreshed' || ((merge === 'presence' || merge === 'cursor') && envelope.event === 'set');
			const sanitized = keyed ? sanitizeRowData(envelope.data) : envelope.data;
			const data = isWhole ? prepareRows(sanitized, true) : sanitized;
			const change = { event: envelope.event, data };
			const rowKey = keyed && !isWhole && data != null && typeof data === 'object' ? data[keyField] : undefined;
			manual.owner = rollback;
			manual.entry = rollback.add(change, rowKey, manual, rowKey !== undefined && (edits.index ?? view.index).has(rowKey));
			if (!rollback.active) { rollback.clear(); rollbacks = null; }
		} else if (rollback) {
			if (envelope.event === 'refreshed' || merge === 'set' || ((merge === 'presence' || merge === 'cursor') && envelope.event === 'set')) {
				if (materialize) {
					const { value, index } = rollback.base;
					corrected = { value: mergeBase(value, index, envelope).value, index: new Map(index) };
				}
				rollback.clear();
				rollbacks = null;
			} else {
				const rowKey = keyed && envelope.data != null && typeof envelope.data === 'object' ? envelope.data[keyField] : undefined;
				const base = rollback.base;
				const rosterWrite = (merge === 'presence' || merge === 'cursor') && !edits.index && !materialize &&
					rowKey !== undefined && (envelope.event === 'update' || (merge === 'presence' && envelope.event === 'join'));
				const slot = rosterWrite ? view.index.get(rowKey) : undefined;
				if (rosterWrite && rollback.canPatchRoster(rowKey, slot)) {
					// Admit publisher marks once. The server and visible slots may
					// differ because optimistic insertions have their own ranks.
					const result = mergeBase(base.value, base.index, envelope);
					if (!result.modified) return null;
					base.value = result.value;
					const row = base.value[base.index.get(rowKey)];
					const visible = frame ? core.frameValue : view.value;
					if (slot === undefined) {
						rollback.row(envelope.event, rowKey);
						view.index.set(rowKey, visible.length);
						visible.push(row);
					} else visible[slot] = row;
					return true;
				}
				// A server update can confirm a row introduced by a local create,
				// but must not re-insert a server row the bounded window evicted.
				const confirmed = merge === 'crud' && rowKey !== undefined && envelope.event === 'updated' &&
					!base.index.has(rowKey) && rollback.hasLocalCreate(rowKey);
				const change = confirmed ? { event: 'created', data: envelope.data } : envelope;
				// A confirmation that only updates a retained row cannot reorder
				// the window. Check before confirm() consumes the pending edits.
				const changesWindow = merge === 'crud' && max > 0 &&
					(change.event !== 'updated' || rollback.hasLocalCreate(rowKey));
				const first = rowKey !== undefined ? base.value?.[0]?.[keyField] : undefined;
				const last = rowKey !== undefined ? base.value?.at?.(-1)?.[keyField] : undefined;
				const presenceDelta = rollback.hasWhole && merge === 'presence' && change.event === 'update' ? {} : null;
				const result = mergeBase(base.value, base.index, change, presenceDelta);
				base.value = result.value;
				const keyedWrite = rowKey !== undefined && (
					(merge === 'crud' && (change.event === 'created' || change.event === 'updated' || change.event === 'deleted')) ||
					(merge === 'presence' && (change.event === 'join' || change.event === 'update' || change.event === 'leave')) ||
					(merge === 'cursor' && (change.event === 'update' || change.event === 'remove'))
				);
				const isInsertLike = change.event === 'created' || change.event === 'join' ||
					(merge === 'presence' && change.event === 'update') ||
					(merge === 'cursor' && change.event === 'update');
				const evictedCandidate = merge === 'crud' && prepend ? last : first;
				const wasEvicted = result.modified && keyedWrite && isInsertLike &&
					evictedCandidate !== undefined && evictedCandidate !== rowKey && !base.index.has(evictedCandidate);
				if (result.modified && keyedWrite) {
					const row = rollback.hasWhole && !base.index.has(rowKey) ? sanitizeRowData(change.data) : undefined;
					rollback.row(change.event, rowKey, last, wasEvicted ? evictedCandidate : undefined, row, presenceDelta?.data);
				}
				if (merge === 'latest') {
					rollback.append(1);
				} else if (merge === 'presence' || merge === 'cursor') {
					if (!result.modified) stale = true;
					else {
						if (keyedWrite) rollback.confirm(rowKey);
						corrected = rollback.display();
					}
				} else if (keyedWrite && result.modified && rollback.confirm(rowKey)) {
					const visibleIndex = (edits.index ?? view.index).get(rowKey);
					const visible = edits.index ? edits.value : frame ? core.frameValue : view.value;
					const visibleRow = visibleIndex === undefined ? undefined : visible[visibleIndex];
					// On capped crud windows, confirming a local create can differ in
					// order or eviction from merging onto the capped visible copy; also
					// rebuild if the optimistic edit removed the row or supplied a
					// version that would conceal a real server write.
					if (changesWindow || (visibleIndex === undefined && envelope.event === 'updated') ||
						(rowVersion && visibleRow && isStaleRow(rowVersion, envelope.data, visibleRow, envelope.event === 'deleted'))) {
						corrected = rollback.display();
					}
				} else if (merge === 'crud' && !result.modified) {
					stale = true;
				}
				if (!stale && !corrected && (
					((materialize || rollback.hasWhole) && result.modified) ||
					(wasEvicted && (edits.index ?? view.index).has(evictedCandidate))
				)) {
					corrected = rollback.display();
				}
				if (!rollback.active || !rollback.hasLive) { rollback.clear(); rollbacks = null; }
			}
		}
		return stale ? null : corrected;
	}

	return {
		get rollbacks() { return rollbacks; },
		replaceSnapshot,
		adopt,

		/** See `apply` in stream-edits.js. @param {any} envelope @param {boolean} frame @param {any} manual */
		apply(envelope, frame, manual) {
			if (!manual && !rollbacks) return undefined;
			const corrected = track(envelope, manual, frame);
			if (!corrected || corrected === true) return corrected;
			if (edits.queued) {
				adopt(corrected);
				edits.absorb(envelope);
				return false;
			}
			if (frame) core.replaceFrame(corrected.value);
			else {
				view.value = corrected.value;
				core.rebuildIndex();
			}
			return true;
		},

		/** See `commit` in stream-edits.js. @param {any} change @returns {boolean} whether the tracker took the change */
		commit(change) {
			const manual = rollbacks;
			if (!manual) return false;
			let model;
			if (typeof change !== 'function') {
				// The tracker owns the baseline. Admitting the event
				// again against its display consumes publisher marks twice.
				model = track(change, null, false, true);
				if (!model) return true;
			} else {
				const base = manual.base;
				const prior = base.value;
				base.value = edits.applyChange(prior, base.index, change);
				const replaced = shape.merge === 'set' || !Array.isArray(base.value);
				if (!replaced && shape.merge === 'latest') {
					manual.append(Math.max(0, (base.value?.length ?? 0) - (prior?.length ?? 0)));
				} else if (!replaced) {
					manual.reindex(prior);
					for (const changed of (edits.diffKeys(prior, base.value)?.keys() ?? [])) manual.confirm(changed);
				}
				model = replaced ? { value: base.value, index: new Map(base.index) } : manual.display();
				if (replaced || !manual.active || !manual.hasLive) replaceSnapshot();
			}
			if (edits.index !== null) adopt(model);
			else {
				view.value = model.value;
				core.rebuildIndex();
			}
			return true;
		},

		/** @param {any} manual */
		rebase(manual) {
			manual.snapshot = manualSnapshot;
			manual.owner = manual.entry = null;
		},

		/** See `page` in stream-edits.js. @param {any} data @param {Function} appendPage */
		page(data, appendPage) {
			const manual = rollbacks;
			let model = null;
			if (manual && data !== undefined) {
				const base = manual.base;
				if (Array.isArray(data) && Array.isArray(base.value)) {
					const { merge, key, prepend } = shape;
					const prior = base.value;
					const accepted = merge !== 'latest' && merge !== 'set' ? [] : null;
					base.value = appendPage(prior, base.index, data, accepted);
					manual.setMax?.(shape.max);
					if (merge === 'latest' && !prepend) manual.append(data.length);
					if (accepted) {
						const k = mergeKeyField(merge, key);
						manual.reindex(prior, accepted);
						for (const row of accepted) manual.confirm(row[k]);
					}
					if (merge !== 'set') model = manual.display();
					if (!manual.active || !manual.hasLive) replaceSnapshot();
				} else replaceSnapshot();
			}
			return model;
		},

		/**
		 * Apply an optimistic update to the store immediately.
		 * Returns a rollback function that undoes the change.
		 *
		 * @param {string} event - 'created', 'updated', 'deleted' (crud); 'set' (set); 'push' (latest)
		 * @param {any} data - The data to apply
		 * @returns {() => void} Rollback function
		 */
		optimistic(event, data) {
			core.enterSession();
			drainReceivedFrames();
			if (import.meta.env?.DEV === true && !import.meta.env?.PROD) _devtoolsStreamEvent(path, event, data);
			const manual = { snapshot: manualSnapshot, cancelled: false, owner: null, entry: null, discarded: false };
			core.hydration?.remember({ event, data }, manual);
			applyNow({ event, data }, manual);
			const rollback = () => {
				if (manual.cancelled) return;
				drainReceivedFrames();
				manual.cancelled = true;
				const owner = manual.owner;
				let model;
				if (owner && owner === rollbacks && owner.remove(manual.entry)) {
					model = owner.display();
				}
				manual.owner = null;
				manual.entry = null;
				if (!model) return;
				if (!owner.active || !owner.hasLive) { owner.clear(); rollbacks = null; }
				if (edits.queued) {
					adopt(model);
					edits.recompute();
				} else {
					view.value = model.value;
					core.rebuildIndex();
					store.set(view.value);
				}
			};
			// The handle stays the same when its edit moves to another tracker.
			if (typeof FinalizationRegistry === 'function') (handles ??= new FinalizationRegistry(settleHandle)).register(rollback, manual);
			return rollback;
		}
	};
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addOptimistic() {
	pageParts.edits = createEdits;
	pageParts.optimistic = createByHand;
}
