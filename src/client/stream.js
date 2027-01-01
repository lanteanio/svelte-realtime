// @ts-check
import * as _adapterClient from 'svelte-adapter-uws/client';
import { MAX_RPC_BATCH_CALLS, STREAM_BATCH_BYTES } from '../shared/rpc-limits.js';
import { isValidSourceGapNotice } from '../shared/source-gap.js';
import { derived, writable } from 'svelte/store';
import { _withCurrent, _peekCurrent, _hasCurrent, _currentVersion, _fromStore, _notifyCurrent, _untrack } from './current.js';
import { mergeKeyField, rebuildIndex, dedupeRows, isPage, limitRows, prepareRows } from '../shared/merge.js';
import { sanitizeRowData, hasReservedKey } from '../shared/safe-assign.js';
import { now, monotonicNow, randomFloat, setTimer, clearTimer, microtask } from '../client-runtime.js';
import { createJitterDispatch } from './jitter-dispatch.js';
import { pageParts } from './stream-page-parts.js';
import { _managedRefAcquire, _listenToTopic, _sendManagedRelease, _subscribeSent, _subscribeNamed, _subscribeDone, _orphanSubscribe } from './subscribe-release.js';
import { envelopeWeight, WAITING_WEIGHT_MAX } from './payload-weight.js';
import { __devtools, _devtoolsStream, _devtoolsStreamEvent, _devtoolsStreamError } from './devtools-instrument.js';
import { formatTimeout } from './rpc-error.js';
import { clientState, RpcError, _isConnectionLoss, _IS_DEV, _useRAF, _nextId, PendingEntry, pending } from './internal-state.js';
import { _addInFlight, _removeInFlight } from './quiescence.js';
import { _onTopic } from './adapter-topics.js';
import { _conn, _closedForGoodNow, _explicitlyClosed, ensureListener, ensureDisconnectListener, ensureDenialsListener, _getTimeout, _getResumeGraceMs, _getResumeMaxCursorAgeMs, _registerTopicErrorSetter, _unregisterTopicErrorSetter } from './connection.js';
import { closedSessions } from './adapter-link.js';
import { _maybeHintPublishRate } from './rpc.js';

// A local flag lets bundlers drop recording hooks before minification.
const devtools = import.meta.env?.DEV === true && __devtools;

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

/** Frames retained between early topic attachment and its subscribe answer. */
const _PRE_ANSWER_MAX = 1024;

// A burst gets one immediate recovery. Repeated bursts back off, then stop.
const _PRE_ANSWER_RETRY_DELAYS = [0, 100, 200];

// Publish at least once per batch in a tab whose animation callbacks stop.
const _FRAME_PUBLISH_MAX = 1024;
// Hidden tabs suspend animation frames in Chromium and WebKit; publish pending
// updates on a one-second timer while `document.hidden` is true instead.
const _HIDDEN_FLUSH_MS = 1000;
// Cursor traffic arrives in bursts. Fold a short foreground batch together.
// Once rendering falls behind, fold the remaining arrivals individually.
const _CURSOR_BATCH_MAX = 256;
const _CURSOR_BATCH_MS = 100;

// A lone stream can reuse the first slot without touching the set every frame.
/** @type {(() => void) | null} */
let _firstWaiter = null;
/** @type {Set<() => void>} */
const _visibilityWaiters = /* @__PURE__ */ new Set();
/** @type {Document | null} */
let _visibilityDoc = null;

function _isDocumentHidden() {
	return typeof document !== 'undefined' && document.hidden === true;
}

function _onVisibilityChange() {
	// A callback can remove another stream or schedule its next frame.
	const rest = _visibilityWaiters.size ? [..._visibilityWaiters] : null;
	_firstWaiter?.();
	if (rest) for (const notify of rest) notify();
}

/** @param {() => void} fn */
function _watchVisibility(fn) {
	// Leave earlier waiters in order when the first one has already fired.
	if (_firstWaiter === null && !_visibilityWaiters.size) _firstWaiter = fn;
	else if (fn !== _firstWaiter) _visibilityWaiters.add(fn);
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
	if (fn === _firstWaiter) _firstWaiter = null;
	else _visibilityWaiters.delete(fn);
	if (_firstWaiter === null && !_visibilityWaiters.size && _visibilityDoc !== null) {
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
 * @param {import('./subscribe-release.js').SubscribeTicket} ticket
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

/**
 * How many sessions ended before this moment. Until the client follows the
 * connection the adapter counts them, so rows hydrated by then are not shown
 * to whoever signs in next.
 */
const _sessionEpoch = () => clientState.bindEpoch ? closedSessions() : clientState.closedEpoch;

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
		_subscribeSent(ticket);
		if (ticket.countReconnect) {
			ticket.countReconnect();
			// A sent ticket can outlive its stream while waiting for a release.
			ticket.countReconnect = undefined;
		}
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
 * The stream of a generated module in a build: it has the parts the page
 * brought, see stream-page-parts.js.
 * @param {string} path
 * @param {any} options
 * @param {boolean | undefined} isDynamic
 * @param {import('./stream-page-parts.js').MergeKinds} kinds - The merge kind the live file declares
 * @internal
 */
/* @__NO_SIDE_EFFECTS__ */ export function __pageStream(path, options, isDynamic, kinds) {
	return _stream(path, options, isDynamic, pageParts, kinds);
}

/**
 * @template T
 * @param {T | null} part
 * @param {string} method
 * @returns {T}
 */
function _part(part, method) {
	if (part) return part;
	throw new Error('[svelte-realtime] .' + method + '() is missing from this bundle, because none of its modules names it. Write the method name in the code that calls it, or in the bundle the stream comes from.');
}

/**
 * A stream store, or for a dynamic stream the function that makes and caches
 * one for each set of arguments. See `__stream` in stream-whole.js.
 * @param {string} path
 * @param {any} options
 * @param {boolean | undefined} isDynamic
 * @param {import('./stream-page-parts.js').StreamParts} parts
 * @param {import('./stream-page-parts.js').MergeKinds} kinds
 */
export function _stream(path, options, isDynamic, parts, kinds) {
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

			const store = _createStream(path, options, args, undefined, parts, kinds);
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
	return _createStream(path, options, undefined, undefined, parts, kinds);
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
 * @param {import('./stream-page-parts.js').StreamParts} parts
 * @param {import('./stream-page-parts.js').MergeKinds} kinds
 */
export function _createStream(path, options, dynamicArgs, initialSchemaVersion, parts, kinds) {
	// A budget the function declares outlasts the app-wide RPC timeout.
	const _streamTimeout = () => options?.timeout ?? _getTimeout();
	const pendingDelay = options?.pendingDelay ?? 100;
	if (!Number.isInteger(pendingDelay) || pendingDelay < 0 || pendingDelay > 2147483647) {
		throw new RangeError('[svelte-realtime] pendingDelay must be an integer from 0 to 2147483647');
	}
	let _configuredMax = options?.max || (options?.merge === 'latest' ? 50 : 0);
	/**
	 * How the rows are held; the server can change it. An object of its own,
	 * because the merge kinds read it for every event. `rowVersion` is the crud
	 * field that orders writes to one row.
	 * @type {{ merge: string, key: string, prepend: boolean, max: number, rowVersion: string | null }}
	 */
	const shape = { merge: options?.merge || 'crud', key: options?.key || 'id', prepend: options?.prepend || false, max: _configuredMax, rowVersion: options?.rowVersion || null };
	/**
	 * Where the stream stands: the first answer is in (`loaded`), the last known
	 * sequence number for replay and the generation it belongs to. `application`
	 * is true for a proven application cursor and false until a live position is
	 * verified. An object of its own for the same reason.
	 * @type {{ loaded: boolean, seq: number | null, epoch: number | undefined, application: boolean | undefined }}
	 */
	const at = { loaded: false, seq: null, epoch: undefined, application: undefined };

	/** What the stream shows, and for keyed merge strategies where each key is. @type {{ value: any, index: any }} */
	const view = { value: undefined, index: null };
	// Take over the adapter's count when the client starts to follow the
	// connection. It counts a close that it finds there once more itself.
	clientState.bindEpoch ??= () => { clientState.closedEpoch = Math.max(0, closedSessions() - +_explicitlyClosed()); };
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
			_hydration?.forget();
			// The status store tells nobody about a second error in a row.
			if (_status === 'error') _trackInFlight(false);
			_status = 'error';
			_statusStore.set('error');
		}
		_setPhase('failed');
		if (devtools) _devtoolsStreamError(path, err);
	}

	function _clearError() {
		if (_error !== null) {
			_error = null;
			_errorStore.set(null);
			if (devtools) _devtoolsStreamError(path, null);
		}
	}

	/** @type {string | null} */
	let topic = null;

	/**
	 * The frames that arrive before the answer, and how much they hold. A
	 * negative weight means the pending answer cannot cover an overflow.
	 * @type {{ frames: Array<{ event: string, data: any, seq?: number }>, weight: number }}
	 */
	const early = { frames: [], weight: 0 };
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
	let measuring = false;

	function resetBuffer() {
		early.frames = [];
		early.weight = 0;
		folded = false;
		firstBufferedSeq = lastBufferedSeq = undefined;
		bufferedEpoch = undefined;
		mixedEpochs = false;
		consecutive = true;
		frameWeights = null;
		for (const kind of _kinds.values()) kind.resetFold?.();
	}

	function _loseBuffer() {
		early.frames.length = 0;
		frameWeights = null;
		for (const kind of _kinds.values()) kind.resetFold?.();
		early.weight = -1;
		_resnapshotOwed = true;
	}

	/** @param {{ event: string, data: any, seq?: number, epoch?: number }} envelope */
	function bufferBeforeAnswer(envelope) {
		if (early.weight < 0) return;
		const batch = early.frames;
		const i = batch.length;
		if ((measuring && early.weight > WAITING_WEIGHT_MAX) || (i >= _PRE_ANSWER_MAX &&
			(measuring || !consecutive || mixedEpochs || !_kind.fold))) {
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
			if (early.frames !== batch || at.loaded || early.weight < 0) return;
			early.weight += weight;
			if (_kind.weighs) (frameWeights ??= [])[i] = weight;
			if (weight > WAITING_WEIGHT_MAX || (folded && (!consecutive || mixedEpochs))) { _loseBuffer(); return; }
			if (batch.length <= _PRE_ANSWER_MAX && early.weight <= WAITING_WEIGHT_MAX) return;

			// A pending local edit can observe intermediate confirmations.
			if (!nested && _kind.fold && consecutive && !mixedEpochs && !_edits?.queued && !_edits?.rollbacks) {
				try { _kind.fold(batch, i, weight, frameWeights); }
				catch { if (early.frames === batch && !at.loaded) _loseBuffer(); return; }
				if (early.frames !== batch || at.loaded || early.weight < 0) return;
				if (early.frames.length <= _PRE_ANSWER_MAX && early.weight <= WAITING_WEIGHT_MAX) {
					folded = true;
					return;
				}
			}
			_loseBuffer();
		} finally { measuring = nested; }
	}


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
	/** @type {import('./subscribe-release.js').SubscribeTicket | null} The in-flight subscribe request `pendingId` names */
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

	let _channel = false;
	// A jump in application numbering needs a fresh baseline on resume.
	let _replayNeedsSnapshot = false;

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
	// Events of the server so far, and how many of them `_lastVersion` covers. A
	// version that comes back to an earlier value cannot tell the difference.
	let _received = 0;
	let _versionCovers = 0;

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

	/** What the merge kinds read and change of a stream. */
	const rows = {
		shape,
		early,
		/** Whether these are still the frames that wait for an answer. @param {any[]} batch */
		collects: (batch) => early.frames === batch && !at.loaded && early.weight >= 0,
		ownRows: _ownRows,
		limitRows: _limitRows,
		rebuildIndexFn: _rebuildIndexFn,
		warnMissingKey: _warnMissingKey
	};

	/** What numbered events read and change of it. Every stream makes both objects, so they have no accessors. */
	const _numbers = () => ({
		shape,
		early,
		at,
		/** How the frames that wait for an answer arrived. */
		arrived: () => ({ folded, consecutive, first: firstBufferedSeq, last: lastBufferedSeq }),
		resetBuffer,
		bufferBeforeAnswer,
		snapshotNext() { _replayNeedsSnapshot = true; },
		dispatch: (/** @type {any} */ frame) => _jitter.dispatch(frame),
		gapMarker: _onGapMarker,
		/** Whether the stream can ask the server right now. */
		canAsk: () => subCount > 0 && clientState.socketUp && !_closedForGoodNow() && _gapTimer === null,
		/** Whether a request is out or waits for its turn. */
		busy: () => fetching || _overflowRetryTimer !== null,
		fetch: fetchAndSubscribe
	});

	/** @type {any} */
	let _core = null;
	/** What the parts for edits, paging, undo, hydrate() and when() need, made for the first of them. */
	const core = () => _core ??= {
		shape,
		early,
		at,
		path,
		store,
		view,
		get version() { return currentVersion; },
		get edits() { return _edits; },
		get undo() { return _undo; },
		get hydration() { return _hydration; },
		enterSession: _enterSession,
		get queued() { return _edits !== null && _edits.queued; },
		get serverValue() { return _edits?.serverValue; },
		replaceSnapshot() { _edits?.replaceSnapshot(); },
		newIndex: _newIndex,
		get frameValue() { return _frameValue; },
		/** @param {any} value */
		replaceFrame(value) {
			_frameValue = value;
			_kind.dropFrame?.();
			_rebuildIndexFn(value, view.index);
		},
		applyMergeFn: _applyMergeFn,
		applyMerge: _applyMerge,
		clearMarks: _clearMarks,
		resetBuffer,
		prepareRows: _prepareRows,
		prepareAndIndex: _prepareAndIndex,
		limitRows: _limitRows,
		rebuildIndex: _rebuildIndex,
		rebuildIndexFn: _rebuildIndexFn,
		warnMissingKey: _warnMissingKey,
		applyNow: _applyNow,
		drainReceivedFrames: _drainReceivedFrames,
		publish: _publish,
		recordHistory: _recordHistory,
		syncHistoryControls: _syncHistoryControls,
		reportMutateError: _reportMutateError,
		args: dynamicArgs,
		timeout: _streamTimeout,
		waitForAttach: _waitForAttach,
		setPage: _setPage,
		replacePage: _replacePage,
		get hydratingPage() { return _hydratingPage; },
		get pageGeneration() { return _pageGeneration; },
		get hasMore() { return _hasMore; },
		get cursor() { return _cursor; },
		get subscribers() { return subCount; },
		get phase() { return _phase; },
		get heldTopic() { return _managedHeldTopic; },
		get topic() { return topic; },
		/** An answer named another topic: these rows are of another list, such as the one of another user. */
		leaveTopic() {
			_releaseTopicSubscription();
			_discardRows();
		}
	};

	/** The merge kinds this stream has used: one, unless the server declares another. @type {Map<string, any>} */
	const _kinds = new Map();
	/** @param {string} name */
	function _useKind(name) {
		let kind = _kinds.get(name);
		if (!kind) _kinds.set(name, kind = (Object.hasOwn(kinds, name) ? kinds[name] : kinds.other)(rows));
		return kind;
	}
	let _kind = _useKind(shape.merge);
	/** Numbered events of a stream with `replay` or a log of its own. */
	const _replay = kinds.replay ? kinds.replay(_numbers()) : null;
	function _newIndex() {
		return _kind.newIndex ? _kind.newIndex() : new Map();
	}
	/** Forget which publisher wrote what: a snapshot replaced it. */
	function _clearMarks() {
		for (const kind of _kinds.values()) kind.clearMarks?.();
	}

	view.index = _newIndex();

	/**
	 * Optimistic edits, created with the first one. While calls are in flight
	 * (`queued`) an event applies to the server state the part keeps, and the
	 * display is recomputed from it.
	 * @type {ReturnType<typeof import('./stream-edits.js').createEdits> | null}
	 */
	let _edits = null;

	/** Undo and redo, created when the page first asks for them. @type {ReturnType<typeof import('./stream-undo.js').createUndo> | null} */
	let _undo = null;
	/** Further pages, created with the first one. @type {ReturnType<typeof import('./stream-paging.js').createPaging> | null} */
	let _paging = null;
	/** What hydrate() replaced, created with its first call. @type {ReturnType<typeof import('./stream-hydrate.js').createHydration> | null} */
	let _hydration = null;

	const canUndo = () => _undo !== null && _undo.canUndo() && !_staleSession();
	const canRedo = () => _undo !== null && _undo.canRedo() && !_staleSession();
	function _syncHistoryControls() {
		undoControl?.set(canUndo());
		redoControl?.set(canRedo());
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
		console.warn('[svelte-realtime] stream ' + path + ' ignored a row missing key "' + mergeKeyField(shape.merge, shape.key) + '". Every row in a keyed stream must carry its key.');
	}

	function _limitRows(value) {
		return limitRows(value, shape.merge, shape.max, shape.prepend);
	}

	function _prepareRows(value, sanitized = false) {
		return prepareRows(value, shape.merge, shape.key, shape.rowVersion, shape.max, shape.prepend, sanitized, _warnMissingKey);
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
		const { keyed } = _kind;
		if (!Array.isArray(value)) {
			if (!sanitized && keyed) value = sanitizeRowData(value);
			if (keyed) _rebuildIndexFn(value, index);
			return value;
		}
		if (!keyed) return _limitRows(value);
		const field = mergeKeyField(shape.merge, shape.key);
		if (!sanitized) {
			for (let i = 0; i < value.length; i++) {
				const row = value[i];
				if (row != null && typeof row === 'object' && hasReservedKey(row)) {
					value = sanitizeRowData(value);
					break;
				}
			}
		}
		const flags = _rebuildIndexFn(value, index);
		if (flags) {
			if (flags & 1) _warnMissingKey();
			value = _limitRows(dedupeRows(value, field, shape.merge === 'crud' ? shape.rowVersion : null));
			_rebuildIndexFn(value, index);
			return value;
		}
		if (shape.max && value.length > shape.max) {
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
		return rows === data && shape.merge !== 'set' && Array.isArray(rows) ? rows.slice() : rows;
	}

	/**
	 * Rebuild a (value, index) pair using the closure's merge / key.
	 * @param {any} value
	 * @param {any} index
	 * @returns {number} 1 when a row misses its key, plus 2 when a key repeats
	 */
	function _rebuildIndexFn(value, index) {
		return index.rebuild ? index.rebuild(value, shape.key) : rebuildIndex(value, index, shape.merge, shape.key);
	}

	/**
	 * Rebuild the key->index lookup from view.value.
	 * Only meaningful for keyed merge strategies (crud, presence, cursor).
	 */
	function _rebuildIndex() {
		_rebuildIndexFn(view.value, view.index);
	}

	/** @param {boolean} [forceRebuild] */
	function _syncIndexKind(forceRebuild = false) {
		_kind = _useKind(shape.merge);
		const fresh = _newIndex();
		const swappedIndex = !fresh.rebuild !== !view.index.rebuild;
		if (swappedIndex) view.index = fresh;
		if (swappedIndex || forceRebuild) _rebuildIndex();
		_edits?.syncIndexKind(forceRebuild);
	}

	function _recordHistory() {
		_undo?.record();
	}

	/**
	 * Pure functional core of `_applyMerge`. Mutates the supplied `value`,
	 * `index` in place; closure constants
	 * (`merge`, `key`, `prepend`, `max`) are captured from the enclosing
	 * stream scope. Does not touch `view.value`, `view.index`, `at.seq`,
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
		const data = _kind.keyed ? sanitizeRowData(envelope.data) : envelope.data;

		if (event === 'refreshed') {
			if (!local) shape.max = _configuredMax;
			value = _ownRows(data, index);
			if (!local) for (const kind of _kinds.values()) kind.refreshed?.();
			return { value, replaced: true, modified: true };
		}

		return _kind.merge(value, index, event, data, local, presenceDelta);
	}

	/**
	 * Apply a merge event to the stream's authoritative state. In the
	 * steady-state hot path (queue empty), mutates view.value / view.index
	 * directly. In queue mode (a `mutate(asyncOp, change)`
	 * is in flight), routes to `_serverValue` / `_serverIndex` and runs
	 * the optimistic-absorption check so a server event matching a
	 * queue entry's key is recognised and the entry is graduated. Tracks
	 * `at.seq`. Does NOT call store.set or _recordHistory;
	 * callers handle the publish.
	 *
	 * @param {{ event: string, data: any, seq?: number }} envelope
	 * @param {boolean} [frame] - merge into the pending browser display
	 * @param {any} [manual] - the rollback state for an immediate local edit
	 * @returns {boolean | null} null when neither the value nor queue changed;
	 *   true if view.value was replaced with a fresh
	 *   reference (caller can skip the defensive `.slice()` before
	 *   publish). False when queue display may have changed - recompute
	 *   the display via `_recomputeDisplay()` instead.
	 */
	function _applyMerge(envelope, frame = false, manual = null) {
		if (envelope.seq !== undefined && at.epoch === undefined && (at.seq === null || envelope.seq > at.seq)) {
			at.seq = envelope.seq;
		}
		if (!manual && envelope.event === 'refreshed') {
			const page = isPage(envelope.data) ? envelope.data : null;
			if (frame) _framePage = page;
			else _replacePage(page);
			if (page) envelope = { event: 'refreshed', data: page.data };
		}
		if (_edits !== null) {
			const applied = _edits.apply(envelope, frame, manual);
			if (applied !== undefined) return applied;
		}
		if (frame && Array.isArray(_frameValue)) {
			const staged = _kind.frame?.(_frameValue, view.index, envelope, _edits?.rollbacks);
			if (staged !== undefined) return staged;
		}
		const result = _applyMergeFn(frame ? _frameValue : view.value, view.index, envelope, !!manual, manual?.entry?.change);
		if (frame) {
			_kind.dropFrame?.();
			_frameValue = result.value;
		} else view.value = result.value;
		if (!result.modified) return null;
		return result.replaced;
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
	 * Publish `view.value` and record history. A mutate whose call is out
	 * publishes `reporting`: a store subscriber that throws is reported
	 * instead of failing a call the server may commit. Only the publish is
	 * guarded; the state written before it is complete.
	 * @param {boolean} reporting
	 */
	function _publish(reporting) {
		if (!reporting) store.set(view.value);
		else {
			try {
				store.set(view.value);
			} catch (err) {
				_reportMutateError('a stream subscriber threw', err);
			}
		}
		_recordHistory();
	}

	// Merge into the next display as messages arrive. The store and its
	// synchronous getters retain the previously published value until delivery.
	/** @type {any} */ let _frameValue;
	/** @type {any} Last replacement's page, null for a plain snapshot. */
	let _framePage;
	let _frameCount = 0;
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
		// The frame or timer already cleared its handle. Only the visibility listener remains.
		_unwatchVisibility(_onVisibilityChanged);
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
		if (_edits?.queued) _edits.recompute(reporting);
		else _publish(reporting);
	}

	/** Make the rows of the frame the current ones. @returns {boolean} whether anything has changed */
	function _takeFrame() {
		const changed = _frameChanged;
		if (changed && !_edits?.queued) {
			view.value = _kind.publish ? _kind.publish(_frameValue, view.index) : _frameValue;
		}
		_frameValue = undefined;
		_frameCount = 0;
		_kind.dropFrame?.();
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
		if (_frameCount === 0 && !_edits?.queued) {
			// Array merge strategies mutate their working array. Copy the
			// published array once, before the first merge in this batch.
			_frameValue = shape.merge !== 'set' && Array.isArray(view.value) ? view.value.slice() : view.value;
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
		if (shape.merge === 'cursor' && !_cursorDirect) {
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
		const snapshotAsked = at.seq === null;
		_drainReceivedFrames();
		if (snapshotAsked) at.seq = null;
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
		const shown = view.value;
		// A getter in the data can make another edit, which continues on the copy.
		const isNested = _edited !== null && shown === _edited;
		// The page can keep the array it was given, so an edit takes a copy. These
		// events make a new array anyway.
		const copy = !isNested && !_edits?.queued && Array.isArray(shown) && shape.merge !== 'set' && envelope.event !== 'refreshed'
			&& !(shape.merge === 'latest' && shape.max > 0 && shown.length >= shape.max) ? shown.slice() : null;
		if (copy) view.value = _edited = copy;
		let changed = false;
		try { changed = _applyMerge(envelope, false, manual) !== null; }
		finally {
			if (copy) {
				_edited = null;
				if (!changed && view.value === copy) view.value = shown;
			}
		}
		if (!changed) return;
		if (isNested && Array.isArray(view.value)) view.value = view.value.slice();
		if (_edits?.queued) {
			_edits.recompute();
		} else {
			store.set(view.value);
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
		at.loaded = false;
		fetching = false;
		resetBuffer();
		fetchAndSubscribe();
	}

	/** @param {{ event: string, data: any }} envelope */
	function applyEvent(envelope) {
		if (_finishReplayMarker(envelope)) return;

		if (devtools) _devtoolsStreamEvent(path, envelope.event, envelope.data);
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
		if (_useRAF && shape.merge === 'cursor' && _cursorFrames === null) _cursorDirect = true;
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
			_received++;
			if (_hiddenAt !== null) _hiddenAt = now();
			if (_hydration !== null) _hydration.remember(envelope);
			if (!at.loaded) bufferBeforeAnswer(envelope);
			else if ((at.epoch === undefined && at.application === undefined) || !_replay?.receive(envelope)) _jitter.dispatch(envelope);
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
		if (at.epoch !== undefined || at.application !== undefined) at.loaded = false;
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
			if (early.weight < 0) {
				if (fetching) return;
				if (duringBackoff) retryFullSubscribe();
				else _recoverAnswerOverflow();
				return;
			}
			// A later source notice can invalidate this in-flight snapshot.
			// Keep the topic listener attached while its answer is pending.
			_jitter.clear();
			at.loaded = false;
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
		_gapUnsub = _onTopic('__replay:' + topic).subscribe((envelope) => {
			// The store hands a new subscriber the last event it saw, which may
			// be a marker an earlier listener already acted on.
			if (initial || !envelope) return;
			if (envelope.event === 'gap' || envelope.event === 'rehydrate'
				|| (envelope.event === 'end' && envelope.data?.truncated === true)) _onGapMarker(envelope);
		});
		initial = false;
	}

	function _stopGapListener() {
		_replay?.stop();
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
			_hydration?.forget();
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
	 * @returns {{ id: string, ticket: import('./subscribe-release.js').SubscribeTicket } | null}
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

	// Whether the console already names the numbers this page was built without.
	let _saidUnnumbered = false;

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
		if (reload && topicUnsub && view.value !== undefined) {
			// The socket still receives this topic: go on showing its events on
			// the rows of the page, which stay out of date until the reload.
			if (early.weight < 0) resetBuffer();
			at.loaded = true;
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
		if (early.weight < 0) {
			_recoverAnswerOverflow();
			return true;
		}
		at.loaded = true;
		_drainBuffer();
		_finishSubscribe();
		_scheduleFallbackRetry(1500, err.retryAfter);
		return true;
	}

	/** Apply the events that arrived while an answer without a value was due. */
	function _drainBuffer() {
		if (early.frames.length === 0) return;
		// The page has them now, so a later local change comes after them.
		_hydration?.applied();
		_applyBatch(early.frames.filter(evt => !_replay?.repeats(evt)));
		if (_edits?.queued) _edits.recompute();
		else store.set(view.value);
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
		_giveUp(new RpcError('OVERLOADED', `Stream '${path}' could not keep up during subscribe`));
		_scheduleFallbackRetry(4000);
	}

	/** Leave the topic and show why. @param {RpcError} err */
	function _giveUp(err) {
		_dropResumeCursors();
		if (topic) _unregisterTopicErrorSetter(topic, _setError);
		_releaseTopicSubscription();
		_jitter.clear();
		_setError(err);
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
	function fetchAndSubscribe(reconnecting = false) {
		if (fetching) return;
		_cancelFallbackRetry();
		_replay?.clearHeld();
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
		at.loaded = false;
		if (!_replay?.resuming || early.weight < 0) resetBuffer();
		const waiting = early.frames.length;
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
			if (at.seq !== null) {
				request.seq = at.seq;
				if (at.epoch !== undefined) request.epoch = at.epoch;
				if (at.application !== undefined) request.applicationSeq = at.application;
			}
			if (_lastVersion !== undefined) request.version = _lastVersion;
		}
		const receivedBefore = _received;
		const resumeTopic = topic;
		if (_schemaVersion !== undefined) request.schemaVersion = _schemaVersion;
		/** @type {import('./subscribe-release.js').SubscribeTicket} */
		const ticket = { request, state: 'queued', topic: null };
		// A drop can cancel the timer, the microtask or this queued request.
		// Count the retry when the batch dispatches it to the adapter.
		if (reconnecting) ticket.countReconnect = () => { _reconnectAttempts++; };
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
				_replay?.stop();
				_setError(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
				return;
			}
			const late = new RpcError('TIMEOUT', `Stream '${path}' timed out after ${formatTimeout(timeout)}`);
			if (_continueFallback(late)) return;
			if (!_replay?.retry(late)) {
				if (_replay?.exhausted) _fallbackRetries = _SLOW_RETRIES;
				_replay?.stop();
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
				// The server was deployed again since this page was built, or the
				// build read other options than the server has. Rows of another
				// merge kind cannot be shown. Without the numbers everything
				// works, but an event lost on the way stays lost until the next
				// full load.
				if (response.merge && !kinds.other && !Object.hasOwn(kinds, response.merge)) {
					const err = new RpcError('STREAM_ERROR', `Stream '${path}' needs the merge kind ${response.merge}, which this page was built without. Reload the page if the server is newer. Otherwise write merge, replay and delta in the call itself, with live from svelte-realtime/server.`);
					console.error('[svelte-realtime] ' + err.message);
					_giveUp(err);
					return;
				}
				if (_replay === null && !_saidUnnumbered && (response.replay === true || response.applicationSeq === true || Number.isSafeInteger(response.epoch))) {
					_saidUnnumbered = true;
					console.error(`[svelte-realtime] Stream '${path}' has numbered events now, but this page was built without them and cannot notice a lost one. Reload the page if the server is newer. Otherwise write merge, replay and delta in the call itself, with live from svelte-realtime/server.`);
				}
				// Without early attach the listener installs here; the initial-
				// emission guard skips any retained frame already in the store,
				// including a cached source-gap notice from before this full load.
				_subscribeLive(request.seq === undefined && request.version === undefined);
				_attachInstalledListener = false;
				_attachAcquiredRef = false;
				// Early attachment only knows the local declaration. If the
				// server needs more history, retry under its actual settings.
				if (folded) {
					const changedMerge = response.merge && response.merge !== shape.merge;
					const changedLimit = response.max !== undefined &&
						((shape.merge === 'latest' && response.max > shape.max) || (shape.merge === 'cursor' && response.max !== shape.max));
					if (changedMerge || changedLimit) {
						if (changedMerge) { shape.merge = response.merge; _syncIndexKind(true); }
						_configuredMax = response.max ?? (shape.merge === 'latest' ? 50 : 0);
						shape.max = _configuredMax;
						_loseBuffer();
					}
					if (_replay?.overlaps(response, request)) _loseBuffer();
				}
				if (early.weight < 0) { _recoverAnswerOverflow(); return; }
				// A gap or hydrate() can invalidate this answer before the
				// replacement request leaves.
				if (_resnapshotOwed) {
					if (_gapTimer === null) retryFullSubscribe();
					return;
				}
				// The rows on the page are of another topic, and so is what this
				// answer continues. Or they moved on since their version was read
				// and the version did not, or it moved back.
				if ((resumeTopic !== null && response.topic !== resumeTopic && (response.replay || response.unchanged || response.delta))
					|| (response.unchanged && receivedBefore !== _versionCovers)) {
					retryFullSubscribe();
					return;
				}
				let head = response.seq;
				let events = response.data;
				if (_replay !== null) {
					const read = _replay.read(response, ticket.request, waiting);
					if (read === null) { retryFullSubscribe(); return; }
					({ head, events } = read);
				} else if (response.replay === true && ticket.request.seq !== undefined) {
					// Only the numbers could tell whether these events are all
					// that is missing, so load everything.
					retryFullSubscribe();
					return;
				}
				// A loader snapshot or a flag seeded without a resume cursor can
				// establish a lower baseline after a reset. Incremental replies
				// only advance the held sequence.
				// Application cursors have no replay epoch. A snapshot for a new
				// schema must retire those cursors and the old delta version too.
				const schemaChanged = request.schemaVersion !== undefined && response.schemaVersion !== undefined
					&& request.schemaVersion !== response.schemaVersion;
				if (response.delta !== true && !response.unchanged) at.application = _replay ? response.applicationSeq : undefined;
				const replacesCursor = response.replay !== true || ticket.request.seq === undefined;
				if (head !== undefined && (replacesCursor || at.seq === null || head > at.seq)) {
					at.seq = head;
					at.epoch = _replay && Number.isSafeInteger(response.epoch) ? response.epoch : undefined;
					_replayNeedsSnapshot = false;
				} else if (schemaChanged || ((response.replay === false || _replayNeedsSnapshot) && at.epoch !== undefined)) {
					// The loader could not establish a new replay head.
					at.seq = null;
					at.epoch = undefined;
					_replayNeedsSnapshot = false;
				}

				if (!response.unchanged && response.delta !== true) _replay?.baseline(response);
				_channel = response.channel === true;
				// A full reply after tentative live events replaces its version
				// baseline too. Do not retain an older version when none is returned.
				if (response.version !== undefined || snapshotFromLive || schemaChanged) {
					_lastVersion = response.version;
					_versionCovers = receivedBefore;
				}

				// Install server-provided options BEFORE applying diffs/replay,
				// so _applyMerge uses the correct merge strategy and key field.
				const prevMerge = shape.merge;
				const prevKey = shape.key;
				if (response.merge) shape.merge = response.merge;
				if (response.key) shape.key = response.key;
				if (shape.merge !== prevMerge || shape.key !== prevKey) _syncIndexKind(true);
				if (response.prepend !== undefined) shape.prepend = response.prepend;
				if (response.degradedRetry === true) _hydration?.restore(response.data);
				else _hydration?.forget();
				const keepsValue = (response.channel || response.degraded)
					&& (_edits?.queued ? _edits.serverValue : view.value) !== undefined;
				const incrementalReply = response.unchanged === true || keepsValue
					|| ((response.delta === true || response.replay === true) && Array.isArray(response.data));
				if (response.max !== undefined) {
					_configuredMax = response.max;
					if (incrementalReply && (shape.merge === 'latest' || (shape.merge === 'crud' && shape.prepend))) {
						shape.max = Math.max(shape.max, _configuredMax);
					} else {
						shape.max = _configuredMax;
					}
					_edits?.rollbacks?.setMax?.(shape.max);
				}
				if (response.rowVersion) shape.rowVersion = response.rowVersion;
				if (response.self !== undefined) _setSelf(response.self);

				// Handle unchanged response (delta sync - nothing changed)
				if (response.unchanged === true) {
					at.loaded = true;
					// Drain anything buffered between listener attach and now
					_drainBuffer();
					if (at.loaded) _replay?.loaded();
					_finishSubscribe();
					_endFallback();
					return;
				}

				// An incremental answer contains received server writes. Applying
				// them confirms matching optimistic handles, so retain those facts
				// if an app callback delivers a later burst during settlement.
				const incremental = (response.delta === true || response.replay === true) && Array.isArray(response.data);
				const oldServer = _edits?.serverValue;
				let replacedRows = false;

				if (response.delta === true && Array.isArray(response.data)) {
					// Delta rows update the same baseline that _applyMerge writes.
					// A displayed optimistic create need not exist on the server yet.
					_applyBatch((function* () {
						for (const item of response.data) {
							yield { event: item._deleted ? 'deleted' : (_edits?.serverIndex ?? view.index).has(item[shape.key]) ? 'updated' : 'created', data: item };
						}
					})());
				} else if (response.replay === true && Array.isArray(response.data)) {
					if (_replay) for (const evt of events) _replay.remember(response, evt);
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
					shape.max = _configuredMax;
					if (_edits?.queued) {
						_edits.replaceServer(response.data);
					} else {
						view.value = _prepareAndIndex(response.data, view.index);
					}
					_clearMarks();
				}

				if (_edits?.queued) {
					const displayed = _edits.replay();
					if (early.weight < 0 && !incremental) {
						_edits.restoreServer(oldServer);
						_recoverAnswerOverflow();
						return;
					}
					view.value = displayed;
					_rebuildIndex();
				} else if (!replacedRows) {
					_rebuildIndex();
				}
				if (replacedRows) _edits?.replaceSnapshot();

				if (response.delta === true || response.replay === true) {
					// A gap-fill does not replace the retained pagination position.
					if (response.cursor !== undefined || response.hasMore !== undefined) {
						_setPage(response.hasMore === undefined ? _hasMore : response.hasMore, response.cursor ?? null);
					}
				} else if (replacedRows) {
					_replacePage(response);
				}
				if (response.schemaVersion !== undefined) _schemaVersion = response.schemaVersion;

				const overflowed = early.weight < 0;
				if (!overflowed) at.loaded = true;
				if (Array.isArray(view.value)) view.value = view.value.slice();
				store.set(view.value);
				_recordHistory();
				if (overflowed || early.weight < 0) {
					if (!fetching) _recoverAnswerOverflow();
					return;
				}

				// A buffer without checked generations only names its head. Its early
				// frames all apply, except those a replayed value already includes.
				if (early.frames.length > 0) {
					const included = _replay?.included(response);
					_applyBatch(early.frames.filter(evt => !_replay?.repeats(evt) && !included?.(evt)));
					if (_edits?.queued) _edits.recompute();
					else {
						store.set(view.value);
						_recordHistory();
					}
				}
				resetBuffer();
				if (at.loaded) _replay?.loaded();
				if (at.loaded && subCount > 0) _replay?.askForeign(response.epoch);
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
				if (_replay?.retry(err)) return;
				if (_replay?.exhausted) _fallbackRetries = _SLOW_RETRIES;
				_replay?.stop();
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
			 * listener now, while `at.loaded` is still false, so every frame
			 * the snapshot read cannot see lands in `early` instead of being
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
	 * (view.value, view.index, _history, at.seq, _lastVersion, _cursor,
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
		_kind.dropFrame?.();
		if (_frameChanged && !_edits?.queued) _rebuildIndex();
		_frameChanged = false;
		_drainQueued = false;
	}

	function _discardRows(keepClose = false) {
		_discardScheduledFrames();
		_edits?.discard();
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
		return sessionEpoch < _sessionEpoch() &&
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
	 * gap-fill. Unlike _resetSession this keeps view.value and the display
	 * model intact, so a too-stale reconnect refreshes in place with no blank
	 * flash - the full `data` reply replaces the value when it lands.
	 */
	function _dropResumeCursors() {
		_dropCursors();
		_replacePage(null);
	}

	function _dropCursors() {
		_replay?.stop();
		_replay?.resetApplication();
		at.seq = null;
		at.application = undefined;
		at.epoch = undefined;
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
		_hydration?.forget();
		_replay?.reset();
		_edits?.replaceSnapshot();
		_lastSourceGap = null;
		if (topic) _unregisterTopicErrorSetter(topic, _setError);
		topic = null;
		at.loaded = false;
		resetBuffer();
		view.value = undefined;
		view.index.clear();
		_clearMarks();
		_undo?.reset();
		_reconnectAttempts = 0;
		_resnapshotOwed = false;
		at.seq = null;
		at.application = undefined;
		at.epoch = undefined;
		_replayNeedsSnapshot = false;
		_lastVersion = undefined;
		_schemaVersion = initialSchemaVersion;
		_paging?.reset();
		_hydratingPage = false;
		shape.max = _configuredMax;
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
		if (devtools) _devtoolsStream(path, null, 0, shape.merge);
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
				_replay?.end();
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
				if (attaching || fetching || (at.loaded && !droppedBeforeOpen)) return;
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
					at.loaded = false;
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
					fetchAndSubscribe(true);
				};
				// The adapter already spreads socket reconnects out. Queue the first
				// attempt in a microtask so streams can share bounded batches.
				// Keep jittered backoff for subsequent retries.
				if (_reconnectAttempts === 0) {
					microtask(runReconnect);
				} else {
					let delay;
					if (_reconnectAttempts === 1) {
						delay = 20 + Math.floor(randomFloat() * 80);
					} else {
						const base = Math.min(1000 * Math.pow(2.2, _reconnectAttempts - 2), 300000);
						delay = Math.floor(base * (0.75 + randomFloat() * 0.5));
					}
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
		if (devtools) _devtoolsStreamError(path, _error);
	}

	function _waitForAttach(paging = false) {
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
					if (p === 'detached' && paging) resolve(false);
					else if (p === 'detached') reject(new RpcError('CANCELLED', `Stream '${path}' detached during attach`));
					else reject(_error || new RpcError('STREAM_ERROR', `Stream '${path}' failed to attach`));
				}
			});
		});
	}

	/** @param {string} method */
	const _history = (method) => _undo ??= _part(parts.undo, method)(core());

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
					// session state (view.value, at.seq, _lastVersion, _cursor)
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
					if (devtools) _devtoolsStream(path, topic, subCount, shape.merge);
				} else {
					// First subscriber - start the stream
					fetchAndSubscribe();
					if (devtools) _devtoolsStream(path, topic, subCount, shape.merge);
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
								_replay?.end();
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
		 * @param {string} event - 'created', 'updated', 'deleted' (crud); 'set' (set); 'push' (latest)
		 * @param {any} data - The data to apply
		 * @returns {() => void} Rollback function
		 */
		optimistic(event, data) {
			const byHand = _part(parts.optimistic, 'optimistic');
			return (_edits ??= _part(parts.edits, 'optimistic')(core())).byHand(byHand).optimistic(event, data);
		},

		/**
		 * Apply an optimistic update + run an async operation with auto-rollback.
		 * See `mutate` in stream-edits.js.
		 * @template T
		 * @param {() => Promise<T> | T} asyncOp Function returning a promise (or value).
		 * @param {{ event: string, data: any } | ((current: any) => any)} optimisticChange
		 * @returns {Promise<T>}
		 */
		mutate(asyncOp, optimisticChange) {
			return (_edits ??= _part(parts.edits, 'mutate')(core())).mutate(asyncOp, optimisticChange);
		},

		/**
		 * Stream-side counterpart to `rpc.createOptimistic`.
		 * @param {{ createOptimistic: Function }} rpc
		 * @param {any[]} callArgs
		 * @param {((current: any, args: any[]) => any) | { event: string, data: any }} change
		 * @returns {Promise<any>}
		 */
		createOptimistic(rpc, callArgs, change) {
			return (_edits ??= _part(parts.edits, 'createOptimistic')(core())).createOptimistic(this, rpc, callArgs, change);
		},

		/**
		 * Load the next page of data (cursor-based pagination).
		 * The server must return `{ data, hasMore, cursor }` for this to work.
		 *
		 * @param {...any} extraArgs - Additional arguments passed to the server initFn
		 * @returns {Promise<boolean>} Whether more pages are available after this load
		 */
		loadMore(...extraArgs) {
			return (_paging ??= _part(parts.paging, 'loadMore')(core())).loadMore(extraArgs);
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
			const hydration = _hydration ??= _part(parts.hydrate, 'hydrate')(core());
			// close() can run inside another store notification, before the
			// adapter delivers its terminal status to the client listener.
			_switchSession(_sessionEpoch() + +(!clientState.terminated && _closedForGoodNow()));
			// Dev-only shape check: keyed and array-shaped merge strategies
			// (crud, latest, presence, cursor) hand later code an array; if a
			// load() callsite returns the wrong shape (a forgotten `.data`
			// unwrap, an object instead of an array, etc.), the failure surfaces
			// downstream as a confusing TypeError. Warn early with the stream
			// path and merge name so the fix is obvious. Stripped in production.
			if (_IS_DEV) {
				if (initialData != null && shape.merge !== 'set' && !Array.isArray(initialData)) {
					console.warn(
						`[svelte-realtime] hydrate('${path}') merge='${shape.merge}' expects an array, got ` +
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
				const baseline = _edits?.rollbacks ? _edits.rollbacks.base.value
					: _edits?.queued ? _edits.serverValue : view.value;
				const edits = _edits?.rollbacks?.pending() ?? [];
				_edits?.replaceSnapshot();
				// Edits and events change the array on the page. The app keeps its own.
				const rows = _prepareRows(Array.isArray(initialData) ? initialData.slice() : initialData);
				// A gap clears the cursors before its replacement loader answers or fails.
				const hasBaseline = at.loaded || at.seq !== null || _lastVersion !== undefined
					|| _hasMore || _cursor != null || _paging?.loading
					|| ((fetching || _resnapshotOwed || topicUnsub) && view.value !== undefined);
				const reload = _inGracePeriod || (!_channel && hasBaseline && !hydration.same(baseline, rows));
				hydration.replace(rows, baseline, edits, reload);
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
				if (_edits?.queued) {
					// The queue drain promotes the server state. Preserve the hydrated
					// rows under the optimistic changes until then.
					view.value = _edits.hydrate(rows);
				} else {
					view.value = rows;
				}
				_rebuildIndex();
				store.set(view.value);
			});
			return this;
		},

		/**
		 * Enable history tracking for undo/redo. The history is kept in this
		 * tab and also holds live events from other users.
		 * @param {number} [maxSize] - Maximum history entries (default 50)
		 */
		enableHistory(maxSize) {
			_history('enableHistory').enableHistory(maxSize);
		},

		/**
		 * Show the state before the last change, which may be a live event
		 * from another user. Changes only this tab, sends nothing to the server.
		 */
		undo() {
			_history('undo').undo();
		},

		/**
		 * Show the state after the last undone change. Changes only this tab,
		 * sends nothing to the server.
		 */
		redo() {
			_history('redo').redo();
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
			_history('pauseHistory').pauseHistory();
		},

		/**
		 * Resume history recording after a pause.
		 * Records the current value as a snapshot so undo returns to
		 * the state at resume-time rather than before the pause.
		 */
		resumeHistory() {
			_history('resumeHistory').resumeHistory();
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
		 * Avoids the `$derived(() => ...)` trap: the value is a store,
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
			return _part(parts.when, 'when')(core(), this, condition);
		}
	}, () => _staleSession() ? undefined : view.value, () => _staleSession() ? -1 : currentVersion);
	return stream;
}
