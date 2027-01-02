// @ts-check
//
// Offline-queue durability + consumer surface: persistence write-through
// (IndexedDB behind the offline-store seam), the per-queue upload checkpoint,
// and the two reactive consumer stores (`pendingMutations`, `uploading`).
// The queue ARRAY stays `_offlineQueue` in internal-state.js (rpc.js enqueues,
// misc.js drains); this module owns everything that makes it durable and
// observable. Persistence is opt-in (`configure({ offline: { persist } })`)
// and queue writes degrade to in-memory behavior when storage fails.
// Explicit erasure is awaited and rejects when deletion cannot be verified.

import { _withCurrent, _localValue } from './snapshots.js';
import { randomUuid, now, monotonicNow, setTimer, clearTimer } from '../client-runtime.js';
import { _offlineQueue, RpcError, _IS_DEV, clientState } from './internal-state.js';
import { resolveOfflineStore, _isDurableStore, _isTabScopedStore, _offlineStoreHealth, _markOfflineRowsErased, _leaveExpired, _offlineExpiry, DEFAULT_RETENTION_MS } from './offline-store.js';

// A replay in a different tab must return its actual outcome to the caller.
// Address only this queue lifetime. Results never enter persistent storage.
const replyPrefix = 'svelte-realtime:offline-result:';
const clearPrefix = 'svelte-realtime:offline-clear:';
let pageHidden = false;
function _onPageHide() {
	pageHidden = true;
	_closeReplies();
}
function _closeReplies() {
	_scope.replies?.close();
	_scope.replies = null;
	_scope.clears?.close();
	_scope.clears = null;
	_scope.following = false;
}

/**
 * Show the checkpoint of the tab that replays calls of this page. It stores it
 * for both, and only it knows which calls belong to the batch and whether the
 * batch ended clean, so nothing is worked out here.
 * @param {any} scope
 * @param {{ checkpoint?: any, ended?: boolean }} message from the other tab; an
 *   older version sends neither. The flag is settled only when its upload has
 *   ended, after the last answer.
 */
function _followCheckpoint(scope, { checkpoint, ended }) {
	// Once this page uploads itself, it has read what the other tab left, and a
	// message that comes late is older than that.
	if (scope.leads || !checkpoint || typeof checkpoint !== 'object') return;
	if (_validSeq(checkpoint.lastUploadedSeq)) scope.checkpoint.lastUploadedSeq = Math.max(scope.checkpoint.lastUploadedSeq, checkpoint.lastUploadedSeq);
	scope.checkpoint.gapDetected = checkpoint.gapDetected === true;
	scope.following = !ended;
}

function _settlePeer(scope, entry, data) {
	if (!entry || entry.settled) return false;
	const index = _offlineQueue.indexOf(entry);
	if (index >= 0) _offlineQueue.splice(index, 1);
	scope.entries.delete(entry);
	if (scope.draining) scope.peerSettled = true;
	entry.settled = true;
	if (data.ok) entry.resolve(data.result);
	else {
		const error = new RpcError(data.code, data.message, data);
		entry.reject(error);
		if (error.code !== 'OFFLINE_CLEARED') _reportDrop(entry, error);
	}
	return true;
}

function _listenForReplies(scope) {
	if (!scope.tabId || scope.replies || pageHidden || !_pageShowInstalled || typeof globalThis.BroadcastChannel !== 'function') return;
	try {
		const channel = scope.replies = new globalThis.BroadcastChannel(replyPrefix + scope.tabId);
		channel.onmessage = ({ data: message }) => {
			if (scope !== _scope || channel !== scope.replies || !message) return;
			const { checkpoint, ended, ...data } = message;
			_followCheckpoint(scope, { checkpoint, ended });
			if (typeof data.ok !== 'boolean' || typeof data.key !== 'string') {
				if (ended) _bumpPending();
				return;
			}
			const index = _offlineQueue.findIndex(e => !e.restored && e.rowKey === data.key);
			const entry = index >= 0 ? _offlineQueue[index] : [...scope.entries].find(e => !e.restored && e.rowKey === data.key);
			if (_settlePeer(scope, entry, data)) _bumpPending();
		};
		const clears = scope.clears = new globalThis.BroadcastChannel(clearPrefix + scope.persistKey);
		clears.onmessage = ({ data }) => {
			if (scope !== _scope || channel !== scope.replies || clears !== scope.clears || !Array.isArray(data?.keys)) return;
			const keys = new Set(data.keys.filter(key => typeof key === 'string'));
			if (!keys.size) return;
			let settled = false;
			for (const entry of new Set([..._offlineQueue, ...scope.entries])) {
				if (scope !== _scope) return;
				if (!keys.has(entry.rowKey)) continue;
				settled = _settlePeer(scope, entry, { ok: false, code: 'OFFLINE_CLEARED', message: 'Offline mutation was cleared' }) || settled;
			}
			if (settled) {
				// The other tab erased the checkpoint along with the calls.
				scope.checkpoint = { lastUploadedSeq: 0, gapDetected: false };
				scope.batch = { failedSeq: Infinity, clean: true };
				scope.following = false;
				_bumpPending();
			}
		};
	} catch {
		scope.replies?.close();
		scope.replies = null;
		scope.clears?.close();
		scope.clears = null;
	}
}

/** @param {string} tabId @param {any} message */
function _postToTab(tabId, message) {
	if (!_pageShowInstalled || typeof globalThis.BroadcastChannel !== 'function') return;
	let channel;
	try {
		channel = new globalThis.BroadcastChannel(replyPrefix + tabId);
		channel.postMessage(message);
	} catch { /* Never retry a committed mutation to recover its response. */ }
	finally { channel?.close(); }
}

/**
 * Tell the tab that made a call how it ended here, with the checkpoint after it.
 * @param {any} scope @param {any} checkpoint @param {string} key @param {boolean} ok @param {any} result
 */
function _sendReply(scope, checkpoint, key, ok, result) {
	const id = /:t([0-9a-f]{12})$/.exec(key)?.[1];
	if (!id) return;
	// A call dropped by a full queue belongs to no upload that could still end.
	const ended = !scope.draining;
	if (!ended) scope.repliedTo.add(id);
	// Copy only public error fields. Error.message is non-enumerable.
	_postToTab(id, { ...(ok ? { result } : { ...new RpcError(result.code, result.message, result), message: result.message }), key, ok, checkpoint: { ...checkpoint }, ended });
}

function _sendClear(persistKey, keys) {
	if (!keys.length || !_pageShowInstalled || typeof globalThis.BroadcastChannel !== 'function') return;
	let channel;
	try {
		channel = new globalThis.BroadcastChannel(clearPrefix + persistKey);
		channel.postMessage({ keys });
	} catch { /* A missing row still produces an explicit unknown outcome. */ }
	finally { channel?.close(); }
}

/** Releasers for active cross-tab flush locks per scope, invoked on scope switch or reset. */
const _scopeLockReleasers = /* @__PURE__ */ new Map();
/** @param {any} scope @param {() => void} release */
function _registerScopeLock(scope, release) {
	let set = _scopeLockReleasers.get(scope);
	if (!set) _scopeLockReleasers.set(scope, set = new Set());
	set.add(release);
}
/** @param {any} scope @param {() => void} release */
function _unregisterScopeLock(scope, release) {
	const set = _scopeLockReleasers.get(scope);
	if (!set) return;
	set.delete(release);
	if (set.size === 0) _scopeLockReleasers.delete(scope);
}
/** @param {any} scope */
function _releaseScopeLocks(scope) {
	const set = _scopeLockReleasers.get(scope);
	if (!set) return;
	for (const release of [...set]) release();
	_scopeLockReleasers.delete(scope);
}
let _pageShowInstalled = false;
/** @type {(() => void) | null} */
let _onRecoverHook = null;
/** @internal Register a callback run when persistence recovers with restored rows while online. */
export function _onOfflineRecover(fn) { _onRecoverHook = fn; }

function _onPageShow() {
	pageHidden = false;
	if (_offlineQueue.length || _scope.entries.size) _listenForReplies(_scope);
	if (_scope.scanFailed && _scope.configuredStore && _isTabScopedStore(_scope.configuredStore) && !_scope.erased && !_scope.restoring && !_scope.draining) {
		_scope.recoveryRetryAt = 0;
		_recoverOfflinePersistence(_scope);
	}
}
function _ensurePageShowListener() {
	if (_pageShowInstalled) return;
	if (typeof globalThis.addEventListener === 'function') {
		globalThis.addEventListener('pageshow', _onPageShow);
		globalThis.addEventListener('pagehide', _onPageHide);
		_pageShowInstalled = true;
	}
}
function _removePageShowListener() {
	if (!_pageShowInstalled) return;
	if (typeof globalThis.removeEventListener === 'function') {
		globalThis.removeEventListener('pageshow', _onPageShow);
		globalThis.removeEventListener('pagehide', _onPageHide);
	}
	_pageShowInstalled = false;
}
function _recoverOfflinePersistence(scope) {
	if (!scope.configuredStore || scope.erased || scope.restoring || scope.draining) return;
	scope.store = scope.configuredStore;
	scope.scanFailed = false;
	scope.restoring = true;
	scope.rehydratePromise = _rehydrate(scope, true).catch(() => {});
}

let _erasures = /* @__PURE__ */ new WeakMap();

/** A queue scope owns its counters and storage for its entire lifetime. */
function _newScope(store = null, persistKey = 'default', persist = undefined) {
	return {
		store, configuredStore: store, persistKey, persist, hook: undefined, seq: 0, tabId: '', replies: null, clears: null,
		checkpoint: { lastUploadedSeq: 0, gapDetected: false },
		rehydratePromise: null, restoring: false, unstamped: [], scanFailed: false,
		recoveryFailures: 0, recoveryRetryAt: 0,
		batch: { failedSeq: Infinity, clean: true }, droppedUnnumbered: false,
		checkpointDirty: false, checkpointUnknown: false, checkpointWaits: false, entries: new Set(), peerSettled: false,
		// The tabs whose calls this page replays, whether another tab replays calls
		// of this one, and whether the shared checkpoint is this page's to write.
		repliedTo: new Set(), following: false, leads: false,
		// Whether calls are set aside because the store takes no mark for them.
		storeGivenUp: false,
		// How often in a row stored copies could not be read, and when the upload
		// that waits for them starts again (ms from now, 0 if it need not wait).
		rereads: 0, rereadIn: 0,
		unreadableRows: 0, failedWrites: 0, failedErasure: false, retentionMs: DEFAULT_RETENTION_MS, erased: false
	};
}
let _scope = /* @__PURE__ */ _newScope();
/** Entry ownership stays private when a replay callback receives an entry copy. */
const _entryScopes = /* @__PURE__ */ new WeakMap();
// Stored work from a closed session waits for a later page load.
const _heldAfterClose = /* @__PURE__ */ new WeakSet();
export const _isHeldAfterClose = (entry) => _heldAfterClose.has(entry);
// Only drains still awaiting work retain a retired scope. Its last response
// can finish against a newer lifetime of the same namespace without replacing
// that lifetime's checkpoint. Entries leave this set when their drain ends.
const _retiredScopes = /* @__PURE__ */ new Set();
export function _startOfflineDrain(scope) { scope.draining = true; scope.peerSettled = false; scope.leads = false; }
/** Capture ownership only when calls leave the current queue for replay. */
export function _ownOfflineReplay(scope, entries) {
	scope.entries = new Set(entries);
	for (const entry of entries) _entryScopes.set(entry, scope);
}
export function _finishOfflineDrain(scope) {
	scope.draining = scope.leads = false;
	scope.entries.clear();
	_retiredScopes.delete(scope);
	_endReplies(scope);
}
/**
 * @internal The upload has ended: give its checkpoint to the tabs whose calls
 * went up with it. Before the next tab gets the lock, which goes on from there.
 */
export function _endReplies(scope) {
	const { checkpoint } = scope.successor || scope;
	for (const id of scope.repliedTo) _postToTab(id, { ended: true, checkpoint: { ...checkpoint } });
	scope.repliedTo.clear();
}
/** @internal A drain captures this identity so a later scope cannot borrow it. */
export function _offlineScope() { return _scope; }

/** Pending writes by store and key; unrelated entries persist independently. */
let _writes = /* @__PURE__ */ new WeakMap();

/**
 * A readable value for the consumer stores, set only by the queue logic. Not
 * a svelte/store writable: a subscriber that throws inside its dispatch
 * leaves svelte/store's shared notification queue stuck, which would stop
 * every store in the app. Here each subscriber is called on its own, and one
 * that throws is reported without keeping the others, or the queue logic that
 * set the value, from running.
 *
 * Otherwise it notifies like a svelte/store writable: every subscription is
 * its own (the same function subscribed twice gets two), `invalidate` runs
 * for all of them before any is called with the value (what keeps a
 * `derived` over it from computing with half-updated inputs), and a value
 * either consumer store sets from inside a subscriber of either is delivered
 * once the current delivery ends, never in the middle of it. A subscriber not
 * yet called with a value that is then replaced gets only the newer one.
 * @template T
 * @param {T} initial
 */
function _consumerStore(initial) {
	/** @type {{ value: T, subscriptions: Set<any> }} */
	const state = { value: initial, subscriptions: new Set() };
	return {
		/**
		 * @param {(v: T) => void} run
		 * @param {() => void} [invalidate]
		 */
		subscribe(run, invalidate) {
			const subscription = { run, invalidate: typeof invalidate === 'function' ? invalidate : () => {}, state };
			state.subscriptions.add(subscription);
			run(state.value);
			return () => { state.subscriptions.delete(subscription); };
		},
		/** @param {T} next */
		set(next) {
			if (next === state.value) return;
			state.value = next;
			const deliver = _deliveries.length === 0;
			for (const subscription of state.subscriptions) {
				_callSubscriber(subscription.invalidate, undefined);
				_deliveries.push(subscription, next);
			}
			if (!deliver) return;
			try {
				for (let i = 0; i < _deliveries.length; i += 2) {
					const subscription = _deliveries[i];
					const v = _deliveries[i + 1];
					if (v === subscription.state.value && subscription.state.subscriptions.has(subscription)) _callSubscriber(subscription.run, v);
				}
			} finally {
				_deliveries.length = 0;
			}
		}
	};
}

/**
 * Subscription and value pairs the consumer stores have yet to deliver, in
 * order. One queue for both, as svelte/store has one for all its stores.
 * @type {any[]}
 */
const _deliveries = [];

/**
 * Call a consumer store subscriber, reporting an error it throws.
 * @param {(v: any) => void} fn
 * @param {any} v
 */
function _callSubscriber(fn, v) {
	try {
		fn(v);
	} catch (err) {
		if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
		else console.error('[svelte-realtime] a pendingMutations or uploading subscriber threw:', err);
	}
}

const _pendingStore = /* @__PURE__ */ _consumerStore(0);
const _uploadingStore = /* @__PURE__ */ _consumerStore(false);

/**
 * The read-only public face of a consumer store. Taking the store as an
 * argument keeps the top-level calls below free of property reads, so a
 * bundler drops them when the app never imports the store.
 * @param {ReturnType<typeof _consumerStore>} store
 */
function _readonlyStore(store) {
	return _withCurrent({ subscribe: store.subscribe }, () => _localValue(store));
}

/**
 * Live count of queued offline mutations waiting to be sent: enqueue, drops
 * and the restore move it, a replay takes its calls out of it before sending
 * and puts back the ones a lost connection stopped it from settling. The
 * consumer surface for "N pending edits" indicators.
 * @type {{ subscribe: (run: (n: number) => void, invalidate?: () => void) => () => void }}
 */
export const pendingMutations = /* @__PURE__ */ _readonlyStore(_pendingStore);

/**
 * True while a reconnect drain is replaying the queue - the UI backpressure
 * signal ("pause local writes while the upload pipe is busy").
 * @type {{ subscribe: (run: (v: boolean) => void, invalidate?: () => void) => () => void }}
 */
export const uploading = /* @__PURE__ */ _readonlyStore(_uploadingStore);

/** @internal Recompute the pending count from the live queue. */
export function _bumpPending() {
	if (!_offlineQueue.length && !_scope.draining && !_scope.following) _closeReplies();
	_pendingStore.set(_offlineQueue.length);
}

/** @internal @param {boolean} v */
export function _setUploading(v) {
	_uploadingStore.set(v);
}

function _ensureTabIdentity(scope) {
	scope.tabId ||= randomUuid().toLowerCase().replace(/[^0-9a-f]/g, '').padEnd(12, '0').slice(0, 12);
	_listenForReplies(scope);
}

function _entryKey(seq, scope = _scope, tabScoped = false) {
	// Zero-padded so string key order == numeric seq order (the store scans
	// key ranges; IndexedDB compares keys lexicographically). Multi-tab stores
	// append `:t<12 hex>` so concurrent tabs never overwrite the same seq key.
	const base = 'q:' + scope.persistKey + ':' + String(seq).padStart(12, '0');
	if (!tabScoped) return base;
	_ensureTabIdentity(scope);
	return base + ':t' + scope.tabId;
}

function _checkpointKey(scope = _scope) {
	return 'c:' + scope.persistKey;
}

/**
 * A seq the queue could have written: a positive integer that fits the
 * 12-digit key. Anything else in a stored row or checkpoint is corrupt.
 * @param {unknown} seq
 * @returns {seq is number}
 */
function _validSeq(seq) {
	return Number.isInteger(seq) && /** @type {number} */ (seq) > 0 && /** @type {number} */ (seq) < 1e12;
}

/**
 * What a store's `getAll` answered, as rows; anything but an array counts as
 * a read that failed.
 * @param {unknown} rows
 * @returns {any[]}
 */
function _rowsOf(rows) {
	if (!Array.isArray(rows)) throw new Error('[svelte-realtime] offline store getAll did not return an array');
	return rows;
}

/**
 * The seq of a row this queue wrote, from its key, or 0 for a row it did not
 * write: anything other than `<prefix><12 digits>` or
 * `<prefix><12 digits>:t<12 hex>`. A row of another persistKey can share the
 * prefix (key `a:b` under the scan for `a`), and a custom store may return
 * rows outside it. The key is what a settle deletes, so the seq comes from it,
 * not from the stored value.
 * @param {unknown} key
 * @param {string} prefix
 * @returns {number}
 */
function _seqOfRowKey(key, prefix) {
	if (typeof key !== 'string' || !key.startsWith(prefix)) return 0;
	const rest = key.slice(prefix.length);
	const m = /^(\d{12})(?::t[0-9a-f]{12})?$/.exec(rest);
	return m ? Number(m[1]) : 0;
}

/**
 * One call to the store. A custom store that throws instead of returning a
 * rejected promise is treated the same, so a storage failure never escapes
 * into the queue logic around it.
 * @param {() => any} call
 * @returns {Promise<any>}
 */
function _storeCall(call) {
	return new Promise((resolve) => resolve(call()));
}

/** Serialize mutations of one stored key, including after a failed write. */
function _write(store, key, call) {
	let keys = _writes.get(store);
	if (!keys) _writes.set(store, keys = new Map());
	const previous = keys.get(key);
	const result = previous ? previous.then(call) : _storeCall(call);
	const tail = result.catch(() => {});
	keys.set(key, tail);
	void tail.then(() => { if (keys.get(key) === tail) keys.delete(key); });
	return result;
}

/**
 * The current upload checkpoint for the configured queue:
 * `lastUploadedSeq` is the highest enqueue seq that replayed successfully;
 * `gapDetected` is true when the upload order got a hole (the app may want a
 * refetch): a mutation went up while one queued before it failed or was
 * dropped in the same upload batch (see `_batchState`), or a mutation failed
 * below one that had already gone up. It clears when a later upload batch
 * goes up in full, with nothing failing, nothing cut off and nothing left
 * queued.
 * @returns {{ lastUploadedSeq: number, gapDetected: boolean }}
 */
export function offlineCheckpoint() {
	return { ..._scope.checkpoint };
}

/** Current scope storage health; contains no row keys or mutation arguments. */
export function offlinePersistence() {
	const durable = !!_scope.store && _isDurableStore(_scope.store);
	const health = _scope.store && _offlineStoreHealth(_scope.store);
	const unreadableRows = health ? health.unreadable.size : _scope.unreadableRows;
	const status = !_scope.persist ? 'disabled' : _scope.restoring ? 'restoring' : !durable ? 'memory'
		: unreadableRows || _scope.failedWrites || _scope.checkpointUnknown || _scope.failedErasure || health?.failedErasure ? 'degraded' : 'ready';
	return { status, unreadableRows, failedWrites: _scope.failedWrites };
}

/** Read keys independently so an unreadable value cannot hide an occupied seq. */
async function _readQueueRows(scope, prefix) {
	const store = scope.store;
	if (typeof store.keys !== 'function' || typeof store.get !== 'function') return _rowsOf(await store.getAll(prefix));
	const keys = await store.keys(prefix);
	if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) throw new Error('offline store keys must return a string array');
	const rows = [];
	for (let i = 0; i < keys.length; i += 10) {
		if (scope !== _scope) return [];
		const chunk = await Promise.all(keys.slice(i, i + 10).filter(key => _seqOfRowKey(key, prefix) > 0).map(async key => {
			try { return { key, value: await store.get(key) }; }
			catch {
				scope.unreadableRows++;
				scope.batch.failedSeq = Math.min(scope.batch.failedSeq, _seqOfRowKey(key, prefix));
				scope.batch.clean = false;
				scope.checkpointDirty = true;
				return { key, value: undefined };
			}
		}));
		rows.push(...chunk);
	}
	return rows;
}

/**
 * @internal Switch queues when storage or identity changes. Previously stored
 * rows remain in their own scope; callers still waiting there are rejected.
 * @param {any} offlineOpts
 */
export function _configureOfflinePersistence(offlineOpts) {
	if (!offlineOpts) return;
	if (offlineOpts.persistKey !== undefined && (typeof offlineOpts.persistKey !== 'string' || offlineOpts.persistKey.length === 0)) {
		throw new Error('[svelte-realtime] offline.persistKey must be a non-empty string');
	}
	if (offlineOpts.retentionMs !== undefined && (!Number.isFinite(offlineOpts.retentionMs) || offlineOpts.retentionMs <= 0)) {
		throw new Error('[svelte-realtime] offline.retentionMs must be a positive finite number');
	}
	const persist = offlineOpts.persist === undefined ? _scope.persist : offlineOpts.persist;
	const key = offlineOpts.persistKey ?? _scope.persistKey;
	const store = persist === _scope.persist ? _scope.configuredStore : (persist ? resolveOfflineStore(persist) : null);
	const retentionMs = offlineOpts.retentionMs ?? _scope.retentionMs;
	if (store === _scope.configuredStore && key === _scope.persistKey && !_scope.scanFailed) _scope.retentionMs = retentionMs;
	else _switchOfflineScope(store, key, persist, retentionMs);
	_scope.hook = offlineOpts.onReplayError;
}

function _switchOfflineScope(store, key, persist, retentionMs, code = 'OFFLINE_SCOPE_CHANGED') {
	const previous = _scope;
	const next = _newScope(store, key, persist);
	next.retentionMs = retentionMs;
	next.hook = previous.hook;
	if (previous.draining) _retiredScopes.add(previous);
	_releaseScopeLocks(previous);
	for (const retired of _retiredScopes) {
		if (retired.configuredStore === store && retired.persistKey === key) {
			retired.successor = next;
			// Open-time expiry may have deleted its row while the request is
			// still in flight. Keep that sequence owned until the drain settles.
			if (!retired.erased) next.seq = Math.max(next.seq, retired.seq);
		}
	}
	_closeReplies();
	_scope = next;
	next.restoring = !!store;
	// Install the new scope before rejecting or notifying any application code.
	const queued = _offlineQueue.splice(0);
	for (const entry of [...queued, ...previous.entries]) {
		const error = new RpcError(code, code === 'OFFLINE_CLEARED' ? 'Offline mutation was cleared' : 'Offline queue scope changed before this mutation settled');
		// The next page finds no stored copy of it either.
		if (entry.restored && !entry.persisted && !previous.erased) _notifyReplayError(_callOf(entry), error, previous, true);
		entry.reject(error);
	}
	previous.entries.clear();
	for (const waiting of previous.unstamped) waiting.resolve(false);
	previous.unstamped = [];
	if (store) {
		_ensurePageShowListener();
		next.rehydratePromise = _rehydrate(next).catch(() => {});
	}
	_bumpPending();
}

/**
 * The stored values of some rows by key, without those that cannot be read.
 * @param {any} store @param {string} prefix @param {string[]} keys
 * @returns {Promise<Map<string, any>>}
 */
async function _storedValues(store, prefix, keys) {
	const values = new Map();
	if (typeof store.get === 'function') {
		for (let i = 0; i < keys.length; i += 100) {
			await Promise.all(keys.slice(i, i + 100).map(async key => {
				try { values.set(key, await store.get(key)); } catch { /* left out */ }
			}));
		}
	} else if (keys.length) {
		try { for (const row of _rowsOf(await store.getAll(prefix))) values.set(row.key, row.value); } catch { /* none can be read */ }
	}
	return values;
}

/** Read keys without loading values when the store supports it. */
async function _storedKeys(store, prefix) {
	const keys = typeof store.keys === 'function' ? await store.keys(prefix) : _rowsOf(await store.getAll(prefix)).map(row => row.key);
	if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) throw new Error('offline store keys must return a string array');
	return keys;
}

/** Erase one configured namespace and reject its outstanding callers. */
export function clearOffline({ persistKey = _scope.persistKey } = {}) {
	if (typeof persistKey !== 'string' || persistKey.length === 0) return Promise.reject(new RpcError('INVALID_REQUEST', 'persistKey must be a non-empty string'));
	const current = _scope;
	const store = current.configuredStore;
	const active = persistKey === current.persistKey;
	for (const scope of _retiredScopes) if (scope.configuredStore === store && scope.persistKey === persistKey) scope.erased = true;
	if (active) current.erased = true;
	let erased = Promise.resolve();
	if (store) {
		let scopes = _erasures.get(store);
		if (!scopes) _erasures.set(store, scopes = new Map());
		const previous = scopes.get(persistKey);
		erased = (previous || Promise.resolve()).catch(() => {}).then(async () => {
			const prefix = 'q:' + persistKey + ':';
			const checkpoint = 'c:' + persistKey;
			const writes = _writes.get(store);
			if (writes) await Promise.all([...writes].filter(([key]) => _seqOfRowKey(key, prefix) > 0 || key === checkpoint).map(([, tail]) => tail));
			const keys = (await _storedKeys(store, prefix)).filter(key => _seqOfRowKey(key, prefix) > 0);
			for (let i = 0; i < keys.length; i += 10) await Promise.all(keys.slice(i, i + 10).map(key => store.delete(key)));
			await store.delete(checkpoint);
			// Built-in best-effort deletion can swallow storage failures. Verify
			// the result before telling an application that erasure completed.
			if ((await _storedKeys(store, prefix)).some(key => _seqOfRowKey(key, prefix) > 0) || (await _storedKeys(store, checkpoint)).includes(checkpoint)) {
				throw new Error('stored data remains');
			}
			_markOfflineRowsErased(store, keys);
			_sendClear(persistKey, keys);
		}).catch(cause => { const error = new RpcError('OFFLINE_CLEAR_FAILED', 'Offline stored data could not be erased'); error.cause = cause; throw error; });
		scopes.set(persistKey, erased);
		void erased.finally(() => { if (scopes.get(persistKey) === erased) scopes.delete(persistKey); }).catch(() => {});
	}
	if (active) {
		_switchOfflineScope(store, persistKey, current.persist, current.retentionMs, 'OFFLINE_CLEARED');
		_setUploading(false);
	}
	return erased;
}

/**
 * One-shot rehydrate: restore persisted entries into the FRONT of the
 * in-memory queue in seq order, restore the seq counter past their max, and
 * load the checkpoint. Restored entries have no promise holders (the page
 * reloaded), so their settle surfaces only through onReplayError/onConflict.
 * Entries queued meanwhile get their seq and their write once the counter is
 * past the stored rows, before the promise a drain awaits resolves.
 *
 * An edit that expired is deleted and reported once the restore has ended, so
 * the hook finds a queue it can use. Also when the restore failed or the app
 * moved on to another queue meanwhile: nothing else knows of the edit any more.
 */
async function _rehydrate(scope, isRecovery = false) {
	/** @type {Array<{ path: string, args: any[], queuedAt: number }>} */
	const lost = [];
	try { await _restore(scope, isRecovery, lost); }
	finally {
		for (const call of lost) {
			// After clearOffline() the app wants to hear of none.
			if (!scope.erased) _notifyReplayError(call, new RpcError('STALE', 'Offline mutation expired'), scope, true);
		}
	}
}

/**
 * @param {any} scope @param {boolean} isRecovery
 * @param {Array<{ path: string, args: any[], queuedAt: number }>} lost takes the edits it deletes
 */
async function _restore(scope, isRecovery, lost) {
	let read = false;
	let rowsRead = false;
	let restoredCount = 0;
	try {
		if (!scope.store) return;
		_leaveExpired(scope.store, scope.persistKey);
		const erasure = _erasures.get(scope.store)?.get(scope.persistKey);
		if (erasure) { await erasure; if (scope !== _scope) return; }
		const stored = Promise.resolve(_isDurableStore(scope.store));
		const prefix = 'q:' + scope.persistKey + ':';
		// Re-entering a scope must see writes its prior lifetime already started.
		const writes = _writes.get(scope.store);
		if (writes) {
			const pendingWrites = [...writes].filter(([key]) => _seqOfRowKey(key, prefix) > 0 || key === _checkpointKey(scope)).map(([, tail]) => tail);
			if (pendingWrites.length) await Promise.all(pendingWrites);
			if (scope !== _scope) return;
		}
		const rows = await _readQueueRows(scope, prefix);
		if (scope !== _scope) return;
		/** @type {any[]} */
		const restored = [];
		let maxSeq = 0;
		const expired = [];
		const restoreTime = now();
		for (const row of rows) {
			const seq = _seqOfRowKey(row && row.key, prefix);
			if (seq === 0) continue;
			// Held also by a row that cannot be restored: nothing new is written
			// over it.
			if (seq > maxSeq) maxSeq = seq;
			const value = row.value;
			const valid = value && typeof value.path === 'string' && Array.isArray(value.args);
			const queuedAt = Number.isFinite(value?.queuedAt) ? value.queuedAt : 0;
			const sentAt = Number.isFinite(value?.sentAt) ? value.sentAt : undefined;
			const expiresAt = _offlineExpiry(value, scope.retentionMs);
			if (expiresAt <= restoreTime) {
				expired.push({ key: row.key, call: valid ? _callOf({ path: value.path, args: value.args, queuedAt, sentAt }) : null });
				if (!valid) continue;
				scope.batch.failedSeq = Math.min(scope.batch.failedSeq, seq);
				scope.batch.clean = false;
				scope.checkpointDirty = true;
				continue;
			}
			if (!valid) continue;
			restored.push({
				path: value.path,
				args: value.args,
				queuedAt, expiresAt,
				resolve: () => {},
				reject: () => {},
				idempotencyKey: typeof value.idempotencyKey === 'string' ? value.idempotencyKey : undefined,
				timeout: typeof value.timeout === 'number' ? value.timeout : undefined,
				retryAt: Number.isFinite(value.retryAt) ? value.retryAt : undefined,
				..._sendMarkOf(value),
				seq,
				rowKey: row.key,
				restored: true,
				persisted: true,
				stored
			});
		}
		if (expired.length) {
			const { store } = scope;
			const conditional = typeof store.deleteExpired === 'function';
			/** @type {typeof expired} */
			const deleted = [];
			for (let i = 0; i < expired.length; i += 10) {
				if (scope !== _scope || scope.erased) return;
				// Each on its own: one that fails must not hide that another is gone.
				await Promise.all(expired.slice(i, i + 10).map(async (row) => {
					try {
						await _write(store, row.key, async () => {
							if (!conditional) {
								await store.delete(row.key);
								deleted.push(row);
								return;
							}
							const removed = await store.deleteExpired(row.key, { now: restoreTime, retentionMs: scope.retentionMs });
							if (typeof removed !== 'boolean') throw new Error('offline store deleteExpired must return a boolean');
							// Only one of several tabs deletes it, and that one reports it.
							if (removed && row.call) lost.push(row.call);
						});
					} catch { scope.failedErasure = true; }
				}));
			}
			// Conditional stores confirm their transaction and may retain a
			// fresh replacement. Legacy stores need a separate verification. Without
			// an answer to it their word counts: silence would hide a lost edit.
			if (deleted.length) {
				/** @type {Set<string>} */
				let remaining = new Set();
				try { remaining = new Set(await _storedKeys(store, prefix)); } catch { scope.failedErasure = true; }
				for (const { key, call } of deleted) {
					if (remaining.has(key)) scope.failedErasure = true;
					else if (call) lost.push(call);
				}
			}
			if (scope !== _scope) return;
		}
		rowsRead = true;
		if (maxSeq > scope.seq) scope.seq = maxSeq;
		if (restored.length > 0) {
			const existingKeys = new Set();
			for (const entry of _offlineQueue) if (entry.rowKey) existingKeys.add(entry.rowKey);
			const fresh = restored.filter((entry) => !existingKeys.has(entry.rowKey));
			if (fresh.length > 0) {
				restoredCount = fresh.length;
				if (_isTabScopedStore(scope.store)) _ensureTabIdentity(scope);
				fresh.sort((a, b) => (a.seq - b.seq) || (a.queuedAt - b.queuedAt) || (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
				_offlineQueue.unshift(...fresh);
				_bumpPending();
			}
		}
		if (scope !== _scope) return;
		const cp = _rowsOf(await scope.store.getAll(_checkpointKey(scope)));
		if (scope !== _scope) return;
		for (const row of cp) {
			const value = row && row.value;
			if (row && row.key === _checkpointKey(scope) && value && (value.lastUploadedSeq === 0 || _validSeq(value.lastUploadedSeq))) {
				scope.checkpoint = {
					lastUploadedSeq: Math.max(scope.checkpoint.lastUploadedSeq, value.lastUploadedSeq),
					gapDetected: scope.checkpoint.gapDetected || !!value.gapDetected
				};
				// Merged with what a full queue dropped while the restore ran.
				const storedFailedSeq = value.batchFailedSeq === 0 || _validSeq(value.batchFailedSeq) ? value.batchFailedSeq : Infinity;
				scope.batch = {
					failedSeq: Math.min(storedFailedSeq, scope.batch.failedSeq),
					clean: value.batchClean !== false && scope.batch.clean
				};
			}
		}
		// No new seq at or below one that already went up, also once its row
		// is gone: a failure there would read as a hole in the upload order.
		if (scope.checkpoint.lastUploadedSeq > scope.seq) scope.seq = scope.checkpoint.lastUploadedSeq;
		// Nor at the seq a carried batch failed at: a call queued now comes
		// after it, so its success is a hole.
		if (scope.batch.failedSeq !== Infinity && scope.batch.failedSeq > scope.seq) scope.seq = scope.batch.failedSeq;
		// A restored call a full queue dropped meanwhile, below one that went
		// up before the reload, is a hole.
		if (scope.batch.failedSeq < scope.checkpoint.lastUploadedSeq && !scope.checkpoint.gapDetected) {
			scope.checkpoint.gapDetected = true;
			scope.checkpointDirty = true;
		}
		// On lazy recovery after an earlier scan failure, re-number any
		// unpersisted in-memory entries above all restored/checkpointed seqs so
		// they sort after older stored rows and never trip gapDetected.
		if (isRecovery) {
			for (const entry of _offlineQueue) {
				if (!entry.rowKey && typeof entry.seq === 'number' && entry.seq <= scope.seq) {
					entry.seq = ++scope.seq;
				}
			}
		}
		scope.recoveryFailures = 0;
		scope.recoveryRetryAt = 0;
		read = true;
	} finally {
		if (scope !== _scope) return;
		if (scope.store && !read && rowsRead) {
			// The queue was read, so new seqs go past every stored row; only the
			// checkpoint is unknown, and writing it would replace one nobody
			// has seen. It is left alone for the page.
			scope.checkpointUnknown = true;
			if (_IS_DEV) console.warn('[svelte-realtime] the stored offline upload checkpoint could not be read, so it is not updated for this page; the queue itself is stored as usual.');
		} else if (scope.store && !read) {
			// What is stored could not be read in full, so any seq could be a
			// stored row's: writing, deleting or checkpointing could destroy a
			// mutation nobody has seen. The queue goes on in memory only.
			scope.scanFailed = true;
			scope.recoveryFailures++;
			scope.recoveryRetryAt = now() + Math.min(30000, 1000 * (2 ** Math.min(scope.recoveryFailures - 1, 5)));
			scope.store = null;
			if (_IS_DEV && scope.recoveryFailures === 1) console.warn('[svelte-realtime] offline persistence unavailable: the stored queue could not be read, so queued mutations stay in memory for this page (they will not survive a reload).');
		}
		// The entries queued during the restore get their seq and their write,
		// in the order they were queued; one settled meanwhile (dropped by a
		// full queue) is never written, and counts as failing just above the
		// restored calls.
		if (scope.droppedUnnumbered) {
			scope.droppedUnnumbered = false;
			if (scope.seq < scope.batch.failedSeq) {
				scope.batch.failedSeq = scope.seq;
				scope.checkpointDirty = true;
			}
		}
		scope.restoring = false;
		const waiting = scope.unstamped;
		scope.unstamped = [];
		for (const { entry, resolve } of waiting) {
			resolve(scope !== _scope || entry.settled ? false : _stamp(entry, scope));
		}
		if (scope.checkpointDirty) {
			scope.checkpointDirty = false;
			_putCheckpoint(scope);
		}
		if (isRecovery && read && restoredCount > 0 && _onRecoverHook) {
			_onRecoverHook();
		}
	}
}

/**
 * @internal Await the one-shot rehydrate (no-op when persistence is off), so
 * a reconnect drain never races the restore and replays a half-loaded queue.
 */
export function _offlineReady() {
	return _scope.rehydratePromise || Promise.resolve();
}

/**
 * @internal Stamp durability fields onto a freshly-enqueued entry and
 * write it through: a monotone seq, a synthesized idempotency key when the
 * caller supplied none (a live.idempotent handler keyed by it answers a
 * replay after reload with the first result; see live.idempotent for when
 * the slot matches), and the persisted copy.
 * Called by rpc.js right after the queue push. `entry.stored` settles to
 * whether the write left a copy that outlives the page. While the restore
 * runs, the seq and the write wait for it: the next free seq is not known
 * until the stored rows are read, and a seq one of them holds would make the
 * write overwrite it.
 * @param {any} entry
 */
export function _enqueuePersist(entry) {
	if (_scope.scanFailed && _scope.configuredStore && _isTabScopedStore(_scope.configuredStore) && !_scope.erased && !_scope.restoring && !_scope.draining && now() >= _scope.recoveryRetryAt) {
		_recoverOfflinePersistence(_scope);
	}
	if (_scope.store) entry.expiresAt = entry.queuedAt + _scope.retentionMs;
	if (entry.idempotencyKey === undefined || entry.idempotencyKey === null) {
		entry.idempotencyKey = 'off-' + randomUuid();
	}
	if (_scope.restoring) {
		entry.stored = new Promise((resolve) => { _scope.unstamped.push({ entry, resolve }); });
	} else {
		const stored = _stamp(entry);
		if (stored) entry.stored = stored;
	}
	_bumpPending();
}

/**
 * Stamp the entry's seq and write it through when persistence is on.
 * @param {any} entry
 * @returns {Promise<boolean> | undefined} Whether the write left a copy that outlives the page.
 */
function _stamp(entry, scope = _scope) {
	if (scope.erased) return undefined;
	entry.seq = ++scope.seq;
	if (!scope.store) return undefined;
	const store = scope.store;
	const durable = _isDurableStore(store);
	const value = _rowValue(entry);
	const key = _entryKey(entry.seq, scope, _isTabScopedStore(store));
	entry.rowKey = key;
	return _write(store, key, () => store.put(key, value))
		.then(() => { entry.persisted = true; return durable; }, () => { scope.failedWrites++; return false; });
}

/** The stored copy of a queued call. */
function _rowValue(entry) {
	/** @type {any} */
	const value = {
		seq: entry.seq,
		path: entry.path,
		args: entry.args,
		queuedAt: entry.queuedAt,
		expiresAt: entry.expiresAt,
		idempotencyKey: entry.idempotencyKey,
		timeout: entry.timeout
	};
	if (entry.retryAt !== undefined) value.retryAt = entry.retryAt;
	return Object.assign(value, _sendMarkOf(entry));
}

/**
 * What a queued call, or its stored copy, says about having been sent: when by
 * the clock of the device, the server's mark from just before, for how long the
 * queue could repeat it then, and the name it was sent under if that is not its
 * own. Nothing if it was not sent.
 * @param {any} value
 * @returns {{ sentAt?: number, since?: string, keep?: number, sentAs?: string }}
 */
function _sendMarkOf(value) {
	/** @type {any} */
	const mark = {};
	if (!Number.isFinite(value.sentAt)) return mark;
	mark.sentAt = value.sentAt;
	if (typeof value.since === 'string') mark.since = value.since;
	if (Number.isFinite(value.keep)) mark.keep = value.keep;
	if (typeof value.sentAs === 'string') mark.sentAs = value.sentAs;
	return mark;
}

/**
 * @internal Store a queued call again after a change.
 * @param {any} entry
 * @returns {Promise<boolean> | undefined} whether it is stored as it is now;
 *   nothing for a call without a place in the store
 */
export function _storeAgain(entry) {
	const scope = _entryScopes.get(entry) || _scope;
	if (scope.erased || !scope.store || typeof entry.rowKey !== 'string') return undefined;
	const store = scope.store;
	const key = entry.rowKey;
	const value = _rowValue(entry);
	const written = _write(store, key, () => store.put(key, value))
		.then(() => entry.persisted = true, () => { scope.failedWrites++; return false; });
	// A call whose first write failed can outlive the page after all.
	if (!entry.persisted) entry.stored = written.then(() => entry.persisted === true && _isDurableStore(store));
	return written;
}

/**
 * @internal A queued call is about to be sent for the first time. Its stored
 * copy has to say so before the call leaves: if the page closes before the
 * answer arrives, nothing else tells the next page that the call may have run.
 * @param {any} entry
 * @param {string} path the name it is sent under
 * @param {number} keep for how long the queue can repeat the call, in ms
 * @param {string} [since] the server's mark
 * @returns {Promise<boolean> | undefined} whether the stored copy says so, to
 *   wait for before sending; nothing if no copy can outlive the page
 */
export function _markSent(entry, path, keep, since) {
	entry.sentAt = now();
	entry.sentTick = monotonicNow();
	entry.keep = keep;
	if (since !== undefined) entry.since = since;
	if (path !== entry.path) entry.sentAs = path;
	const stored = _storeAgain(entry);
	return stored && _isDurableStore((_entryScopes.get(entry) || _scope).store) ? stored : undefined;
}

/**
 * @internal The first send of a queued call did not happen, or the server
 * refused it: the call did not run.
 * @param {any} entry
 * @param {boolean} queued whether it stays in the queue, and so needs its stored copy
 */
export function _unmarkSent(entry, queued) {
	for (const field of ['sentAt', 'sentTick', 'keep', 'since', 'sentAs']) delete entry[field];
	if (queued) void _storeAgain(entry);
}

/**
 * @internal The mark of `_markSent` could not be stored. The copy in the store
 * now says that the call was never sent, and a later page would send it as new.
 * So try once more, and then take the copy out: the call goes on in memory, as
 * if its first write had failed. Deleting also makes room in a full store.
 * @param {any} entry
 * @returns {Promise<boolean>} false if the store does not do that either: then
 *   the call must not be sent
 */
export async function _dropUnmarkedCopy(entry) {
	const scope = _entryScopes.get(entry) || _scope;
	const { store } = scope;
	const key = entry.rowKey;
	if (!store || !entry.persisted || await _storeAgain(entry)) return true;
	try {
		await _write(store, key, () => store.delete(key));
		// The built-in store swallows a deletion that failed.
		if ((await _storedKeys(store, key)).includes(key)) return false;
	} catch { return false; }
	entry.persisted = false;
	entry.stored = Promise.resolve(false);
	void _storeAgain(entry);
	return true;
}

/**
 * @internal What a repeat tells the server about the first time: its own mark,
 * or how long ago it was. In the page that sent it that is the larger of two
 * clocks, because one can be set back and the other can stand still while the
 * device sleeps. A later page has only the clock of the device. That one can be
 * wrong, but to refuse every such call would drop the ones that never arrived.
 * Under another name the server finds nothing, so then it is told that nobody
 * knows.
 * @param {any} entry
 * @param {string} path the name it is sent under now
 * @returns {{ since?: string, age?: number | null }}
 */
export function _sentBefore(entry, path) {
	if (entry.sentAt === undefined) return {};
	if ((entry.sentAs ?? entry.path) === path) {
		if (entry.since !== undefined) return { since: entry.since };
		const age = now() - entry.sentAt;
		if (entry.sentTick !== undefined) return { age: Math.max(age, monotonicNow() - entry.sentTick) };
		if (age >= 0) return { age };
	}
	return { age: null };
}

/**
 * The calls with a key of the app whose answer never arrived, by path and key.
 * They may have run, so a call made again with that key says how old it is.
 * @type {Map<string, { path: string, sentAt: number, sentTick: number }>}
 */
const _lost = /* @__PURE__ */ new Map();
const _MAX_LOST = 1000;
// What a call ends with when its answer did not arrive, or says nothing yet.
const _UNANSWERED = /* @__PURE__ */ new Set(['TIMEOUT', 'DISCONNECTED', 'CONNECTION_CLOSED', 'IDEMPOTENCY_IN_PROGRESS']);

/** @internal @param {string} path @param {string} key */
export function _lostBefore(path, key) { return _lost.size ? _lost.get(path + '\0' + key) : undefined; }

/**
 * @internal Note it if a call with a key of the app ends without an answer.
 * @param {string} path @param {string} key @param {(e: any) => void} reject
 * @returns {(e: any) => void}
 */
export function _noteIfLost(path, key, reject) {
	const sentAt = now();
	return (e) => {
		const name = path + '\0' + key;
		// Without a connection only a frame that was never sent runs out of time.
		if (!_lost.has(name) && _UNANSWERED.has(e?.code) && (e.code !== 'TIMEOUT' || clientState.socketUp)) {
			if (_lost.size >= _MAX_LOST) _lost.delete(/** @type {string} */ (_lost.keys().next().value));
			// The other clock is read only here, as it costs more than the rest of the
			// call. Was this one set back meanwhile, nobody knows how long it took.
			const waited = now() - sentAt;
			_lost.set(name, { path, sentAt, sentTick: waited < 0 ? -Infinity : monotonicNow() - waited });
		}
		reject(e);
	};
}

/**
 * @internal Forget that the answer to a call was lost once it arrives after all.
 * @param {string} path @param {string} key @param {(v: any) => void} resolve
 * @returns {(v: any) => void}
 */
export function _noteFound(path, key, resolve) {
	return (v) => {
		_lost.delete(path + '\0' + key);
		resolve(v);
	};
}

/**
 * @internal Hold a queued call back until `retryAt` (wall-clock ms), or with
 * `undefined` stop holding it, and record that in its stored copy so a page
 * load honours it too. The call stays queued.
 * @param {any} entry
 * @param {number | undefined} retryAt
 */
export function _setRetryAt(entry, retryAt) {
	if (retryAt === undefined) delete entry.retryAt;
	else entry.retryAt = retryAt;
	void _storeAgain(entry);
}

/**
 * @internal Settle one entry's durability: drop the persisted copy and, on a
 * successful replay, advance (and persist) the checkpoint. The gap opens
 * when the upload order gets a hole: a success with `hadEarlierFailure` (an
 * entry queued before it failed), or a failure below a seq that already
 * went up.
 * @param {any} entry
 * @param {boolean} success
 * @param {boolean} [hadEarlierFailure]
 * @param {any} [result] - value or rejection from the replay
 */
export function _settlePersist(entry, success, hadEarlierFailure, result) {
	const original = _entryScopes.get(entry) || _scope;
	const scope = original.successor || original;
	original.entries.delete(entry);
	entry.settled = true;
	if (original.erased) return;
	if (original.store && typeof entry.rowKey === 'string') {
		const store = original.store;
		const key = entry.rowKey;
		void _write(store, key, () => store.delete(key)).catch(() => {});
	}
	_settleCheckpoint(scope, entry, success, hadEarlierFailure);
	if (entry.restored && original.store && typeof entry.rowKey === 'string') _sendReply(original, scope.checkpoint, entry.rowKey, success, result);
}

/** @param {any} scope @param {any} entry @param {boolean} success @param {boolean} [hadEarlierFailure] */
function _settleCheckpoint(scope, entry, success, hadEarlierFailure) {
	if (typeof entry.seq !== 'number') return;
	if (entry.seq > scope.seq) scope.seq = entry.seq;
	if (success) {
		_lost.delete(entry.path + '\0' + entry.idempotencyKey);
		if (entry.seq > scope.checkpoint.lastUploadedSeq) scope.checkpoint.lastUploadedSeq = entry.seq;
		if (hadEarlierFailure) scope.checkpoint.gapDetected = true;
		_putCheckpoint(scope);
	} else if (entry.seq < scope.checkpoint.lastUploadedSeq && !scope.checkpoint.gapDetected) {
		scope.checkpoint.gapDetected = true;
		_putCheckpoint(scope);
	}
}

/**
 * @internal The queue's size limit from `offline.maxQueue`: 100 for a falsy
 * value or one that does not convert to a number, otherwise rounded down, to
 * at least one.
 * @param {any} offlineOpts
 * @returns {number}
 */
export function _queueLimit(offlineOpts) {
	const max = offlineOpts?.maxQueue;
	if (!max) return 100;
	const n = Math.floor(Number(max));
	if (Number.isNaN(n)) return 100;
	return Math.max(1, n);
}

/**
 * @internal What the app's hooks see of a queued call. `sentAt` is there only
 * if the call was sent before and its answer never came.
 * @param {any} entry
 * @param {{ path: string, args: any[] }} [as] what it is sent as instead
 * @returns {{ path: string, args: any[], queuedAt: number, sentAt?: number }}
 */
export function _callOf(entry, as = entry) {
	/** @type {{ path: string, args: any[], queuedAt: number, sentAt?: number }} */
	const call = { path: as.path, args: as.args, queuedAt: entry.queuedAt };
	if (entry.sentAt !== undefined) call.sentAt = entry.sentAt;
	return call;
}

/**
 * @internal Tell `offline.onReplayError` about a queued call that will not
 * be applied. An observer: an error it throws is ignored.
 * @param {{ path: string, args: any[], queuedAt: number, sentAt?: number }} call
 * @param {any} err
 * @param {any} [scope] the queue it belongs to. One that the app has left since
 *   keeps its own hook: the edit can be somebody else's.
 * @param {boolean} [gone] the edit is given up and nobody holds its promise, so
 *   without a hook only the console is left to say so
 */
export function _notifyReplayError(call, err, scope = _scope, gone = false) {
	const { hook } = scope;
	if (typeof hook !== 'function') {
		if (gone && !_unheardWarned) {
			_unheardWarned = true;
			console.warn('[svelte-realtime] a stored offline edit was given up (' + err.code + ', ' + call.path + ') and the app does not hear of it. Set offline.onReplayError to tell the visitor. Warned once per page.');
		}
		return;
	}
	try {
		hook(call, err);
	} catch (hookErr) {
		if (_IS_DEV) console.warn('[svelte-realtime] offline.onReplayError threw; the error is ignored. Cause: ' + (hookErr && /** @type {any} */ (hookErr).message ? /** @type {any} */ (hookErr).message : String(hookErr)));
	}
}

/**
 * @internal Drop the oldest queued entries until at most `max` are left,
 * deleting their stored copies, and return them. The caller rejects and
 * reports them with `_settleDropped` once its own queue work is done, and
 * refreshes the pending count.
 * @param {number} max
 * @returns {any[]}
 */
export function _trimQueue(max) {
	/** @type {any[]} */
	const dropped = [];
	while (_offlineQueue.length > Math.max(max, 0)) {
		const entry = _offlineQueue.shift();
		dropped.push(entry);
		_settlePersist(entry, false, false, { code: 'QUEUE_FULL', message: 'Offline queue full' });
		// What is queued after it goes up later: holes in the batch's order.
		if (typeof entry.seq === 'number') {
			if (entry.seq < _scope.batch.failedSeq) _scope.batch.failedSeq = entry.seq;
		} else {
			// Queued during the restore: numbered, it would have come right
			// after the restored calls and below every call queued after it.
			_scope.droppedUnnumbered = true;
		}
	}
	if (dropped.length > 0) _putCheckpoint();
	return dropped;
}

/** Whether the console said that an edit was given up without a hook. */
let _unheardWarned = false;

/** True while a full-queue drop is being reported to onReplayError. */
let _reportingDrops = false;
/**
 * Restored calls dropped while a drop was being reported, reported next.
 * @type {Array<{ entry: any, err: any }>}
 */
let _dropsToReport = [];

/**
 * @internal Reject what `_trimQueue` dropped with QUEUE_FULL and report it to
 * onReplayError. Called once the caller's own queue work is done. A call the
 * hook makes can push out another entry. One whose caller holds its promise
 * is only rejected, so a hook that queues a call cannot keep the queue
 * evicting; a restored one has no promise anyone holds, so it is reported
 * once the current report returns. That ends: each such report takes one
 * restored call out of the queue, and nothing adds restored calls to it.
 * @param {any[]} dropped
 */
export function _settleDropped(dropped) {
	for (const entry of dropped) {
		const err = new RpcError('QUEUE_FULL', 'Offline queue overflow - oldest mutation dropped');
		if (!_reportingDrops) {
			_reportingDrops = true;
			try {
				_reportDrop(entry, err);
				for (let i = 0; i < _dropsToReport.length; i++) _reportDrop(_dropsToReport[i].entry, _dropsToReport[i].err);
			} finally {
				_reportingDrops = false;
				_dropsToReport = [];
			}
		} else if (entry.restored) {
			_dropsToReport.push({ entry, err });
		}
		entry.reject(err);
	}
}

/**
 * @param {any} entry
 * @param {any} err
 */
function _reportDrop(entry, err) {
	_notifyReplayError(_callOf(entry), err, undefined, entry.restored);
}

/**
 * @internal The upload batch the queue is in: the lowest seq that failed in
 * it (Infinity for none) and whether it is still clean. A drain a lost
 * connection or a closed page cut off hands it to the next one, also on the
 * next page, so the two count as one batch; a full queue dropping its oldest
 * marks it too.
 * @returns {{ failedSeq: number, clean: boolean }}
 */
export function _batchState() {
	return { ..._scope.batch };
}

/**
 * @internal A drain starts replaying its batch. Until it ends, the stored
 * batch reads as cut off, so a page that closes during the replay leaves the
 * next page a batch to carry on, as a lost connection would (a replay in
 * flight may have been applied). The mark is a store write like any other:
 * a page that closes before it lands leaves the stored batch as it was.
 */
export function _beginBatch() {
	if (!_scope.batch.clean) return;
	_scope.batch = { failedSeq: _scope.batch.failedSeq, clean: false };
	_putCheckpoint();
}

/**
 * @internal A call in the drain failed or was dropped. Stored at once, so a
 * page that closes before the drain ends still counts it.
 * @param {number} seq
 */
export function _noteBatchFailure(seq) {
	if (seq >= _scope.batch.failedSeq) return;
	_scope.batch = { failedSeq: seq, clean: _scope.batch.clean };
	_putCheckpoint();
}

/**
 * @internal A drain was cut off: the next one carries on its batch, which is
 * not clean (a replay that was cut off may have been applied).
 * @param {number} failedSeq
 */
export function _carryBatch(failedSeq) {
	// A full queue may have dropped a call while the drain ran.
	_scope.batch = { failedSeq: Math.min(_scope.batch.failedSeq, failedSeq), clean: false };
	_putCheckpoint();
}

/** @internal A drain replayed its whole batch: the next one starts afresh. */
export function _endBatch() {
	if (_scope.batch.failedSeq === Infinity && _scope.batch.clean) return;
	_scope.batch = { failedSeq: Infinity, clean: true };
	_putCheckpoint();
}

/**
 * @internal The connection closed for good, which says nothing about whether
 * a queued mutation should apply: a session that expired while offline closes
 * it too. A mutation with a stored copy stays queued, its call pending, and
 * the copy replays on a later page load. One without (persistence off, an
 * in-memory store, a write that failed) can never be sent, so it rejects with
 * `makeError()`; one whose write is still running is decided when it ends.
 * @param {() => Error} makeError
 */
export function _closeOfflineQueue(makeError) {
	for (const entry of new Set([..._offlineQueue, ..._scope.entries])) _keepIfStored(entry, makeError);
}

/**
 * @internal `_closeOfflineQueue` for one queued entry.
 * @param {any} entry
 * @param {() => Error} makeError
 */
export function _keepIfStored(entry, makeError) {
	_heldAfterClose.add(entry);
	if (entry.stored === undefined) {
		_dropClosed(entry, makeError);
		return;
	}
	entry.stored.then((/** @type {boolean} */ stored) => {
		if (!stored) _dropClosed(entry, makeError);
	});
}

/**
 * @param {any} entry
 * @param {() => Error} makeError
 */
function _dropClosed(entry, makeError) {
	const i = _offlineQueue.indexOf(entry);
	if (i === -1) return;
	_offlineQueue.splice(i, 1);
	const scope = _entryScopes.get(entry) || _scope;
	scope.entries.delete(entry);
	// It never goes up, like a call that a full queue dropped.
	if (scope === _scope && typeof entry.seq === 'number') _noteBatchFailure(entry.seq);
	_bumpPending();
	const error = makeError();
	// Nobody waits for a restored call, and its stored copy is gone.
	if (entry.restored) _reportDrop(entry, error);
	entry.reject(error);
}

/**
 * @internal A drain finished with zero failures and an empty queue: the
 * upload order has no holes any more.
 */
export function _clearGapIfClean() {
	if (_scope.checkpoint.gapDetected && _offlineQueue.length === 0) {
		_scope.checkpoint.gapDetected = false;
		_putCheckpoint();
	}
}

function _putCheckpoint(scope = _scope) {
	if (scope.erased) return;
	const store = scope.store;
	if (!store || scope.checkpointUnknown || scope.unverified) return;
	// The stored checkpoint is not read yet while the restore runs: writing
	// now would replace it with this page's empty one. The restore writes
	// once it has merged the two.
	if (scope.restoring) {
		scope.checkpointDirty = true;
		return;
	}
	// One that waits for the write before it takes the newest state with it.
	if (scope.checkpointWaits) return;
	scope.checkpointWaits = true;
	const key = _checkpointKey(scope);
	void _write(store, key, () => {
		scope.checkpointWaits = false;
		return store.put(key, {
			...scope.checkpoint,
			batchFailedSeq: scope.batch.failedSeq === Infinity ? null : scope.batch.failedSeq,
			batchClean: scope.batch.clean,
			// The checkpoint names its persistKey, so it expires like the rows:
			// the built-in store deletes it at open once it is past this and no
			// row of its namespace remains.
			expiresAt: now() + scope.retentionMs
		});
	}).catch(() => {});
}

/** @type {Array<() => void>} Other modules' offline state to reset with this one. */
const _resetHooks = [];

/**
 * @internal Reset `fn`'s state along with the offline state.
 * @param {() => void} fn
 */
export function _onOfflineReset(fn) {
	_resetHooks.push(fn);
}

const _BC_LOCK_ARBITRATION_MS = 25;
const _BC_LOCK_WAIT_MS = 5000;
const _BC_LOCK_MAX_ATTEMPTS = 4;

/**
 * @internal Await all pending writes (puts, deletes, checkpoints) for `scope`
 * so the store reflects this tab's mutations before handing off a cross-tab lock.
 * @param {any} scope
 */
export async function _flushOfflineWrites(scope) {
	const store = scope?.store;
	if (!store) return;
	const writes = _writes.get(store);
	if (!writes || writes.size === 0) return;
	const prefix = 'q:' + scope.persistKey + ':';
	const checkpoint = _checkpointKey(scope);
	const pending = [...writes]
		.filter(([key]) => _seqOfRowKey(key, prefix) > 0 || key === checkpoint)
		.map(([, tail]) => tail);
	if (pending.length) await Promise.all(pending);
}

/**
 * @internal Re-verify persisted queue entries and monotonically merge the
 * stored checkpoint after acquiring a cross-tab flush lock. Any entry already
 * replayed and deleted by another tab while we waited is removed from
 * `_offlineQueue` so it is never double-replayed. Returns `false` if the
 * shared store could not be read. Restored copies must wait, but calls from
 * the current page can still drain with their original idempotency keys.
 * @param {any} scope
 * @returns {Promise<boolean>}
 */
export async function _reconcileOfflineBeforeDrain(scope) {
	if (scope) scope.rereadIn = 0;
	if (!scope?.store || !_isDurableStore(scope.store)) return true;
	await _flushOfflineWrites(scope);
	if (scope !== _scope || !scope.store) return false;
	const prefix = 'q:' + scope.persistKey + ':';
	// A disconnect during either read can enqueue calls after this snapshot.
	const candidates = _offlineQueue.filter(e => e.rowKey && e.persisted);
	let missing;
	// Do not replace another tab's checkpoint with stale local counters.
	scope.unverified = true;
	try {
		const stored = new Set(await _storedKeys(scope.store, prefix));
		missing = new Set(candidates.filter(e => !stored.has(e.rowKey)));
	} catch { /* Still merge the checkpoint before sending local calls. */ }
	if (scope !== _scope) return false;
	// A peer may have sent or deferred a call after this page read it, so what
	// the store says about those calls counts.
	const reading = missing && _storedValues(scope.store, prefix, candidates.filter(e => !missing.has(e)).map(e => e.rowKey));
	// A lock handoff can beat delivery of a posted result, especially with
	// a synchronous custom store. Give that task a chance to run.
	if (candidates.some(e => !e.restored && (!missing || missing.has(e)))) {
		await new Promise(resolve => setTimer(resolve, 25));
		if (scope !== _scope) return false;
	}
	// Always monotonically merge the stored checkpoint and batch state so a
	// second tab never regresses lastUploadedSeq or drops a prior tab's hole.
	try {
		const cp = _rowsOf(await scope.store.getAll(_checkpointKey(scope)));
		if (scope === _scope) {
			scope.unverified = false;
			scope.leads = true;
			for (const row of cp) {
				const value = row && row.value;
				if (row && row.key === _checkpointKey(scope) && value && (value.lastUploadedSeq === 0 || _validSeq(value.lastUploadedSeq))) {
					const storedAdvanced = value.lastUploadedSeq > scope.checkpoint.lastUploadedSeq;
					scope.checkpoint = {
						lastUploadedSeq: Math.max(scope.checkpoint.lastUploadedSeq, value.lastUploadedSeq),
						// What this page follows is a copy from before the other tab's upload ended.
						gapDetected: storedAdvanced || scope.following ? !!value.gapDetected : (scope.checkpoint.gapDetected || !!value.gapDetected)
					};
					const storedFailedSeq = value.batchFailedSeq === 0 || _validSeq(value.batchFailedSeq) ? value.batchFailedSeq : Infinity;
					scope.batch = {
						failedSeq: Math.min(storedFailedSeq, scope.batch.failedSeq),
						clean: value.batchClean !== false && scope.batch.clean
					};
					if (scope.checkpoint.lastUploadedSeq > scope.seq) scope.seq = scope.checkpoint.lastUploadedSeq;
					if (scope.batch.failedSeq !== Infinity && scope.batch.failedSeq > scope.seq) scope.seq = scope.batch.failedSeq;
				}
			}
			scope.following = false;
		}
	} catch {}
	if (scope !== _scope) return false;
	if (!missing) {
		if (scope.rereads) _readLater(scope, candidates.filter(e => e.sentAt === undefined));
		return false;
	}
	const values = await reading;
	if (scope !== _scope) return false;
	/** @type {any[]} */
	const unread = [];
	for (const entry of candidates) {
		if (missing.has(entry) || (entry.sentAt !== undefined && scope.batch.failedSeq === Infinity)) continue;
		const value = values.get(entry.rowKey);
		if (value) {
			if (Number.isFinite(value.retryAt) && value.retryAt > (entry.retryAt ?? 0)) entry.retryAt = value.retryAt;
			if (entry.sentAt === undefined) Object.assign(entry, _sendMarkOf(value));
		} else if (entry.sentAt === undefined && !scope.batch.clean) {
			// It cannot be read, and an upload was cut off: another tab may have sent it.
			unread.push(entry);
		}
	}
	if (missing.size) {
		const unknown = [];
		let remaining = 0;
		for (const entry of _offlineQueue) {
			if (!missing.has(entry)) { _offlineQueue[remaining++] = entry; continue; }
			entry.settled = true;
			if (entry.restored) continue;
			if (entry.seq < scope.checkpoint.lastUploadedSeq) scope.checkpoint.gapDetected = true;
			scope.batch.failedSeq = Math.min(scope.batch.failedSeq, entry.seq);
			unknown.push(entry);
		}
		_offlineQueue.length = remaining;
		// A peer may have erased this namespace while the page was asleep.
		// Keep the hole in memory until a later call actually goes out.
		if (unknown.length) scope.batch.clean = false;
		for (const entry of unknown) {
			const error = new RpcError('OFFLINE_OUTCOME_UNKNOWN', 'The stored offline mutation disappeared without a replay result');
			entry.reject(error);
			if (scope === _scope) _reportDrop(entry, error);
		}
		_bumpPending();
	}
	_readLater(scope, unread);
	return true;
}

/**
 * The stored copy of these calls could not be read, and it may say that another
 * tab sent them. The whole upload waits for it, or the calls behind them would
 * overtake them. After eight seconds they count as sent.
 * @param {any} scope @param {any[]} unread
 */
function _readLater(scope, unread) {
	if (!unread.length) scope.rereads = 0;
	else if (scope.rereads < 4) scope.rereadIn = 250 * 2 ** ++scope.rereads;
	else for (const entry of unread) entry.sentAt = entry.queuedAt;
}

/**
 * @internal Serialize cross-tab persisted queue drains using `navigator.locks`
 * (with a `BroadcastChannel` fallback when Web Locks are unavailable or denied
 * by origin policy). Locks are acquired strictly for the flush burst and
 * released immediately on `pagehide` so the page is never disqualified from
 * `bfcache`. Returns `{ acquired: boolean, released: boolean }`.
 * @param {any} scope
 * @param {(lock: { shared: boolean, isReleased: () => boolean }) => Promise<void>} fn
 * @returns {Promise<{ acquired: boolean, released: boolean }>}
 */
export async function _withOfflineFlushLock(scope, fn) {
	if (!scope?.store || !_isTabScopedStore(scope.store)) {
		await fn({ shared: false, isReleased: () => false });
		return { acquired: true, released: false };
	}
	const lockName = 'svelte-realtime:offline-flush:' + scope.persistKey;
	const locks = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.locks : undefined;
	if (locks && typeof locks.request === 'function') {
		let released = false;
		let entered = false;
		/** @type {(() => void) | null} */
		let releaseEarly = null;
		const ac = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
		const onPageHide = () => {
			released = true;
			if (ac) try { ac.abort(); } catch {}
			if (releaseEarly) { const done = releaseEarly; releaseEarly = null; done(); }
		};
		if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('pagehide', onPageHide);
		_registerScopeLock(scope, onPageHide);
		/** @type {Promise<void> | null} */
		let work = null;
		let fallback = false;
		try {
			const opts = ac ? { signal: ac.signal } : {};
			await locks.request(lockName, opts, () => {
				if (released) return;
				entered = true;
				const hidePromise = new Promise((resolve) => { releaseEarly = () => resolve(undefined); });
				work = Promise.resolve().then(() => fn({ shared: true, isReleased: () => released }));
				void work.catch(() => {});
				return Promise.race([work, hidePromise]);
			});
		} catch (err) {
			if (released || /** @type {any} */ (err)?.name === 'AbortError') {
				return { acquired: false, released };
			}
			if (!entered) {
				// Web Locks denied (e.g. sandboxed iframe / opaque origin SecurityError):
				// fall back cleanly instead of throwing an unhandled rejection.
				fallback = true;
			} else {
				throw err;
			}
		} finally {
			_unregisterScopeLock(scope, onPageHide);
			if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('pagehide', onPageHide);
		}
		if (work) {
			await work;
			return { acquired: true, released };
		}
		if (!fallback) return { acquired: entered, released };
	}
	if (typeof globalThis.BroadcastChannel === 'function') {
		return _withBroadcastChannelLock(scope, lockName, fn);
	}
	await fn({ shared: true, isReleased: () => false });
	return { acquired: true, released: false };
}

/**
 * Fallback cross-tab flush mutex using `BroadcastChannel` when `navigator.locks`
 * is absent or denied. Closes the channel on `pagehide` and completion so
 * `bfcache` stays unblocked and no handles leak.
 * @param {any} scope
 * @param {string} lockName
 * @param {(lock: { shared: boolean, isReleased: () => boolean }) => Promise<void>} fn
 * @returns {Promise<{ acquired: boolean, released: boolean }>}
 */
async function _withBroadcastChannelLock(scope, lockName, fn) {
	const myId = randomUuid();
	let bc;
	try { bc = new globalThis.BroadcastChannel(lockName); }
	catch { await fn({ shared: true, isReleased: () => false }); return { acquired: true, released: false }; }
	let released = false, holding = false, blocker = null, waitingFor = null;
	/** @type {number | null} */
	let myTs = null;
	/** @type {(() => void) | null} */
	let wake = null;
	const doneIds = new Set();
	const wakeNow = () => { if (wake) { const w = wake; wake = null; w(); } };
	const wait = (ms, before) => new Promise((resolve) => {
		let done = false;
		/** @type {any} */
		let timer = null;
		const finish = () => {
			if (done) return;
			done = true;
			if (timer !== null) clearTimer(timer);
			if (wake === finish) wake = null;
			resolve(undefined);
		};
		wake = finish;
		if (before) before(finish);
		if (!done) timer = setTimer(finish, ms);
	});
	const teardown = () => {
		if (holding) { holding = false; try { bc.postMessage({ type: 'done', id: myId }); } catch {} }
		try { bc.close(); } catch {}
	};
	const onPageHide = () => { released = true; waitingFor = null; teardown(); wakeNow(); };
	bc.onmessage = (ev) => {
		const msg = ev?.data;
		if (!msg || typeof msg !== 'object' || msg.id === myId) return;
		if (msg.type === 'done') {
			doneIds.add(msg.id);
			if (waitingFor === msg.id) wakeNow();
		} else if (holding) {
			if (msg.type === 'claim') try { bc.postMessage({ type: 'busy', id: myId }); } catch {}
		} else if (myTs !== null && !waitingFor) {
			if (msg.type === 'busy') { blocker = msg.id; wakeNow(); }
			else if (msg.type === 'claim') {
				const otherTs = typeof msg.ts === 'number' ? msg.ts : 0;
				if (otherTs < myTs || (otherTs === myTs && String(msg.id) < myId)) { blocker = msg.id; wakeNow(); }
				else try { bc.postMessage({ type: 'claim', id: myId, ts: myTs }); } catch {}
			}
		}
	};
	if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('pagehide', onPageHide);
	_registerScopeLock(scope, onPageHide);
	try {
		for (let attempt = 0; attempt < _BC_LOCK_MAX_ATTEMPTS && !released; attempt++) {
			myTs = now();
			blocker = null;
			await wait(_BC_LOCK_ARBITRATION_MS, () => { try { bc.postMessage({ type: 'claim', id: myId, ts: myTs }); } catch {} });
			if (released) return { acquired: false, released: true };
			if (blocker !== null) {
				if (!doneIds.has(blocker)) {
					waitingFor = blocker;
					await wait(_BC_LOCK_WAIT_MS);
					waitingFor = null;
				}
				continue;
			}
			holding = true;
			await fn({ shared: true, isReleased: () => released });
			return { acquired: true, released };
		}
		return { acquired: false, released };
	} finally {
		waitingFor = null;
		myTs = null;
		teardown();
		_unregisterScopeLock(scope, onPageHide);
		if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('pagehide', onPageHide);
	}
}

/**
 * Reset the offline durability state. Tests only.
 * @internal
 */
export function _resetOffline() {
	for (const hook of _resetHooks) hook();
	for (const scope of [..._scopeLockReleasers.keys()]) _releaseScopeLocks(scope);
	_removePageShowListener();
	_onRecoverHook = null;
	pageHidden = false;
	_closeReplies();
	_erasures = new WeakMap();
	_scope = _newScope();
	_retiredScopes.clear();
	_reportingDrops = false;
	_dropsToReport = [];
	_lost.clear();
	_unheardWarned = false;
	_writes = new WeakMap();
	_pendingStore.set(0);
	_uploadingStore.set(false);
}
