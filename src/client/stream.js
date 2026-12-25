// @ts-check
import * as _adapterClient from 'svelte-adapter-uws/client';
import { MAX_RPC_BATCH_CALLS, STREAM_BATCH_BYTES } from '../shared/rpc-limits.js';
import { isPlainObject, isValidSourceGapNotice } from '../shared/source-gap.js';
const _NO_OPTIMISTIC_KEY = /* @__PURE__ */ Symbol('no optimistic key');

// The adapter sends the wire unsubscribe when its final local subscription
// is released, including managed topics. Keep an adapter ref while a stream
// or an in-flight subscribe still owns the server membership, so releasing
// the data listener cannot race a later subscribe answer. The adapter also
// counts consumers outside this module and owns the single wire release.
//
// A release frame must never overtake a subscribe the server is still
// handling. The server names a request's wire topic (its attach frame) before
// it answers the subscribe, so an unsubscribe for that topic processed in
// between would either leave the subscription with nothing left to release it
// or cut the subscription of a stream about to bind the topic. Until a sent
// subscribe is named it could be for any topic, so releases wait while one a
// stream still waits for is outstanding, each for at most one RPC timeout;
// once named, the stream that sent it holds a ref on the topic, which keeps
// any other release for it off the wire. A request no stream waits for any
// more is not waited on: its orphan record releases what it subscribed after
// its answer. A page request (`loadMore`) subscribes the socket again too,
// and holds the stream's topic until it is answered.
/** @type {Map<string, { count: number, listeners: number, release: (() => void) | null }>} managed adapter refs */
const _managedTopicRefs = /* @__PURE__ */ new Map();

/** @type {number} Live stream subscribes on the wire whose topic the server has not named yet */
let _unnamedSubscribes = 0;

/** @type {Array<{ topic: string, at: number }>} releases waiting for `_unnamedSubscribes` to drain, oldest first */
const _waitingReleases = [];

/** @type {ReturnType<typeof setTimeout> | null} Sends the oldest waiting release once it has waited a full timeout */
let _waitingTimer = null;

function _managedRefAcquire(t) {
	const held = _managedTopicRefs.get(t);
	if (held) { held.count++; return; }
	_adapterClient.setTopicManaged(t);
	const release = _conn().on(t).subscribe(() => {});
	_managedTopicRefs.set(t, { count: 1, listeners: 0, release });
}

/**
 * A live data listener can hold the adapter membership itself. Transfer the
 * reference after attaching it, and restore an idle listener before the
 * last data listener leaves if an owner still needs the subscription.
 * @param {string} topic
 * @param {(envelope: any) => void} fn
 */
function _listenToTopic(topic, fn) {
	const held = _managedTopicRefs.get(topic);
	const stop = _conn().on(topic).subscribe(fn);
	// The store can synchronously replay its last value during subscribe.
	if (!held || _managedTopicRefs.get(topic) !== held) return stop;
	held.listeners++;
	if (held.release) {
		const release = held.release;
		held.release = null;
		release();
	}
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (--held.listeners === 0 && _managedTopicRefs.get(topic) === held) {
			held.release = _conn().on(topic).subscribe(() => {});
		}
		stop();
	};
}

// Releasing the held adapter ref lets the adapter send the unsubscribe once
// its last consumer leaves. A live unnamed subscribe delays that release.
function _sendManagedRelease(releasedTopic) {
	if (_unnamedSubscribes > 0) {
		// Whichever of those subscribes ends first re-checks the wait and arms
		// the deadline (each ends within a timeout of being sent).
		_waitingReleases.push({ topic: releasedTopic, at: monotonicNow() });
		return;
	}
	_releaseManagedRef(releasedTopic);
}

function _releaseManagedRef(releasedTopic) {
	const held = _managedTopicRefs.get(releasedTopic);
	if (!held || --held.count > 0) return;
	_managedTopicRefs.delete(releasedTopic);
	held.release?.();
}

function _armWaitingTimer() {
	const wait = _waitingReleases[0].at + _getTimeout() - monotonicNow();
	_waitingTimer = setTimer(() => {
		_waitingTimer = null;
		_releaseWaiting();
	}, wait > 0 ? wait : 0);
}

/**
 * Send the waiting releases once no live subscribe is unnamed, and any that
 * has waited a full timeout regardless: subscribes that keep overlapping
 * must not hold a release back for good. A release sent at its deadline can
 * still reach the server ahead of a subscribe to its topic sent in the last
 * round-trip before it; that is what bounding the wait costs.
 */
function _releaseWaiting() {
	if (_waitingReleases.length === 0) return;
	let due = _waitingReleases.length;
	if (_unnamedSubscribes > 0) {
		const since = monotonicNow() - _getTimeout();
		due = 0;
		while (due < _waitingReleases.length && _waitingReleases[due].at <= since) due++;
	}
	const out = _waitingReleases.splice(0, due);
	if (_waitingTimer !== null && (out.length > 0 || _waitingReleases.length === 0)) {
		clearTimer(_waitingTimer);
		_waitingTimer = null;
	}
	if (_waitingReleases.length > 0 && _waitingTimer === null) _armWaitingTimer();
	for (const w of out) _releaseManagedRef(w.topic);
}

/**
 * A stream subscribe request from the moment it is queued until nobody waits
 * for its answer. `state` is 'queued' (in the microtask batch), 'sent', or
 * 'done' (answered, failed, withdrawn before the batch went out, or handed to
 * an orphan record); `topic` is the wire topic once the server names it.
 * @typedef {{ request: any, state: 'queued' | 'sent' | 'done', topic: string | null }} SubscribeTicket
 */

/**
 * The server named a sent request's wire topic.
 * @param {SubscribeTicket} ticket
 * @param {string} namedTopic
 */
function _subscribeNamed(ticket, namedTopic) {
	if (ticket.topic !== null) return;
	ticket.topic = namedTopic;
	if (ticket.state === 'sent') {
		_unnamedSubscribes--;
		_releaseWaiting();
	}
}

/**
 * Its stream no longer waits for the request: answered, failed, or handed to
 * an orphan record.
 * @param {SubscribeTicket} ticket
 */
function _subscribeDone(ticket) {
	const unnamed = ticket.state === 'sent' && ticket.topic === null;
	ticket.state = 'done';
	if (unnamed) {
		_unnamedSubscribes--;
		_releaseWaiting();
	}
}

/**
 * Keep answering a subscribe (or a `loadMore` page, which subscribes too)
 * whose stream stopped waiting for it: released, timed out, or superseded by
 * a newer subscribe. The server may still subscribe the socket, and nothing
 * else would release that before the socket closes. When the answer arrives,
 * the topic it names is released, and so is the ref the stream handed over
 * with the request; while another local stream holds the topic the release
 * stays off the wire. Without an answer the record gives up one timeout
 * after the socket is up, releasing the topic the attach frame named, if any.
 *
 * A request never named when the socket drops may still be in the adapter's
 * send queue, which goes out on the next open, so on a disconnect such a
 * record lets go of the handed-over ref (a subscription of the dropped
 * socket) and parks until the socket is back. `parked` creates it that way,
 * for a request the disconnect itself rejected. On a connection closed for
 * good ('failed') nothing is kept.
 * @param {string} id
 * @param {SubscribeTicket} ticket
 * @param {string | null} heldTopic - managed ref taken over from the stream
 * @param {boolean} [parked]
 * @param {number} [timeout] - how long to wait for the answer once the socket
 *   is up: the stream's own budget, the RPC timeout when it declares none
 */
function _orphanSubscribe(id, ticket, heldTopic, parked, timeout) {
	_subscribeDone(ticket);
	const prev = pending.get(id);
	if (prev && prev.timer) clearTimer(prev.timer);
	/** @param {any} answeredTopic */
	const release = (answeredTopic) => {
		if (typeof answeredTopic === 'string') {
			_managedRefAcquire(answeredTopic);
			_sendManagedRelease(answeredTopic);
		}
		if (heldTopic) _sendManagedRelease(heldTopic);
	};
	const record = new PendingEntry(
		/** @param {any} response */
		(response) => {
			release(response && response.topic);
		},
		/** @param {any} err */
		(err) => {
			if (err && err.code === 'DISCONNECTED' && ticket.topic === null) park();
			else release(null);
		},
		null,
		false,
		false,
		true,
		/** @param {string | null | undefined} namedTopic */
		(namedTopic) => {
			if (namedTopic && ticket.topic === null) ticket.topic = namedTopic;
		},
		/** The socket came back up: start waiting for the answer. */
		() => {
			if (record.timer === null && pending.get(id) === record) arm();
		}
	);
	const arm = () => {
		record.timer = setTimer(() => {
			record.timer = null;
			if (pending.get(id) === record) pending.delete(id);
			release(ticket.topic);
		}, timeout ?? _getTimeout());
	};
	const park = () => {
		record.timer = null;
		// The handed-over ref named a subscription of the dropped socket; only
		// the answer to a request still queued can subscribe again.
		if (heldTopic) _sendManagedRelease(heldTopic);
		heldTopic = null;
		// The disconnect loop deleted the entry before rejecting it; re-adding
		// it while that loop runs would have it rejected again. A connection
		// closed for good sends nothing more and answers nothing.
		microtask(() => {
			if (!clientState.terminated) pending.set(id, record);
		});
	};
	if (parked) {
		park();
		return;
	}
	if (clientState.terminated) {
		pending.delete(id);
		release(null);
		return;
	}
	pending.set(id, record);
	if (clientState.socketUp) arm();
}
import { derived, writable } from 'svelte/store';
import { _withCurrent, _peekCurrent, _hasCurrent, _currentVersion, _fromStore, _sampleCurrent, _notifyCurrent, _untrack } from './current.js';
import { assert } from '../shared/assert.js';
import { mergeKeyField, rebuildIndex, dedupeRows, isPage, isStaleRow, limitRows, prepareRows } from '../shared/merge.js';
import { sanitizeRowData, hasReservedKey } from '../shared/safe-assign.js';
import { now, monotonicNow, randomFloat, setTimer, clearTimer, microtask } from '../client-runtime.js';
import { createJitterDispatch } from './jitter-dispatch.js';
import { createManualRollbacks, settleHandle } from './manual-rollback.js';
import { envelopeWeight, WAITING_WEIGHT_MAX } from './payload-weight.js';

const _MAX_SAFE_RANK = 9007199254740000;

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

/**
 * Order-preserving key-to-position index for CRUD streams.
 * Assigns each inserted row a strictly increasing (append) or decreasing (prepend)
 * integer rank stored in a parallel Float64Array, while `map` stores `key -> rank`.
 * Deleting or evicting rows shifts the flat typed rank array via native memmove
 * (`copyWithin`) without touching `map`, eliminating O(N) hash-table reindexing.
 * Lookups resolve in O(1) when the rank range is contiguous, and O(log N) binary
 * search otherwise.
 */
class CrudIndex {
	/** @param {number} [capacity] @param {Map<any, number> | null} [map] */
	constructor(capacity = 16, map = null) {
		/** @type {Map<any, number>} */
		this.map = map ?? new Map();
		/** @type {Float64Array} */
		this.ranks = new Float64Array(capacity);
		this.len = 0;
		this.minRank = 0;
		this.maxRank = -1;
		this.hasDuplicates = false;
		this.hasMissing = false;
	}

	get size() {
		return this.map.size;
	}

	/** @param {any} k */
	has(k) {
		return this.map.has(k);
	}

	/** @param {any} k @returns {number | undefined} */
	get(k) {
		const rank = this.map.get(k);
		if (rank === undefined) return undefined;
		const len = this.len;
		if (len === 0 || rank < this.minRank || rank > this.maxRank) return undefined;
		if (len === this.maxRank - this.minRank + 1) return rank - this.minRank;
		const ranks = this.ranks;
		let lo = 0;
		let hi = len - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const v = ranks[mid];
			if (v < rank) lo = mid + 1;
			else if (v > rank) hi = mid - 1;
			else return mid;
		}
		return undefined;
	}

	clear() {
		this.map.clear();
		if (this.ranks.length > 256) this.ranks = new Float64Array(16);
		this.len = 0;
		this.minRank = 0;
		this.maxRank = -1;
		this.hasDuplicates = false;
		this.hasMissing = false;
	}

	_grow() {
		const next = new Float64Array(this.ranks.length * 2);
		next.set(this.ranks);
		this.ranks = next;
	}

	/** @param {any} rows @param {string} keyField */
	rebuild(rows, keyField) {
		this.map.clear();
		this.hasDuplicates = false;
		this.hasMissing = false;
		const n = Array.isArray(rows) ? rows.length : 0;
		if (this.ranks.length < n) {
			let cap = 16;
			while (cap < n) cap *= 2;
			this.ranks = new Float64Array(cap);
		}
		const ranks = this.ranks;
		for (let i = 0; i < n; i++) {
			ranks[i] = i;
			const item = rows[i];
			if (item != null && typeof item === 'object' && item[keyField] !== undefined) {
				const k = item[keyField];
				if (this.map.has(k)) this.hasDuplicates = true;
				this.map.set(k, i);
			} else {
				this.hasMissing = true;
			}
		}
		this.len = n;
		this.minRank = 0;
		this.maxRank = n - 1;
	}

	/** @param {any} k @param {any[]} rows @param {string} keyField */
	pushKey(k, rows, keyField) {
		if (this.maxRank >= _MAX_SAFE_RANK) {
			this.rebuild(rows, keyField);
			return;
		}
		const len = this.len;
		if (len === this.ranks.length) this._grow();
		const r = len === 0 ? (this.minRank = 0, this.maxRank = 0) : ++this.maxRank;
		this.ranks[len] = r;
		this.len = len + 1;
		this.map.set(k, r);
	}

	/** @param {any} k @param {any[]} rows @param {string} keyField */
	unshiftKey(k, rows, keyField) {
		if (this.minRank <= -_MAX_SAFE_RANK) {
			this.rebuild(rows, keyField);
			return;
		}
		const len = this.len;
		if (len === this.ranks.length) this._grow();
		const r = len === 0 ? (this.minRank = 0, this.maxRank = 0) : --this.minRank;
		if (len > 0) this.ranks.copyWithin(1, 0, len);
		this.ranks[0] = r;
		this.len = len + 1;
		this.map.set(k, r);
	}

	/** @param {number} idx @param {any} k */
	removeAt(idx, k) {
		this.map.delete(k);
		const last = this.len - 1;
		if (idx < last) this.ranks.copyWithin(idx, idx + 1, this.len);
		this.len = last;
		if (last === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[last - 1];
		}
	}

	/** @param {number} count */
	dropFront(count) {
		const rem = this.len - count;
		if (rem > 0) {
			this.ranks.copyWithin(0, count, this.len);
			this.len = rem;
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[rem - 1];
		} else {
			this.len = 0;
			this.minRank = 0;
			this.maxRank = -1;
		}
	}

	/** @param {number} maxLen */
	truncate(maxLen) {
		this.len = maxLen;
		if (maxLen === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = this.ranks[0];
			this.maxRank = this.ranks[maxLen - 1];
		}
	}

	/** @param {any[]} value @param {number} first @param {number} count */
	compact(value, first, count) {
		const ranks = this.ranks;
		const n = value.length;
		if (count === 1) {
			value.splice(first, 1);
			const last = n - 1;
			if (first < last) ranks.copyWithin(first, first + 1, n);
			this.len = last;
			if (last === 0) {
				this.minRank = 0;
				this.maxRank = -1;
			} else {
				this.minRank = ranks[0];
				this.maxRank = ranks[last - 1];
			}
			return;
		}
		let w = first;
		for (let i = first + 1; i < n; i++) {
			const row = value[i];
			if (row === null) continue;
			value[w] = row;
			ranks[w++] = ranks[i];
		}
		value.length = w;
		this.len = w;
		if (w === 0) {
			this.minRank = 0;
			this.maxRank = -1;
		} else {
			this.minRank = ranks[0];
			this.maxRank = ranks[w - 1];
		}
	}

	clone() {
		const copy = new CrudIndex(Math.max(16, this.len), new Map(this.map));
		if (this.len > 0) copy.ranks.set(this.ranks.subarray(0, this.len));
		copy.len = this.len;
		copy.minRank = this.minRank;
		copy.maxRank = this.maxRank;
		copy.hasDuplicates = this.hasDuplicates;
		return copy;
	}

	/** @param {any} rows @param {string} keyField @returns {Map<any, number>} */
	toDenseMap(rows, keyField) {
		const m = new Map();
		if (Array.isArray(rows)) {
			for (let i = 0; i < rows.length; i++) {
				const item = rows[i];
				if (item != null && item[keyField] !== undefined) m.set(item[keyField], i);
			}
		}
		return m;
	}
}
import { _devtoolsStream, _devtoolsStreamEvent, _devtoolsStreamError } from './devtools-instrument.js';
import { formatTimeout } from './rpc-error.js';
import { clientState, RpcError, _isConnectionLoss, _IS_DEV, _useRAF, _nextId, PendingEntry, pending } from './internal-state.js';
import { _addInFlight, _removeInFlight } from './quiescence.js';
import { _conn, _closedForGoodNow, _explicitlyClosed, ensureListener, ensureDisconnectListener, ensureDenialsListener, _getTimeout, _getResumeGraceMs, _getResumeMaxCursorAgeMs, _registerTopicErrorSetter, _unregisterTopicErrorSetter } from './connection.js';
import { _maybeHintPublishRate } from './rpc.js';

/**
 * First-class reactive-stream primitive for Svelte 5 fine-grained reactivity:
 * wrap any store-shaped source (an object with `subscribe`, or a bare
 * subscribe function) into a `{ readonly current }` handle backed by Svelte's
 * `createSubscriber` protocol - only the `$derived` / template expressions
 * that actually READ `.current` re-evaluate when the source updates, and the
 * upstream subscription starts on first read and stops when the last reader's
 * effect tears down.
 *
 * Implemented over `svelte/store`'s `fromStore`, which drives
 * `createSubscriber` internally on Svelte 5.7+ - routing through the store
 * module (a namespace import whose missing exports become `undefined`, not
 * module-load errors) is what keeps this file loadable under the `^4 || ^5`
 * peer range while `svelte/reactivity` itself only exists on 5. Under Svelte
 * 4 this throws with guidance; the `{ subscribe }` store contract is the
 * version-portable baseline.
 *
 * Realtime stores already have `.current` and are returned unchanged.
 * Foreign stores follow fromStore semantics, including a temporary
 * subscription when read outside a reaction.
 *
 * @param {{ subscribe: (fn: (value: any) => void) => (() => void) } | ((fn: (value: any) => void) => (() => void))} source
 * @returns {{ readonly current: any }}
 */
export function createReactiveStream(source) {
	if (_hasCurrent(source)) return source;
	if (typeof _fromStore !== 'function') {
		throw new Error(
			'[svelte-realtime] createReactiveStream requires Svelte 5 for foreign stores (svelte/store does not export fromStore)'
		);
	}
	const store = typeof source === 'function' ? { subscribe: source } : source;
	if (!store || typeof store.subscribe !== 'function') {
		throw new Error('[svelte-realtime] createReactiveStream requires a store ({ subscribe }) or a subscribe function');
	}
	return _fromStore(/** @type {any} */ (store));
}

/**
 * Microtask-batched stream subscribe RPCs.
 * Coalesces subscribe RPCs within one microtask into bounded batch frames.
 * @type {Array<any> | null}
 */
let _subscribeBatch = null;

/**
 * Publishers remembered per cursor key, or per presence key and field. Every
 * reconnect of one identity publishes under a fresh publisher id, so a
 * long-lived entry accumulates them; only the most recently active can still
 * have a frame in flight, so the least recently active is forgotten first.
 */
const _ORDER_MARKS_MAX = 4;
const _PRESENCE_FIELD_ORDER_MAX = 128;

/** Frames retained between early topic attachment and its subscribe answer. */
const _PRE_ANSWER_MAX = 1024;

// How long a missing number may take before the stream asks for it. The relay
// itself gives a frame up after five seconds.
const _HOLE_WAIT_MS = 150;
const _HOLE_WAIT_MAX_MS = 2400;

// Compare decoded JSON values for hydration and repeated numbered events.
// Object member order does not affect the payload. Page data still holds the
// dates and undefined fields that a stream receives as ISO strings and not at all.
function sameData(a, b, depth = 0) {
	if (a === b) return true;
	if (a instanceof Date) a = a.toJSON();
	if (b instanceof Date) b = b.toJSON();
	if (a === b) return true;
	if (depth > 100 || Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		if (a.length !== b.length) return false;
	} else if (!isPlainObject(a) || !isPlainObject(b)) return false;
	let shared = 0;
	for (const name of Object.keys(a)) {
		if (Object.hasOwn(b, name)) {
			shared++;
			if (!sameData(a[name], b[name], depth + 1)) return false;
		} else if (a[name] !== undefined) return false;
	}
	const names = Object.keys(b);
	return names.length === shared || names.every(name => b[name] === undefined || Object.hasOwn(a, name));
}
// A burst gets one immediate recovery. Repeated bursts back off, then stop.
const _PRE_ANSWER_RETRY_DELAYS = [0, 100, 200];

/**
 * Does a replay answer from the buffer continue a resume from `cursor`? Its
 * entries must run on from the cursor without a hole in the same generation,
 * all the way to the returned sequence. A cold flag can seed its full value
 * without a cursor.
 * @param {any} response
 * @param {{seq?: number, epoch?: number}} request
 */
function _replayContinues(response, { seq, epoch }) {
	if (seq === undefined) return true;
	if (!Number.isSafeInteger(epoch) || response.epoch !== epoch || !Array.isArray(response.data)) return false;
	if (!Number.isSafeInteger(response.seq) || response.seq - seq !== response.data.length) return false;
	return response.data.every((entry, index) => entry?.seq === seq + index + 1);
}

/**
 * Does a cursor / presence-field frame carry an ordering token? `_p` names the
 * publishing connection and `_n` counts that connection's publishes.
 * @param {any} data
 */
function _isOrdered(data) {
	return typeof data._p === 'string' && typeof data._n === 'number';
}

/**
 * Would `next` replace `prev` for the same cursor key when applied right after
 * it? Unordered samples always do; ordered ones when the same publisher sent a
 * newer one.
 * @param {any} prev @param {any} next
 */
function _sameCursorPublisher(prev, next) {
	const ordered = _isOrdered(prev);
	if (ordered !== _isOrdered(next)) return false;
	return !ordered || (prev._p === next._p && next._n > prev._n);
}

/**
 * Admit an ordered frame unless its publisher has already delivered this
 * sequence or a later one, and record it as that publisher's newest. Frames
 * from different publishers are never ordered against each other: no clock is
 * shared between two connections, or between the replicas behind them, that
 * could decide it, so they apply in arrival order.
 * @param {Map<string, number>} marks
 * @param {any} data
 * @returns {boolean} false when the frame is superseded
 */
function _admitOrdered(marks, data) {
	const p = data._p;
	const seen = marks.get(p);
	if (seen !== undefined) {
		if (data._n <= seen) return false;
		if (marks.size > 1) marks.delete(p);
	} else if (marks.size >= _ORDER_MARKS_MAX) {
		marks.delete(marks.keys().next().value);
	}
	marks.set(p, data._n);
	return true;
}

// Publish at least once per batch in a tab whose animation callbacks stop.
const _FRAME_PUBLISH_MAX = 1024;
// Hidden tabs suspend animation frames in Chromium and WebKit; publish pending
// updates on a one-second timer while `document.hidden` is true instead.
const _HIDDEN_FLUSH_MS = 1000;
// Cursor traffic arrives in bursts. Fold a short foreground batch together.
// Once rendering falls behind, fold the remaining arrivals individually.
const _CURSOR_BATCH_MAX = 256;
const _CURSOR_BATCH_MS = 100;

/** @type {Set<() => void>} */
const _visibilityWaiters = /* @__PURE__ */ new Set();
/** @type {Document | null} */
let _visibilityDoc = null;

function _isDocumentHidden() {
	return typeof document !== 'undefined' && document.hidden === true;
}

function _onVisibilityChange() {
	for (const notify of [..._visibilityWaiters]) notify();
}

/** @param {() => void} fn */
function _watchVisibility(fn) {
	_visibilityWaiters.add(fn);
	if (_visibilityDoc !== null && (typeof document === 'undefined' || _visibilityDoc !== document)) {
		if (typeof _visibilityDoc.removeEventListener === 'function') {
			_visibilityDoc.removeEventListener('visibilitychange', _onVisibilityChange);
		}
		_visibilityDoc = null;
	}
	if (_visibilityDoc === null && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
		_visibilityDoc = document;
		_visibilityDoc.addEventListener('visibilitychange', _onVisibilityChange);
	}
}

/** @param {() => void} fn */
function _unwatchVisibility(fn) {
	_visibilityWaiters.delete(fn);
	if (_visibilityWaiters.size === 0 && _visibilityDoc !== null) {
		if (typeof _visibilityDoc.removeEventListener === 'function') {
			_visibilityDoc.removeEventListener('visibilitychange', _onVisibilityChange);
		}
		_visibilityDoc = null;
	}
}

/**
 * Report an error thrown while applying received frames: by one frame's merge,
 * whose neighbors still apply as each would on its own outside a browser.
 * @param {unknown} err
 */
function _reportFrameError(err) {
	if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
	else console.error('[svelte-realtime] stream event:', err);
}

/**
 * Queue a stream subscribe RPC to be sent in a batch within the current microtask.
 * If only one request queues, it's sent as a single frame (no batch overhead).
 * @param {SubscribeTicket} ticket
 */
function _batchedSubscribe(ticket) {
	if (!_subscribeBatch) {
		_subscribeBatch = [];
		microtask(_flushSubscribeBatch);
	}
	_subscribeBatch.push(ticket);
}

/** Bound JSON primitive bytes without calling application toJSON/getters. */
function _primitiveJsonBound(value) {
	if (typeof value === 'string') return value.length * 6 + 2;
	if (typeof value === 'number') return 25;
	if (value === null || value === undefined) return 4;
	if (typeof value === 'boolean') return 5;
	return Infinity;
}

/** Complex arguments travel alone so measuring them cannot serialize twice. */
function _subscribeByteBound(request) {
	let bytes = 128 + _primitiveJsonBound(request.rpc) + _primitiveJsonBound(request.id)
		+ _primitiveJsonBound(request.seq) + _primitiveJsonBound(request.version) + _primitiveJsonBound(request.schemaVersion);
	for (const arg of request.args) {
		bytes += _primitiveJsonBound(arg) + 1;
		if (bytes > STREAM_BATCH_BYTES) break;
	}
	return bytes;
}

function _sendSubscribeRange(conn, requests, start, end) {
	if (end <= start) return;
	conn.sendQueued(end - start === 1 ? requests[start]
		: { batch: start === 0 && end === requests.length ? requests : requests.slice(start, end) });
}

/** @type {number} Streams whose last subscriber left and whose cleanup microtask has not run yet */
let _cleanupsPending = 0;

/** @param {boolean} [deferred] */
function _flushSubscribeBatch(deferred) {
	// A stream released in the same tick cleans up in a microtask queued
	// before this one ran: one more hop lets its release frame go out ahead
	// of these subscribes (a room switch leaves the old room before it joins
	// the new one).
	if (_cleanupsPending > 0 && !deferred) {
		microtask(() => _flushSubscribeBatch(true));
		return;
	}
	const queued = _subscribeBatch;
	_subscribeBatch = null;
	if (!queued) return;
	/** @type {any[]} */
	const requests = [];
	for (const ticket of queued) {
		// Settled before the batch went out: its stream let go of it (a
		// subscribe and unsubscribe in one tick, as `get(store)` does), or a
		// disconnect rejected it. The server never sees it.
		if (ticket.state !== 'queued') continue;
		ticket.state = 'sent';
		_unnamedSubscribes++;
		requests.push(ticket.request);
	}
	if (requests.length === 0) return;
	const conn = _conn();
	if (requests.length === 1) {
		conn.sendQueued(requests[0]);
		return;
	}
	// A split can land between a room's data stream and its :owner or
	// :presence subscribe, which the server pairs within one frame; that
	// pairing is soft, and the joiner's own join corrects its view.
	let start = 0;
	let bytes = 11; // {"batch":[]} plus one comma per following entry.
	for (let i = 0; i < requests.length; i++) {
		const bound = _subscribeByteBound(requests[i]);
		if (i > start && (i - start === MAX_RPC_BATCH_CALLS || bytes + bound + 1 > STREAM_BATCH_BYTES)) {
			_sendSubscribeRange(conn, requests, start, i);
			start = i;
			bytes = 11;
		}
		bytes += bound + (i > start ? 1 : 0);
		if (bound > STREAM_BATCH_BYTES) {
			// Keep the transport's existing individual-request size contract.
			_sendSubscribeRange(conn, requests, i, i + 1);
			start = i + 1;
			bytes = 11;
		}
	}
	_sendSubscribeRange(conn, requests, start, requests.length);
}

/** @type {Map<string, { store: any, refCount: number }>} */
const _streamCache = /* @__PURE__ */ new Map();

/** Hard cap on cached stream instances to prevent memory exhaustion */
const _STREAM_CACHE_MAX = 1000;

/** Overflow dedupe for currently-live stores that couldn't fit in the main cache */
const _streamOverflow = /* @__PURE__ */ new Map();

/** Set of cache keys with zero refCount, for O(1) eviction instead of full scan */
const _evictable = /* @__PURE__ */ new Set();

/**
 * Create a reactive stream store for a given path.
 * Used by generated client stubs.
 *
 * When `dynamicArgs` is provided, returns a factory function that creates
 * cached store instances keyed by serialized args.
 *
 * @param {string} path - e.g. 'chat/messages'
 * @param {{ timeout?: number, merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor', key?: string, prepend?: boolean, max?: number, pendingDelay?: number }} [options]
 * @param {boolean} [isDynamic] - If true, returns a function that accepts args
 * @returns {import('svelte/store').Readable<any> | ((...args: any[]) => import('svelte/store').Readable<any>)}
 */
/* @__NO_SIDE_EFFECTS__ */ export function __stream(path, options, isDynamic) {
	if (isDynamic) {
		// Escape control characters once so a path cannot end inside an argument tag.
		const prefix = JSON.stringify(path).slice(1, -1);
		const stringPrefix = prefix + '\x01';
		const numberPrefix = prefix + '\x02';
		const jsonPrefix = prefix + '\0';
		const dynamicStream = function dynamicStream(...args) {
			let cacheKey;
			if (args.length === 1) {
				const arg = args[0];
				if (typeof arg === 'number') cacheKey = numberPrefix + arg;
					else if (typeof arg === 'string') cacheKey = stringPrefix + arg;
				else if (arg === undefined) cacheKey = prefix + '\x03';
			}
			cacheKey ??= jsonPrefix + JSON.stringify(args);
			const cached = _streamCache.get(cacheKey);
			if (cached) return cached.store;

			// Check overflow dedupe for active stores that didn't fit in the main cache
			const overflow = _streamOverflow.get(cacheKey);
			if (overflow) return overflow.store;

			const store = _createStream(path, options, args);
			const rawSubscribe = store.subscribe.bind(store);

			if (_streamCache.size >= _STREAM_CACHE_MAX) {
				for (const k of _evictable) {
					_streamCache.delete(k);
					_evictable.delete(k);
					if (_streamCache.size < _STREAM_CACHE_MAX) break;
				}
			}

			if (_streamCache.size < _STREAM_CACHE_MAX) {
				_streamCache.set(cacheKey, { store, refCount: 0 });
				_evictable.add(cacheKey);
			} else {
				if (_streamOverflow.size >= _STREAM_CACHE_MAX) {
					for (const [k, e] of _streamOverflow) {
						if (e.refCount <= 0) { _streamOverflow.delete(k); break; }
					}
				}
				_streamOverflow.set(cacheKey, { store, refCount: 0 });
			}

			function releaseCacheRef() {
				const mainEntry = _streamCache.get(cacheKey);
				if (mainEntry && mainEntry.store === store && --mainEntry.refCount <= 0) {
					_evictable.add(cacheKey);
				}
				const overflowEntry = _streamOverflow.get(cacheKey);
				if (overflowEntry && overflowEntry.store === store && --overflowEntry.refCount <= 0) {
					_streamOverflow.delete(cacheKey);
				}
			}

			store.subscribe = function cachedSubscribe(fn) {
				const mainEntry = _streamCache.get(cacheKey);
				if (mainEntry && mainEntry.store === store) {
					mainEntry.refCount++;
					_evictable.delete(cacheKey);
				}
				const overflowEntry = _streamOverflow.get(cacheKey);
				if (overflowEntry && overflowEntry.store === store) overflowEntry.refCount++;

				let unsub;
				try {
					unsub = rawSubscribe(fn);
				} catch (err) {
					releaseCacheRef();
					throw err;
				}
				return () => {
					if (!unsub) return;
					const release = unsub;
					unsub = null;
					release();
					releaseCacheRef();
				};
			};

			return store;
		};
		// Stamp metadata so test-affordances like `subscribeAt` (from
		// `svelte-realtime/testing/client`) can construct a parallel store
		// at a chosen `schemaVersion` without needing the user to pass
		// the path string by hand.
		/** @type {any} */ (dynamicStream).__streamPath = path;
		/** @type {any} */ (dynamicStream).__streamOptions = options;
		/** @type {any} */ (dynamicStream).__streamIsDynamic = true;
		return dynamicStream;
	}
	return _createStream(path, options);
}

/**
 * Test/demo affordance: create a parallel stream store at a chosen
 * client-side `schemaVersion`. Walks the same wire path as a real
 * subscribe - the server sees a normal `subscribe { schemaVersion }`
 * envelope, runs its registered migrate chain forward to the current
 * server version, and returns the migrated payload, which this store
 * renders. Used by `svelte-realtime/testing/client`'s `subscribeAt`; not
 * a production primitive.
 *
 * @internal
 * @param {string} path
 * @param {any} options
 * @param {any[] | undefined} dynamicArgs
 * @param {number | undefined} schemaVersion
 * @returns {import('svelte/store').Readable<any>}
 */
export function _createStreamAtSchemaVersion(path, options, dynamicArgs, schemaVersion) {
	return _createStream(path, options, dynamicArgs, schemaVersion);
}

/**
 * Wrap a subscribable in a `{ subscribe, rune, map }` object whose `.map()`
 * projects per-item over the source's array (the
 * `($source ?? []).map(fn)` semantic).
 *
 * Lifecycle: lazy. Source is subscribed on first downstream consumer and
 * unsubscribed on the last; the projection is recomputed per emission.
 *
 * Used by `StreamStore.map()` and chained from the returned mapped store
 * itself (so `stream.map(a).map(b).current` composes cleanly).
 *
 * @template T, U
 * @param {{ subscribe: (fn: (v: any) => void) => () => void }} source
 * @param {(item: T) => U} fn
 * @returns {{ subscribe: (fn: (v: U[]) => void) => () => void, rune: () => { readonly current: U[] }, map: <V>(g: (item: U) => V) => any }}
 */
function _createMappedStore(source, fn) {
	let initialized = false;
	let sourceVersion;
	let current;
	const project = (v) => {
		if (v == null) return [];
		if (Array.isArray(v)) return v.map(fn);
		if (_IS_DEV) {
			const tname = typeof v === 'object' ? (v.constructor?.name || 'object') : typeof v;
			console.warn(
				`[svelte-realtime] .map() expects an array source; got ${tname}.\n  See: https://svti.me/merge`
			);
		}
		return [];
	};
	const snapshot = (value) => {
		// A prior subscriber can replace the source while Svelte is draining
		// an older notification. Deliver that value without caching it under
		// the newer snapshot token.
		if (value !== _peekCurrent(source)) return project(value);
		const version = _currentVersion(source);
		if (!initialized || version !== sourceVersion) {
			current = project(value);
			sourceVersion = version;
			initialized = true;
		}
		return current;
	};
	const out = derived(source, snapshot);
	return _withCurrent({
		subscribe: out.subscribe,
		rune() {
			return createReactiveStream(this);
		},
		map(g) {
			if (typeof g !== 'function') {
				throw new Error('[svelte-realtime] .map(fn): fn must be a function');
			}
			return _createMappedStore(this, g);
		}
	}, () => snapshot(_peekCurrent(source)), () => _currentVersion(source));
}

/**
 * @param {string} path
 * @param {{ timeout?: number, merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor', key?: string, prepend?: boolean, max?: number, pendingDelay?: number }} [options]
 * @param {any[]} [dynamicArgs]
 * @returns {any}
 */
/**
 * @param {string} path
 * @param {any} [options]
 * @param {any[]} [dynamicArgs]
 * @param {number} [initialSchemaVersion] Test/demo affordance: pre-seed
 *   the closure-local `_schemaVersion` so the very first subscribe
 *   envelope carries it. Production code never sets this; only the
 *   `subscribeAt` helper from `svelte-realtime/testing/client`.
 */
function _createStream(path, options, dynamicArgs, initialSchemaVersion) {
	// A budget the function declares outlasts the app-wide RPC timeout.
	const _streamTimeout = () => options?.timeout ?? _getTimeout();
	const pendingDelay = options?.pendingDelay ?? 100;
	if (!Number.isInteger(pendingDelay) || pendingDelay < 0 || pendingDelay > 2147483647) {
		throw new RangeError('[svelte-realtime] pendingDelay must be an integer from 0 to 2147483647');
	}
	let merge = options?.merge || 'crud';
	let key = options?.key || 'id';
	let prepend = options?.prepend || false;
	let _configuredMax = options?.max || (merge === 'latest' ? 50 : 0);
	let max = _configuredMax;
	/** @type {string | null} the crud field that orders writes to one row */
	let rowVersion = options?.rowVersion || null;

	/** @type {any} */
	let currentValue;
	let sessionEpoch = clientState.closedEpoch;
	const store = writable(undefined);
	let currentVersion = 0;
	const setValue = store.set;
	store.set = value => {
		currentVersion++;
		try { setValue(value); } finally { _notifyCurrent(stream); }
	};

	/** @type {RpcError | null} */
	let _error = null;
	const _errorStore = writable(null);

	/** @type {'loading' | 'connected' | 'reconnecting' | 'error'} */
	let _status = 'loading';
	const _statusStore = writable(/** @type {'loading' | 'connected' | 'reconnecting' | 'error'} */ ('loading'));

	// The per-subscription attach lifecycle, distinct from `status` (a health
	// projection): initialized -> attaching -> attached -> detached | failed.
	// `attaching` covers every in-flight subscribe envelope (first attach,
	// reconnect, resume); `attached` means the server confirmed the
	// subscription (the loader response IS the ack - no separate frame
	// exists on the wire); `detached` means the WS handles are released
	// (explicit detach() or the resume-grace release); `failed` tracks the
	// error state until a retry re-enters `attaching`.
	/** @type {'initialized' | 'attaching' | 'attached' | 'detached' | 'failed'} */
	let _phase = 'initialized';
	const _phaseStore = writable(/** @type {'initialized' | 'attaching' | 'attached' | 'detached' | 'failed'} */ ('initialized'));

	let _attachStarted = 0;
	let _pending = false;
	let _pendingSubCount = 0;
	// Only observed indicators allocate a timer; health remains immediate.
	/** @type {import('svelte/store').Readable<boolean> | undefined} */
	let _pendingStore;
	function _subscribePending(fn) {
		_pendingStore ??= derived(_phaseStore, (phase, set) => {
			if (phase !== 'attaching' || typeof window === 'undefined') {
				_pending = false;
				set(false);
				return;
			}
			const remaining = pendingDelay - (monotonicNow() - _attachStarted);
			if (remaining <= 0) {
				_pending = true;
				set(true);
				return;
			}
			_pending = false;
			set(false);
			const timer = setTimer(() => {
				if (_phase !== 'attaching') return;
				_pending = true;
				set(true);
			}, Math.ceil(remaining));
			return () => clearTimer(timer);
		}, false);
		let unsubscribed = false;
		let initial = true;
		let initialValue = false;
		let unsub;
		_pendingSubCount++;
		try {
			unsub = _pendingStore.subscribe(v => {
				if (initial) {
					initialValue = v;
					return;
				}
				fn(v);
			});
			initial = false;
			fn(initialValue);
		} catch (err) {
			unsubscribed = true;
			unsub?.();
			if (--_pendingSubCount === 0) _pending = false;
			throw err;
		}
		return () => {
			if (unsubscribed) return;
			unsubscribed = true;
			unsub();
			if (--_pendingSubCount === 0) _pending = false;
		};
	}

	function _setPhase(/** @type {'initialized' | 'attaching' | 'attached' | 'detached' | 'failed'} */ p) {
		if (_phase === p) return;
		_phase = p;
		if (p === 'attaching') {
			_attachStarted = monotonicNow();
			_pending = pendingDelay === 0 && typeof window !== 'undefined';
		} else {
			_pending = false;
			_hydratingPage = false;
		}
		_phaseStore.set(p);
	}

	function _setReconnecting() {
		if (_status === 'reconnecting') return;
		_status = 'reconnecting';
		_statusStore.set('reconnecting');
	}

	function _setError(/** @type {RpcError} */ err) {
		_error = err;
		_errorStore.set(err);
		// A drop may reject an in-flight resubscribe before the stream hears
		// the socket status. That attempt failed, but recovery continues.
		// Initial loads and server errors with the same code still fail.
		if (err.code === 'DISCONNECTED' && _isConnectionLoss(err) && subCount > 0
			&& (_status === 'connected' || _status === 'reconnecting')) {
			_setReconnecting();
		} else {
			_replaced = null;
			// The status store tells nobody about a second error in a row.
			if (_status === 'error') _trackInFlight(false);
			_status = 'error';
			_statusStore.set('error');
		}
		_setPhase('failed');
		_devtoolsStreamError(path, err);
	}

	function _clearError() {
		if (_error !== null) {
			_error = null;
			_errorStore.set(null);
			_devtoolsStreamError(path, null);
		}
	}

	/** @type {string | null} */
	let topic = null;

	/** @type {Array<{ event: string, data: any, seq?: number }>} */
	let buffer = [];
	// A negative weight means the pending answer cannot cover an overflow.
	let bufferWeight = 0;
	let folded = false;
	// Coalescing must not turn a gap or generation reset into an apparent
	// continuation, or erase the proof that a numbered run was contiguous.
	/** @type {number | undefined} */
	let firstBufferedSeq;
	/** @type {number | undefined} */
	let lastBufferedSeq;
	/** @type {number | undefined} */
	let bufferedEpoch;
	let mixedEpochs = false;
	let consecutive = true;
	/** @type {number[] | null} Weights of frames we might coalesce. */
	let frameWeights = null;
	/** @type {Map<any, number> | null} */
	let cursorSlots = null;
	let indexedCursors = 0;
	let measuring = false;

	function resetBuffer() {
		buffer = [];
		bufferWeight = 0;
		folded = false;
		firstBufferedSeq = lastBufferedSeq = undefined;
		bufferedEpoch = undefined;
		mixedEpochs = false;
		consecutive = true;
		frameWeights = null;
		cursorSlots = null;
		indexedCursors = 0;
	}

	function _loseBuffer() {
		buffer.length = 0;
		frameWeights = null;
		cursorSlots = null;
		indexedCursors = 0;
		bufferWeight = -1;
		_resnapshotOwed = true;
	}

	/**
	 * Preserve the first insertion position of each cursor key. Index the
	 * retained prefix once, so a full set of hot keys takes constant work
	 * per new sample. With row eviction only adjacent samples can combine.
	 * @param {typeof buffer} batch
	 * @param {number[]} weights
	 */
	function _foldCursorBuffer(batch, weights) {
		const slots = cursorSlots ??= new Map();
		let kept = indexedCursors;
		for (let i = kept; i < batch.length; i++) {
			const frame = batch[i];
			const whole = frame.event === 'set' || frame.event === 'refreshed';
			const key = whole ? undefined : frame.data?.key;
			const at = key === undefined ? undefined : slots.get(key);
			const replaces = at !== undefined && frame.event === 'update' &&
				_sameCursorPublisher(batch[at].data, frame.data);
			if (buffer !== batch || initialLoaded || bufferWeight < 0) return;
			if (replaces) {
				bufferWeight -= weights[at];
				batch[at] = frame;
				weights[at] = weights[i];
			} else {
				if (whole || max) slots.clear();
				if (key !== undefined) {
					if (frame.event === 'update') slots.set(key, kept);
					else slots.delete(key);
				}
				batch[kept] = frame;
				weights[kept++] = weights[i];
			}
		}
		batch.length = weights.length = indexedCursors = kept;
	}

	/** @param {{ event: string, data: any, seq?: number, epoch?: number }} envelope */
	function bufferBeforeAnswer(envelope) {
		if (bufferWeight < 0) return;
		const batch = buffer;
		const i = batch.length;
		if ((measuring && bufferWeight > WAITING_WEIGHT_MAX) || (i >= _PRE_ANSWER_MAX &&
			(measuring || !consecutive || mixedEpochs || (merge !== 'set' && merge !== 'latest' && merge !== 'cursor')))) {
			_loseBuffer();
			return;
		}
		// Reserve arrival order before inspecting a payload. A getter may
		// deliver another frame or settle this request synchronously.
		batch.push(envelope);
		const nested = measuring;
		measuring = true;
		try {
			const seq = envelope.seq;
			if (envelope.epoch !== undefined) {
				bufferedEpoch ??= envelope.epoch;
				if (bufferedEpoch !== envelope.epoch) mixedEpochs = true;
			}
			if (i === 0) firstBufferedSeq = seq;
			else if (lastBufferedSeq === undefined ? seq !== undefined : seq !== lastBufferedSeq + 1) consecutive = false;
			if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) consecutive = false;
			lastBufferedSeq = seq;
			const weight = envelopeWeight(envelope, WAITING_WEIGHT_MAX);
			if (buffer !== batch || initialLoaded || bufferWeight < 0) return;
			bufferWeight += weight;
			if (merge === 'latest' || merge === 'cursor') (frameWeights ??= [])[i] = weight;
			if (weight > WAITING_WEIGHT_MAX || (folded && (!consecutive || mixedEpochs))) { _loseBuffer(); return; }
			if (batch.length <= _PRE_ANSWER_MAX && bufferWeight <= WAITING_WEIGHT_MAX) return;

			// A pending local edit can observe intermediate confirmations.
			if (!nested && consecutive && !mixedEpochs && !_optimisticQueue.length && !_manualRollbacks) {
				if (merge === 'set' && batch.length === i + 1) {
					bufferWeight = weight;
					batch.length = 1;
					batch[0] = envelope;
				} else if (merge === 'latest' && frameWeights && max > 0 && batch.length > max) {
					const count = batch.length - max;
					for (let j = 0; j < count; j++) bufferWeight -= frameWeights[j];
					frameWeights.splice(0, count);
					batch.splice(0, count);
				} else if (merge === 'cursor' && frameWeights) {
					try { _foldCursorBuffer(batch, frameWeights); }
					catch { if (buffer === batch && !initialLoaded) _loseBuffer(); return; }
					if (buffer !== batch || initialLoaded || bufferWeight < 0) return;
				}
				if (buffer.length <= _PRE_ANSWER_MAX && bufferWeight <= WAITING_WEIGHT_MAX) {
					folded = true;
					return;
				}
			}
			_loseBuffer();
		} finally { measuring = nested; }
	}

	// Frames of the replay buffer's numbering that arrived ahead of their turn.
	// Two publishing replicas reach a client in either order, so the number in
	// between is usually still on its way through the relay.
	/** @type {Map<number, {frame: typeof buffer[number], weight: number}> | null} */
	let held = null;
	let heldWeight = 0;
	/** @type {any} */
	let holeTimer = null;
	// A relay slower than the wait makes every swap look like a loss. When a
	// number turns up after the stream asked for it, wait longer next time.
	let holeWait = _HOLE_WAIT_MS;
	let askedAfter = Infinity;

	function clearHeld() {
		if (holeTimer !== null) clearTimer(holeTimer);
		holeTimer = null;
		held = null;
		heldWeight = 0;
	}

	// A loaded stream that asks again from its cursor on an open socket. Frames
	// received since it stopped applying them wait in the pre-answer buffer.
	let resuming = false;
	let resumeRetries = 0;
	/** @type {any} */
	let resumeTimer = null;

	/**
	 * Ask again from the last number in order. The server sends what the buffer
	 * still holds after it and falls back to the loader when that is not enough.
	 */
	function _resumeFromCursor() {
		clearHeld();
		if (!subCount || !clientState.socketUp || _closedForGoodNow() || fetching || _gapTimer !== null || _overflowRetryTimer !== null) return;
		resuming = true;
		fetchAndSubscribe();
	}

	/**
	 * A busy server can refuse the question. The socket and the view are fine,
	 * so ask again later.
	 * @param {any} err
	 */
	function _retryResume(err) {
		if (!resuming || resumeRetries === 3 || !subCount || !clientState.socketUp || _closedForGoodNow() || _gapTimer !== null ||
			!['UNAVAILABLE', 'OVERLOADED', 'RATE_LIMITED', 'TIMEOUT'].includes(err?.code)) return false;
		resumeTimer = setTimer(() => {
			resumeTimer = null;
			_resumeFromCursor();
		}, 1000 * (1 << resumeRetries++) + randomFloat() * 1000);
		return true;
	}

	function _stopResume() {
		clearHeld();
		clearAsking();
		if (resumeTimer !== null) clearTimer(resumeTimer);
		resumeTimer = null;
		resumeRetries = 0;
		resuming = false;
	}

	/** Stop asking and go on from the cursor with what arrived meanwhile. */
	function _endResume() {
		const waited = resuming && bufferWeight >= 0 && _lastReplayEpoch !== undefined;
		_stopResume();
		if (!waited) return;
		const waiting = buffer;
		resetBuffer();
		initialLoaded = true;
		for (const frame of waiting) {
			if (_counted(frame, _lastReplayEpoch)) _receiveCounted(frame);
			else _jitter.dispatch(frame);
		}
		clearHeld();
	}

	/** @param {number | null} last the number in front of the hole */
	function _awaitHole(last) {
		holeTimer = setTimer(() => {
			holeTimer = null;
			if (held === null) return;
			// A busy stream closes one hole and opens the next. Only a hole
			// that stayed open for the whole wait is a lost frame.
			if (_lastSeq !== last) { _awaitHole(_lastSeq); return; }
			askedAfter = last ?? Infinity;
			_resumeFromCursor();
			// Clients of one server see the same hole at the same moment.
		}, holeWait * (1 + randomFloat()));
	}

	/** @param {typeof buffer[number]} frame @param {number} seq @param {number | null} last */
	function _holdAhead(frame, seq, last) {
		if (held?.has(seq)) return;
		const weight = envelopeWeight(frame, WAITING_WEIGHT_MAX);
		if (held?.size === _PRE_ANSWER_MAX || heldWeight + weight > WAITING_WEIGHT_MAX) {
			_resumeFromCursor();
			return;
		}
		(held ??= new Map()).set(seq, { frame, weight });
		heldWeight += weight;
		if (holeTimer === null) _awaitHole(last);
	}

	function _releaseHeld() {
		while (held !== null && _lastSeq !== null) {
			const next = _lastSeq + 1;
			const entry = held.get(next);
			if (!entry) return;
			held.delete(next);
			heldWeight -= entry.weight;
			if (held.size === 0) held = null;
			_lastSeq = next;
			_jitter.dispatch(entry.frame);
		}
	}

	// A frame published past the replay buffer carries its worker's generation
	// instead of the buffer's. It is displayed and leaves the cursor alone. The
	// first one of a generation asks the server once whether the buffer itself
	// started over: an incremental answer says no, a loader answer replaces the
	// view. Known ones never ask again. Keyed rows wait for that answer, since
	// rows of two generations must not meet in one view.
	/** @type {Set<number> | null} */
	let otherEpochs = null;
	/** @type {Set<number> | null} */
	let askingEpochs = null;
	/** @type {any} */
	let askTimer = null;

	function clearAsking() {
		if (askTimer !== null) clearTimer(askTimer);
		askTimer = askingEpochs = null;
	}

	/** @param {number} epoch */
	function _askEpoch(epoch) {
		if (otherEpochs?.has(epoch) || askingEpochs?.has(epoch) || askingEpochs?.size === 8) return;
		(askingEpochs ??= new Set()).add(epoch);
		if (merge === 'crud') { initialLoaded = false; resuming = true; }
		askTimer ??= setTimer(() => {
			askTimer = null;
			_resumeFromCursor();
		}, randomFloat() * 150);
	}

	/** The server named the buffer's generation after these frames arrived. @param {number} current */
	function _settleEpochs(current) {
		const asked = askingEpochs;
		clearAsking();
		if (asked) for (const epoch of asked) {
			if (otherEpochs?.size === 8) otherEpochs.delete(otherEpochs.values().next().value);
			(otherEpochs ??= new Set()).add(epoch);
		}
		otherEpochs?.delete(current);
	}

	/** Receive a live frame of a stream whose cursor counts the replay buffer. @param {any} envelope */
	function _receiveCounted(envelope) {
		const { seq, epoch } = envelope;
		if (epoch !== undefined && epoch !== _lastReplayEpoch) {
			_askEpoch(epoch);
			if (!initialLoaded) { bufferBeforeAnswer(envelope); return; }
		} else if (seq !== undefined) {
			if (_lastSeq === null || !Number.isSafeInteger(seq) || seq < 0) { _onGapMarker(envelope); return; }
			// The checked prefix already contains it.
			if (seq <= _lastSeq) {
				if (seq > askedAfter) {
					askedAfter = Infinity;
					holeWait = Math.min(holeWait * 2, _HOLE_WAIT_MAX_MS);
				}
				return;
			}
			if (seq !== _lastSeq + 1) { _holdAhead(envelope, seq, _lastSeq); return; }
			// A subscriber can deliver the next frame while this one is applied.
			if (held !== null && held.has(seq)) { _releaseHeld(); return; }
			_lastSeq = seq;
			_jitter.dispatch(envelope);
			if (held !== null) _releaseHeld();
			return;
		}
		_jitter.dispatch(envelope);
	}

	// The application's own numbers can have holes, arrive in either order and
	// repeat for different events, so only the identical event is a duplicate:
	// one an answer already carried, or one delivered again after a reconnect.
	// Recent events are kept for that comparison, bounded by count and weight.
	/** @type {number | null} */
	let appHigh = null;
	/** @type {any[]} */
	let appRecent = [];
	/** @type {number[]} */
	let appWeights = [];
	let appFirst = 0;
	let appWeight = 0;

	function resetApplication() {
		appHigh = null;
		appRecent = [];
		appWeights = [];
		appFirst = appWeight = 0;
	}

	/** @param {typeof buffer[number]} frame */
	function _rememberApplication(frame) {
		const weight = envelopeWeight(frame, WAITING_WEIGHT_MAX);
		if (!(weight <= WAITING_WEIGHT_MAX)) return;
		appRecent.push(frame);
		appWeights.push(weight);
		appWeight += weight;
		while (appRecent.length - appFirst > _PRE_ANSWER_MAX || appWeight > WAITING_WEIGHT_MAX) {
			appWeight -= appWeights[appFirst];
			appRecent[appFirst++] = undefined;
		}
		if (appFirst >= _PRE_ANSWER_MAX) {
			appRecent = appRecent.slice(appFirst);
			appWeights = appWeights.slice(appFirst);
			appFirst = 0;
		}
	}

	/**
	 * Whether to display a numbered application event.
	 * @param {any} frame
	 */
	function _acceptApplication(frame) {
		const { seq, event, data } = frame;
		if (!Number.isSafeInteger(seq) || seq < 0) return true;
		let gone = false;
		if (appHigh === null || seq > appHigh) {
			// Nothing tells an unused number from a lost event. Display this
			// one and take a full snapshot on the next subscribe.
			if (appHigh !== null && seq !== appHigh + 1) _replayNeedsSnapshot = true;
			appHigh = seq;
		} else {
			const id = merge === 'crud' ? data?.[key] : undefined;
			for (let i = appFirst; i < appRecent.length; i++) {
				const prior = appRecent[i];
				if (prior.seq === seq && prior.event === event && sameData(prior.data, data)) return false;
				// Its row was deleted under a higher number, so in order this
				// late event changes nothing that is still there.
				if (id !== undefined && prior.seq > seq && prior.event === 'deleted' && prior.data?.[key] === id) gone = true;
			}
		}
		_rememberApplication(frame);
		return !gone;
	}

	/** @param {any} frame @param {number} epoch */
	function _counted(frame, epoch) {
		return (frame.epoch === undefined || frame.epoch === epoch) && Number.isSafeInteger(frame.seq) && frame.seq >= 0;
	}

	/**
	 * A replay answer and the frames that arrived before it overlap. Apply each
	 * event where it arrived, so one of another numbering stays between its
	 * neighbours. Events that never arrived here come as early as their number
	 * allows. Leaves the frames after the answer's head in the buffer.
	 * @param {any[]} events
	 * @param {number} head
	 * @param {number} epoch
	 */
	function _interleave(events, head, epoch) {
		const own = new Set();
		for (const frame of buffer) if (_counted(frame, epoch)) own.add(frame.seq);
		const merged = [];
		let next = 0;
		let i = 0;
		const unseen = () => { while (next < events.length && !own.has(events[next].seq)) merged.push(events[next++]); };
		unseen();
		for (; i < buffer.length; i++) {
			const frame = buffer[i];
			if (!_counted(frame, epoch)) { merged.push(frame); continue; }
			const seq = /** @type {number} */ (frame.seq);
			if (seq > head) break;
			while (next < events.length && events[next].seq <= seq) merged.push(events[next++]);
			unseen();
		}
		while (next < events.length) merged.push(events[next++]);
		buffer = buffer.slice(i);
		return merged;
	}

	/**
	 * Put the early frames of the buffer's numbering in order, drop what the
	 * answer already covers and hold what arrived ahead of a hole. Frames of
	 * another numbering keep their place between them.
	 * @param {number} head
	 * @param {number} epoch
	 * @param {boolean} replay
	 * @returns {number} the last number in order
	 */
	function _orderBuffer(head, epoch, replay) {
		// A fold happened in order and within one numbering.
		if (folded) {
			if (!_counted(buffer[0], epoch)) return head;
			const first = /** @type {number} */ (firstBufferedSeq);
			const last = /** @type {number} */ (lastBufferedSeq);
			if (first <= head + 1) {
				if (replay || last < head) buffer = buffer.filter(frame => /** @type {number} */ (frame.seq) > head);
				return Math.max(head, last);
			}
		}
		const counted = buffer.filter(frame => _counted(frame, epoch));
		if (!consecutive) counted.sort((a, b) => /** @type {number} */ (a.seq) - /** @type {number} */ (b.seq));
		// A loader reads its rows after the head, so apply the live run that
		// reaches the head once more. A run that ends below it could undo a
		// deletion in between. A replay contains everything up to its head.
		let last = head;
		if (!replay) {
			for (let i = counted.length - 1; i >= 0; i--) {
				const seq = /** @type {number} */ (counted[i].seq);
				if (seq === last) last--;
				else if (seq < last) break;
			}
		}
		const ordered = [];
		let next = 0;
		for (const frame of buffer) {
			if (!_counted(frame, epoch)) { ordered.push(frame); continue; }
			const own = counted[next++];
			const seq = /** @type {number} */ (own.seq);
			if (seq <= last) continue;
			if (seq !== last + 1) { _holdAhead(own, seq, Math.max(head, last)); continue; }
			last = seq;
			ordered.push(own);
		}
		buffer = ordered;
		return Math.max(head, last);
	}

	/** @type {boolean} */
	let initialLoaded = false;

	/** @type {boolean} */
	let fetching = false;

	/** @type {(() => void) | null} */
	let topicUnsub = null;

	/** @type {(() => void) | null} Listener for the server's relay-gap markers on `__replay:<topic>` */
	let _gapUnsub = null;
	/** @type {string | null} The wire topic `_gapUnsub` listens for */
	let _gapTopic = null;
	/** @type {any} Pending re-snapshot after a gap marker, rolled inside its de-herd window */
	let _gapTimer = null;
	/** @type {boolean} A gap or a replacement of the displayed rows requires a full snapshot. */
	let _resnapshotOwed = false;
	// Remaining retries of a snapshot that a lobby or hydrate() asked for.
	// Ordinary relay gaps have no retries.
	let _snapshotRetries = 0;
	let _overflowRetries = 0;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let _overflowRetryTimer = null;

	/** @type {string | null} Managed wire topic this instance holds a `_managedTopicRefs` ref on (see the module-level release machinery). */
	let _managedHeldTopic = null;

	/** @type {(() => void) | null} */
	let statusUnsub = null;

	/** @type {(() => void) | null} Per-stream subscriber that maintains the global in-flight counter. */
	let _quiescenceUnsub = null;
	/** @type {boolean} Whether this stream is currently counted in `_inFlightCount`. */
	let _countedInFlight = false;

	let subCount = 0;
	let pendingId = null;
	/** @type {SubscribeTicket | null} The in-flight subscribe request `pendingId` names */
	let _ticket = null;

	/**
	 * @type {number | null} Wall-clock ms since which the retained replay
	 * cursor may be stale, or null while it is current. Stamped when the
	 * subscription stops delivering (a socket drop the lifecycle listener sees,
	 * before or after its first open) or carried in from a grace release on a
	 * resume; refreshed by an answer, never by merely queuing another request.
	 * Lets a reconnect measure how long the cursor has been
	 * stale and rehydrate fully past the trust bound instead of gap-filling
	 * from an outdated seq.
	 */
	let _downAt = null;

	/** @type {boolean} The lifecycle listener has seen an open and the socket is down now (an outage) */
	let _listenerDown = false;

	/**
	 * @type {number | null} While the tab is hidden over an open socket
	 * ('suspended'): when this stream last had proof the socket was alive, the
	 * moment it hid or the last answer or frame since. A hidden page can be
	 * frozen and notice a dead socket only on wake, so a real drop ages the
	 * cursor from here rather than from when the drop was seen.
	 */
	let _hiddenAt = null;

	/**
	 * @type {number | null} Wall-clock ms when the WS subscription was released
	 * into the resume-grace window, or null outside it. A resume-from-grace ages
	 * its retained cursor from the EARLIER of this and _downAt (a socket that
	 * dropped before the unsubscribe started aging the cursor sooner), so grace
	 * resumes apply the same cursor time-check as a live reconnect.
	 */
	let _graceStartAt = null;

	/** @type {number | null} Last known sequence number for replay */
	let _lastSeq = null;
	/** @type {number | undefined} Generation paired with the replay sequence */
	let _lastReplayEpoch;
	/** @type {boolean | undefined} True for a proven application cursor, false until a live position is verified. */
	let _applicationSeq;
	let _channel = false;
	// A jump in application numbering needs a fresh baseline on resume.
	let _replayNeedsSnapshot = false;

	/**
	 * Per-key, per-field publisher marks for presence field updates, so a field
	 * update its publisher already superseded for the SAME field is ignored
	 * while updates to other fields still apply. Cleared on leave, set, and
	 * every snapshot.
	 * @type {Map<any, Map<string, Map<string, number>>>}
	 */
	const _presenceFieldOrder = new Map();

	/**
	 * Presence keys whose entry a field update created before any join for
	 * the key arrived. The join lands on such an entry instead of replacing
	 * it. Cleared on leave, set, refreshed, and every snapshot.
	 * @type {Set<any>}
	 */
	const _presenceSeeded = new Set();

	/**
	 * Per-key marks for a cursor key's OTHER publishers. The held entry is its
	 * own publisher's newest sample, so a key needs marks here only once a
	 * second connection publishes under it (a reconnect, a second tab).
	 * Cleared on remove, set, and every snapshot.
	 * @type {Map<any, Map<string, number>>}
	 */
	const _cursorOrder = new Map();

	/**
	 * Admit a cursor sample against the entry held for its key, keeping the
	 * displaced publisher's mark when a different connection takes over.
	 * With one connection per peer, the common case, this is one comparison
	 * against the held entry and no map is touched.
	 * @param {any} held
	 * @param {any} data
	 * @returns {boolean} false when the sample is superseded
	 */
	function _admitCursor(held, data) {
		if (_isOrdered(data)) {
			if (held._p === data._p && typeof held._n === 'number') return data._n > held._n;
			const marks = _cursorOrder.get(data.key);
			if (marks !== undefined) {
				const seen = marks.get(data._p);
				if (seen !== undefined) {
					if (data._n <= seen) return false;
					// It becomes the held entry, which carries its mark.
					marks.delete(data._p);
				}
			}
		}
		if (_isOrdered(held) && held._p !== data._p) {
			let marks = _cursorOrder.get(data.key);
			if (marks === undefined) {
				marks = new Map();
				_cursorOrder.set(data.key, marks);
			} else if (marks.size >= _ORDER_MARKS_MAX - 1) {
				// The held entry is one of the remembered publishers.
				marks.delete(marks.keys().next().value);
			}
			marks.set(held._p, held._n);
		}
		return true;
	}

	/** @type {any} Cursor for pagination (server-provided) */
	let _cursor = null;

	/** @type {boolean} Whether more pages are available */
	let _hasMore = false;

	// A gap can clear pagination without replacing the rows. Resuming
	// history can also change the controls without publishing a value.
	// All four fields share one lazy retain. It participates in stream
	// and dynamic cache lifetimes without subscribing to each row update.
	function retainOnly() {}
	let controls;
	/** @param {() => any} read */
	function _control(read) {
		const retain = controls ??= writable(null, () => stream.subscribe(retainOnly));
		return _withCurrent(writable(read(), () => retain.subscribe(retainOnly)), read);
	}
	/** @type {ReturnType<typeof _control> | undefined} */
	let moreControl, cursorControl, undoControl, redoControl;
	let cursorVersion = 0;

	/** @param {boolean} more @param {any} cursor */
	function _setPage(more, cursor) {
		const changed = !Object.is(_cursor, cursor);
		_hasMore = more;
		_cursor = cursor;
		moreControl?.set(more);
		if (changed) cursorControl?.set(++cursorVersion);
	}

	/** @type {{ generation: number } | null} The loadMore request in flight and the list it was asked for */
	let _loadingMore = null;
	let _hydratingPage = false;
	let _pageGeneration = 0;

	// A replacement invalidates pending pages even if its cursor is identical.
	function _replacePage(page) {
		_pageGeneration++;
		_setPage(page?.hasMore ?? false, page?.cursor ?? null);
	}

	/** @type {number | undefined} Schema version from server */
	let _schemaVersion = initialSchemaVersion;

	/** @type {any} Last known version for delta sync */
	let _lastVersion = undefined;

	/** @type {string | null} Server-assigned participant key on shared room streams */
	let _self = null;
	/** @type {Set<(v: string | null) => void> | null} */
	let _selfSubs = null;
	function _setSelf(next) {
		const val = next == null ? null : String(next);
		if (val === _self) return;
		_self = val;
		if (_selfSubs) for (const fn of _selfSubs) fn(_self);
	}

	/** @type {any} Key-to-index lookup for keyed merge strategies */
	let _index = merge === 'crud' ? new CrudIndex() : new Map();

	/**
	 * Always-on optimistic mutation queue. Each entry holds a pending
	 * `mutate(asyncOp, change)` call: its change spec, the optimistic
	 * key (when extractable from an event-shaped change), and a flag
	 * tracking whether a matching server event has already absorbed it.
	 *
	 * When the queue is non-empty, the stream operates in "queue mode":
	 * server events apply to `_serverValue` (the un-overlaid server state)
	 * rather than `currentValue`, and `currentValue` is recomputed by
	 * replaying the queue against `_serverValue` after each batch. When
	 * the queue drains, `currentValue` becomes equal to `_serverValue`
	 * and queue mode exits.
	 *
	 * @type {Array<{ change: any, optimisticKey: any, touched: Map<any, 'write' | 'remove'> | null | undefined, pendingKeys: Map<any, 'write' | 'remove'> | null | undefined, serverConfirmed: boolean, superseded: boolean, hidden: boolean }>}
	 */
	let _optimisticQueue = [];
	/** @type {ReturnType<typeof createManualRollbacks> | null} */
	let _manualRollbacks = null;
	let _manualSnapshot = 0;
	/** Tells when the app has dropped the function that takes an edit back. @type {FinalizationRegistry<any> | undefined} */
	let _rollbacks;
	function _replaceManualSnapshot() {
		_manualRollbacks?.clear();
		_manualSnapshot++;
		_manualRollbacks = null;
	}
	/** How many queue entries a replay has hidden; see `_replayQueue`. */
	let _hiddenCount = 0;

	/**
	 * Un-overlaid server-side state when queue mode is active; null
	 * otherwise. Initialized from `currentValue` on the first mutate
	 * push and cleared when the queue drains.
	 * @type {any}
	 */
	let _serverValue = null;

	/**
	 * Index parallel to `_index`, but for `_serverValue`. Tracks the
	 * key-to-position mapping used by keyed merge strategies for the
	 * un-overlaid server state.
	 * @type {any}
	 */
	let _serverIndex = null;
	/** @type {boolean} Whether authoritative `_serverValue` changed during the current queue session */
	let _serverChangedInQueue = false;

	/** @type {any[]} Undo/redo history stack */
	let _history = [];
	/** @type {number} Current position in history (-1 = no history) */
	let _historyIndex = -1;
	/** @type {boolean} Whether history tracking is enabled */
	let _historyEnabled = false;
	/** @type {boolean} Whether history recording is paused (events still apply, just no snapshots) */
	let _historyPaused = false;
	/** @type {number} Maximum history entries */
	let _historyMax = 50;

	const canUndo = () => _historyEnabled && _historyIndex > 0 && _optimisticQueue.length === 0 && !_staleSession();
	const canRedo = () => _historyEnabled && _historyIndex < _history.length - 1 && _optimisticQueue.length === 0 && !_staleSession();
	function _syncHistoryControls() {
		undoControl?.set(canUndo());
		redoControl?.set(canRedo());
	}
	/** @param {number} index */
	function _setHistoryIndex(index) {
		_historyIndex = index;
		_syncHistoryControls();
	}

	/** @type {ReturnType<typeof setTimeout> | null} Reconnect debounce timer */
	let _reconnectTimer = null;
	let _reconnectToken = 0;

	function _cancelReconnect() {
		_reconnectToken++;
		if (_reconnectTimer) {
			clearTimer(_reconnectTimer);
			_reconnectTimer = null;
		}
	}

	/** @type {RpcError | null} The error this stream showed for the close for good */
	let _closedError = null;

	/** @type {number} Consecutive reconnect attempts (reset on successful fetch) */
	let _reconnectAttempts = 0;

	let _warnedMissingKey = false;
	function _warnMissingKey() {
		if (!_IS_DEV || _warnedMissingKey) return;
		_warnedMissingKey = true;
		console.warn('[svelte-realtime] stream ' + path + ' ignored a row missing key "' + mergeKeyField(merge, key) + '". Every row in a keyed stream must carry its key.');
	}

	function _limitRows(value) {
		return limitRows(value, merge, max, prepend);
	}

	function _prepareRows(value, sanitized = false) {
		return prepareRows(value, merge, key, rowVersion, max, prepend, sanitized, _warnMissingKey);
	}

	/**
	 * Validate a snapshot and rebuild `index` in a single pass. Duplicates and
	 * keyless entries are detected during the index build itself so the clean
	 * hot path pays no extra Set allocation or second key-hash pass.
	 * @param {any} value
	 * @param {any} index
	 * @param {boolean} [sanitized]
	 */
	function _prepareAndIndex(value, index, sanitized = false) {
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		if (!Array.isArray(value)) {
			if (!sanitized && keyed) value = sanitizeRowData(value);
			if (keyed) _rebuildIndexFn(value, index);
			return value;
		}
		if (!keyed) return _limitRows(value);
		const field = mergeKeyField(merge, key);
		if (!sanitized) {
			for (let i = 0; i < value.length; i++) {
				const row = value[i];
				if (row != null && typeof row === 'object' && hasReservedKey(row)) {
					value = sanitizeRowData(value);
					break;
				}
			}
		}
		let hasMissing = false;
		let hasDuplicate = false;
		if (index instanceof CrudIndex) {
			index.rebuild(value, key);
			hasMissing = index.hasMissing;
			hasDuplicate = index.hasDuplicates;
		} else {
			const flags = rebuildIndex(value, index, merge, key);
			hasMissing = (flags & 1) !== 0;
			hasDuplicate = (flags & 2) !== 0;
		}
		if (hasMissing || hasDuplicate) {
			if (hasMissing) _warnMissingKey();
			value = _limitRows(dedupeRows(value, field, merge === 'crud' ? rowVersion : null));
			_rebuildIndexFn(value, index);
			return value;
		}
		if (max && value.length > max) {
			value = _limitRows(value);
			_rebuildIndexFn(value, index);
		}
		return value;
	}

	/**
	 * The rows of an event that replaces the list. The array belongs to whoever
	 * made the event, and another store on the topic gets the same one. Later
	 * events edit the list in place, so they need an array of their own.
	 * @param {any} data
	 * @param {any} index
	 */
	function _ownRows(data, index) {
		const rows = _prepareAndIndex(data, index, true);
		return rows === data && merge !== 'set' && Array.isArray(rows) ? rows.slice() : rows;
	}

	/**
	 * Rebuild a (value, index) pair using the closure's merge / key.
	 * @param {any} value
	 * @param {any} index
	 */
	function _rebuildIndexFn(value, index) {
		if (index instanceof CrudIndex) index.rebuild(value, key);
		else rebuildIndex(value, index, merge, key);
	}

	/**
	 * Rebuild the key->index lookup from currentValue.
	 * Only meaningful for keyed merge strategies (crud, presence, cursor).
	 */
	function _rebuildIndex() {
		_rebuildIndexFn(currentValue, _index);
	}

	/** @param {boolean} [forceRebuild] */
	function _syncIndexKind(forceRebuild = false) {
		const wantCrud = merge === 'crud';
		const swappedIndex = wantCrud !== (_index instanceof CrudIndex);
		if (swappedIndex) _index = wantCrud ? new CrudIndex() : new Map();
		if (swappedIndex || forceRebuild) _rebuildIndex();
		if (_serverIndex !== null) {
			const swappedServer = wantCrud !== (_serverIndex instanceof CrudIndex);
			if (swappedServer) _serverIndex = wantCrud ? new CrudIndex() : new Map();
			if (swappedServer || forceRebuild) _rebuildIndexFn(_serverValue, _serverIndex);
		}
	}

	/** @param {any} src */
	function _cloneIndex(src) {
		if (src instanceof CrudIndex) return src.clone();
		return new Map(src);
	}

	/** @param {any} value @param {Map<any, number>} plainMap */
	function _adoptModelIndex(value, plainMap) {
		if (merge === 'crud') {
			const ci = new CrudIndex();
			ci.rebuild(value, key);
			return ci;
		}
		return plainMap;
	}

	/** @param {any} value @param {any} index @returns {Map<any, number>} */
	function _asDenseMap(value, index) {
		return index instanceof CrudIndex ? index.toDenseMap(value, key) : index;
	}

	/**
	 * Apply one loadMore page to a (value, index) pair and return a fresh
	 * array reference (the index is rebuilt for it in place).
	 *
	 * For keyed merge strategies the page is deduped against the index
	 * first: an entry whose key is already present (typically received
	 * earlier as a live 'created' event and later re-served by the page
	 * slice) replaces the existing row in place instead of being
	 * concatenated. A blind concat would put the same key in the array
	 * twice, and a keyed {#each} throws each_key_duplicate on duplicates
	 * and aborts the render before the DOM commit. A page row supersedes
	 * a plain optimistic row carrying the same key (queue-mode overlays
	 * are instead protected by the caller routing the page to
	 * _serverValue and replaying the queue on top). `set` / `latest` keep
	 * plain concat (no key index exists to dedupe against).
	 *
	 * Keyless rows are ignored with a development warning. The configured max
	 * bounds paged data just as it bounds incoming live data.
	 *
	 * @param {any[]} value
	 * @param {Map<any, number>} index
	 * @param {any[]} page
	 * @param {any[] | null} [accepted] Rows accepted against the authoritative view.
	 * @returns {any[]}
	 */
	function _appendPage(value, index, page, accepted = null) {
		let base = value;
		let fresh = page;
		if (merge !== 'set' && merge !== 'latest') {
			const k = mergeKeyField(merge, key);
			/** @type {Map<any, number>} key -> position in `fresh`, so a page that repeats a key keeps only its last row */
			const pagePos = new Map();
			fresh = [];
			for (let item of page) {
				const kv = item != null && typeof item === 'object' ? item[k] : undefined;
				if (kv === undefined) {
					_warnMissingKey();
					continue;
				}
				if (hasReservedKey(item)) item = sanitizeRowData(item);
				const existing = index.get(kv);
				if (existing !== undefined && merge === 'crud' && isStaleRow(rowVersion, item, base[existing])) continue;
				if (accepted) accepted.push(item);
				if (existing !== undefined) {
					// Copy before the first in-place write: `value` may be an
					// array the store has already emitted, or - after hydrate() -
					// the caller's own load() data, which must never be mutated.
					// Copy-on-first-write keeps the common no-overlap page free
					// of the extra copy (the concat below already allocates).
					if (base === value) base = value.slice();
					base[existing] = item;
					continue;
				}
				const seen = pagePos.get(kv);
				if (seen !== undefined) {
					if (merge === 'crud' && rowVersion && isStaleRow(rowVersion, item, fresh[seen])) continue;
					fresh[seen] = item;
					continue;
				}
				pagePos.set(kv, fresh.length);
				fresh.push(item);
			}
		}
		// For crud with prepend: true, live events arrive at the front so older
		// paginated rows attach at the tail. For latest (live appends at the tail)
		// and set, prepend: true places older pages at the front.
		const prependsPage = prepend && (merge === 'latest' || merge === 'set');
		const combined = prependsPage ? fresh.concat(base) : base.concat(fresh);
		// Expand the active window to cover explicitly paginated history whenever
		// the merge cap would otherwise discard fetched pages or evict newest items
		// (latest always has a finite default cap; crud with prepend: true trims
		// the tail where older pages attach). Resets to _configuredMax on full
		// snapshot, refreshed, or session reset.
		if ((merge === 'latest' || (merge === 'crud' && prepend)) && max > 0 && combined.length > max) {
			max = combined.length;
		}
		const next = _limitRows(combined);
		_rebuildIndexFn(next, index);
		return next;
	}

	/**
	 * Record current state in history after a mutation (if history enabled).
	 * Called after currentValue has been updated and a new reference created.
	 */
	function _recordHistory() {
		if (!_historyEnabled || _historyPaused || _optimisticQueue.length > 0) return;
		// Skip history for large arrays (> 200 items) to avoid excessive memory
		if (Array.isArray(currentValue) && currentValue.length > 200) return;
		// Discard any redo entries after the current position
		const hadRedo = _historyIndex < _history.length - 1;
		if (hadRedo) {
			_history.length = _historyIndex + 1;
		}
		// Snapshot must be a copy since _applyMerge mutates currentValue in place
		const snapshot = Array.isArray(currentValue) ? currentValue.slice() : currentValue;
		_history.push(snapshot);
		if (_history.length > _historyMax) {
			_history.shift();
		}
		// Appending at the tip of an undoable history leaves both controls
		// unchanged, including when a full stack drops its oldest entry.
		if (hadRedo || _historyIndex <= 0) _setHistoryIndex(_history.length - 1);
		else _historyIndex = _history.length - 1;
	}

	/**
	 * Apply a cursor sample to the keyed array, keeping publisher order.
	 * @param {any[]} value
	 * @param {Map<any, number>} index
	 * @param {any} data
	 * @param {boolean} local
	 */
	function _writeCursorSample(value, index, data, local) {
		const idx = index.get(data.key);
		if (idx === undefined) {
			index.set(data.key, value.length);
			value.push(data);
		} else {
			if (!local && !_admitCursor(value[idx], data)) return false;
			value[idx] = data;
		}
		return true;
	}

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
			const ek = value[i][key];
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
		if (data == null || typeof data !== 'object' || data[key] === undefined) {
			_warnMissingKey();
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
						if (hadDuplicates) _rebuildIndexFn(value, index);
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
						_rebuildIndexFn(value, index);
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
						if (++gaps.count === _FRAME_PUBLISH_MAX) _compactCrud(value, index, gaps);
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

	/**
	 * Pure functional core of `_applyMerge`. Mutates the supplied `value`,
	 * `index` in place; closure constants
	 * (`merge`, `key`, `prepend`, `max`) are captured from the enclosing
	 * stream scope. Does not touch `currentValue`, `_index`, `_lastSeq`,
	 * the store, or history - the closure wrapper is
	 * responsible for those.
	 *
	 * Lifted out of `_applyMerge` so that future code paths can apply the
	 * same merge semantics to alternative (value, index) pairs (e.g. an
	 * unoverlaid server-side state held alongside the displayed value).
	 *
	 * @param {any} value
	 * @param {any} index
	 * @param {{ event: string, data: any }} envelope
	 * @param {boolean} [local] - the change is this client's own optimistic
	 *   change replayed over a copy of the server state for display, not a
	 *   server frame: it applies as given and neither reads nor moves the
	 *   cursor / presence publisher marks, which describe the server state's
	 *   ordering only.
	 * @param {{data?: any} | null} [presenceDelta] Accepted fields for rollback.
	 * @returns {{ value: any, replaced: boolean, modified: boolean }}
	 *   - `value`: the (possibly new) value reference. May be a fresh
	 *     reference (e.g. after `data` replacement) or the same reference
	 *     that was passed in (after in-place mutation).
	 *   - `replaced`: true when `value` was assigned a fresh reference,
	 *     so the caller does not need to clone before publishing.
	 *   - `modified`: false when the event changed nothing: a `set` whose
	 *     `data` is reference-identical to the prior value, or an ordered
	 *     `cursor` / `presence` update its publisher already superseded;
	 *     true in all other paths.
	 */
	function _applyMergeFn(value, index, envelope, local = false, presenceDelta = null) {
		const { event } = envelope;
		// Keyed streams keep user-supplied rows in reactive state.
		const data = (merge === 'crud' || merge === 'presence' || merge === 'cursor')
			? sanitizeRowData(envelope.data)
			: envelope.data;

		if (event === 'refreshed') {
			if (!local) max = _configuredMax;
			value = _ownRows(data, index);
			if (!local) _presenceSeeded.clear();
			return { value, replaced: true, modified: true };
		}

		if (merge === 'crud') {
			const rows = Array.isArray(value) ? value : [];
			if (rows !== value) index.clear();
			const modified = _writeCrudRow(rows, index, event, data, local, null);
			return { value: modified ? rows : value, replaced: false, modified };
		} else if (merge === 'latest') {
			if (!Array.isArray(value)) value = [];
			const replaced = max > 0 && value.length >= max;
			if (replaced) value = value.slice(value.length - max + 1);
			value.push(data);
			return { value, replaced, modified: true };
		} else if (merge === 'presence') {
			if (event !== 'set' && (data == null || typeof data !== 'object' || data.key === undefined)) {
				_warnMissingKey();
				return { value, replaced: false, modified: false };
			}
			if (!Array.isArray(value)) { value = []; index.clear(); }
			if (event === 'join') {
				// A join keeps the key's publisher marks: a publisher's sequence
				// runs on across it, so an update that publisher superseded is
				// still stale once the joined entry has replaced the old one.
				const idx = index.get(data.key);
				if (idx !== undefined) {
					if (_presenceSeeded.has(data.key)) {
						// Field updates overtook this join on the way here (the
						// server publishes a member's updates only after its join,
						// but a relay between instances may reorder them) and
						// seeded the entry. Their fields are newer than the join,
						// so they stay on the joined entry.
						value[idx] = { ...data, ...value[idx] };
						if (!local) _presenceSeeded.delete(data.key);
					} else {
						value[idx] = data;
					}
				} else {
					index.set(data.key, value.length);
					value.push(data);
				}
			} else if (event === 'leave') {
				if (!local) {
					_presenceFieldOrder.delete(data.key);
					_presenceSeeded.delete(data.key);
				}
				const idx = index.get(data.key);
				if (idx !== undefined) {
					index.delete(data.key);
					const last = value.length - 1;
					if (idx < last) {
						const swapped = value[last];
						value[idx] = swapped;
						index.set(swapped.key, idx);
					}
					value.length = last;
				}
			} else if (event === 'update') {
				// Field-level delta: shallow-merge the changed fields into the
				// roster entry, preserving the key and the rest of the payload.
				// A delta that overtook its join (no entry yet) seeds an entry
				// without `data`, which the join lands on (see above) and which
				// the multiplayer room views leave out until then.
				const member = data.key;
				const ordered = !local && _isOrdered(data);
				let order = ordered ? _presenceFieldOrder.get(member) : undefined;
				// Hold a single change without a temporary patch object. A getter
				// can deliver another update, so read all fields before copying the row.
				let pendingField, pendingValue;
				let fields = null;
				for (const field of Object.keys(data)) {
					if (field === 'key' || field === '__proto__' || field === 'constructor' || field === 'prototype') continue;
					if (ordered) {
						// A publisher can supersede one field without replacing the others.
						if (field === '_p' || field === '_n') continue;
						if (!order) { order = new Map(); _presenceFieldOrder.set(member, order); }
						let marks = order.get(field);
						if (!marks) {
							if (order.size >= _PRESENCE_FIELD_ORDER_MAX) {
								const oldest = order.keys().next().value;
								if (oldest !== undefined) order.delete(oldest);
							}
							marks = new Map();
							order.set(field, marks);
						} else if (order.size > 1) {
							order.delete(field);
							order.set(field, marks);
						}
						if (!_admitOrdered(marks, data)) continue;
					}
					if (pendingField !== undefined) (fields ??= { key: member })[pendingField] = pendingValue;
					pendingField = field;
					pendingValue = data[field];
				}
				if (pendingField === undefined && ordered) return { value, replaced: false, modified: false };
				const idx = index.get(member);
				const direct = fields === null && idx !== undefined && !presenceDelta;
				fields ??= direct ? { ...value[idx], key: member } : { key: member };
				if (pendingField !== undefined) fields[pendingField] = pendingValue;
				if (presenceDelta) presenceDelta.data = idx === undefined ? { ...fields } : fields;
				if (idx !== undefined) {
					value[idx] = direct ? fields : { ...value[idx], ...fields };
				} else {
					index.set(member, value.length);
					value.push(fields);
					if (!local) _presenceSeeded.add(member);
				}
			} else if (event === 'set') {
				if (!local) {
					_presenceFieldOrder.clear();
					_presenceSeeded.clear();
				}
				value = _ownRows(data, index);
				return { value, replaced: true, modified: true };
			}
			const limited = max && value.length > max ? _limitRows(value) : value;
			if (limited !== value) {
				_rebuildIndexFn(limited, index);
				return { value: limited, replaced: true, modified: true };
			}
			return { value, replaced: false, modified: true };
		} else if (merge === 'cursor') {
			if (event !== 'set' && (data == null || typeof data !== 'object' || data.key === undefined)) {
				_warnMissingKey();
				return { value, replaced: false, modified: false };
			}
			if (!Array.isArray(value)) { value = []; index.clear(); }
			if (event === 'update') {
				if (!_writeCursorSample(value, index, data, local)) return { value, replaced: false, modified: false };
			} else if (event === 'remove') {
				if (!local) _cursorOrder.delete(data.key);
				const idx = index.get(data.key);
				if (idx !== undefined) {
					index.delete(data.key);
					const last = value.length - 1;
					if (idx < last) {
						const swapped = value[last];
						value[idx] = swapped;
						index.set(swapped.key, idx);
					}
					value.length = last;
				}
			} else if (event === 'set') {
				if (!local) _cursorOrder.clear();
				value = _ownRows(data, index);
				return { value, replaced: true, modified: true };
			}
			const limited = max && value.length > max ? _limitRows(value) : value;
			if (limited !== value) {
				_rebuildIndexFn(limited, index);
				return { value: limited, replaced: true, modified: true };
			}
			return { value, replaced: false, modified: true };
		} else if (merge === 'set') {
			if (data === value) return { value, replaced: true, modified: false };
			value = data;
			return { value, replaced: true, modified: true };
		}
		return { value, replaced: false, modified: false };
	}

	function _trackManualMerge(envelope, manual, frame, materialize = false) {
		let rollback = _manualRollbacks;
		let corrected;
		let stale = false;
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		const keyField = keyed ? mergeKeyField(merge, key) : key;
		if (manual) {
			if (manual.cancelled || manual.snapshot !== _manualSnapshot) return null;
			if (!rollback) {
				const queued = _optimisticQueue.length > 0;
				const baseVal = queued ? _serverValue : currentValue;
				const created = createManualRollbacks(
					baseVal,
					_asDenseMap(baseVal, queued ? _serverIndex : _index),
					keyField, merge === 'crud' && prepend, merge, max,
					{
						rowVersion,
						onEmpty: () => { if (_manualRollbacks === created) _manualRollbacks = null; }
					}
				);
				rollback = created;
				_manualRollbacks = rollback;
			}
			const isWhole = envelope.event === 'refreshed' || ((merge === 'presence' || merge === 'cursor') && envelope.event === 'set');
			const sanitized = keyed ? sanitizeRowData(envelope.data) : envelope.data;
			const data = isWhole ? _prepareRows(sanitized, true) : sanitized;
			const change = { event: envelope.event, data };
			const rowKey = keyed && !isWhole && data != null && typeof data === 'object' ? data[keyField] : undefined;
			manual.owner = rollback;
			manual.entry = rollback.add(change, rowKey, manual, rowKey !== undefined && (_serverIndex ?? _index).has(rowKey));
			if (!rollback.active) { rollback.clear(); _manualRollbacks = null; }
		} else if (rollback) {
			if (envelope.event === 'refreshed' || merge === 'set' || ((merge === 'presence' || merge === 'cursor') && envelope.event === 'set')) {
				if (materialize) {
					const { value, index } = rollback.base;
					corrected = { value: _applyMergeFn(value, index, envelope).value, index: new Map(index) };
				}
				rollback.clear();
				_manualRollbacks = null;
			} else {
				const rowKey = keyed && envelope.data != null && typeof envelope.data === 'object' ? envelope.data[keyField] : undefined;
				const base = rollback.base;
				const rosterWrite = (merge === 'presence' || merge === 'cursor') && !_serverIndex && !materialize &&
					rowKey !== undefined && (envelope.event === 'update' || (merge === 'presence' && envelope.event === 'join'));
				const slot = rosterWrite ? _index.get(rowKey) : undefined;
				if (rosterWrite && rollback.canPatchRoster(rowKey, slot)) {
					// Admit publisher marks once. The server and visible slots may
					// differ because optimistic insertions have their own ranks.
					const result = _applyMergeFn(base.value, base.index, envelope);
					if (!result.modified) return null;
					base.value = result.value;
					const row = base.value[base.index.get(rowKey)];
					const visible = frame ? _frameValue : currentValue;
					if (slot === undefined) {
						rollback.row(envelope.event, rowKey);
						_index.set(rowKey, visible.length);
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
				const result = _applyMergeFn(base.value, base.index, change, false, presenceDelta);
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
					const visibleIndex = (_serverIndex ?? _index).get(rowKey);
					const visible = _serverIndex ? _serverValue : frame ? _frameValue : currentValue;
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
					(wasEvicted && (_serverIndex ?? _index).has(evictedCandidate))
				)) {
					corrected = rollback.display();
				}
				if (!rollback.active || !rollback.hasLive) { rollback.clear(); _manualRollbacks = null; }
			}
		}
		return stale ? null : corrected;
	}

	/**
	 * Apply a merge event to the stream's authoritative state. In the
	 * steady-state hot path (queue empty), mutates currentValue / _index
	 * directly. In queue mode (a `mutate(asyncOp, change)`
	 * is in flight), routes to `_serverValue` / `_serverIndex` and runs
	 * the optimistic-absorption check so a server event matching a
	 * queue entry's key is recognised and the entry is graduated. Tracks
	 * `_lastSeq`. Does NOT call store.set or _recordHistory;
	 * callers handle the publish.
	 *
	 * @param {{ event: string, data: any, seq?: number }} envelope
	 * @param {boolean} [frame] - merge into the pending browser display
	 * @param {any} [manual] - the rollback state for an immediate local edit
	 * @returns {boolean | null} null when neither the value nor queue changed;
	 *   true if currentValue was replaced with a fresh
	 *   reference (caller can skip the defensive `.slice()` before
	 *   publish). False when queue display may have changed - recompute
	 *   the display via `_recomputeDisplay()` instead.
	 */
	function _applyMerge(envelope, frame = false, manual = null) {
		if (envelope.seq !== undefined && _lastReplayEpoch === undefined && (_lastSeq === null || envelope.seq > _lastSeq)) {
			_lastSeq = envelope.seq;
		}
		if (!manual && envelope.event === 'refreshed') {
			const page = isPage(envelope.data) ? envelope.data : null;
			if (frame) _framePage = page;
			else _replacePage(page);
			if (page) envelope = { event: 'refreshed', data: page.data };
		}
		if (manual || _manualRollbacks) {
			const corrected = _trackManualMerge(envelope, manual, frame);
			if (corrected === null || corrected === true) return corrected;
			if (corrected) {
				if (_optimisticQueue.length > 0) {
					_serverValue = corrected.value;
					_serverIndex = _adoptModelIndex(corrected.value, corrected.index);
					_serverChangedInQueue = true;
					_absorbCheck(envelope);
					return false;
				}
				if (frame) {
					_frameValue = corrected.value;
					_latestHead = 0;
					_frameDeletes.count = 0;
					_rebuildIndexFn(_frameValue, _index);
				} else {
					currentValue = corrected.value;
					_rebuildIndex();
				}
				return true;
			}
		}
		if (_optimisticQueue.length > 0) {
			// optimistic.queue invariant: when queue is non-empty the un-overlaid
			// server state pair (_serverValue, _serverIndex) must be set. Both
			// are paired across mutate-push and _drainQueue. The index marks it:
			// the value itself is null for a `set` stream that holds null.
			assert(_serverIndex !== null, 'realtime/optimistic.queue.serverValue-iff-nonempty', { queueLen: _optimisticQueue.length, hasServerIndex: _serverIndex !== null });
			const result = _applyMergeFn(_serverValue, _serverIndex, envelope, !!manual, manual?.entry?.change);
			_serverValue = result.value;
			if (!result.modified && (merge === 'crud' || merge === 'set')) {
				// An unchanged server set wins at settlement without confirming
				// an in-flight write. Stale CRUD rows carry no such decision.
				if (!manual && merge === 'set') {
					for (const entry of _optimisticQueue) entry.superseded = true;
				}
				return null;
			}
			if (result.modified) _serverChangedInQueue = true;
			if (!manual) _absorbCheck(envelope);
			return false;
		}
		if (frame && Array.isArray(_frameValue)) {
			if (merge === 'crud' && envelope.event !== 'refreshed') {
				// Optimistic snapshots need dense arrays. Starting a local edit
				// drains any earlier frame before taking a snapshot.
				const gaps = _manualRollbacks ? null : _frameDeletes;
				return _writeCrudRow(_frameValue, _index, envelope.event, sanitizeRowData(envelope.data), false, gaps) ? false : null;
			}
			if (merge === 'latest' && envelope.event !== 'refreshed' && max > 0) {
				if (_frameValue.length + 1 <= max) {
					_frameValue.push(envelope.data);
					return false;
				}
				if (_frameValue.length === max) {
					// Only the pending display sees this ring. Each replacement
					// immediately releases the oldest data without copying max rows.
					_frameValue[_latestHead] = envelope.data;
					if (++_latestHead === max) _latestHead = 0;
					return false;
				}
			}
			if (merge === 'cursor' && !max && envelope.event === 'update') {
				const data = sanitizeRowData(envelope.data);
				if (data == null || typeof data !== 'object' || data.key === undefined) { _warnMissingKey(); return null; }
				return _writeCursorSample(_frameValue, _index, data, false) ? false : null;
			}
		}
		const result = _applyMergeFn(frame ? _frameValue : currentValue, _index, envelope, !!manual, manual?.entry?.change);
		if (frame) {
			if (result.replaced) _frameDeletes.count = 0;
			_latestHead = 0;
			_frameValue = result.value;
		} else currentValue = result.value;
		if (!result.modified) return null;
		return result.replaced;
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
		if (_optimisticQueue.length === 0 || envelope.event === 'refreshed') return;
		const data = envelope.data;
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		if (!keyed) {
			let confirmed = false;
			for (const entry of _optimisticQueue) {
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
		for (const entry of _optimisticQueue) {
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
		const k = mergeKeyField(merge, key);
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
		return _limitRows(merged);
	}

	/**
	 * Apply one queue entry's change to a (value, index) working pair.
	 * Returns the new value reference (may be the same as the input
	 * when mutated in place). Used by both `_replayQueue` (replay
	 * onto a copy of `_serverValue`) and the success-graduate path
	 * (apply directly onto `_serverValue` / `_serverIndex`).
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
			return _prepareAndIndex(result === undefined ? draft : result, index);
		}
		const r = _applyMergeFn(value, index, change, local);
		return r.value;
	}

	/**
	 * Add the change of a mutate() that has succeeded to the server state, which
	 * the page shows when no other one runs.
	 * @param {any} change
	 */
	function _commitChange(change) {
		const manual = _manualRollbacks, queued = _serverIndex !== null;
		let model;
		if (!manual) {
			if (queued) {
				_serverValue = _applyChange(_serverValue, /** @type {Map<any, number>} */ (_serverIndex), change);
				_serverChangedInQueue = true;
			} else currentValue = _applyChange(currentValue, _index, change);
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
			const replaced = merge === 'set' || !Array.isArray(base.value);
			if (!replaced && merge === 'latest') {
				manual.append(Math.max(0, (base.value?.length ?? 0) - (prior?.length ?? 0)));
			} else if (!replaced) {
				manual.reindex(prior);
				for (const changed of (_diffKeys(prior, base.value)?.keys() ?? [])) manual.confirm(changed);
			}
			model = replaced ? { value: base.value, index: new Map(base.index) } : manual.display();
			if (replaced || !manual.active || !manual.hasLive) _replaceManualSnapshot();
		}
		if (queued) {
			_serverValue = model.value;
			_serverIndex = _adoptModelIndex(model.value, model.index);
			_serverChangedInQueue = true;
		} else {
			currentValue = model.value;
			_rebuildIndex();
		}
	}

	/**
	 * Replay the in-flight queue against a fresh copy of `_serverValue`,
	 * skipping `serverConfirmed` and `hidden` entries. Returns the resulting
	 * (value, index) pair. Caller writes them into `currentValue` / `_index`.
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
		let value = Array.isArray(_serverValue) ? _serverValue.slice() : _serverValue;
		const index = _cloneIndex(_serverIndex);
		const keyed = merge === 'crud' || merge === 'presence' || merge === 'cursor';
		const field = keyed ? mergeKeyField(merge, key) : '';
		for (const entry of _optimisticQueue) {
			if (entry.serverConfirmed || entry.hidden) continue;
			const before = value;
			try {
				value = _applyChange(value, index, entry.change, true);
			} catch (err) {
				if (entry === own) throw err;
				entry.hidden = true;
				_hiddenCount++;
				_reportMutateError('an optimistic change threw when replayed, so it is not shown', err);
				continue;
			}
			// A function change's keys, read off its first application: it runs
			// on a copy, so `before` still holds the rows it started from.
			if (entry.touched === undefined && keyed && typeof entry.change === 'function') {
				entry.touched = _diffKeys(before, value);
				entry.pendingKeys = entry.touched && entry.touched.size > 0 ? new Map(entry.touched) : null;
			} else if (keyed && typeof entry.change === 'function' && entry.touched && entry.pendingKeys && entry.pendingKeys.size < entry.touched.size) {
				value = _keepConfirmedKeys(before, value, entry.touched, entry.pendingKeys, field);
				_rebuildIndexFn(value, index);
			}
		}
		return { value, index };
	}

	/**
	 * Replay the queue and write the result into `currentValue` / `_index`,
	 * then publish to the store and record history. Called whenever queue
	 * state changes during queue mode (mutate add, mutate settle, server
	 * event arrives).
	 *
	 * @param {boolean} [reporting] - a mutate's own publish: see `_publish`.
	 */
	function _recomputeDisplay(reporting = false) {
		const replayed = _replayQueue();
		currentValue = replayed.value;
		_index = replayed.index;
		_publish(reporting);
	}

	/**
	 * @param {string} what
	 * @param {unknown} err
	 */
	function _reportMutateError(what, err) {
		if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
		else console.error('[svelte-realtime] mutate(): ' + what + ':', err);
	}

	/**
	 * Publish `currentValue` and record history. A mutate whose call is out
	 * publishes `reporting`: a store subscriber that throws is reported
	 * instead of failing a call the server may commit. Only the publish is
	 * guarded; the state written before it is complete.
	 * @param {boolean} reporting
	 */
	function _publish(reporting) {
		if (!reporting) store.set(currentValue);
		else {
			try {
				store.set(currentValue);
			} catch (err) {
				_reportMutateError('a stream subscriber threw', err);
			}
		}
		_recordHistory();
	}

	/**
	 * Exit queue mode. Promotes `_serverValue` to `currentValue`, clears
	 * the parallel server-state slots, publishes to the store, and
	 * records history. Called when the queue empties after a mutate
	 * settles.
	 *
	 * @param {boolean} [reporting] - a mutate's own publish: see `_publish`.
	 */
	function _drainQueue(reporting = false) {
		// drain-precondition invariant: _drainQueue is the queue-mode exit
		// path; callers must only invoke it with an empty queue.
		assert(_optimisticQueue.length === 0, 'realtime/optimistic.queue.drain-precondition', { queueLen: _optimisticQueue.length });
		currentValue = _serverValue;
		if (_serverIndex) _index = _serverIndex;
		else _index.clear();
		_serverValue = null;
		_serverIndex = null;
		const changed = _serverChangedInQueue;
		_serverChangedInQueue = false;
		if (changed) _recordHistory();
		_syncHistoryControls();
		if (!reporting) store.set(currentValue);
		else {
			try {
				store.set(currentValue);
			} catch (err) {
				_reportMutateError('a stream subscriber threw', err);
			}
		}
	}

	// Merge into the next display as messages arrive. The store and its
	// synchronous getters retain the previously published value until delivery.
	/** @type {any} */ let _frameValue;
	/** @type {any} Last replacement's page, null for a plain snapshot. */
	let _framePage;
	let _frameCount = 0;
	let _latestHead = 0;
	/** @type {DeletedRows} */
	const _frameDeletes = { first: 0, count: 0 };
	/** @type {{ event: string, data: any }[] | null} */ let _cursorFrames = null;
	let _cursorNext = 0;
	let _cursorDeadline = 0;
	let _cursorDirect = false;
	let _frameChanged = false;
	let _drainQueued = false;
	/** @type {number | null} */ let _rafId = null;
	/** @type {any} */ let _hiddenFlushTimer = null;
	let _flushToken = 0;

	function _armRaf() {
		const token = ++_flushToken;
		_rafId = requestAnimationFrame(() => {
			if (token !== _flushToken || _rafId === null) return;
			_rafId = null;
			_flushEvents();
		});
	}

	function _armHiddenTimer() {
		const token = ++_flushToken;
		_hiddenFlushTimer = setTimer(() => {
			if (token !== _flushToken || _hiddenFlushTimer === null) return;
			_hiddenFlushTimer = null;
			_flushEvents();
		}, _HIDDEN_FLUSH_MS);
	}

	function _onVisibilityChanged() {
		if (_isDocumentHidden()) {
			if (_rafId !== null) {
				cancelAnimationFrame(_rafId);
				_rafId = null;
				if (_hiddenFlushTimer === null) _armHiddenTimer();
			}
		} else if (_hiddenFlushTimer !== null) {
			clearTimer(_hiddenFlushTimer);
			_hiddenFlushTimer = null;
			if (_rafId === null) _armRaf();
		}
	}

	function _cancelScheduledFlush() {
		_flushToken++;
		if (_rafId !== null) {
			cancelAnimationFrame(_rafId);
			_rafId = null;
		}
		if (_hiddenFlushTimer !== null) {
			clearTimer(_hiddenFlushTimer);
			_hiddenFlushTimer = null;
		}
		_unwatchVisibility(_onVisibilityChanged);
	}

	function _scheduleFrameFlush() {
		if (_rafId !== null || _hiddenFlushTimer !== null) return;
		_watchVisibility(_onVisibilityChanged);
		if (_isDocumentHidden()) _armHiddenTimer();
		else _armRaf();
	}

	function _flushEvents() {
		_cancelScheduledFlush();
		_cursorDirect = false;
		_publishFrame(false);
	}

	function _drainFrames() {
		if (_drainQueued) _applyWaitingFrames(false);
	}

	/** @param {boolean} reporting - a subscriber error must not interrupt a local change. */
	function _applyWaitingFrames(reporting) {
		_cancelScheduledFlush();
		_publishFrame(reporting);
	}

	/** @param {boolean} reporting */
	function _publishFrame(reporting) {
		_foldCursorFrames();
		if (!_takeFrame()) return;
		if (_optimisticQueue.length > 0) _recomputeDisplay(reporting);
		else _publish(reporting);
	}

	/** Make the rows of the frame the current ones. @returns {boolean} whether anything has changed */
	function _takeFrame() {
		const changed = _frameChanged;
		if (changed && _optimisticQueue.length === 0) {
			if (_frameDeletes.count && Array.isArray(_frameValue)) _compactCrud(_frameValue, _index, _frameDeletes);
			currentValue = _latestHead === 0 ? _frameValue : _frameValue.slice(_latestHead).concat(_frameValue.slice(0, _latestHead));
		}
		_frameValue = undefined;
		_frameCount = 0;
		_latestHead = 0;
		_frameDeletes.count = 0;
		_frameChanged = false;
		_drainQueued = false;
		if (_framePage !== undefined) {
			const page = _framePage;
			_framePage = undefined;
			_replacePage(page);
		}
		return changed;
	}

	/**
	 * Apply the events of an answer, or those that waited for it, like the events
	 * of one frame. The caller publishes the result.
	 * @param {Iterable<any>} events
	 */
	function _applyBatch(events) {
		_beginFrame();
		try {
			for (const envelope of events) if (_applyMerge(envelope, true) !== null) _frameChanged = true;
		} finally {
			_takeFrame();
		}
	}

	/** @param {{ event: string, data: any }} envelope */
	function _mergeFrame(envelope) {
		try {
			if (_applyMerge(envelope, true) !== null) _frameChanged = true;
		} catch (err) {
			_reportFrameError(err);
		}
	}

	function _beginFrame() {
		if (_frameCount === 0 && _optimisticQueue.length === 0) {
			// Array merge strategies mutate their working array. Copy the
			// published array once, before the first merge in this batch.
			_frameValue = merge !== 'set' && Array.isArray(currentValue) ? currentValue.slice() : currentValue;
		}
	}

	function _foldCursorFrames() {
		const batch = _cursorFrames;
		if (batch === null) return;
		_beginFrame();
		while (_cursorFrames === batch) {
			const envelope = batch[_cursorNext++];
			if (_cursorNext === batch.length) { _cursorFrames = null; _cursorNext = 0; }
			_frameCount++;
			_mergeFrame(envelope);
		}
	}

	/** @param {{ event: string, data: any }} envelope */
	function _stageFrame(envelope) {
		if (merge === 'cursor' && !_cursorDirect) {
			_cursorFrames = [envelope];
			_cursorDeadline = monotonicNow() + _CURSOR_BATCH_MS;
		} else {
			_beginFrame();
			_frameCount++;
			_mergeFrame(envelope);
			if (_frameCount === _FRAME_PUBLISH_MAX) {
				_drainQueued = true;
				microtask(_drainFrames);
				return;
			}
		}
		if (_frameCount || _cursorFrames !== null) _scheduleFrameFlush();
	}

	/**
	 * Finish the pending browser publication and any newer jittered events
	 * before taking a resume cursor. A forced full snapshot keeps its reset.
	 */
	function _applyReceivedFrames() {
		const snapshotAsked = _lastSeq === null;
		_drainReceivedFrames();
		if (snapshotAsked) _lastSeq = null;
	}

	/** Apply the jitter queue after earlier received frames and before a local change. */
	function _drainReceivedFrames() {
		if (_jitter.holding()) _jitter.flush();
		if (_useRAF && (_frameCount || _cursorFrames !== null)) _applyWaitingFrames(true);
	}

	/** The unpublished copy that `_applyNow` edits. @type {any[] | null} */
	let _edited = null;

	/**
	 * Apply one event to the store and publish.
	 * @param {{ event: string, data: any }} envelope
	 * @param {any} [manual] - the rollback state for an immediate local edit
	 */
	function _applyNow(envelope, manual = null) {
		const shown = currentValue;
		// A getter in the data can make another edit, which continues on the copy.
		const isNested = _edited !== null && shown === _edited;
		// The page can keep the array it was given, so an edit takes a copy. These
		// events make a new array anyway.
		const copy = !isNested && _optimisticQueue.length === 0 && Array.isArray(shown) && merge !== 'set' && envelope.event !== 'refreshed'
			&& !(merge === 'latest' && max > 0 && shown.length >= max) ? shown.slice() : null;
		if (copy) currentValue = _edited = copy;
		let changed = false;
		try { changed = _applyMerge(envelope, false, manual) !== null; }
		finally {
			if (copy) {
				_edited = null;
				if (!changed && currentValue === copy) currentValue = shown;
			}
		}
		if (!changed) return;
		if (isNested && Array.isArray(currentValue)) currentValue = currentValue.slice();
		if (_optimisticQueue.length > 0) {
			_recomputeDisplay();
		} else {
			store.set(currentValue);
			_recordHistory();
		}
	}

	/** @param {{ event: string, data: any, seq?: number }} envelope */
	function _finishReplayMarker(envelope) {
		// Business rows can have their own request id, even on a numbered
		// event called end. Only a replay terminator is a control message.
		if (envelope.event !== 'end' || envelope.seq !== undefined) return false;
		const data = envelope.data;
		if (data === null || typeof data !== 'object' || data.reqId === undefined) return false;
		_finishReplay(data);
		return true;
	}

	/** @param {any} data */
	function _finishReplay(data) {
		if (data.truncated !== true) return;
		_dropResumeCursors();
		if (topicUnsub) { topicUnsub(); topicUnsub = null; }
		_jitter.clear();
		initialLoaded = false;
		fetching = false;
		resetBuffer();
		fetchAndSubscribe();
	}

	/** @param {{ event: string, data: any }} envelope */
	function applyEvent(envelope) {
		if (_finishReplayMarker(envelope)) return;

		_devtoolsStreamEvent(path, envelope.event, envelope.data);
		if (_IS_DEV) _maybeHintPublishRate(path, options);

		if (_useRAF) _queueBrowserEvent(envelope);
		else _applyNow(envelope);
	}

	/** @param {{ event: string, data: any }} envelope */
	function receiveFrame(envelope) {
		if (!_finishReplayMarker(envelope)) _queueBrowserEvent(envelope);
	}

	/** @param {{ event: string, data: any }} envelope */
	function _queueBrowserEvent(envelope) {
		// Read the current queue after the replay marker check: a custom
		// accessor can hydrate the stream and drain an earlier burst.
		const batch = _cursorFrames;
		if (batch === null) { _stageFrame(envelope); return; }
		const count = batch.push(envelope);
		if ((count & 15) === 0) _checkCursorBurst(count);
	}

	/** @param {number} count */
	function _checkCursorBurst(count) {
		if (count >= _CURSOR_BATCH_MAX || monotonicNow() >= _cursorDeadline) {
			_cursorDirect = true;
			_foldCursorFrames();
		}
	}

	// Select the production browser receive path once. Development still
	// observes every event, and Node publishes immediately.
	const receive = _useRAF && !_IS_DEV ? receiveFrame : applyEvent;

	// De-herd dispatch: defers a frame carrying a jitter window `j` by a local
	// random delay so this client's reaction spreads across the window instead of
	// firing at t+0. Per stream instance (each client rolls its own offset).
	/** @param {{ event: string, data: any }} envelope */
	function applyHeld(envelope) {
		// Expiry already delivers a burst in one loop. Merge it directly
		// unless older samples are waiting in their normal arrival queue.
		if (_useRAF && merge === 'cursor' && _cursorFrames === null) _cursorDirect = true;
		receive(envelope);
	}
	const _jitter = createJitterDispatch(receive, applyHeld);

	/**
	 * Install this stream's live-event listener (idempotent). Inbound frames buffer
	 * until the initial load, then route through the de-herd dispatcher so a jittered
	 * frame staggers. Shared by the normal subscribe path AND the `unchanged`
	 * delta-sync resume path, so the two listener installs can never drift (a prior
	 * copy on the resume path silently bypassed the dispatcher).
	 */
	/** @type {unknown} The last source-gap notice this stream already saw or loaded past */
	let _lastSourceGap = null;
	function _subscribeLive(skipCachedSourceGap = false) {
		if (!topic || topicUnsub) return;
		let initial = true;
		topicUnsub = _listenToTopic(topic, (envelope) => {
			if (initial) {
				// The adapter's topic store synchronously emits its last
				// dispatched frame to every new listener. That frame predates
				// this subscribe's attach/loader (and may belong to a prior
				// stream instance or pre-restart server state), so never buffer
				// or apply it as a live event. Only an unseen source-gap notice
				// on an incremental resume still triggers a fresh snapshot,
				// since it may have landed while this stream was detached.
				if (isValidSourceGapNotice(envelope, topic)) {
					if (envelope !== _lastSourceGap) {
						_lastSourceGap = envelope;
						if (!skipCachedSourceGap) _onGapMarker(envelope);
					}
				} else {
					_lastSourceGap = null;
				}
				return;
			}
			if (!envelope) return;
			if (isValidSourceGapNotice(envelope, topic)) {
				_lastSourceGap = envelope;
				_onGapMarker(envelope);
				return;
			}
			_lastSourceGap = null;
			if (_hiddenAt !== null) _hiddenAt = now();
			if (_replaced !== null) _rememberChange(envelope);
			if (!initialLoaded) bufferBeforeAnswer(envelope);
			else if (_lastReplayEpoch !== undefined) _receiveCounted(envelope);
			else if (_applicationSeq === undefined || envelope.seq === undefined || _acceptApplication(envelope)) _jitter.dispatch(envelope);
		});
		initial = false;
	}

	/**
	 * The server proved it lost relayed frames for this stream's topic: what the
	 * stream shows is short by at least `lost` frames and its resume cursor can
	 * no longer be trusted. Drop the cursor now and re-snapshot after a local
	 * random delay in [0, j) when the marker carries a de-herd window `j`, so a
	 * large room does not refetch at once. Markers that arrive before that
	 * re-snapshot is sent collapse into it; one that arrives after needs its own,
	 * since what was lost after the snapshot was taken is only signalled by the
	 * later marker.
	 * @param {any} envelope
	 */
	function _onGapMarker(envelope, backoff = 0) {
		// Freeze only numbered views. Channels have no replacement snapshot
		// and must still deliver events during a delayed resubscribe.
		if (_lastReplayEpoch !== undefined || _applicationSeq !== undefined) initialLoaded = false;
		_dropResumeCursors();
		_resnapshotOwed = true;
		const targeted = envelope.event === 'gap' && envelope.data?.jitterMs > 0;
		if (targeted && !_snapshotRetries) _snapshotRetries = 3;
		if (_gapTimer !== null) return;
		// If a recovery was already scheduled, wait for both delays. Whichever
		// timer finishes last sends that one retry, using the same budget.
		const duringBackoff = _overflowRetryTimer !== null;
		// Targeted lobby recovery uses send(), which carries the window
		// in the gap payload. Broadcast markers use the envelope field.
		const j = envelope.j ?? (envelope.event === 'gap' ? envelope.data?.jitterMs : undefined);
		const delay = typeof j === 'number' && j > 0 ? randomFloat() * (j > 60000 ? 60000 : j) : 0;
		_gapTimer = setTimer(() => {
			_gapTimer = null;
			// A subscribe sent since (a reconnect, a resume) already asked for the
			// full snapshot; while the socket is down the reconnect will.
			if (!_resnapshotOwed || subCount === 0 || !clientState.socketUp || _closedForGoodNow()) return;
			if (_overflowRetryTimer !== null) return;
			if (bufferWeight < 0) {
				if (fetching) return;
				if (duringBackoff) retryFullSubscribe();
				else _recoverAnswerOverflow();
				return;
			}
			// A later source notice can invalidate this in-flight snapshot.
			// Keep the topic listener attached while its answer is pending.
			_jitter.clear();
			initialLoaded = false;
			fetching = false;
			resetBuffer();
			fetchAndSubscribe();
		}, backoff + delay);
	}

	/**
	 * Listen for lost frames, replay generation changes and incomplete replays
	 * on the bound topic.
	 * The adapter delivers them on the reserved `__replay:<topic>` store,
	 * which has no wire subscription of its own.
	 */
	function _listenForGaps() {
		if (_gapTopic === topic && _gapUnsub) return;
		_stopGapListener();
		if (!topic) return;
		_gapTopic = topic;
		let initial = true;
		_gapUnsub = _conn().on('__replay:' + topic).subscribe((envelope) => {
			// The store hands a new subscriber the last event it saw, which may
			// be a marker an earlier listener already acted on.
			if (initial || !envelope) return;
			if (envelope.event === 'gap' || envelope.event === 'rehydrate'
				|| (envelope.event === 'end' && envelope.data?.truncated === true)) _onGapMarker(envelope);
		});
		initial = false;
	}

	function _stopGapListener() {
		_stopResume();
		_snapshotRetries = 0;
		if (_gapUnsub) { _gapUnsub(); _gapUnsub = null; }
		_gapTopic = null;
		if (_gapTimer !== null) { clearTimer(_gapTimer); _gapTimer = null; }
	}

	/**
	 * Bind this stream to its server-resolved wire topic: mark it server-managed,
	 * hold the managed ref, route topic errors and denials here. Idempotent for
	 * the same topic; a topic switch releases the old one. Shared by the early
	 * attach frame and the subscribe response so the two can never drift.
	 * @param {string | null} nextTopic
	 */
	function _bindTopic(nextTopic) {
		if (topic && topic !== nextTopic) {
			if (topicUnsub) { topicUnsub(); topicUnsub = null; }
			// A reconnect can authenticate as a different user even when
			// the application never explicitly closed the connection.
			_discardRows();
			// Another topic is another list, such as the one of another user.
			_replaced = null;
		}
		topic = nextTopic || null;
		if (!topic) { _stopGapListener(); return; }
		// The server subscribes this connection to `topic` itself (the stream
		// RPC runs platform.subscribe after the guard / access filter), so mark
		// it server-managed: the client attaches its dispatch store WITHOUT
		// emitting a redundant subscribe frame, and the reconnect
		// resubscribe-batch skips it. Under wire-subscribe authorization that
		// is what keeps a legitimate reconnect from racing the server's
		// re-subscribe. Must precede _subscribeLive().
		_adapterClient.setTopicManaged(topic);
		// Hold an adapter ref across listener replacement and pending requests.
		// A topic switch transfers that ownership to the new wire topic.
		if (_managedHeldTopic !== topic) {
			if (_managedHeldTopic) _sendManagedRelease(_managedHeldTopic);
			_managedRefAcquire(topic);
			_managedHeldTopic = topic;
		}
		_registerTopicErrorSetter(topic, _setError);
		ensureDenialsListener();
		_listenForGaps();
	}

	/** @type {boolean} The in-flight subscribe installed the live listener from an attach frame */
	let _attachInstalledListener = false;
	/** @type {boolean} The in-flight subscribe acquired the managed ref from an attach frame */
	let _attachAcquiredRef = false;

	/**
	 * Undo what an attach frame installed for a subscribe that will never
	 * resolve (rejected, timed out): the live listener (and the frames it
	 * buffered) and the managed ref. Anything held before the fetch stays.
	 * @param {boolean} [keepRef] - hand the ref to the caller instead of releasing it
	 * @returns {string | null} the topic of the ref handed over
	 */
	function _abandonAttach(keepRef) {
		if (_attachInstalledListener && topicUnsub) {
			topicUnsub();
			topicUnsub = null;
			resetBuffer();
		}
		let kept = null;
		if (_attachAcquiredRef && _managedHeldTopic) {
			const releasedTopic = _managedHeldTopic;
			_managedHeldTopic = null;
			if (keepRef) kept = releasedTopic;
			else _sendManagedRelease(releasedTopic);
		}
		_attachInstalledListener = false;
		_attachAcquiredRef = false;
		return kept;
	}

	/**
	 * Stop waiting for the in-flight subscribe. A request the batch has not
	 * sent is withdrawn; one already sent is returned for the caller to hand to
	 * an orphan record, since the server may still subscribe the socket.
	 * @returns {{ id: string, ticket: SubscribeTicket } | null}
	 */
	function _dropRequest() {
		const id = pendingId;
		const ticket = _ticket;
		pendingId = null;
		_ticket = null;
		if (!id) return null;
		if (ticket && ticket.state === 'sent') return { id, ticket };
		if (ticket) ticket.state = 'done';
		const entry = pending.get(id);
		if (entry) {
			pending.delete(id);
			if (entry.timer) clearTimer(entry.timer);
		}
		return null;
	}

	// The pending stream answer missed data. Keep the existing displayed value
	// until the new loader establishes a complete baseline.
	function retryFullSubscribe() {
		if (topicUnsub) { topicUnsub(); topicUnsub = null; }
		_jitter.clear();
		_dropResumeCursors();
		fetchAndSubscribe();
	}

	// A circuit breaker answered with its fallback instead of the loader. What
	// the page shows stays, and the stream asks again until the loader answers.
	let _fallbackPending = false;
	let _fallbackRetries = 0;
	/** @type {any} */
	let _fallbackTimer = null;
	/** From this many on, a refused subscribe waits long enough to show its error. */
	const _SLOW_RETRIES = 4;
	const _REFUSED_CODES = ['OVERLOADED', 'UNAVAILABLE', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE'];
	const _FALLBACK_RETRY_CODES = ['SERVICE_UNAVAILABLE', 'INTERNAL_ERROR', 'INTERNAL', 'LOCK_EXECUTION_TIMEOUT', 'UNAVAILABLE', 'OVERLOADED', 'RATE_LIMITED', 'TIMEOUT'];

	/**
	 * What hydrate() took from the page while the stream was live. `.load()`
	 * returns the fallback of an open breaker like any other value, and only
	 * the marked answer to the reload tells what `given` was. `later` holds what
	 * the page got since: events of the server, local edits with their handle and
	 * changes of a finished mutate(). The last `waiting` of them are events that
	 * wait for the answer. `undo` is the last step before, `running`
	 * says of each mutate() at that time whether its change was hidden.
	 * @type {{ given: any, value: any, hasMore: boolean, cursor: any, later: { change: any, manual: any, committed: boolean }[], waiting: number, weight: number, undo: any, running: Map<any, boolean> } | null}
	 */
	let _replaced = null;

	/** @param {any} given @param {any} value @param {{ change: any, handle: any }[]} edits local ones that `value` lacks */
	function _rememberReplaced(given, value, edits) {
		// Live events write into the array on the page.
		if (Array.isArray(given)) given = given.slice();
		// The rows before still count when nothing took their place, or only what
		// the page was given, with its changes or as page data once more.
		if (_replaced && (value === undefined || sameData(_replaced.given, given) || sameData(value, given))) _replaced.given = given;
		else if (value !== undefined && bufferWeight >= 0 && (edits.length > 0 || !sameData(value, given))) {
			// A load that is in flight has not put its events into the rows yet.
			_replaced = { given, value, hasMore: _hasMore, cursor: _cursor, later: [], waiting: 0, weight: 0, undo: _history[_historyIndex], running: new Map(_optimisticQueue.map(entry => [entry, entry.hidden])) };
			for (const { change, handle } of edits) _rememberChange(change, handle);
			for (const event of buffer) _rememberChange(event);
		}
	}

	/**
	 * Something for the rows that may come back, within the limits of `buffer`.
	 * With a part of it lost they would be out of date and do not come back. The
	 * page has a local change at once, but not the events that wait for an answer:
	 * those come after it and can confirm it, also when another request took over.
	 * @param {any} change @param {any} [manual] @param {boolean} [committed]
	 */
	function _rememberChange(change, manual = null, committed = false) {
		const page = _replaced;
		if (page === null) return;
		// The page appends live events to the rows of a replacement.
		const { data } = change;
		if (Array.isArray(data)) change = { ...change, data: data.slice() };
		else if (isPage(data) && Array.isArray(data.data)) change = { ...change, data: { ...data, data: data.data.slice() } };
		const local = manual !== null || committed;
		if (initialLoaded) page.waiting = 0;
		else if (!local) page.waiting++;
		page.later.splice(page.later.length - (local ? page.waiting : 0), 0, { change, manual, committed });
		page.weight += typeof change === 'function' ? 64 : envelopeWeight(change, WAITING_WEIGHT_MAX);
		if (page.later.length > _PRE_ANSWER_MAX || page.weight > WAITING_WEIGHT_MAX) _replaced = null;
	}

	/** Put the rows back if hydrate() was given this fallback. @param {any} fallback */
	function _restoreReplaced(fallback) {
		if (!_replaced) return;
		const { given, hasMore, cursor, later, undo, running } = _replaced;
		let { value } = _replaced;
		_replaced = null;
		// The `data` of a page is missing on a fallback that is not one.
		if (given !== undefined && !sameData(given, _prepareRows(fallback))) return;
		// The page has shown this array.
		if (Array.isArray(value)) value = value.slice();
		if (_optimisticQueue.length > 0) {
			_serverValue = _prepareAndIndex(value, /** @type {Map<any, number>} */ (_serverIndex));
			_serverChangedInQueue = true;
			// What a change does was read off the rows that stood in for these.
			for (const entry of _optimisticQueue) {
				if (!running.get(entry)) entry.hidden = false;
				if (!running.has(entry)) entry.touched = entry.pendingKeys = undefined;
			}
			_replayQueue();
		} else currentValue = _prepareAndIndex(value, _index);
		_presenceFieldOrder.clear();
		_presenceSeeded.clear();
		_cursorOrder.clear();
		_replaceManualSnapshot();
		_replacePage({ hasMore, cursor });
		const step = _history.lastIndexOf(undo);
		_history.length = step + 1;
		_setHistoryIndex(step);
		for (const { change, manual, committed } of later) {
			if (committed) {
				// One that throws here either did so before or misses a row.
				try { _commitChange(change); } catch {}
				continue;
			}
			// The handle can still take the edit back.
			if (manual) { manual.snapshot = _manualSnapshot; manual.owner = manual.entry = null; }
			_applyMerge(change, false, manual);
			if (manual?.discarded) manual.owner?.finalize(manual.entry);
		}
		resetBuffer();
	}

	function _cancelFallbackRetry() {
		if (_fallbackTimer === null) return;
		clearTimer(_fallbackTimer);
		_fallbackTimer = null;
	}

	function _endFallback() {
		_cancelFallbackRetry();
		_fallbackPending = false;
		_fallbackRetries = 0;
	}

	/**
	 * After one to two times `first`, later each time, at most 30 seconds apart
	 * unless the server asks for more. Returns the wait, 0 when nothing can ask.
	 */
	function _scheduleFallbackRetry(first = 1500, retryAfter = 0) {
		_cancelFallbackRetry();
		if (!subCount || !clientState.socketUp || _closedForGoodNow()) return 0;
		const delay = Math.min(first * 2 ** _fallbackRetries++, 15000);
		const wait = Math.min(Math.max(delay, retryAfter) + delay * randomFloat(), 2147483647);
		_fallbackTimer = setTimer(() => {
			_fallbackTimer = null;
			if (fetching || _gapTimer !== null || _overflowRetryTimer !== null) _scheduleFallbackRetry(first);
			else fetchAndSubscribe();
		}, wait);
		return wait;
	}

	/**
	 * The server had no room for this subscribe, or could not decide it. Ask again
	 * for as long as the view is open. A short wait stays invisible, a longer one
	 * shows the error until the stream loads, and so does a question that nobody
	 * answered after a refusal.
	 * @param {any} err @param {boolean} reload the refused request asked for a full snapshot
	 */
	function _retryRefused(err, reload) {
		const unanswered = err?.code === 'TIMEOUT' && _fallbackRetries > 0;
		if ((!unanswered && !_REFUSED_CODES.includes(err?.code)) || err.reason === 'topic_limit') return false;
		const wait = _scheduleFallbackRetry(250, err.retryAfter);
		if (wait === 0) return false;
		// An answer proves the socket: the next one can subscribe at once.
		if (!unanswered) _reconnectAttempts = 0;
		if (reload && topicUnsub && currentValue !== undefined) {
			// The socket still receives this topic: go on showing its events on
			// the rows of the page, which stay out of date until the reload.
			if (bufferWeight < 0) resetBuffer();
			initialLoaded = true;
			_drainBuffer();
			_resnapshotOwed = true;
		}
		if (unanswered || wait > 4000) _setError(err);
		return true;
	}

	/**
	 * The breaker let one of these questions through and the loader failed, or
	 * nobody answered. The page is no worse off than before: go on asking.
	 * @param {any} err
	 */
	function _continueFallback(err) {
		if (!_fallbackPending || !subCount || !clientState.socketUp || _closedForGoodNow()) return false;
		if (!_FALLBACK_RETRY_CODES.includes(err?.code)) {
			_endFallback();
			return false;
		}
		// A gap notice received meanwhile has its own timer for a full load.
		if (_resnapshotOwed && _gapTimer !== null) return true;
		if (bufferWeight < 0) {
			_recoverAnswerOverflow();
			return true;
		}
		initialLoaded = true;
		_drainBuffer();
		_finishSubscribe();
		_scheduleFallbackRetry(1500, err.retryAfter);
		return true;
	}

	/** Apply the events that arrived while an answer without a value was due. */
	function _drainBuffer() {
		if (buffer.length === 0) return;
		// The page has them now, so a later local change comes after them.
		if (_replaced !== null) _replaced.waiting = 0;
		_applyBatch(buffer.filter(evt => _applicationSeq === undefined || evt.seq === undefined || _acceptApplication(evt)));
		if (_optimisticQueue.length > 0) _recomputeDisplay();
		else store.set(currentValue);
		resetBuffer();
	}

	function _cancelOverflowRetry() {
		if (_overflowRetryTimer === null) return;
		clearTimer(_overflowRetryTimer);
		_overflowRetryTimer = null;
	}

	function _recoverAnswerOverflow() {
		// Respect the source notice's de-herd timer when both identify the
		// same lost window. That timer will account for this overflow.
		if (_gapTimer !== null) return;
		const delay = _PRE_ANSWER_RETRY_DELAYS[_overflowRetries++];
		if (delay === 0) {
			retryFullSubscribe();
			return;
		}
		if (delay !== undefined) {
			_overflowRetryTimer = setTimer(() => {
				_overflowRetryTimer = null;
				if (subCount > 0 && _gapTimer === null) retryFullSubscribe();
			}, delay + Math.floor(delay * randomFloat()));
			return;
		}
		_dropResumeCursors();
		if (topic) _unregisterTopicErrorSetter(topic, _setError);
		_releaseTopicSubscription();
		_jitter.clear();
		_setError(new RpcError('OVERLOADED', `Stream '${path}' could not keep up during subscribe`));
		_scheduleFallbackRetry(4000);
	}

	function _finishSubscribe() {
		if (fetching || _resnapshotOwed || _closedForGoodNow()) return;
		// Once the baseline and its queued frames are applied, an earlier
		// outage no longer ages its cursor. A hidden outage starts from here.
		_downAt = _listenerDown ? now() : null;
		if (_hiddenAt !== null) _hiddenAt = now();
		_reconnectAttempts = 0;
		_overflowRetries = 0;
		_snapshotRetries = 0;
		_clearError();
		if (fetching || _closedForGoodNow()) return;
		// A late answer from a lost socket may refresh the data only.
		if (_listenerDown) _setReconnecting();
		else {
			_status = 'connected';
			_statusStore.set('connected');
			if (!fetching && _status === 'connected') _trackInFlight(false);
		}
		if (!fetching && !_resnapshotOwed && !_closedForGoodNow()) _setPhase('attached');
	}

	/**
	 * Fetch initial data and subscribe to live updates.
	 */
	function fetchAndSubscribe() {
		if (fetching) return;
		_cancelFallbackRetry();
		clearHeld();
		ensureListener();
		ensureDisconnectListener();
		// Also while a close() made inside another store's update is still on
		// its way to the client's status listener.
		if (_closedForGoodNow()) {
			_closedForGood();
			return;
		}
		_setPhase('attaching');
		fetching = true;
		// A resnapshot over a healthy socket keeps its connected status. One
		// more question of a stream that shows its error is not loading either.
		if (!_fallbackPending && (_fallbackRetries === 0 || _status !== 'error')) _trackInFlight(true);
		// Frames received before this subscribe must not land after its
		// answer, and an answer need not carry them again (a channel resends
		// nothing): apply them now, so a resume starts after them.
		_applyReceivedFrames();
		initialLoaded = false;
		if (!resuming || bufferWeight < 0) resetBuffer();
		const waiting = buffer.length;
		_attachInstalledListener = false;
		_attachAcquiredRef = false;

		// This request supersedes one still in flight (a reconnect or a
		// refetch that did not wait for it).
		if (pendingId) {
			const prev = _dropRequest();
			if (prev) _orphanSubscribe(prev.id, prev.ticket, null, false, _streamTimeout());
		}

		const id = _nextId();
		pendingId = id;
		const conn = _conn();

		/** @type {any} */
		// The first subscribe after a gap marker asks for a full snapshot.
		const retrySnapshot = _resnapshotOwed && _snapshotRetries > 0;
		if (_resnapshotOwed) {
			_resnapshotOwed = false;
			_dropResumeCursors();
		} else if (_fallbackPending) {
			// A live event may have set a cursor. The rows before it are missing.
			_dropCursors();
		}
		const request = { rpc: path, id, args: dynamicArgs || [], stream: true, attach: true };
		const snapshotFromLive = _replayNeedsSnapshot;
		if (!snapshotFromLive) {
			if (_lastSeq !== null) {
				request.seq = _lastSeq;
				if (_lastReplayEpoch !== undefined) request.epoch = _lastReplayEpoch;
				if (_applicationSeq !== undefined) request.applicationSeq = _applicationSeq;
			}
			if (_lastVersion !== undefined) request.version = _lastVersion;
		}
		const resumeTopic = topic;
		if (_schemaVersion !== undefined) request.schemaVersion = _schemaVersion;
		/** @type {SubscribeTicket} */
		const ticket = { request, state: 'queued', topic: null };
		_ticket = ticket;

		const _startTime = now();
		const timeout = _streamTimeout();
		const timer = setTimer(() => {
			pendingId = null;
			_ticket = null;
			fetching = false;
			// The server may still answer and subscribe the socket: an orphan
			// record releases that, along with the ref an attach frame took.
			const handedRef = _abandonAttach(true);
			if (ticket.state === 'sent') {
				_orphanSubscribe(id, ticket, handedRef, false, timeout);
			} else {
				ticket.state = 'done';
				pending.delete(id);
				if (handedRef) _sendManagedRelease(handedRef);
			}
			if (now() - _startTime > Math.max(90000, timeout * 3)) {
				_stopResume();
				_setError(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
				return;
			}
			const late = new RpcError('TIMEOUT', `Stream '${path}' timed out after ${formatTimeout(timeout)}`);
			if (_continueFallback(late)) return;
			if (!_retryResume(late)) {
				if (resumeRetries === 3) _fallbackRetries = _SLOW_RETRIES;
				_stopResume();
				if (!_retryRefused(late, request.seq === undefined && request.version === undefined)) _setError(late);
			}
		}, timeout);

		pending.set(id, new PendingEntry(
			(response) => {
				fetching = false;
				pendingId = null;
				_ticket = null;
				// Bound and settled before any store update runs app code.
				_bindTopic(response.topic || null);
				_subscribeDone(ticket);
				// Without early attach the listener installs here; the initial-
				// emission guard skips any retained frame already in the store,
				// including a cached source-gap notice from before this full load.
				_subscribeLive(request.seq === undefined && request.version === undefined);
				_attachInstalledListener = false;
				_attachAcquiredRef = false;
				const applicationAnswer = response.applicationSeq === true;
				const replayAnswer = !applicationAnswer && response.replay === true && response.fromSeq !== true;
				// Early attachment only knows the local declaration. If the
				// server needs more history, retry under its actual settings.
				if (folded) {
					const changedMerge = response.merge && response.merge !== merge;
					const changedLimit = response.max !== undefined &&
						((merge === 'latest' && response.max > max) || (merge === 'cursor' && response.max !== max));
					if (changedMerge || changedLimit) {
						if (changedMerge) { merge = response.merge; _syncIndexKind(true); }
						_configuredMax = response.max ?? (merge === 'latest' ? 50 : 0);
						max = _configuredMax;
						_loseBuffer();
					}
					// Only frames after the requested cursor can overlap its replay.
					if (replayAnswer && request.seq !== undefined && bufferWeight >= 0 && _counted(buffer[0], response.epoch) &&
						/** @type {number} */ (firstBufferedSeq) <= request.seq) _loseBuffer();
				}
				if (bufferWeight < 0) { _recoverAnswerOverflow(); return; }
				// A gap or hydrate() can invalidate this answer before the
				// replacement request leaves.
				if (_resnapshotOwed) {
					if (_gapTimer === null) retryFullSubscribe();
					return;
				}
				// A buffer replay that cannot fill the gap is not applied: the
				// stream subscribes again without a cursor and takes the full
				// snapshot. A `delta.fromSeq` answer carries the application's own
				// numbering and is applied as given.
				const changedTopic = resumeTopic !== null && response.topic !== resumeTopic;
				if ((changedTopic && (response.replay || response.unchanged || response.delta)) ||
					(replayAnswer && !_replayContinues(response, ticket.request))) {
					retryFullSubscribe();
					return;
				}
				let head = response.seq;
				const counted = Number.isSafeInteger(response.epoch) && Number.isSafeInteger(head);
				const prevReplayEpoch = _lastReplayEpoch;
				/** @type {Set<number> | null} */
				let earlyEpochs = null;
				/** @type {typeof buffer | null} */
				let holdForeign = null;
				let events = response.data;
				// The loader ran after the request and saw everything before it.
				if (waiting && response.replay !== true) {
					if (!folded) buffer.splice(0, waiting);
					else if (!counted || !_counted(buffer[0], response.epoch)) resetBuffer();
				}
				if (counted && buffer.length) {
					// Folding keeps only the end of a run. If the run itself began
					// after a hole, nothing here can fill it.
					if (folded && _counted(buffer[0], response.epoch) && /** @type {number} */ (firstBufferedSeq) > head + 1) {
						retryFullSubscribe();
						return;
					}
				}
				if (counted) {
					if (prevReplayEpoch !== undefined && prevReplayEpoch !== response.epoch) {
						clearAsking();
						otherEpochs = null;
					}
					_settleEpochs(response.epoch);
				} else {
					clearAsking();
				}
				if (counted && buffer.length) {
					if ((response.merge || merge) === 'crud') {
						const split = buffer.findIndex(frame => frame.epoch !== undefined && frame.epoch !== response.epoch && !otherEpochs?.has(frame.epoch));
						if (split !== -1) {
							holdForeign = buffer.slice(split);
							buffer.length = split;
						}
					}
					for (const { epoch } of buffer) {
						if (epoch !== undefined && epoch !== response.epoch) (earlyEpochs ??= new Set()).add(epoch);
					}
					if (earlyEpochs && replayAnswer && !folded && Array.isArray(events)) events = _interleave(events, head, response.epoch);
					if (buffer.length) head = _orderBuffer(head, response.epoch, replayAnswer);
				}
				// A loader snapshot or a flag seeded without a resume cursor can
				// establish a lower baseline after a reset. Incremental replies
				// only advance the held sequence.
				// Application cursors have no replay epoch. A snapshot for a new
				// schema must retire those cursors and the old delta version too.
				const schemaChanged = request.schemaVersion !== undefined && response.schemaVersion !== undefined
					&& request.schemaVersion !== response.schemaVersion;
				if (response.delta !== true && !response.unchanged) _applicationSeq = response.applicationSeq;
				const replacesCursor = response.replay !== true || ticket.request.seq === undefined;
				if (head !== undefined && (replacesCursor || _lastSeq === null || head > _lastSeq)) {
					_lastSeq = head;
					_lastReplayEpoch = Number.isSafeInteger(response.epoch) ? response.epoch : undefined;
					_replayNeedsSnapshot = false;
				} else if (schemaChanged || ((response.replay === false || _replayNeedsSnapshot) && _lastReplayEpoch !== undefined)) {
					// The loader could not establish a new replay head.
					_lastSeq = null;
					_lastReplayEpoch = undefined;
					_replayNeedsSnapshot = false;
				}

				if (!response.unchanged && response.delta !== true) {
					if (!(applicationAnswer && response.replay === true)) resetApplication();
					if (_applicationSeq !== undefined) appHigh = _lastSeq;
				}
				_channel = response.channel === true;
				// A full reply after tentative live events replaces its version
				// baseline too. Do not retain an older version when none is returned.
				if (response.version !== undefined || snapshotFromLive || schemaChanged) {
					_lastVersion = response.version;
				}

				// Install server-provided options BEFORE applying diffs/replay,
				// so _applyMerge uses the correct merge strategy and key field.
				const prevMerge = merge;
				const prevKey = key;
				if (response.merge) merge = response.merge;
				if (response.key) key = response.key;
				if (merge !== prevMerge || key !== prevKey) _syncIndexKind(true);
				if (response.prepend !== undefined) prepend = response.prepend;
				if (response.degradedRetry === true) _restoreReplaced(response.data);
				else _replaced = null;
				const keepsValue = (response.channel || response.degraded)
					&& (_optimisticQueue.length > 0 ? _serverValue : currentValue) !== undefined;
				const incrementalReply = response.unchanged === true || keepsValue
					|| ((response.delta === true || response.replay === true) && Array.isArray(response.data));
				if (response.max !== undefined) {
					_configuredMax = response.max;
					if (incrementalReply && (merge === 'latest' || (merge === 'crud' && prepend))) {
						max = Math.max(max, _configuredMax);
					} else {
						max = _configuredMax;
					}
					_manualRollbacks?.setMax?.(max);
				}
				if (response.rowVersion) rowVersion = response.rowVersion;
				if (response.self !== undefined) _setSelf(response.self);

				// Handle unchanged response (delta sync - nothing changed)
				if (response.unchanged === true) {
					initialLoaded = true;
					// Drain anything buffered between listener attach and now
					_drainBuffer();
					if (initialLoaded) { resuming = false; resumeRetries = 0; }
					_finishSubscribe();
					_endFallback();
					return;
				}

				// An incremental answer contains received server writes. Applying
				// them confirms matching optimistic handles, so retain those facts
				// if an app callback delivers a later burst during settlement.
				const incremental = (response.delta === true || response.replay === true) && Array.isArray(response.data);
				const oldServer = _serverValue;
				let replacedRows = false;

				if (response.delta === true && Array.isArray(response.data)) {
					// Delta rows update the same baseline that _applyMerge writes.
					// A displayed optimistic create need not exist on the server yet.
					_applyBatch((function* () {
						for (const item of response.data) {
							yield { event: item._deleted ? 'deleted' : (_serverIndex ?? _index).has(item[key]) ? 'updated' : 'created', data: item };
						}
					})());
				} else if (response.replay === true && Array.isArray(response.data)) {
					if (applicationAnswer) for (const evt of events) if (evt.seq !== undefined) _rememberApplication(evt);
					_applyBatch(events);
				} else if (keepsValue) {
					// Channels have no loader and answer with an empty placeholder, and
					// degraded snapshots indicate a transient shared-store read failure
					// (e.g. Redis outage on room presence/owner/rooms) or a breaker
					// fallback: keep the existing value instead of flashing to empty.
					// Room recovery pushes the fresh snapshot once storage answers
					// again; after a fallback this stream asks for it.
					// Derived streams are deliberately not covered: their response
					// is a fresh compute that runs after the topic subscribe, and a
					// recompute published before that subscribe (between SSR and
					// hydration, or during a disconnect) reaches this client only
					// through this response.
				} else {
					replacedRows = true;
					max = _configuredMax;
					if (_optimisticQueue.length > 0) {
						_serverValue = _prepareAndIndex(response.data, /** @type {Map<any, number>} */ (_serverIndex));
						_serverChangedInQueue = true;
					} else {
						currentValue = _prepareAndIndex(response.data, _index);
					}
					_presenceFieldOrder.clear();
					_presenceSeeded.clear();
					_cursorOrder.clear();
				}

				if (_optimisticQueue.length > 0) {
					const displayed = _replayQueue().value;
					if (bufferWeight < 0 && !incremental) {
						_serverValue = oldServer;
						_rebuildIndexFn(_serverValue, /** @type {Map<any, number>} */ (_serverIndex));
						_recoverAnswerOverflow();
						return;
					}
					currentValue = displayed;
					_rebuildIndex();
				} else if (!replacedRows) {
					_rebuildIndex();
				}
				if (replacedRows) _replaceManualSnapshot();

				if (response.delta === true || response.replay === true) {
					// A gap-fill does not replace the retained pagination position.
					if (response.cursor !== undefined || response.hasMore !== undefined) {
						_setPage(response.hasMore === undefined ? _hasMore : response.hasMore, response.cursor ?? null);
					}
				} else if (replacedRows) {
					_replacePage(response);
				}
				if (response.schemaVersion !== undefined) _schemaVersion = response.schemaVersion;

				const overflowed = bufferWeight < 0;
				if (!overflowed) initialLoaded = true;
				if (Array.isArray(currentValue)) currentValue = currentValue.slice();
				store.set(currentValue);
				_recordHistory();
				if (overflowed || bufferWeight < 0) {
					if (!fetching) _recoverAnswerOverflow();
					return;
				}

				// A buffer without checked generations only names its head. Its early
				// frames all apply, except those a replayed value already includes.
				if (buffer.length > 0) {
					let included = null;
					let replacedTo = -1;
					if (!applicationAnswer && !counted && (merge === 'latest' || merge === 'set') && response.replay === true && response.fromSeq !== true && Array.isArray(response.data)) {
						included = new Set();
						for (const evt of response.data) {
							if (Number.isSafeInteger(evt.seq) && evt.seq >= 0) {
								included.add(evt.seq);
								if (merge === 'set' && evt.seq > replacedTo) replacedTo = evt.seq;
							}
						}
					}
					_applyBatch(buffer.filter(evt => {
						if (_applicationSeq !== undefined && evt.seq !== undefined && !_acceptApplication(evt)) return false;
						return !included?.has(evt.seq) && !(replacedTo >= 0 && Number.isSafeInteger(evt.seq) && evt.seq <= replacedTo);
					}));
					if (_optimisticQueue.length > 0) _recomputeDisplay();
					else {
						store.set(currentValue);
						_recordHistory();
					}
				}
				resetBuffer();
				if (initialLoaded) { resuming = false; resumeRetries = 0; }
				if (holdForeign !== null && initialLoaded && subCount > 0) {
					for (const frame of holdForeign) {
						if (frame.epoch !== undefined && frame.epoch !== response.epoch) _askEpoch(frame.epoch);
						bufferBeforeAnswer(frame);
					}
				}
				if (earlyEpochs && initialLoaded && subCount > 0) for (const epoch of earlyEpochs) _askEpoch(epoch);
				_finishSubscribe();
				if (response.degradedRetry === true) {
					_fallbackPending = true;
					_scheduleFallbackRetry();
				} else _endFallback();
			},
			(err) => {
				fetching = false;
				pendingId = null;
				_ticket = null;
				// A subscribe that attached early and then failed (the server rolled
				// its subscription back) must not keep the listener or the managed
				// ref the attach frame acquired; anything held before this fetch
				// stays, exactly as before.
				_abandonAttach();
				// A disconnect rejects a request that may never have left the
				// adapter's send queue; it goes out on the next open, after this
				// stream has moved on to a fresh subscribe.
				if (err && err.code === 'DISCONNECTED' && ticket.state === 'sent' && ticket.topic === null) {
					_orphanSubscribe(id, ticket, null, true, _streamTimeout());
				} else {
					_subscribeDone(ticket);
				}
				if (_continueFallback(err)) return;
				// The stream's own status listener may have shown the close already.
				// A server can answer a subscribe with CONNECTION_CLOSED too, on a
				// socket that stays open.
				if (_retryResume(err)) return;
				if (resumeRetries === 3) _fallbackRetries = _SLOW_RETRIES;
				_stopResume();
				const retryable = _hydratingPage ? err?.code !== 'FORBIDDEN' && err?.code !== 'UNAUTHENTICATED' : err?.code === 'UNAVAILABLE';
				if (retrySnapshot && retryable && _snapshotRetries > 0 && subCount > 0 &&
					clientState.socketUp && !_closedForGoodNow() && _gapTimer === null) {
					const delay = 1000 * (1 << (3 - _snapshotRetries--));
					_fallbackRetries = _SLOW_RETRIES;
					_onGapMarker({ event: 'gap', j: 1000 }, delay);
					return;
				}
				if (clientState.terminated && err && err.code === 'CONNECTION_CLOSED') _closedForGood();
				else if (!_retryRefused(err, request.seq === undefined && request.version === undefined)) _setError(err instanceof RpcError ? err : new RpcError('STREAM_ERROR', err?.message || 'Stream failed'));
			},
			timer,
			false,
			false,
			true,
			/**
			 * Early attach: the server named the wire topic after subscribing the
			 * socket and before running the loader. Bind it and install the live
			 * listener now, while `initialLoaded` is still false, so every frame
			 * the snapshot read cannot see lands in `buffer` instead of being
			 * dropped for want of a store. The response then replays the buffer
			 * over the snapshot as it always has.
			 * @param {string | null | undefined} attachTopic
			 */
			(attachTopic) => {
				if (!attachTopic || pendingId !== id) return;
				const heldBefore = _managedHeldTopic;
				const listenerBefore = topicUnsub;
				_bindTopic(attachTopic);
				_subscribeNamed(ticket, attachTopic);
				// A full load starts after this early attach. The adapter's
				// cached notice predates it, but a new delivery can supersede it.
				_subscribeLive(request.seq === undefined && request.version === undefined);
				_attachAcquiredRef = heldBefore !== _managedHeldTopic;
				_attachInstalledListener = listenerBefore === null && topicUnsub !== null;
			},
			null
		));

		_batchedSubscribe(ticket);
	}

	function _releaseTopicSubscription() {
		if (topicUnsub) { topicUnsub(); topicUnsub = null; }
		_stopGapListener();
		resetBuffer();
		if (_managedHeldTopic) {
			const releasedTopic = _managedHeldTopic;
			_managedHeldTopic = null;
			_sendManagedRelease(releasedTopic);
		}
	}

	/**
	 * Tear down WS-level subscription handles, transient flags, and any
	 * in-flight subscribe request. Leaves the in-memory data model
	 * (currentValue, _index, _history, _lastSeq, _lastVersion, _cursor,
	 * _hasMore, _schemaVersion, topic) intact so that a subscribe() call
	 * landing during the resume-grace window can reattach listeners,
	 * call fetchAndSubscribe() with the retained seq and version, and
	 * let a stream resume from replay, its application log or its loader.
	 */
	function _releaseSubscription() {
		// A subscribe already sent goes to an orphan record together with the
		// managed ref, which it releases once the server has answered: a frame
		// sent now could reach the server ahead of the subscribe and be undone
		// by it.
		const inFlight = _dropRequest();
		if (inFlight) {
			const handedRef = _managedHeldTopic;
			_managedHeldTopic = null;
			_orphanSubscribe(inFlight.id, inFlight.ticket, handedRef, false, _streamTimeout());
		}
		_releaseTopicSubscription();
		_cancelFallbackRetry();
		_cancelOverflowRetry();
		_overflowRetries = _fallbackRetries = 0;
		if (statusUnsub) {
			statusUnsub();
			statusUnsub = null;
		}
		if (_quiescenceUnsub) {
			_quiescenceUnsub();
			_quiescenceUnsub = null;
		}
		if (_countedInFlight) {
			_countedInFlight = false;
			_removeInFlight();
		}
		_cancelReconnect();
		_discardScheduledFrames();
		fetching = false;
		_setPhase('detached');
	}

	function _discardScheduledFrames() {
		_cancelScheduledFlush();
		_jitter.clear();
		_cursorFrames = null;
		_cursorNext = 0;
		_cursorDirect = false;
		_frameValue = undefined;
		_framePage = undefined;
		_frameCount = 0;
		_latestHead = 0;
		_frameDeletes.count = 0;
		if (_frameChanged && _optimisticQueue.length === 0) _rebuildIndex();
		_frameChanged = false;
		_drainQueued = false;
	}

	function _discardRows(keepClose = false) {
		_discardScheduledFrames();
		if (_optimisticQueue.length) {
			_optimisticQueue.length = 0;
			_optimisticQueue = [];
		}
		_serverValue = null;
		_serverIndex = null;
		_serverChangedInQueue = false;
		_resetSession(keepClose);
	}

	// Mounted streams keep their last snapshot while offline. A replacement
	// connection has no proof it belongs to the previous account.
	function _switchSession(epoch = clientState.closedEpoch) {
		if (sessionEpoch >= epoch) return;
		sessionEpoch = epoch;
		_releaseTopicSubscription();
		_discardRows(clientState.terminated && _closedError !== null && _error === _closedError);
	}

	function _staleSession() {
		return sessionEpoch < clientState.closedEpoch &&
			(!clientState.terminated || sessionEpoch + 1 < clientState.closedEpoch || (subCount === 0 && _explicitlyClosed()));
	}

	function _enterSession() {
		if (_staleSession()) _switchSession();
		// During another store's notification the close can still be queued.
		else if (!subCount && !clientState.terminated && _explicitlyClosed()) _switchSession(clientState.closedEpoch + 1);
	}

	/**
	 * Drop only the replay/delta cursors so the next fetchAndSubscribe() omits
	 * `seq`/`version` and the server answers with a full rehydrate instead of a
	 * gap-fill. Unlike _resetSession this keeps currentValue and the display
	 * model intact, so a too-stale reconnect refreshes in place with no blank
	 * flash - the full `data` reply replaces the value when it lands.
	 */
	function _dropResumeCursors() {
		_dropCursors();
		_replacePage(null);
	}

	function _dropCursors() {
		_stopResume();
		resetApplication();
		_lastSeq = null;
		_applicationSeq = undefined;
		_lastReplayEpoch = undefined;
		_replayNeedsSnapshot = false;
		_lastVersion = undefined;
	}

	/**
	 * Reset the in-memory data model and error state. Runs when the
	 * resume-grace window expires with no new subscriber, or immediately
	 * on cleanup when resumeGraceMs is 0. After this runs, the next
	 * subscribe() is a true cold start.
	 */
	function _resetSession(keepClose = false) {
		_endFallback();
		_replaced = null;
		_stopResume();
		holeWait = _HOLE_WAIT_MS;
		askedAfter = Infinity;
		otherEpochs = null;
		resetApplication();
		_replaceManualSnapshot();
		_lastSourceGap = null;
		if (topic) _unregisterTopicErrorSetter(topic, _setError);
		topic = null;
		initialLoaded = false;
		resetBuffer();
		currentValue = undefined;
		_index.clear();
		_presenceFieldOrder.clear();
		_presenceSeeded.clear();
		_cursorOrder.clear();
		_history = [];
		_historyIndex = -1;
		_reconnectAttempts = 0;
		_resnapshotOwed = false;
		_lastSeq = null;
		_applicationSeq = undefined;
		_lastReplayEpoch = undefined;
		_replayNeedsSnapshot = false;
		_lastVersion = undefined;
		_schemaVersion = initialSchemaVersion;
		_loadingMore = null;
		_hydratingPage = false;
		max = _configuredMax;
		_downAt = null;
		_graceStartAt = null;
		// A store subscriber can synchronously ask for a page or undo.
		_setPage(false, null);
		_syncHistoryControls();
		_setSelf(null);
		store.set(undefined);
		if (!keepClose) {
			_error = null;
			_errorStore.set(null);
			_status = 'loading';
			_statusStore.set('loading');
		}
		// The phase is owned by the lifecycle transitions ('detached' from the
		// release that precedes every reset, 'attaching' from the next
		// subscribe); the documented machine has no edge back into
		// 'initialized', and stamping it here made a detach flash the
		// not-started state before it settled on 'detached'. 'failed' is the
		// one value this has to clear: it tracks the error state, the release
		// keeps the topic's error setter registered so a denial can still
		// stamp it inside the grace window, and the error itself is cleared
		// just above - a phase reporting a failure with no error to show
		// would outlive it for as long as the store is cached.
		if (!keepClose && _phase === 'failed') _setPhase(subCount ? 'attaching' : 'detached');
		_devtoolsStream(path, null, 0, merge);
	}

	/**
	 * Full cleanup: release WS handles AND reset session state. Equivalent
	 * to the pre-grace cleanup; used when resumeGraceMs is 0 (opt-out) or
	 * when grace expires.
	 */
	function cleanup() {
		_releaseSubscription();
		_resetSession();
	}

	/** @type {boolean} Whether a microtask-deferred cleanup is pending (handles rapid sync unsub+resub) */
	let _pendingCleanup = false;
	/** @type {ReturnType<typeof setTimeout> | null} Resume-grace expiry timer; non-null while state is being retained for a possible resume */
	let _resumeGraceTimer = null;
	/** @type {boolean} Whether the stream is in the resume-grace window (released WS, retained data) */
	let _inGracePeriod = false;
	/** @type {(() => void) | null} The internal retain `attach()` holds (a store subscriber that ignores values), so an attached stream needs no UI subscriber */
	let _attachHold = null;
	/** @type {boolean} Set by detach(): the next last-unsubscriber cleanup tears down IMMEDIATELY (no resume grace) and rests in the 'detached' phase */
	let _detachRequested = false;

	/** @param {boolean} inFlight */
	function _trackInFlight(inFlight) {
		if (inFlight && !_countedInFlight) {
			_countedInFlight = true;
			_addInFlight();
		} else if (!inFlight && _countedInFlight) {
			// A connected status subscriber can hydrate again before the
			// previous attach finishes notifying its observers.
			if (_status === 'connected' && _resnapshotOwed) return;
			_countedInFlight = false;
			_removeInFlight();
		}
	}

	/**
	 * Wire up the per-subscribe lifecycle listeners: quiescence tracking
	 * (registers the stream with the global in-flight counter) and the
	 * reconnect-on-open watcher. Shared between first-subscribe and
	 * resume-from-grace so both paths get the same listener setup.
	 * @param {number | null} [agingSince] - when the retained cursor started
	 *   aging: a grace resume carries it until its answer or a reconnect
	 */
	function _attachLifecycleListeners(agingSince) {
		// Fresh baseline: any outage clock from a prior listener generation is
		// stale (that reconnect either completed or the stream released). A
		// grace resume carries its cursor's age instead, so a reconnect before
		// its answer ages the cursor from there.
		_downAt = agingSince ?? null;
		_listenerDown = false;
		_hiddenAt = null;
		_quiescenceUnsub = _statusStore.subscribe((s) => {
			_trackInFlight(s === 'loading' || s === 'reconnecting');
		});

		// `status.subscribe` fires synchronously with the current value, which
		// for a stream subscribing during page hydration is usually 'connecting'
		// (since `_conn()` is lazy on the first subscriber). Filter on 'open'
		// first and track whether we've ever seen one, so the FIRST 'open' is
		// the lifetime baseline rather than treating it as a reconnect bounce.
		let hasOpenedOnce = false;
		let droppedBeforeOpen = false;
		/** True while `status.subscribe` reports the value current at attach. */
		let attaching = true;
		statusUnsub = _conn().status.subscribe((s) => {
			if (s !== 'failed') {
				_switchSession();
				if (_phase === 'failed' && _error === _closedError) _setPhase('attaching');
			}
			// A tab hidden over an open socket ('suspended') is up: the socket
			// still carries this stream's subscription and frames.
			if (s !== 'open' && s !== 'suspended') {
				_endResume();
				_cancelFallbackRetry();
				_cancelOverflowRetry();
				_cancelReconnect();
				// First step away from a live connection: record when the outage
				// began (once) so the reconnect can measure how stale the retained
				// cursor is. Only after we have opened at least once - the initial
				// pre-open 'connecting' is not an outage. Behind a hidden tab the
				// drop may only be seen on wake: age from the last proof of life.
				if (hasOpenedOnce && _downAt === null) _downAt = _hiddenAt ?? now();
				_hiddenAt = null;
				_listenerDown = hasOpenedOnce;
				if (!hasOpenedOnce && (s === 'disconnected' || s === 'failed')) {
					droppedBeforeOpen = true;
					// Ages the retained cursor for the resubscribe below.
					if (_downAt === null) _downAt = now();
				}
				if (s === 'failed') _closedForGood();
				else if (subCount > 0 && _status === 'connected') _setReconnecting();
				return;
			}
			if (s === 'suspended') {
				if (_hiddenAt === null) _hiddenAt = now();
			} else {
				_hiddenAt = null;
			}
			// Hiding or showing the tab keeps the socket and this stream's
			// subscription: only a real drop subscribes again.
			if (hasOpenedOnce && !_listenerDown) return;
			_listenerDown = false;
			// A subscribe queued behind a closed socket may age past the trust
			// bound before its first open. Supersede it before accepting any
			// response; the adapter may already own its serialized old frame.
			if (fetching && _ticket && (_ticket.request.seq !== undefined || _ticket.request.version !== undefined)
				&& _downAt !== null && now() - _downAt > _getResumeMaxCursorAgeMs()) {
				hasOpenedOnce = true;
				_cancelReconnect();
				_dropResumeCursors();
				fetching = false;
				fetchAndSubscribe();
				return;
			}
			if (!hasOpenedOnce) {
				hasOpenedOnce = true;
				// The first open is the baseline when it is the value reported at
				// attach, or while this stream's subscribe is still on its way.
				// Opening later with nothing in flight, the stream subscribes again
				// as it would after a reconnect if it never loaded (a failed connect
				// rejected its queued request, or it timed out waiting for the
				// socket) or the socket dropped since (it loaded over a socket that
				// opened behind a hidden tab and lost that subscription).
				if (attaching || fetching || (initialLoaded && !droppedBeforeOpen)) return;
			}
			if (subCount > 0) {
				_overflowRetries = _fallbackRetries = 0;
				_setReconnecting();
				_cancelReconnect();
				const token = _reconnectToken;
				const runReconnect = () => {
					if (token !== _reconnectToken || subCount === 0) return;
					if (topicUnsub) {
						topicUnsub();
						topicUnsub = null;
					}
					initialLoaded = false;
					fetching = false;
					resetBuffer();
					// Cursor time-check: if the connection was down longer than a
					// retained cursor is trusted, a seq/version gap-fill could
					// silently miss data the server pruned by time (not by seq).
					// Drop the resume cursor so the server sends a full rehydrate
					// instead of trusting a stale watermark.
					if (_downAt !== null && now() - _downAt > _getResumeMaxCursorAgeMs()) {
						_dropResumeCursors();
					}
					// Only an answer refreshes the cursor; queuing while down does not.
					fetchAndSubscribe();
				};
				// First reconnect after a socket open flushes in the next microtask so
				// all streams on the connection coalesce into a single batched subscribe
				// frame at t+0ms (the adapter already dispersed the WS reconnect). Keep
				// jittered backoff for subsequent retries if the first attempt fails.
				if (_reconnectAttempts === 0) {
					_reconnectAttempts++;
					microtask(runReconnect);
				} else {
					let delay;
					if (_reconnectAttempts === 1) {
						delay = 20 + Math.floor(randomFloat() * 80);
					} else {
						const base = Math.min(1000 * Math.pow(2.2, _reconnectAttempts - 2), 300000);
						delay = Math.floor(base * (0.75 + randomFloat() * 0.5));
					}
					_reconnectAttempts++;
					_reconnectTimer = setTimer(() => {
						_reconnectTimer = null;
						runReconnect();
					}, delay);
				}
			}
		});
		attaching = false;
	}

	/**
	 * The connection closed for good: nothing reloads this stream, so a pending
	 * reconnect is dropped and the stream shows why. Its data stays. `.error`
	 * reports it once; a stream that still shows it (subscribed again from its
	 * grace window) only returns to the failed state.
	 */
	function _closedForGood() {
		_cancelFallbackRetry();
		_cancelOverflowRetry();
		_cancelReconnect();
		if (_closedError === null || _error !== _closedError) {
			_closedError = new RpcError('CONNECTION_CLOSED', 'Connection permanently closed');
			_setError(_closedError);
			return;
		}
		_status = 'error';
		_statusStore.set('error');
		_setPhase('failed');
		// A first subscribe shows the close before its devtools entry exists.
		_devtoolsStreamError(path, _error);
	}

	function _waitForAttach() {
		if (_phase === 'attached') return Promise.resolve();
		// Already failed with no retry in flight (e.g. a FORBIDDEN denial):
		// reject now instead of hanging - the caller decides whether to
		// detach() and re-attach().
		if (_phase === 'failed' && _error !== null) return Promise.reject(_error);
		return new Promise((resolve, reject) => {
			let settled = false;
			const un = _phaseStore.subscribe((p) => {
				if (settled) return;
				if (p === 'attached') {
					settled = true;
					microtask(() => un());
					resolve();
				} else if (p === 'detached' || p === 'failed') {
					settled = true;
					microtask(() => un());
					if (p === 'detached') reject(new RpcError('CANCELLED', `Stream '${path}' detached during attach`));
					else reject(_error || new RpcError('STREAM_ERROR', `Stream '${path}' failed to attach`));
				}
			});
		});
	}

	const stream = _withCurrent({
		// Stamped metadata so test-affordances like `subscribeAt`
		// (`svelte-realtime/testing/client`) can construct a parallel store
		// at a chosen schemaVersion without needing the user to pass the
		// path string by hand. Not part of the public store contract.
		__streamPath: path,
		__streamOptions: options,
		__streamArgs: dynamicArgs,
		error: _withCurrent({ subscribe: _errorStore.subscribe }, () => _error),
		status: _withCurrent({ subscribe: _statusStore.subscribe }, () => _status),
		pending: _withCurrent(
			{ subscribe: _subscribePending },
			() => _pendingSubCount > 0
				? _pending
				: (_phase === 'attaching' && typeof window !== 'undefined' && monotonicNow() - _attachStarted >= pendingDelay)
		),
		phase: _withCurrent({ subscribe: _phaseStore.subscribe }, () => _phase),

		/**
		 * Explicitly attach the subscription and resolve once the server has
		 * confirmed it ('attached'), or reject when the attach fails. Holds an
		 * internal retain so the stream stays attached with no UI subscriber;
		 * with the retain in place the auto-reattach machinery (reconnect
		 * resubscribe, resume) keeps re-entering 'attaching' -> 'attached' on
		 * every outage. The "don't publish until fully attached" pattern:
		 * `await store.attach()` before issuing the RPC that publishes - the
		 * server subscribed this connection before the resolve, so delivery is
		 * guaranteed rather than racing the subscribe (events landing between
		 * the server-side subscribe and the resolve are buffered and drained).
		 * Idempotent: an attached stream resolves immediately.
		 * @returns {Promise<void>}
		 */
		attach() {
			if (_attachHold === null) {
				_attachHold = this.subscribe(() => {});
			}
			return _waitForAttach();
		},

		/**
		 * Explicitly detach: release the `attach()` retain and, when no other
		 * subscriber remains, tear the subscription down IMMEDIATELY (no
		 * resume-grace retention - detach means "done", not "maybe coming
		 * back"), resting in the 'detached' phase. With live UI subscribers
		 * the stream stays attached on their behalf; detach() then only drops
		 * the retain. A later subscribe()/attach() re-attaches from scratch.
		 */
		detach() {
			if (_attachHold !== null) {
				const hold = _attachHold;
				_attachHold = null;
				// Arm the grace-less teardown ONLY for the unsubscribe this call
				// itself triggers; if other subscribers remain after the hold
				// releases, the flag is cleared below so it can never hijack
				// their eventual last-unsubscribe.
				_detachRequested = true;
				hold();
			}
			if (subCount > 0) _detachRequested = false;
		},

		/** @internal Observe the server-assigned participant key on shared room streams. */
		__subscribeSelf(fn) {
			if (!_selfSubs) _selfSubs = new Set();
			_selfSubs.add(fn);
			fn(_self);
			return () => {
				if (!_selfSubs) return;
				_selfSubs.delete(fn);
				if (_selfSubs.size === 0) _selfSubs = null;
			};
		},

		subscribe(fn) {
			if (!subCount) _enterSession();
			if (subCount++ === 0) {
				if (_pendingCleanup) {
					// Rapid sync resub (same microtask) - cancel the pending cleanup,
					// WS subscription is still attached.
					_pendingCleanup = false;
					_cleanupsPending--;
					_detachRequested = false;
					if (_listenerDown && _status === 'connected') _setReconnecting();
				} else if (_inGracePeriod) {
					// Resume during the grace window: WS handles were released but
					// session state (currentValue, _lastSeq, _lastVersion, _cursor)
					// is intact. Re-attach lifecycle listeners and call
					// fetchAndSubscribe() sends the retained seq and version on the
					// subscribe envelope. A gap can use the application log or the loader.
					if (_resumeGraceTimer) {
						clearTimer(_resumeGraceTimer);
						_resumeGraceTimer = null;
					}
					_inGracePeriod = false;
					// Cursor time-check, same rationale as the reconnect path: the
					// retained cursor may be older than the trust bound - the grace
					// idle plus any outage that began before the unsubscribe. Age it
					// from the earlier of the socket drop and the grace release
					// (_attachLifecycleListeners carries it into the new listener
					// generation), and rehydrate fully past the bound instead of
					// gap-filling stale.
					const _agingSince = _downAt !== null ? _downAt : _graceStartAt;
					if (_agingSince !== null && now() - _agingSince > _getResumeMaxCursorAgeMs()) {
						_dropResumeCursors();
					}
					_graceStartAt = null;
					// Flip status back to 'loading' so the newly-attached quiescence
					// subscriber sees us as in-flight while the resume envelope is
					// outstanding (it fires synchronously with the current value).
					// Closed for good, nothing loads: show the close first, so the
					// quiescence subscriber never counts the stream as in flight.
					if (_closedForGoodNow()) _closedForGood();
					else {
						_status = 'loading';
						_statusStore.set('loading');
					}
					_attachLifecycleListeners(_agingSince);
					fetchAndSubscribe();
					_devtoolsStream(path, topic, subCount, merge);
				} else {
					// First subscriber - start the stream
					fetchAndSubscribe();
					_devtoolsStream(path, topic, subCount, merge);
					_attachLifecycleListeners();
				}
			}

			// Svelte registers its callback before delivering the current value.
			// Acquire the unsubscribe handle before calling application code.
			let initialValue;
			let notify = value => { initialValue = value; };
			let unsub = fn === retainOnly ? retainOnly : store.subscribe(value => notify(value));
			notify = fn;
			try {
				fn(initialValue);
			} catch (err) {
				unsubscribe();
				throw err;
			}
			initialValue = undefined;
			return unsubscribe;

			function unsubscribe() {
				if (!unsub) return;
				const release = unsub;
				unsub = null;
				release();
				if (--subCount === 0) {
					_pendingCleanup = true;
					_cleanupsPending++;
					microtask(() => {
						if (!_pendingCleanup) return;
						_pendingCleanup = false;
						_cleanupsPending--;
						if (subCount === 0) {
							if (_detachRequested) {
								// Explicit detach(): tear down NOW - the caller said "done",
								// not "component unmounted, maybe coming back" - and rest in
								// the 'detached' phase (a later subscribe()/attach() re-runs
								// the machine from 'attaching').
								_detachRequested = false;
								cleanup();
								_setPhase('detached');
								return;
							}
							const graceMs = _getResumeGraceMs();
							if (graceMs > 0) {
								// Release WS handles immediately (give server back the
								// subscription, stop counting toward quiescence) but
								// retain session state for graceMs to support pause/resume
								// and back/forward navigation patterns. If a new
								// subscribe() lands before the timer fires, it resumes
								// from the retained seq via fetchAndSubscribe. The retained
								// state takes what was received before the release.
								_endResume();
								_applyReceivedFrames();
								_releaseSubscription();
								_inGracePeriod = true;
								// Start (or keep) the cursor-aging clock: a socket that
								// dropped since the last answer, or a resume that was never
								// answered, set _downAt earlier and wins; otherwise aging
								// begins now, at the release.
								_graceStartAt = now();
								_resumeGraceTimer = setTimer(() => {
									_resumeGraceTimer = null;
									_inGracePeriod = false;
									_resetSession();
								}, graceMs);
							} else {
								cleanup();
							}
						}
					});
				}
			}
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
			_enterSession();
			_drainReceivedFrames();
			_devtoolsStreamEvent(path, event, data);
			const manual = { snapshot: _manualSnapshot, cancelled: false, owner: null, entry: null, discarded: false };
			_rememberChange({ event, data }, manual);
			_applyNow({ event, data }, manual);
			const rollback = () => {
				if (manual.cancelled) return;
				_drainReceivedFrames();
				manual.cancelled = true;
				const owner = manual.owner;
				let model;
				if (owner && owner === _manualRollbacks && owner.remove(manual.entry)) {
					model = owner.display();
				}
				manual.owner = null;
				manual.entry = null;
				if (!model) return;
				if (!owner.active || !owner.hasLive) { owner.clear(); _manualRollbacks = null; }
				if (_optimisticQueue.length > 0) {
					_serverValue = model.value;
					_serverIndex = _adoptModelIndex(model.value, model.index);
					_serverChangedInQueue = true;
					_recomputeDisplay();
				} else {
					currentValue = model.value;
					_rebuildIndex();
					store.set(currentValue);
				}
			};
			// The handle stays the same when its edit moves to another tracker.
			if (typeof FinalizationRegistry === 'function') (_rollbacks ??= new FinalizationRegistry(settleHandle)).register(rollback, manual);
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
			_enterSession();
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
			_drainReceivedFrames();
			if (_optimisticQueue.length >= clientState.maxOptimisticQueueDepth) {
				throw new Error(
					'[svelte-realtime] mutate(): in-flight optimistic queue depth ' +
					_optimisticQueue.length + ' exceeds MAX_OPTIMISTIC_QUEUE_DEPTH=' +
					clientState.maxOptimisticQueueDepth + '. ' +
					'Either the server is unresponsive (mutates are not settling) or ' +
					'the call site is firing mutates faster than the server can confirm. ' +
					'Throttle the call site, or check WS health.'
				);
			}

			let optimisticKey = _NO_OPTIMISTIC_KEY;
			if (isEvent) {
				const k = mergeKeyField(merge, key);
				if (k && optimisticChange.data != null && typeof optimisticChange.data === 'object' && optimisticChange.data[k] !== undefined) {
					optimisticKey = optimisticChange.data[k];
				}
			}

			if (_optimisticQueue.length === 0) {
				// Default to [] for array-merge types when the loader has not
				// resolved yet (currentValue still undefined). Without this,
				// an early-click optimistic change that does e.g.
				// `(current) => [...current, item]` throws synchronously on
				// `[...undefined]`, the mutate rejects, and the user sees
				// nothing land. The eventual loader response replaces
				// currentValue cleanly via the response path, and the still-
				// in-flight optimistic entry replays against the new
				// _serverValue when the server's confirming event arrives.
				const isArrayMerge = merge === 'crud' || merge === 'presence' || merge === 'cursor' || merge === 'latest';
				const baseline = currentValue === undefined && isArrayMerge ? [] : currentValue;
				_serverValue = Array.isArray(baseline) ? baseline.slice() : baseline;
				_serverIndex = _cloneIndex(_index);
				_serverChangedInQueue = false;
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
			const queue = _optimisticQueue;
			const enteredQueue = queue.length === 0;
			_optimisticQueue.push(entry);
			const _discard = () => {
				const idx = _optimisticQueue.indexOf(entry);
				if (idx < 0) return;
				_optimisticQueue.splice(idx, 1);
				if (_optimisticQueue.length === 0) {
					_serverValue = null;
					_serverIndex = null;
					_serverChangedInQueue = false;
					_syncHistoryControls();
				}
			};

			// Run the change before the operation starts, and the operation
			// before the change shows. A change that throws rejects with no call
			// sent; an operation that throws synchronously rejects with nothing
			// shown; a subscriber that sends in reaction to the optimistic value
			// puts its frame on the wire after the frame that caused it.
			let replayed;
			let op;
			const hiddenBefore = _hiddenCount;
			try {
				replayed = _replayQueue(entry);
				op = asyncOp();
			} catch (err) {
				_discard();
				// An entry this replay hid still shows what it last produced.
				if (_hiddenCount !== hiddenBefore && _optimisticQueue.length > 0) _recomputeDisplay(true);
				throw err;
			}
			if (queue !== _optimisticQueue) return op;
			currentValue = replayed.value;
			_index = replayed.index;
			if (enteredQueue) _syncHistoryControls();
			// The call is out: from here the operation decides how mutate settles.
			_publish(true);

			/** @param {boolean} success */
			const settle = (success) => {
				// The server publishes a committed change before it answers the
				// call, so its own event can still be waiting for jitter or a
				// render. Apply it first so it can confirm this entry.
				_drainReceivedFrames();
				// A session change discards outstanding edits. Their operations
				// still settle, but cannot update another account's baseline.
				assert(entry.change != null && typeof entry.serverConfirmed === 'boolean', 'realtime/optimistic.queue.entry.shape', { hasChange: entry.change != null, serverConfirmedType: typeof entry.serverConfirmed });
				const idx = _optimisticQueue.indexOf(entry);
				if (idx < 0) return;
				_optimisticQueue.splice(idx, 1);
				// A change hidden after it threw on a replay is not applied either.
				const applies = success && !entry.serverConfirmed && !entry.superseded;
				// It can throw on the page data and still fit the rows before.
				if (applies && !(entry.hidden && _replaced?.running.get(entry))) _rememberChange(entry.change, null, true);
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
						_reportMutateError('the optimistic change threw when applied to the server state, so it is not shown until the server publishes it', err);
					}
				}
				if (_optimisticQueue.length === 0) _drainQueue(true);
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
		 * @param {{ createOptimistic: Function }} rpc - RPC stub from
		 *   `$live/<module>` (or returned by `__rpc()`).
		 * @param {any[]} callArgs - Arguments to forward to the RPC.
		 * @param {((current: any, args: any[]) => any) | { event: string, data: any }} change
		 * @returns {Promise<any>}
		 */
		createOptimistic(rpc, callArgs, change) {
			if (!rpc || typeof rpc.createOptimistic !== 'function') {
				throw new Error('[svelte-realtime] store.createOptimistic: first argument must be an RPC stub with a .createOptimistic method (use the Vite-generated $live/* exports or __rpc()-built callables)');
			}
			return rpc.createOptimistic(this, callArgs, change);
		},

		/**
		 * Load the next page of data (cursor-based pagination).
		 * The server must return `{ data, hasMore, cursor }` for this to work.
		 *
		 * @param {...any} extraArgs - Additional arguments passed to the server initFn
		 * @returns {Promise<boolean>} Whether more pages are available after this load
		 */
		async loadMore(...extraArgs) {
			_enterSession();
			if (_hydratingPage && subCount > 0) await _waitForAttach();
			if (_loadingMore?.generation === _pageGeneration || !_hasMore || _cursor == null) return false;
			if (clientState.terminated) {
				throw new RpcError('CONNECTION_CLOSED', 'Connection permanently closed');
			}
			ensureListener();
			const conn = _conn();
			let retries = 0;
			/** @returns {Promise<boolean>} */
			const request = () => new Promise((resolve, reject) => {
				const id = _nextId();
				const pageTopic = topic;
				const mine = _loadingMore = { generation: _pageGeneration };
				// The server subscribes the socket again for a page (the request
				// takes the stream path), so the page holds the stream's topic
				// until it is answered: a release in between stays off the wire.
				// A page the stream stops waiting for goes to an orphan record.
				const heldTopic = _managedHeldTopic;
				if (heldTopic) _managedRefAcquire(heldTopic);
				/** @type {SubscribeTicket} */
				const ticket = { request: null, state: 'done', topic: null };
				const _startTime = now();
				const timeout = _streamTimeout();
				const timer = setTimer(() => {
					_orphanSubscribe(id, ticket, heldTopic, false, timeout);
					if (_loadingMore === mine) _loadingMore = null;
					if (now() - _startTime > Math.max(90000, timeout * 3)) {
						reject(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
						return;
					}
					reject(new RpcError('TIMEOUT', `loadMore '${path}' timed out after ${formatTimeout(timeout)}`));
				}, timeout);

				// A cursor can expire on the server when the list is replaced.
				// Its refusal is as stale as a successful answer for the old page.
				function currentPage() {
					_drainReceivedFrames();
					if (_loadingMore !== mine) { resolve(false); return false; }
					if (mine.generation === _pageGeneration) { _loadingMore = null; return true; }
					// The snapshot with the new cursor can still be on its way.
					const attached = subCount > 0 && _phase === 'attaching' ? _waitForAttach() : Promise.resolve();
					resolve(attached.then(() => {
						if (_loadingMore !== mine || !_hasMore || _cursor == null) return false;
						if (retries++ === 3) throw new RpcError('OVERLOADED', `Stream '${path}' changed repeatedly during loadMore`);
						return request();
					}));
					return false;
				}

				pending.set(id, new PendingEntry(
					(response) => {
						// The topic the page subscribed: released unless a stream
						// still holds it (a page asked for after the stream let go
						// of its topic would otherwise keep the socket subscribed).
						if (typeof response.topic === 'string') {
							_managedRefAcquire(response.topic);
							_sendManagedRelease(response.topic);
						}
						if (heldTopic) _sendManagedRelease(heldTopic);
						if (!currentPage()) return;
						if (pageTopic && response.topic && response.topic !== pageTopic) {
							// A page can answer during the grace period, before a
							// fresh subscription has had a chance to change the topic.
							if (topic === pageTopic) {
								_releaseTopicSubscription();
								_discardRows();
							}
							resolve(false);
							return;
						}
						const page = response.data;
						const manual = _manualRollbacks;
						let model;
						if (manual && response.data !== undefined) {
							const base = manual.base;
							if (Array.isArray(response.data) && Array.isArray(base.value)) {
								const prior = base.value;
								const accepted = merge !== 'latest' && merge !== 'set' ? [] : null;
								base.value = _appendPage(prior, base.index, page, accepted);
								manual.setMax?.(max);
								if (merge === 'latest' && !prepend) manual.append(response.data.length);
								if (accepted) {
									const k = mergeKeyField(merge, key);
									manual.reindex(prior, accepted);
									for (const row of accepted) manual.confirm(row[k]);
								}
								if (merge !== 'set') model = manual.display();
								if (!manual.active || !manual.hasLive) _replaceManualSnapshot();
							} else _replaceManualSnapshot();
						}
						_setPage(response.hasMore ?? false, response.cursor ?? null);

						// Queue mode: currentValue is a display overlay recomputed
						// from _serverValue on every queue transition, so a page
						// concatenated into currentValue would vanish on the next
						// _recomputeDisplay. Apply the page to the un-overlaid
						// server state and recompute the display instead.
						if (_optimisticQueue.length > 0) {
							if (model) {
								_serverValue = model.value;
								_serverIndex = _adoptModelIndex(model.value, model.index);
								_serverChangedInQueue = true;
							} else if (Array.isArray(response.data) && Array.isArray(_serverValue)) {
								_serverValue = _appendPage(_serverValue, /** @type {Map<any, number>} */ (_serverIndex), page);
								_serverChangedInQueue = true;
							} else if (response.data !== undefined) {
								_serverValue = _prepareAndIndex(response.data, /** @type {Map<any, number>} */ (_serverIndex));
								_serverChangedInQueue = true;
							}
							// A page row must NOT absorb an in-flight queue entry with
							// the same key. A live event means "this change just
							// committed"; a page row only means "this is the row as of
							// the page query", which routinely PREDATES the in-flight
							// mutation. Absorbing it would mark the entry
							// serverConfirmed, so the replay would skip it and settle
							// would never graduate it onto _serverValue - silently
							// discarding a mutation the server accepted. Replaying the
							// queue on top of the page is already duplicate-free: a
							// keyed change whose key is in the index replaces the row
							// rather than appending a second one.
							_recomputeDisplay();
							resolve(_hasMore);
							return;
						}

						if (model) {
							currentValue = model.value;
							_rebuildIndex();
						} else if (Array.isArray(response.data) && Array.isArray(currentValue)) {
							currentValue = _appendPage(currentValue, _index, page);
						} else if (response.data !== undefined) {
							currentValue = _prepareAndIndex(response.data, _index);
						}

						store.set(currentValue);
						resolve(_hasMore);
					},
					(err) => {
						// A disconnect may have left the request in the adapter's
						// send queue, which goes out on the next open.
						if (err && err.code === 'DISCONNECTED') _orphanSubscribe(id, ticket, heldTopic, true, _streamTimeout());
						else if (heldTopic) _sendManagedRelease(heldTopic);
						if (err?.code !== 'DISCONNECTED' && err?.code !== 'CONNECTION_CLOSED' && !currentPage()) return;
						if (_loadingMore === mine) _loadingMore = null;
						reject(err instanceof RpcError ? err : new RpcError('LOAD_MORE_ERROR', err?.message || 'Load more failed'));
					},
					timer,
					false,
					false,
					true,
					null,
					null
				));

				conn.sendQueued({
					rpc: path,
					id,
					args: [...(dynamicArgs || []), ...extraArgs],
					stream: true,
					cursor: _cursor
				});
			});
			return request();
		},

		/**
		 * Whether more pages are available for loading.
		 * @returns {boolean}
		 */
		get hasMore() {
			return (moreControl ??= _control(() => _hasMore && !_staleSession())).current;
		},

		/** The opaque cursor supplied for the next page, or null if none was supplied. */
		get cursor() {
			// A detached Svelte bridge may cache its last value across a reset.
			// Keep the opaque cursor only in the stream session.
			void (cursorControl ??= _control(() => cursorVersion)).current;
			return _staleSession() ? null : _cursor;
		},

		/**
		 * Pre-populate the stream with SSR data.
		 * On first subscribe, sends the stream RPC to subscribe for live updates
		 * but keeps the SSR data visible (does not reset to undefined).
		 *
		 * @param {any} initialData - Data from the server load function
		 * @returns {{ subscribe: Function, optimistic: Function, hydrate: Function }}
		 */
		hydrate(initialData) {
			// close() can run inside another store notification, before the
			// adapter delivers its terminal status to the client listener.
			_switchSession(clientState.closedEpoch + (!clientState.terminated && _closedForGoodNow() ? 1 : 0));
			// Dev-only shape check: keyed and array-shaped merge strategies
			// (crud, latest, presence, cursor) hand later code an array; if a
			// load() callsite returns the wrong shape (a forgotten `.data`
			// unwrap, an object instead of an array, etc.), the failure surfaces
			// downstream as a confusing TypeError. Warn early with the stream
			// path and merge name so the fix is obvious. Stripped in production.
			if (_IS_DEV) {
				if (initialData != null && merge !== 'set' && !Array.isArray(initialData)) {
					console.warn(
						`[svelte-realtime] hydrate('${path}') merge='${merge}' expects an array, got ` +
						(typeof initialData === 'object' ? initialData.constructor?.name || 'object' : typeof initialData) +
						'.\n  See: https://svti.me/merge'
					);
				}
			}
			// A $derived can hydrate a store that $store already subscribes to.
			// Both draining earlier frames and replacing the rows notify Svelte.
			_untrack(() => {
				_drainReceivedFrames();
				// An optimistic delete can hide a row the server has already sent.
				const baseline = _manualRollbacks ? _manualRollbacks.base.value
					: _optimisticQueue.length ? _serverValue : currentValue;
				const edits = _manualRollbacks ? _manualRollbacks.pending() : [];
				_replaceManualSnapshot();
				// Edits and events change the array on the page. The app keeps its own.
				const rows = _prepareRows(Array.isArray(initialData) ? initialData.slice() : initialData);
				// A gap clears the cursors before its replacement loader answers or fails.
				const hasBaseline = initialLoaded || _lastSeq !== null || _lastVersion !== undefined
					|| _hasMore || _cursor != null || _loadingMore !== null
					|| ((fetching || _resnapshotOwed || topicUnsub) && currentValue !== undefined);
				const reload = _inGracePeriod || (!_channel && hasBaseline && !sameData(baseline, rows));
				if (reload || _replaced !== null) _rememberReplaced(rows, baseline, edits);
				if (reload) {
					// Page data carries no replay position. A full load in flight
					// already covers the change, but a pending resume cannot.
					_hydratingPage = true;
					const fullLoad = fetching && _ticket?.request.seq === undefined && _ticket?.request.version === undefined;
					if ((!subCount && !_pendingCleanup) || fullLoad || (_phase === 'failed' && !topicUnsub) || _closedForGoodNow()) {
						_dropResumeCursors();
					} else {
						// Coalesce the reload with any gap and let same-turn
						// optimistic edits settle before the subscribe goes out.
						// The stream was live, so one refusal must not end it.
						_snapshotRetries = 3;
						_onGapMarker({});
						_trackInFlight(true);
						_setPhase('attaching');
					}
				}
				if (_optimisticQueue.length > 0) {
					// The queue drain promotes _serverValue. Preserve the hydrated
					// rows under the optimistic changes until then.
					_serverValue = rows;
					_rebuildIndexFn(_serverValue, /** @type {Map<any, number>} */ (_serverIndex));
					_serverChangedInQueue = true;
					currentValue = _replayQueue().value;
				} else {
					currentValue = rows;
				}
				_rebuildIndex();
				store.set(currentValue);
			});
			return this;
		},

		/**
		 * Enable history tracking for undo/redo. The history is kept in this
		 * tab and also holds live events from other users.
		 * @param {number} [maxSize] - Maximum history entries (default 50)
		 */
		enableHistory(maxSize) {
			_enterSession();
			_historyEnabled = true;
			if (maxSize !== undefined) _historyMax = maxSize;
			// Record authoritative baseline (never a transient optimistic overlay)
			const baseline = _optimisticQueue.length > 0 ? _serverValue : currentValue;
			if (_history.length === 0 && baseline !== undefined) {
				const snapshot = Array.isArray(baseline) ? [...baseline] : baseline;
				_history.push(snapshot);
				_setHistoryIndex(0);
			}
		},

		/**
		 * Show the state before the last change, which may be a live event
		 * from another user. Changes only this tab, sends nothing to the server.
		 */
		undo() {
			_enterSession();
			_drainReceivedFrames();
			if (_optimisticQueue.length > 0) return;
			if (!_historyEnabled) {
				_historyEnabled = true;
				// Record baseline snapshot (same as enableHistory)
				if (_history.length === 0 && currentValue !== undefined) {
					const snapshot = Array.isArray(currentValue) ? [...currentValue] : currentValue;
					_history.push(snapshot);
					_setHistoryIndex(0);
				}
				return;
			}
			if (_historyIndex <= 0) return;
			_setHistoryIndex(_historyIndex - 1);
			_replaceManualSnapshot();
			_replaced = null;
			currentValue = Array.isArray(_history[_historyIndex])
				? [..._history[_historyIndex]]
				: _history[_historyIndex];
			_rebuildIndex();
			store.set(currentValue);
		},

		/**
		 * Show the state after the last undone change. Changes only this tab,
		 * sends nothing to the server.
		 */
		redo() {
			_enterSession();
			_drainReceivedFrames();
			if (_optimisticQueue.length > 0) return;
			if (!_historyEnabled) {
				_historyEnabled = true;
				// Record baseline snapshot (same as enableHistory)
				if (_history.length === 0 && currentValue !== undefined) {
					const snapshot = Array.isArray(currentValue) ? [...currentValue] : currentValue;
					_history.push(snapshot);
					_setHistoryIndex(0);
				}
				return;
			}
			if (_historyIndex >= _history.length - 1) return;
			_setHistoryIndex(_historyIndex + 1);
			_replaceManualSnapshot();
			_replaced = null;
			currentValue = Array.isArray(_history[_historyIndex])
				? [..._history[_historyIndex]]
				: _history[_historyIndex];
			_rebuildIndex();
			store.set(currentValue);
		},

		/**
		 * Whether there are entries to undo.
		 * @returns {boolean}
		 */
		get canUndo() {
			return (undoControl ??= _control(canUndo)).current;
		},

		/**
		 * Whether there are entries to redo.
		 * @returns {boolean}
		 */
		get canRedo() {
			return (redoControl ??= _control(canRedo)).current;
		},

		/**
		 * Pause history recording. Events still apply to the store value,
		 * but no snapshots are saved to the undo stack.
		 */
		pauseHistory() {
			_historyPaused = true;
		},

		/**
		 * Resume history recording after a pause.
		 * Records the current value as a snapshot so undo returns to
		 * the state at resume-time rather than before the pause.
		 */
		resumeHistory() {
			if (!_historyPaused) return;
			_historyPaused = false;
			_recordHistory();
		},

		/** Compatible alias of this store; `.current` is available directly. */
		rune() {
			return createReactiveStream(this);
		},

		/**
		 * Project each item of the stream's array through `fn`. Returns a
		 * mapped store with the same `{ subscribe, rune, map }` shape as the
		 * source, so it composes both with store auto-subscription
		 * (`$mapped`) and with `.current` for Svelte 5 fine-grained
		 * reactivity, and chains via further `.map()` calls.
		 *
		 * Semantics match the documented `(stream.current ?? []).map(fn)` pattern:
		 * a null or undefined source emits `[]`; an array source emits
		 * `source.map(fn)`; a non-array source emits `[]` after a dev-mode
		 * console.warn (set-merge streams and paginated wrappers are not
		 * arrays at the top level - users should `.map()` over the array
		 * field themselves).
		 *
		 * Avoids the `$derived(() => ...)` footgun: the value is a store,
		 * not a function reference, so no rune-helper confusion is possible.
		 *
		 * @template T, U
		 * @param {(item: T) => U} fn
		 * @returns {{ subscribe: (fn: (v: U[]) => void) => () => void, rune: () => { readonly current: U[] }, map: <V>(g: (item: U) => V) => any }}
		 *
		 * @example
		 * ```svelte
		 * <script>
		 *   import { todos } from '$live/todos';
		 *   const titles = todos.map(t => t.title);
		 * </script>
		 *
		 * {#each titles.current as title}<li>{title}</li>{/each}
		 * ```
		 */
		map(fn) {
			if (typeof fn !== 'function') {
				throw new Error('[svelte-realtime] .map(fn): fn must be a function');
			}
			return _createMappedStore(this, fn);
		},

		/**
		 * Return a wrapper store that only activates when `condition` is truthy.
		 * When condition becomes falsy, the underlying subscription is cleaned up.
		 *
		 * Accepts a boolean, a Svelte store (object with .subscribe), or a
		 * getter function (() => boolean). Stores and functions are reactive:
		 * the stream subscribes/unsubscribes as the condition changes.
		 *
		 * @param {boolean | { subscribe: Function } | (() => boolean)} condition
		 * @returns {{ subscribe: Function }}
		 */
		when(condition) {
			const self = this;
			let innerUnsub = null;
			// Determine condition type
			const isStore = Boolean(condition && typeof condition === 'object' && typeof condition.subscribe === 'function');
			const isFn = typeof condition === 'function';
			let currentVal = (!isStore && !isFn && condition) ? currentValue : undefined;
			let valVersion = -1;
			let staleVersion = -2;
			/** @type {Set<{ fn: (v: any) => void }>} */
			const subs = new Set();
			let subCount = 0;
			let active = false;
			let activating = false;
			/** @type {(() => void) | null} */
			let conditionUnsub = null;

			function readCondition() {
				if (isStore) return Boolean(_sampleCurrent(condition));
				if (isFn) return Boolean(condition());
				return Boolean(condition);
			}

			function activate() {
				if (innerUnsub || activating) return;
				activating = true;
				active = true;
				try {
					const unsub = self.subscribe((v) => {
						currentVal = v;
						valVersion = Object.is(v, currentValue) ? currentVersion : staleVersion--;
						for (const entry of subs) entry.fn(currentVal);
					});
					if (!active) unsub();
					else innerUnsub = unsub;
				} catch (err) {
					active = false;
					valVersion = -1;
					throw err;
				} finally {
					activating = false;
				}
			}

			function deactivate(keepValue = false) {
				if (!innerUnsub && currentVal === undefined && valVersion === -1) return;
				active = false;
				const unsub = innerUnsub;
				innerUnsub = null;
				valVersion = -1;
				unsub?.();
				if (keepValue) return;
				currentVal = undefined;
				for (const entry of subs) entry.fn(currentVal);
			}

			function handleCondition(value) {
				if (value && subCount > 0) {
					activate();
				} else if (!value) {
					deactivate();
				}
			}

			return _withCurrent({
				subscribe(fn) {
					const entry = { fn };
					let unsubscribed = false;
					const started = subCount === 0;
					subCount++;
					try {
						if (started) {
							if (isStore) {
								conditionUnsub = condition.subscribe((v) => handleCondition(v));
							} else if (isFn) {
								// Poll the getter on subscribe. For true reactivity with
								// Svelte 5 $state, users should wrap in $derived or pass a store.
								handleCondition(condition());
							} else if (condition) {
								activate();
							}
						}
						subs.add(entry);
						fn(currentVal);
					} catch (err) {
						unsubscribed = true;
						subs.delete(entry);
						if (--subCount === 0) {
							deactivate(true);
							const cUnsub = conditionUnsub;
							conditionUnsub = null;
							cUnsub?.();
						}
						throw err;
					}

					return () => {
						if (unsubscribed) return;
						unsubscribed = true;
						subs.delete(entry);
						if (--subCount === 0) {
							deactivate(true);
							const cUnsub = conditionUnsub;
							conditionUnsub = null;
							cUnsub?.();
						}
					};
				}
			},
			() => subCount > 0 ? currentVal : (readCondition() ? _peekCurrent(self) : undefined),
			() => subCount > 0 ? (active ? valVersion : -1) : (readCondition() ? _currentVersion(self) : -1)
			);
		}
	}, () => _staleSession() ? undefined : currentValue, () => _staleSession() ? -1 : currentVersion);
	return stream;
}
