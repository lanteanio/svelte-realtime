// @ts-check
// Optimistic edits of a stream: `mutate()`, `optimistic()` and what confirms,
// replays and takes back their changes. The stream creates this part with the
// first edit and hands it every event from then on.
import { assert } from '../shared/assert.js';
import { mergeKeyField, rebuildIndex, isStaleRow } from '../shared/merge.js';
import { sanitizeRowData } from '../shared/safe-assign.js';
import { _devtoolsStreamEvent } from './devtools-instrument.js';
import { clientState } from './internal-state.js';
import { createManualRollbacks, settleHandle } from './manual-rollback.js';
import { pageParts } from './stream-page-parts.js';

const _NO_OPTIMISTIC_KEY = /* @__PURE__ */ Symbol('no optimistic key');

/**
 * Cycle-safe structural equality for unkeyed optimistic event payloads.
 * @param {any} a
 * @param {any} b
 * @param {number} [depth]
 * @returns {boolean}
 */
function _deepEqual(a, b, depth = 0) {
	if (a === b) return true;
	if (a !== a && b !== b) return true;
	if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
	if (depth > 32) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!_deepEqual(a[i], b[i], depth + 1)) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;
	if (a instanceof Date || b instanceof Date) {
		return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
	}
	const protoA = Object.getPrototypeOf(a);
	const protoB = Object.getPrototypeOf(b);
	if (protoA !== protoB || (protoA !== Object.prototype && protoA !== null)) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (let i = 0; i < keysA.length; i++) {
		const k = keysA[i];
		if (!Object.prototype.hasOwnProperty.call(b, k) || !_deepEqual(a[k], b[k], depth + 1)) return false;
	}
	return true;
}

/** @typedef {import('./crud-index.js').CrudIndex} CrudIndex */

// Only the index of a crud stream can rebuild itself, the others are maps.

/** @param {CrudIndex} index @returns {CrudIndex} */
function _cloneCrud(index) {
	const copy = new /** @type {any} */ (index.constructor)(Math.max(16, index.len), new Map(index.map));
	if (index.len > 0) copy.ranks.set(index.ranks.subarray(0, index.len));
	copy.len = index.len;
	copy.minRank = index.minRank;
	copy.maxRank = index.maxRank;
	copy.hasDuplicates = index.hasDuplicates;
	return copy;
}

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
 * @param {any} core What a stream shows its parts, see `core` in stream.js.
 */
export function createEdits(core) {
	const { view, shape, path, store, applyMergeFn, prepareRows, prepareAndIndex, limitRows, rebuildIndex: rebuildDisplayIndex, rebuildIndexFn, applyNow, drainReceivedFrames, publish, recordHistory, syncHistoryControls, reportMutateError } = core;

	/**
	 * Always-on optimistic mutation queue. Each entry holds a pending
	 * `mutate(asyncOp, change)` call: its change spec, the optimistic
	 * key (when extractable from an event-shaped change), and a flag
	 * tracking whether a matching server event has already absorbed it.
	 *
	 * When the queue is non-empty, the stream operates in "queue mode":
	 * server events apply to `serverValue` (the un-overlaid server state)
	 * rather than `view.value`, and `view.value` is recomputed by
	 * replaying the queue against `serverValue` after each batch. When
	 * the queue drains, `view.value` becomes equal to `serverValue`
	 * and queue mode exits.
	 *
	 * @type {Array<{ change: any, optimisticKey: any, touched: Map<any, 'write' | 'remove'> | null | undefined, pendingKeys: Map<any, 'write' | 'remove'> | null | undefined, serverConfirmed: boolean, superseded: boolean, hidden: boolean }>}
	 */
	let queue = [];
	/** @type {ReturnType<typeof createManualRollbacks> | null} */
	let rollbacks = null;
	let manualSnapshot = 0;
	/** Tells when the app has dropped the function that takes an edit back. @type {FinalizationRegistry<any> | undefined} */
	let handles;
	function _replaceManualSnapshot() {
		rollbacks?.clear();
		manualSnapshot++;
		rollbacks = null;
	}
	/** How many queue entries a replay has hidden; see `_replayQueue`. */
	let hiddenCount = 0;

	/**
	 * Un-overlaid server-side state when queue mode is active; null
	 * otherwise. Initialized from `view.value` on the first mutate
	 * push and cleared when the queue drains.
	 * @type {any}
	 */
	let serverValue = null;

	/**
	 * Index parallel to `view.index`, but for `serverValue`. Tracks the
	 * key-to-position mapping used by keyed merge strategies for the
	 * un-overlaid server state.
	 * @type {any}
	 */
	let serverIndex = null;
	/** @type {boolean} Whether authoritative `serverValue` changed during the current queue session */
	let serverChangedInQueue = false;

	/** @param {any} src */
	function _cloneIndex(src) {
		if (src.rebuild) return _cloneCrud(src);
		return new Map(src);
	}

	/** @param {any} value @param {Map<any, number>} plainMap */
	function _adoptModelIndex(value, plainMap) {
		const own = core.newIndex();
		if (!own.rebuild) return plainMap;
		own.rebuild(value, shape.key);
		return own;
	}

	/** @param {any} value @param {any} index @returns {Map<any, number>} */
	function _asDenseMap(value, index) {
		return index.rebuild ? _denseMap(value, shape.key) : index;
	}

	function _trackManualMerge(envelope, manual, frame, materialize = false) {
		const { merge, key, prepend, max, rowVersion } = shape;
		let rollback = rollbacks;
		let corrected;
		let stale = false;
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		const keyField = keyed ? mergeKeyField(merge, key) : key;
		if (manual) {
			if (manual.cancelled || manual.snapshot !== manualSnapshot) return null;
			if (!rollback) {
				const queued = queue.length > 0;
				const baseVal = queued ? serverValue : view.value;
				const created = createManualRollbacks(
					baseVal,
					_asDenseMap(baseVal, queued ? serverIndex : view.index),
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
			manual.entry = rollback.add(change, rowKey, manual, rowKey !== undefined && (serverIndex ?? view.index).has(rowKey));
			if (!rollback.active) { rollback.clear(); rollbacks = null; }
		} else if (rollback) {
			if (envelope.event === 'refreshed' || merge === 'set' || ((merge === 'presence' || merge === 'cursor') && envelope.event === 'set')) {
				if (materialize) {
					const { value, index } = rollback.base;
					corrected = { value: applyMergeFn(value, index, envelope).value, index: new Map(index) };
				}
				rollback.clear();
				rollbacks = null;
			} else {
				const rowKey = keyed && envelope.data != null && typeof envelope.data === 'object' ? envelope.data[keyField] : undefined;
				const base = rollback.base;
				const rosterWrite = (merge === 'presence' || merge === 'cursor') && !serverIndex && !materialize &&
					rowKey !== undefined && (envelope.event === 'update' || (merge === 'presence' && envelope.event === 'join'));
				const slot = rosterWrite ? view.index.get(rowKey) : undefined;
				if (rosterWrite && rollback.canPatchRoster(rowKey, slot)) {
					// Admit publisher marks once. The server and visible slots may
					// differ because optimistic insertions have their own ranks.
					const result = applyMergeFn(base.value, base.index, envelope);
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
				const result = applyMergeFn(base.value, base.index, change, false, presenceDelta);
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
					const visibleIndex = (serverIndex ?? view.index).get(rowKey);
					const visible = serverIndex ? serverValue : frame ? core.frameValue : view.value;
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
					(wasEvicted && (serverIndex ?? view.index).has(evictedCandidate))
				)) {
					corrected = rollback.display();
				}
				if (!rollback.active || !rollback.hasLive) { rollback.clear(); rollbacks = null; }
			}
		}
		return stale ? null : corrected;
	}

	/**
	 * Take an event before the stream merges it: track it for the undo functions
	 * `optimistic()` returned, and while calls are in flight merge it into the
	 * server state below their changes.
	 * @param {{ event: string, data: any, seq?: number }} envelope
	 * @param {boolean} frame - merge into the pending browser display
	 * @param {any} manual - the rollback state for an immediate local edit
	 * @returns {boolean | null | undefined} undefined when the stream merges the event
	 *   as usual, otherwise what its `_applyMerge` returns
	 */
	function apply(envelope, frame, manual) {
		if (manual || rollbacks) {
			const corrected = _trackManualMerge(envelope, manual, frame);
			if (corrected === null || corrected === true) return corrected;
			if (corrected) {
				if (queue.length > 0) {
					_adoptModel(corrected);
					_absorbCheck(envelope);
					return false;
				}
				if (frame) core.replaceFrame(corrected.value);
				else {
					view.value = corrected.value;
					rebuildDisplayIndex();
				}
				return true;
			}
		}
		if (queue.length === 0) return undefined;
		// optimistic.queue invariant: when queue is non-empty the un-overlaid
		// server state pair (serverValue, serverIndex) must be set. Both
		// are paired across mutate-push and _drainQueue. The index marks it:
		// the value itself is null for a `set` stream that holds null.
		assert(serverIndex !== null, 'realtime/optimistic.queue.serverValue-iff-nonempty', { queueLen: queue.length, hasServerIndex: serverIndex !== null });
		const result = applyMergeFn(serverValue, serverIndex, envelope, !!manual, manual?.entry?.change);
		serverValue = result.value;
		if (!result.modified && (shape.merge === 'crud' || shape.merge === 'set')) {
			// An unchanged server set wins at settlement without confirming
			// an in-flight write. Stale CRUD rows carry no such decision.
			if (!manual && shape.merge === 'set') {
				for (const entry of queue) entry.superseded = true;
			}
			return null;
		}
		if (result.modified) serverChangedInQueue = true;
		if (!manual) _absorbCheck(envelope);
		return false;
	}

	/** Make a display model of the undo tracker the server state. @param {{ value: any, index: Map<any, number> }} model */
	function _adoptModel(model) {
		serverValue = model.value;
		serverIndex = _adoptModelIndex(model.value, model.index);
		serverChangedInQueue = true;
	}

	/**
	 * Classify an event name into its confirmation polarity for the current merge.
	 * @param {string} m
	 * @param {string} event
	 * @returns {'write' | 'remove' | 'join' | 'update' | null}
	 */
	function _eventPolarity(m, event) {
		if (m === 'crud') {
			if (event === 'created' || event === 'updated') return 'write';
			if (event === 'deleted') return 'remove';
			return null;
		}
		if (m === 'presence') {
			if (event === 'join') return 'join';
			if (event === 'update') return 'update';
			if (event === 'leave') return 'remove';
			return null;
		}
		if (m === 'cursor') {
			if (event === 'update') return 'write';
			if (event === 'remove') return 'remove';
			return null;
		}
		return null;
	}

	/**
	 * Whether a server event polarity can confirm a pending optimistic polarity.
	 * Opposite polarities (e.g. a server `updated` during an optimistic `deleted`,
	 * or a server `deleted` during an optimistic `created`) never confirm.
	 * @param {string} m
	 * @param {'write' | 'remove' | 'join' | 'update' | null} entryKind
	 * @param {'write' | 'remove' | 'join' | 'update' | null} serverKind
	 * @returns {boolean}
	 */
	function _polarityConfirms(m, entryKind, serverKind) {
		if (entryKind === null || serverKind === null) return false;
		if (m === 'presence') {
			if (entryKind === 'remove') return serverKind === 'remove';
			if (entryKind === 'join') return serverKind === 'join';
			// Both presence `update` events and function-mutator writes confirm on join/update.
			return serverKind === 'update' || serverKind === 'join';
		}
		return entryKind === serverKind;
	}

	/**
	 * Mark queue entries reached by an incoming server event as `superseded`
	 * (preventing settle-time graduation over newer server state) and confirm
	 * at most ONE earliest unconfirmed matching entry in FIFO order as
	 * `serverConfirmed` when event polarity matches.
	 *
	 * Opposite polarities (e.g. server `updated`/`created` vs optimistic
	 * `deleted`, or server `deleted` vs optimistic `created`) never confirm,
	 * keeping the optimistic overlay active until its own confirmation or settle.
	 * Overlapping same-key mutations confirm one-by-one in queue order so later
	 * in-flight writes do not snap backwards on an earlier write's confirmation.
	 *
	 * @param {{ event: string, data: any }} envelope
	 */
	function _absorbCheck(envelope) {
		const { merge, key } = shape;
		if (queue.length === 0 || envelope.event === 'refreshed') return;
		const data = envelope.data;
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		if (!keyed) {
			let confirmed = false;
			for (const entry of queue) {
				entry.superseded = true;
				if (!confirmed && !entry.serverConfirmed && !entry.hidden) {
					if (typeof entry.change === 'function' ||
						(entry.change?.event === envelope.event && _deepEqual(entry.change.data, data))) {
						entry.serverConfirmed = true;
						confirmed = true;
					}
				}
			}
			return;
		}
		const k = mergeKeyField(merge, key);
		const dataKey = k && data && typeof data === 'object' ? data[k] : undefined;
		if (dataKey === undefined) return;
		const serverKind = _eventPolarity(merge, envelope.event);
		let keyClaimed = false;
		for (const entry of queue) {
			if (entry.optimisticKey === dataKey) {
				entry.superseded = true;
				if (!keyClaimed && !entry.serverConfirmed && !entry.hidden) {
					keyClaimed = true;
					const entryKind = _eventPolarity(merge, entry.change.event);
					if (_polarityConfirms(merge, entryKind, serverKind)) {
						entry.serverConfirmed = true;
					}
				}
			} else if (entry.optimisticKey === _NO_OPTIMISTIC_KEY) {
				if (typeof entry.change === 'function') {
					if (!entry.touched || entry.touched.has(dataKey)) {
						entry.superseded = true;
						if (!keyClaimed && !entry.serverConfirmed && !entry.hidden) {
							if (!entry.touched) {
								keyClaimed = true;
							} else if (entry.pendingKeys && entry.pendingKeys.has(dataKey)) {
								keyClaimed = true;
								const entryKind = entry.pendingKeys.get(dataKey);
								if (_polarityConfirms(merge, entryKind, serverKind)) {
									entry.pendingKeys.delete(dataKey);
									if (entry.pendingKeys.size === 0) entry.serverConfirmed = true;
								}
							}
						}
					}
				} else {
					const ev = entry.change?.event;
					const isWhole = ev === 'refreshed' || ((merge === 'presence' || merge === 'cursor') && ev === 'set');
					if (isWhole) {
						entry.superseded = true;
						if (!keyClaimed && !entry.serverConfirmed && !entry.hidden) keyClaimed = true;
					}
				}
			}
		}
	}

	/**
	 * The keys a function change added/modified (`'write'`) or removed (`'remove'`)
	 * going from `before` to `after` in a keyed merge, or null when that cannot be told.
	 *
	 * @param {any} before
	 * @param {any} after
	 * @returns {Map<any, 'write' | 'remove'> | null}
	 */
	function _diffKeys(before, after) {
		if (!Array.isArray(after)) return null;
		const k = mergeKeyField(shape.merge, shape.key);
		const rows = new Map();
		if (Array.isArray(before)) for (const row of before) if (row && typeof row === 'object' && row[k] !== undefined) rows.set(row[k], row);
		/** @type {Map<any, 'write' | 'remove'>} */
		const touched = new Map();
		for (const row of after) {
			if (!row || typeof row !== 'object' || row[k] === undefined) continue;
			if (rows.get(row[k]) !== row) touched.set(row[k], 'write');
			rows.delete(row[k]);
		}
		for (const removed of rows.keys()) touched.set(removed, 'remove');
		return touched;
	}

	/**
	 * For keys in `touched` that are no longer in `pendingKeys` (already
	 * confirmed by the server), keep their state from `before` instead of
	 * letting a partial replay of a multi-row function mutator double-apply
	 * or overwrite newer server state on those rows.
	 * @param {any} before
	 * @param {any} after
	 * @param {Map<any, 'write' | 'remove'>} touched
	 * @param {Map<any, 'write' | 'remove'>} pendingKeys
	 * @param {string} field
	 */
	function _keepConfirmedKeys(before, after, touched, pendingKeys, field) {
		if (!Array.isArray(before) || !Array.isArray(after)) return after;
		/** @type {Map<any, any>} */
		const beforeByKey = new Map();
		for (let i = 0; i < before.length; i++) {
			const row = before[i];
			if (row != null && typeof row === 'object' && row[field] !== undefined) {
				beforeByKey.set(row[field], row);
			}
		}
		/** @type {any[]} */
		const merged = [];
		/** @type {Set<any>} */
		const placed = new Set();
		for (let i = 0; i < after.length; i++) {
			const row = after[i];
			const kv = row != null && typeof row === 'object' ? row[field] : undefined;
			if (kv !== undefined && touched.has(kv) && !pendingKeys.has(kv)) {
				placed.add(kv);
				if (beforeByKey.has(kv)) merged.push(beforeByKey.get(kv));
			} else {
				if (kv !== undefined) placed.add(kv);
				merged.push(row);
			}
		}
		for (let i = 0; i < before.length; i++) {
			const row = before[i];
			const kv = row != null && typeof row === 'object' ? row[field] : undefined;
			if (kv !== undefined && touched.has(kv) && !pendingKeys.has(kv) && !placed.has(kv)) {
				merged.splice(Math.min(i, merged.length), 0, row);
			}
		}
		return limitRows(merged);
	}

	/**
	 * Apply one queue entry's change to a (value, index) working pair.
	 * Returns the new value reference (may be the same as the input
	 * when mutated in place). Used by both `_replayQueue` (replay
	 * onto a copy of `serverValue`) and the success-graduate path
	 * (apply directly onto `serverValue` / `serverIndex`).
	 *
	 * For function-shaped changes, the function receives a draft (a
	 * shallow copy for arrays / objects) and may either mutate it in
	 * place (returning undefined) or return a new value. The index is
	 * rebuilt from the resulting value.
	 *
	 * For event-shaped changes, the change is applied via
	 * `_applyMergeFn` - same merge semantics that server events use.
	 *
	 * @param {any} value
	 * @param {Map<any, number>} index
	 * @param {any} change
	 * @param {boolean} [local] - replaying over a copy for display: see
	 *   `_applyMergeFn`. A graduation writes the server state and keeps the
	 *   publisher marks in step with it, like a server event.
	 * @returns {any}
	 */
	function _applyChange(value, index, change, local = false) {
		if (typeof change === 'function') {
			const draft = Array.isArray(value)
				? value.slice()
				: (value && typeof value === 'object' ? { ...value } : value);
			const result = change(draft);
			return prepareAndIndex(result === undefined ? draft : result, index);
		}
		const r = applyMergeFn(value, index, change, local);
		return r.value;
	}

	/**
	 * Add the change of a mutate() that has succeeded to the server state, which
	 * the page shows when no other one runs.
	 * @param {any} change
	 */
	function _commitChange(change) {
		const manual = rollbacks, queued = serverIndex !== null;
		let model;
		if (!manual) {
			if (queued) {
				serverValue = _applyChange(serverValue, serverIndex, change);
				serverChangedInQueue = true;
			} else view.value = _applyChange(view.value, view.index, change);
			return;
		}
		if (typeof change !== 'function') {
			// The tracker owns the baseline. Admitting the event
			// again against its display consumes publisher marks twice.
			model = _trackManualMerge(change, null, false, true);
			if (!model) return;
		} else {
			const base = manual.base;
			const prior = base.value;
			base.value = _applyChange(prior, base.index, change);
			const replaced = shape.merge === 'set' || !Array.isArray(base.value);
			if (!replaced && shape.merge === 'latest') {
				manual.append(Math.max(0, (base.value?.length ?? 0) - (prior?.length ?? 0)));
			} else if (!replaced) {
				manual.reindex(prior);
				for (const changed of (_diffKeys(prior, base.value)?.keys() ?? [])) manual.confirm(changed);
			}
			model = replaced ? { value: base.value, index: new Map(base.index) } : manual.display();
			if (replaced || !manual.active || !manual.hasLive) _replaceManualSnapshot();
		}
		if (queued) _adoptModel(model);
		else {
			view.value = model.value;
			rebuildDisplayIndex();
		}
	}

	/**
	 * Replay the in-flight queue against a fresh copy of `serverValue`,
	 * skipping `serverConfirmed` and `hidden` entries. Returns the resulting
	 * (value, index) pair. Caller writes them into `view.value` / `view.index`.
	 *
	 * A change that throws is reported once and hidden from later replays; it
	 * stays queued until its own call settles, and the replay goes on without
	 * it, so a queued change that no longer fits the data fails neither the
	 * event that changed the data nor another mutate. Only `own`, the entry a
	 * mutate is adding, throws out of here: that mutate rejects with no call
	 * made. A function change throws on its draft, before the index is
	 * rebuilt, so the value and index replayed so far stay intact; rows it
	 * edited in place before throwing are shared with the server state and
	 * stay changed.
	 *
	 * @param {any} [own]
	 * @returns {{ value: any, index: Map<any, number> }}
	 */
	function _replayQueue(own = null) {
		let value = Array.isArray(serverValue) ? serverValue.slice() : serverValue;
		const index = _cloneIndex(serverIndex);
		const keyed = shape.merge === 'crud' || shape.merge === 'presence' || shape.merge === 'cursor';
		const field = keyed ? mergeKeyField(shape.merge, shape.key) : '';
		for (const entry of queue) {
			if (entry.serverConfirmed || entry.hidden) continue;
			const before = value;
			try {
				value = _applyChange(value, index, entry.change, true);
			} catch (err) {
				if (entry === own) throw err;
				entry.hidden = true;
				hiddenCount++;
				reportMutateError('an optimistic change threw when replayed, so it is not shown', err);
				continue;
			}
			// A function change's keys, read off its first application: it runs
			// on a copy, so `before` still holds the rows it started from.
			if (entry.touched === undefined && keyed && typeof entry.change === 'function') {
				entry.touched = _diffKeys(before, value);
				entry.pendingKeys = entry.touched && entry.touched.size > 0 ? new Map(entry.touched) : null;
			} else if (keyed && typeof entry.change === 'function' && entry.touched && entry.pendingKeys && entry.pendingKeys.size < entry.touched.size) {
				value = _keepConfirmedKeys(before, value, entry.touched, entry.pendingKeys, field);
				rebuildIndexFn(value, index);
			}
		}
		return { value, index };
	}

	/**
	 * Replay the queue and write the result into `view.value` / `view.index`,
	 * then publish to the store and record history. Called whenever queue
	 * state changes during queue mode (mutate add, mutate settle, server
	 * event arrives).
	 *
	 * @param {boolean} [reporting] - a mutate's own publish: see `_publish`.
	 */
	function _recomputeDisplay(reporting = false) {
		const replayed = _replayQueue();
		view.value = replayed.value;
		view.index = replayed.index;
		publish(reporting);
	}

	/**
	 * Exit queue mode. Promotes `serverValue` to `view.value`, clears
	 * the parallel server-state slots, publishes to the store, and
	 * records history. Called when the queue empties after a mutate
	 * settles.
	 *
	 * @param {boolean} [reporting] - a mutate's own publish: see `_publish`.
	 */
	function _drainQueue(reporting = false) {
		// drain-precondition invariant: _drainQueue is the queue-mode exit
		// path; callers must only invoke it with an empty queue.
		assert(queue.length === 0, 'realtime/optimistic.queue.drain-precondition', { queueLen: queue.length });
		view.value = serverValue;
		if (serverIndex) view.index = serverIndex;
		else view.index.clear();
		serverValue = null;
		serverIndex = null;
		const changed = serverChangedInQueue;
		serverChangedInQueue = false;
		if (changed) recordHistory();
		syncHistoryControls();
		if (!reporting) store.set(view.value);
		else {
			try {
				store.set(view.value);
			} catch (err) {
				reportMutateError('a stream subscriber threw', err);
			}
		}
	}

	return {
		apply,
		recompute: _recomputeDisplay,
		replaceSnapshot: _replaceManualSnapshot,
		/** Whether a call is in flight, so that the display is the server state plus its changes. */
		get queued() { return queue.length > 0; },
		/** The undo tracker while an undo function of `optimistic()` can still matter. */
		get rollbacks() { return rollbacks; },
		get serverValue() { return serverValue; },
		get serverIndex() { return serverIndex; },
		commit: _commitChange,

		/** The session ended: its calls still settle, but not into the rows of the next one. */
		discard() {
			if (queue.length) {
				queue.length = 0;
				queue = [];
			}
			serverValue = null;
			serverIndex = null;
			serverChangedInQueue = false;
		},

		/** Which calls are in flight, and whether the change of each is hidden. @returns {Map<any, boolean>} */
		running: () => new Map(queue.map(entry => [entry, entry.hidden])),

		/**
		 * Put rows from before hydrate() below the changes in flight.
		 * @param {any} value @param {Map<any, boolean>} running from `running()` at that time
		 */
		restoreRows(value, running) {
			serverValue = prepareAndIndex(value, serverIndex);
			serverChangedInQueue = true;
			// What a change does was read off the rows that stood in for these.
			for (const entry of queue) {
				if (!running.get(entry)) entry.hidden = false;
				if (!running.has(entry)) entry.touched = entry.pendingKeys = undefined;
			}
			_replayQueue();
		},

		/** Let the undo function of an edit reach the tracker of the restored rows. @param {any} manual */
		rebase(manual) {
			manual.snapshot = manualSnapshot;
			manual.owner = manual.entry = null;
		},

		/** @param {boolean} forceRebuild */
		syncIndexKind(forceRebuild) {
			if (serverIndex === null) return;
			const fresh = core.newIndex();
			const swappedServer = !fresh.rebuild !== !serverIndex.rebuild;
			if (swappedServer) serverIndex = fresh;
			if (swappedServer || forceRebuild) rebuildIndexFn(serverValue, serverIndex);
		},

		/** Put a whole value below the changes in flight. @param {any} data */
		replaceServer(data) {
			serverValue = prepareAndIndex(data, serverIndex);
			serverChangedInQueue = true;
		},

		/** Take a server value back whose answer missed frames. @param {any} value */
		restoreServer(value) {
			serverValue = value;
			rebuildIndexFn(serverValue, serverIndex);
		},

		/** The display after an answer or a hydration. */
		replay: () => _replayQueue().value,

		/** @param {any} rows */
		hydrate(rows) {
			serverValue = rows;
			rebuildIndexFn(serverValue, serverIndex);
			serverChangedInQueue = true;
			return _replayQueue().value;
		},

		/**
		 * A `loadMore` page. Applied to the undo tracker, and while calls are in
		 * flight to the server state below their changes.
		 * @param {any} data
		 * @param {(value: any[], index: any, page: any[], accepted?: any[] | null) => any[]} appendPage
		 * @returns {any} the new display model, or null when the stream appends the page itself
		 */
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
					if (!manual.active || !manual.hasLive) _replaceManualSnapshot();
				} else _replaceManualSnapshot();
			}
			return model;
		},

		/**
		 * Queue mode: the display is an overlay recomputed from the server state
		 * on every queue transition, so a page concatenated into the display would
		 * vanish on the next one. Apply the page to the server state and recompute.
		 *
		 * A page row must NOT absorb an in-flight queue entry with the same key. A
		 * live event means "this change just committed"; a page row only means
		 * "this is the row as of the page query", which routinely PREDATES the
		 * in-flight mutation. Absorbing it would mark the entry serverConfirmed, so
		 * the replay would skip it and settle would never graduate it onto the
		 * server state - silently discarding a mutation the server accepted.
		 * Replaying the queue on top of the page is already duplicate-free: a keyed
		 * change whose key is in the index replaces the row rather than appending a
		 * second one.
		 * @param {any} data
		 * @param {any} model
		 * @param {(value: any[], index: any, page: any[]) => any[]} appendPage
		 */
		queuedPage(data, model, appendPage) {
			if (model) _adoptModel(model);
			else if (Array.isArray(data) && Array.isArray(serverValue)) {
				serverValue = appendPage(serverValue, serverIndex, data);
				serverChangedInQueue = true;
			} else if (data !== undefined) {
				serverValue = prepareAndIndex(data, serverIndex);
				serverChangedInQueue = true;
			}
			_recomputeDisplay();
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
				if (queue.length > 0) {
					_adoptModel(model);
					_recomputeDisplay();
				} else {
					view.value = model.value;
					rebuildDisplayIndex();
					store.set(view.value);
				}
			};
			// The handle stays the same when its edit moves to another tracker.
			if (typeof FinalizationRegistry === 'function') (handles ??= new FinalizationRegistry(settleHandle)).register(rollback, manual);
			return rollback;
		},

		/**
		 * Apply an optimistic update + run an async operation with auto-rollback.
		 * The asyncOp is called first, so the request it sends is on the wire
		 * before any subscriber sees the change; the optimistic change then
		 * applies synchronously, before `mutate` returns. If the asyncOp
		 * throws synchronously, nothing is shown. If the asyncOp resolves, returns its result and leaves the change
		 * baked in (the server's confirming event will reconcile via the
		 * merge strategy). If the asyncOp rejects (or throws), the optimistic
		 * change is rolled back and the rejection propagates to the caller.
		 *
		 * Two patterns for the optimistic change:
		 *
		 * 1. Event-based (uses the stream's merge strategy):
		 *    `{ event: 'created', data: { id, title: 'X' } }`, with the id
		 *    made once before the call and sent in the RPC arguments
		 *
		 * 2. Free-form mutator (bypasses merge strategy; full control):
		 *    `(current) => current.filter(t => t.id !== 'foo')`
		 *    The mutator receives a copy of the current value. It can mutate
		 *    and return undefined, OR return a new value. Both styles work.
		 *
		 * Replay-safety: pending mutations are tracked in an in-flight
		 * queue and the displayed value is recomputed by replaying the
		 * queue against the un-overlaid server state after every server
		 * event and every settle. Concurrent failures roll back cleanly:
		 * if mutate A and mutate B are both in flight and both fail, the
		 * displayed state returns to the latest server state with no
		 * phantom traces of either A or B. Server events with a key
		 * matching a queue entry's optimistic key absorb the entry, so
		 * the typical "client generates UUID, server confirms with same
		 * id" flow does not flicker.
		 *
		 * Free-form mutators receive a shallow copy of the current value
		 * (slice for arrays, object spread otherwise). Top-level shape
		 * changes (push, pop, filter, splice) participate in replay
		 * cleanly; in-place mutations of individual items
		 * (e.g. `draft[0].name = 'x'`) are NOT isolated - the draft and
		 * the prior items share references. Replace rows rather than edit
		 * them in place: an in-place edit also changes the server state the
		 * change replays over, and is not undone when the call fails or the
		 * change throws. To change an item field, replace the whole item:
		 * `draft[i] = { ...draft[i], name: 'x' }`.
		 *
		 * @template T
		 * @param {() => Promise<T> | T} asyncOp Function returning a promise (or value).
		 * @param {{ event: string, data: any } | ((current: any) => any)} optimisticChange
		 * @returns {Promise<T>}
		 */
		async mutate(asyncOp, optimisticChange) {
			core.enterSession();
			if (typeof asyncOp !== 'function') {
				throw new Error('[svelte-realtime] mutate(asyncOp, optimisticChange): asyncOp must be a function');
			}
			if (optimisticChange == null) {
				throw new Error('[svelte-realtime] mutate(asyncOp, optimisticChange): optimisticChange is required (use { event, data } or (current) => newValue)');
			}
			const isFunction = typeof optimisticChange === 'function';
			const isEvent = !isFunction
				&& typeof optimisticChange === 'object'
				&& typeof optimisticChange.event === 'string';
			if (!isFunction && !isEvent) {
				throw new Error('[svelte-realtime] mutate: optimisticChange must be { event, data } or a function (current) => newValue');
			}

			// Draining can notify a subscriber that starts another mutation. Check
			// capacity after those callbacks so each admitted call owns its slot.
			drainReceivedFrames();
			if (queue.length >= clientState.maxOptimisticQueueDepth) {
				throw new Error(
					'[svelte-realtime] mutate(): in-flight optimistic queue depth ' +
					queue.length + ' exceeds MAX_OPTIMISTIC_QUEUE_DEPTH=' +
					clientState.maxOptimisticQueueDepth + '. ' +
					'Either the server is unresponsive (mutates are not settling) or ' +
					'the call site is firing mutates faster than the server can confirm. ' +
					'Throttle the call site, or check WS health.'
				);
			}

			let optimisticKey = _NO_OPTIMISTIC_KEY;
			if (isEvent) {
				const k = mergeKeyField(shape.merge, shape.key);
				if (k && optimisticChange.data != null && typeof optimisticChange.data === 'object' && optimisticChange.data[k] !== undefined) {
					optimisticKey = optimisticChange.data[k];
				}
			}

			if (queue.length === 0) {
				// Default to [] for array-merge types when the loader has not
				// resolved yet (view.value still undefined). Without this,
				// an early-click optimistic change that does e.g.
				// `(current) => [...current, item]` throws synchronously on
				// `[...undefined]`, the mutate rejects, and the user sees
				// nothing land. The eventual loader response replaces
				// view.value cleanly via the response path, and the still-
				// in-flight optimistic entry replays against the new
				// serverValue when the server's confirming event arrives.
				const isArrayMerge = shape.merge === 'crud' || shape.merge === 'presence' || shape.merge === 'cursor' || shape.merge === 'latest';
				const baseline = view.value === undefined && isArrayMerge ? [] : view.value;
				serverValue = Array.isArray(baseline) ? baseline.slice() : baseline;
				serverIndex = _cloneIndex(view.index);
				serverChangedInQueue = false;
			}
			const entry = {
				change: optimisticChange,
				optimisticKey,
				touched: /** @type {Map<any, 'write' | 'remove'> | null | undefined} */ (undefined),
				pendingKeys: /** @type {Map<any, 'write' | 'remove'> | null | undefined} */ (undefined),
				serverConfirmed: false,
				superseded: false,
				hidden: false
			};
			const session = queue;
			const enteredQueue = queue.length === 0;
			queue.push(entry);
			const _discard = () => {
				const idx = queue.indexOf(entry);
				if (idx < 0) return;
				queue.splice(idx, 1);
				if (queue.length === 0) {
					serverValue = null;
					serverIndex = null;
					serverChangedInQueue = false;
					syncHistoryControls();
				}
			};

			// Run the change before the operation starts, and the operation
			// before the change shows. A change that throws rejects with no call
			// sent; an operation that throws synchronously rejects with nothing
			// shown; a subscriber that sends in reaction to the optimistic value
			// puts its frame on the wire after the frame that caused it.
			let replayed;
			let op;
			const hiddenBefore = hiddenCount;
			try {
				replayed = _replayQueue(entry);
				op = asyncOp();
			} catch (err) {
				_discard();
				// An entry this replay hid still shows what it last produced.
				if (hiddenCount !== hiddenBefore && queue.length > 0) _recomputeDisplay(true);
				throw err;
			}
			if (session !== queue) return op;
			view.value = replayed.value;
			view.index = replayed.index;
			if (enteredQueue) syncHistoryControls();
			// The call is out: from here the operation decides how mutate settles.
			publish(true);

			/** @param {boolean} success */
			const settle = (success) => {
				// The server publishes a committed change before it answers the
				// call, so its own event can still be waiting for jitter or a
				// render. Apply it first so it can confirm this entry.
				drainReceivedFrames();
				// A session change discards outstanding edits. Their operations
				// still settle, but cannot update another account's baseline.
				assert(entry.change != null && typeof entry.serverConfirmed === 'boolean', 'realtime/optimistic.queue.entry.shape', { hasChange: entry.change != null, serverConfirmedType: typeof entry.serverConfirmed });
				const idx = queue.indexOf(entry);
				if (idx < 0) return;
				queue.splice(idx, 1);
				// A change hidden after it threw on a replay is not applied either.
				const applies = success && !entry.serverConfirmed && !entry.superseded;
				// It can throw on the page data and still fit the rows before.
				if (applies && !(entry.hidden && core.hydration?.wasHidden(entry))) core.hydration?.remember(entry.change, null, true);
				if (applies && !entry.hidden) {
					// A function change that throws on the server state is left
					// out of it: the stream shows what the server sent until its
					// events carry the committed change. It throws on its draft,
					// before the index is rebuilt, so neither slot is touched;
					// rows it changed in place before throwing are shared with the
					// server state and stay changed.
					try {
						_commitChange(entry.change);
					} catch (err) {
						reportMutateError('the optimistic change threw when applied to the server state, so it is not shown until the server publishes it', err);
					}
				}
				if (queue.length === 0) _drainQueue(true);
				else _recomputeDisplay(true);
			};

			let value;
			try {
				value = await op;
			} catch (err) {
				settle(false);
				throw err;
			}
			settle(true);
			return value;
		},

		/**
		 * Stream-side counterpart to `rpc.createOptimistic`. Equivalent to
		 * `rpc.createOptimistic(this, callArgs, change)`, but reads more
		 * naturally when the test or call site is stream-focused and the
		 * RPC is the variable being passed in.
		 *
		 * @param {any} stream
		 * @param {{ createOptimistic: Function }} rpc - RPC stub from
		 *   `$live/<module>` (or returned by `__rpc()`).
		 * @param {any[]} callArgs - Arguments to forward to the RPC.
		 * @param {((current: any, args: any[]) => any) | { event: string, data: any }} change
		 * @returns {Promise<any>}
		 */
		createOptimistic(stream, rpc, callArgs, change) {
			if (!rpc || typeof rpc.createOptimistic !== 'function') {
				throw new Error('[svelte-realtime] store.createOptimistic: first argument must be an RPC stub with a .createOptimistic method (use the Vite-generated $live/* exports or __rpc()-built callables)');
			}
			return rpc.createOptimistic(stream, callArgs, change);
		}
	};
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addEdits() { pageParts.edits = createEdits; }
