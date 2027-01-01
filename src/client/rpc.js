// @ts-check
import { MAX_RPC_BATCH_CALLS } from '../shared/rpc-limits.js';
import { now, microtask, setTimer, clearTimer } from '../client-runtime.js';
import { __devtools, _devtoolsStart, _devtoolsEnd, _devtoolsVolatileSent } from './devtools-instrument.js';
import { _conn, ensureListener, ensureDisconnectListener, _getTimeout, _connectionClosedError } from './connection.js';
import { formatTimeout } from './rpc-error.js';
import { clientState, RpcError, _connectionLost, PendingEntry, pending, DEFAULT_MAX_PENDING_CALLS, _clientOverloaded, _nextId, _dedupMap, _dedupCoalesceWarned, _IS_DEV, _textEncoder, _offlineQueue, _publishRateHintWarned, _publishRateWindows, _PUBLISH_RATE_HINT_THRESHOLD, _PUBLISH_RATE_HINT_WINDOW_MS, _PUBLISH_RATE_HINT_DEDUP_MAX } from './internal-state.js';
import { _enqueuePersist, _trimQueue, _queueLimit, _settleDropped, _storeAgain, _lostBefore, _noteIfLost, _noteFound, _sentBefore } from './offline.js';

// A local flag lets bundlers drop recording hooks before minification.
const devtools = import.meta.env?.DEV === true && __devtools;

// The plugin inlines this guard before bundling so dependency prebundles
// and production builds agree. Direct imports keep the default queue.
// @ts-ignore defined by the build or absent from an untransformed client
const _OFFLINE_BUILD = typeof __SVELTE_REALTIME_OFFLINE__ === 'undefined' || __SVELTE_REALTIME_OFFLINE__ !== false;

/**
 * Dev-only: warn once per RPC path when the microtask dedup map
 * collapses two or more identical calls into one wire request. Surfaces
 * the silent surprise for stress tests and parallel-fan-out patterns
 * (`Promise.allSettled([...].map(() => rpc()))`) that expect N wire
 * requests but get one. Threshold is 1 (warn on first coalesce);
 * dedup-keyed by path so a button-mash double-click on the same path
 * warns once per session, not on every collapse.
 *
 * @param {string} path
 */
function _warnCoalesceOnce(path) {
	if (!_IS_DEV) return;
	if (_dedupCoalesceWarned.has(path)) return;
	_dedupCoalesceWarned.add(path);
	console.warn(
		"[svelte-realtime] coalesced two or more identical calls to '" + path +
		"' within one microtask - only one wire request was sent and all callers " +
		"received the same response. Dedup is intentional for accidental double-taps. " +
		"If you wanted N parallel requests (stress test, fan-out), call `.fresh(...args)` " +
		"on the rpc to bypass dedup. Warned once per path per session.\n  See: https://svti.me/dedup"
	);
}

/**
 * Count one inbound frame for a topic and, if its measured rate crosses the
 * high-frequency threshold, emit a one-shot dev hint. Counterpart to the
 * server-side sampler: same threshold (200), same `coalesceBy` / `volatile`
 * suggestions, same `svti.me/highfreq` link. The server reads rates the
 * adapter pre-computes; the client has none, so it counts frames over a fixed
 * window and derives the rate locally.
 *
 * Suppressed when the stream was declared with `coalesceBy` - that is the user
 * already choosing the latest-value-wins mitigation, so the hint would be
 * noise. (There is no client-side `volatile` declaration to read; `volatile`
 * is a per-call RPC concern, not a stream option, so only `coalesceBy`
 * suppresses here.) Opt out entirely with `configure({ publishRateHint: false })`.
 *
 * The whole function is dead code in production: the only caller is gated by
 * the `import.meta.env`-folded `_IS_DEV` const, and this body re-checks it so a
 * direct call from a test still no-ops under a production build.
 *
 * @param {string} topic - the stream path (the identity available at dispatch)
 * @param {any} options - the per-stream options object (read for `coalesceBy`)
 */
export function _maybeHintPublishRate(topic, options) {
	if (!_IS_DEV) return;
	if (clientState.config.publishRateHint === false) return;
	if (_publishRateHintWarned.has(topic)) return;
	// A declared-coalesced stream already picked latest-value-wins, so the hint
	// would be noise: skip the counting work entirely, mirroring the server which
	// marks such topics handled up front.
	if (options && options.coalesceBy) return;

	const nowMs = now();
	let win = _publishRateWindows.get(topic);
	if (win === undefined) {
		_publishRateWindows.set(topic, { start: nowMs, count: 1 });
		return;
	}
	win.count++;
	const elapsed = nowMs - win.start;
	if (elapsed < _PUBLISH_RATE_HINT_WINDOW_MS) return;

	// Window closed: derive events/sec and reset for the next window. A short
	// final window (e.g. the stream unsubscribed mid-window) still scales to a
	// per-second rate, so a genuine burst is not under-counted.
	const rate = (win.count * 1000) / elapsed;
	win.start = nowMs;
	win.count = 0;

	if (rate < _PUBLISH_RATE_HINT_THRESHOLD) return;

	if (_publishRateHintWarned.size >= _PUBLISH_RATE_HINT_DEDUP_MAX) {
		const oldest = _publishRateHintWarned.values().next().value;
		if (oldest !== undefined) _publishRateHintWarned.delete(oldest);
	}
	_publishRateHintWarned.add(topic);
	// The window counter is never re-read once a topic has warned (the warned
	// set short-circuits at the top), so drop it to keep the window map bounded
	// by live unwarned topics, mirroring the server sampler's symmetry.
	_publishRateWindows.delete(topic);
	console.warn(
		`[svelte-realtime] Topic '${topic}' is receiving ` +
		`${Math.round(rate)} events/sec.\n` +
		`  For high-frequency streams, consider one of:\n` +
		`    live.stream(topic, loader, { coalesceBy: (data) => data.userId })  // latest-value-wins, queued per subscriber\n` +
		`    live.stream(topic, loader, { volatile: true })                     // drop on backpressure, best-effort\n` +
		`  See: https://svti.me/highfreq`
	);
}

/**
 * Reset the dev-mode client publish-rate hint state. Tests only. Clears the
 * one-shot warned set and the per-topic window counters so a previously seen
 * topic can warn again.
 * @internal
 */
export function _resetClientPublishRateWarning() {
	_publishRateHintWarned.clear();
	_publishRateWindows.clear();
}

/**
 * Build a dedup key from path and args, avoiding JSON.stringify for common cases.
 * @param {string} path
 * @param {any[]} args
 * @param {string} [serialized]
 * @returns {string}
 */
function _buildDedupKey(path, args, serialized) {
	if (args.length === 0) return path;
	if (args.length === 1) {
		const a = args[0];
		if (a === null) return path + '\0N';
		if (a === undefined) return path + '\0U';
		const t = typeof a;
		if (t === 'string') return path + '\0S' + a;
		if (t === 'number') return path + '\0#' + a;
		if (t === 'boolean') return path + '\0B' + a;
	}
	return path + '\0' + (serialized ?? JSON.stringify(args));
}

/** Capture object arguments as JSON once, before deduplication or queuing. */
function _serializeArgs(args, path) {
	if (_IS_DEV) _checkArgs(path, args);
	for (const arg of args) {
		const type = typeof arg;
		if (arg !== null && type !== 'string' && type !== 'boolean' && !(type === 'number' && Number.isFinite(arg) && !Object.is(arg, -0))) {
			return JSON.stringify(args);
		}
	}
	return undefined;
}

/**
 * Create a callable RPC function for a given path.
 * Used by generated client stubs.
 *
 * @param {string} path - e.g. 'chat/sendMessage'
 * @param {{ timeout?: number }} [defaults]
 * @returns {((...args: any[]) => Promise<any>) & { fresh: (...args: any[]) => Promise<any>, with: (opts: { idempotencyKey?: string, timeout?: number }) => (...args: any[]) => Promise<any> }}
 */
/* @__NO_SIDE_EFFECTS__ */ export function __rpc(path, defaults) {
	const textPrefix = '{"rpc":' + JSON.stringify(path) + ',"id":';
	function rpcCall(...args) {
		let serialized;
		try { serialized = _serializeArgs(args, path); }
		catch (cause) { return _invalidArgs(path, args, cause); }
		// Dedup: coalesce identical calls within the same microtask
		if (!clientState.batchCollector) {
			const dedupKey = _buildDedupKey(path, args, serialized);
			const existing = _dedupMap.get(dedupKey);
			if (existing) {
				_warnCoalesceOnce(path);
				return existing;
			}

			const promise = _sendRpc(path, args, undefined, defaults?.timeout, undefined, true, serialized, textPrefix);
			_dedupMap.set(dedupKey, promise);
			microtask(() => _dedupMap.delete(dedupKey));
			return promise;
		}
		return _sendRpc(path, args, undefined, defaults?.timeout, undefined, true, serialized, textPrefix);
	}

	/** Bypass deduplication - always send a fresh request. */
	rpcCall.fresh = function freshCall(...args) {
		return _sendRpc(path, args, undefined, defaults?.timeout, undefined, false, undefined, textPrefix);
	};

	/**
	 * Send a fire-and-forget RPC. Returns `void` synchronously - no Promise,
	 * no pending entry, no timeout, no devtools-pending. The wire frame is
	 * `{rpc, args}` with no `id` field; the server runs the full handler
	 * chain (middleware, guards, rate limits, validation) but does not
	 * write a response. Errors are silently dropped on the wire.
	 *
	 * Pair with `live.volatile(fn)` server-side. Use for high-frequency
	 * one-way RPCs - cursor moves, drag updates,
	 * telemetry beacons, heartbeats. Skips: `_nextId()`, the Promise
	 * allocation, the dedup map, the pending Map entry, the timer
	 * allocation, the devtools-pending entry.
	 *
	 * Safety:
	 * - **Offline:** silent no-op while disconnected. No offline-queue
	 *   entry. Lossy under disconnect IS the contract.
	 * - **Backpressure:** if `conn.bufferedAmount` exceeds
	 *   `volatileBackpressureBytes` (default 4 MB - see `configure(...)`),
	 *   the send is dropped and the drop counter ticks. Prevents the WS
	 *   send queue from growing unbounded on a stuck connection.
	 * - **Inside `batch()`:** dev-mode throws; production no-op. Volatile
	 *   bypasses batching by design.
	 *
	 * @param {...any} args - Arguments forwarded to the handler
	 * @returns {void}
	 *
	 * @example
	 * ```js
	 * import { moveCursor } from '$live/cursors';
	 * moveCursor.fireAndForget('board-1', { x, y });
	 * ```
	 */
	rpcCall.fireAndForget = function fireAndForget(...args) {
		ensureDisconnectListener();
		// Count both offline and backpressure drops as soon as they happen.
		if (clientState.terminated || clientState.isOffline) {
			if (devtools) devtools.volatileDropped = ++_volatileDropped;
			return;
		}
		if (clientState.batchCollector) {
			if (_IS_DEV) {
				throw new Error(
					`[svelte-realtime] '${path}'.fireAndForget() cannot be used inside batch() - volatile RPCs bypass batching.\n  See: https://svti.me/volatile`
				);
			}
			return;
		}
		ensureListener();
		const conn = _conn();
		const cap = clientState.config.volatileBackpressureBytes || _DEFAULT_VOLATILE_BACKPRESSURE_BYTES;
		if (typeof conn.bufferedAmount === 'number' && conn.bufferedAmount > cap) {
			if (devtools) devtools.volatileDropped = ++_volatileDropped;
			if (_IS_DEV && !_volatileBackpressureWarned) {
				_volatileBackpressureWarned = true;
				console.warn(
					`[svelte-realtime] volatile RPC '${path}' dropped: WS bufferedAmount (${conn.bufferedAmount} bytes) exceeded volatileBackpressureBytes (${cap}). ` +
					`This warning fires once per session; subsequent drops increment __devtools.volatileDropped silently. ` +
					`Raise the threshold via configure({ volatileBackpressureBytes }) if your app legitimately bursts above 4 MB of in-flight WS traffic.\n  See: https://svti.me/volatile`
				);
			}
			return;
		}
		if (devtools) _devtoolsVolatileSent(path, args);
		conn.sendQueued({ rpc: path, args });
	};

	/**
	 * Send a RELIABLE no-reply RPC. Returns `void` synchronously like
	 * `fireAndForget`, with the same `{rpc, args}` no-`id` wire frame - but
	 * with NO drop tiers: not dropped while offline (the frame queues and
	 * flushes FIFO on reconnect) and not dropped under WS backpressure (the
	 * socket buffer absorbs the burst). For one-way sends whose payloads are
	 * precious rather than lossy-by-contract - a CRDT document update is the
	 * canonical case: a silently dropped edit would desync the document until
	 * the next reconnect, where a buffered burst merely arrives late.
	 *
	 * Pair with `live.volatile(fn)` server-side (no response is written).
	 * Inside `batch()` the dev-mode throw matches `fireAndForget` - one-way
	 * sends bypass batching by design.
	 *
	 * @param {...any} args - Arguments forwarded to the handler
	 * @returns {void}
	 */
	rpcCall.send = function sendReliable(...args) {
		ensureDisconnectListener();
		if (clientState.terminated) return;
		if (clientState.batchCollector) {
			if (_IS_DEV) {
				throw new Error(
					`[svelte-realtime] '${path}'.send() cannot be used inside batch() - one-way RPCs bypass batching.\n  See: https://svti.me/volatile`
				);
			}
			return;
		}
		ensureListener();
		if (devtools) _devtoolsVolatileSent(path, args);
		_conn().sendQueued({ rpc: path, args });
	};

	/**
	 * Attach per-call options. Returns a callable bound to those options.
	 *
	 * - `idempotencyKey` - the server-side handler must be wrapped with
	 *   `live.idempotent({...})` for the key to take effect. Calls with
	 *   the same key and the same arguments share one request within a
	 *   microtask. Other arguments go to the server, which refuses them.
	 * - `timeout` - per-RPC override of the global timeout (default 30s).
	 *   Use for known-slow queries; the call waits up to `timeout` ms
	 *   before rejecting with `TIMEOUT`. Callers that share a request each
	 *   keep their own. Per-call `timeout` is ignored
	 *   inside `batch(fn)` (the batch-level timer governs all collected
	 *   calls there).
	 *
	 * Calling with no options returns the base callable unchanged.
	 */
	rpcCall.with = function withOptions(opts) {
		const idempotencyKey = opts && opts.idempotencyKey;
		if (!idempotencyKey && !opts?.timeout) return rpcCall;
		const timeout = opts?.timeout ?? defaults?.timeout;
		return function withCall(...args) {
			let serialized;
			try { serialized = _serializeArgs(args, path); }
			catch (cause) { return _invalidArgs(path, args, cause); }
			// Dedup only when an idempotency key is bound, and only the same
			// arguments: another payload has its own answer.
			if (!clientState.batchCollector && idempotencyKey) {
				const dedupKey = _buildDedupKey(path + '\0K' + idempotencyKey, args, serialized);
				const existing = _dedupMap.get(dedupKey);
				if (existing) {
					_warnCoalesceOnce(path);
					return _shareCall(path, existing, timeout || _getTimeout());
				}
				_started = null;
				const promise = _sendRpc(path, args, idempotencyKey, timeout, undefined, true, serialized, textPrefix);
				_dedupMap.set(dedupKey, { promise, started: _started, timeout: timeout || _getTimeout() });
				microtask(() => _dedupMap.delete(dedupKey));
				return promise;
			}
			return _sendRpc(path, args, idempotencyKey, timeout, undefined, true, serialized, textPrefix);
		};
	};

	/**
	 * Bind this RPC to a stream store as an optimistic mutation. Equivalent
	 * to `store.mutate(() => rpc(...callArgs), wrapped)` where `wrapped`
	 * forwards `callArgs` into a `(current, args)` callback so tests and
	 * helpers don't have to capture them in a closure.
	 *
	 * Two call shapes:
	 * - **Direct**: `rpc.createOptimistic(store, callArgs, change)` - runs
	 *   immediately, returns the asyncOp's result Promise.
	 * - **Curried**: `rpc.createOptimistic(store, change)` - returns a
	 *   `(...callArgs) => Promise` callable bound to that store + change.
	 *   Useful when one optimistic-update setup applies to many call sites.
	 *
	 * @param {{ mutate: Function }} store - Stream store from `$live/<module>` (must expose `.mutate`)
	 * @param {any[] | ((current: any, args: any[]) => any) | { event: string, data: any }} callArgsOrChange
	 *   In the direct form, the RPC arguments array. In the curried form,
	 *   the optimistic change (function or `{event, data}`).
	 * @param {((current: any, args: any[]) => any) | { event: string, data: any }} [optimisticChange]
	 *   Direct-form only: the optimistic change.
	 * @returns {Promise<any> | ((...callArgs: any[]) => Promise<any>)}
	 *   Direct form returns a Promise; curried form returns a callable.
	 */
	rpcCall.createOptimistic = function createOptimisticCall(store, callArgsOrChange, optimisticChange) {
		if (!store || typeof store.mutate !== 'function') {
			throw new Error('[svelte-realtime] createOptimistic: first argument must be a stream store with a .mutate() method');
		}
		// Curry detection: 2 args means (store, change), return a callable.
		if (arguments.length === 2) {
			const change = callArgsOrChange;
			if (change == null) {
				throw new Error('[svelte-realtime] createOptimistic: optimisticChange is required (use { event, data } or (current, args) => newValue)');
			}
			return function curriedCreateOptimistic(...callArgs) {
				const wrapped = typeof change === 'function'
					? /** @param {any} current */ (current) => /** @type {any} */ (change)(current, callArgs)
					: change;
				return store.mutate(() => rpcCall(...callArgs), wrapped);
			};
		}
		// Direct form: (store, callArgs, change)
		const callArgs = callArgsOrChange;
		if (!Array.isArray(callArgs)) {
			throw new Error('[svelte-realtime] createOptimistic: callArgs must be an array (got ' + (callArgs === null ? 'null' : typeof callArgs) + ')');
		}
		if (optimisticChange == null) {
			throw new Error('[svelte-realtime] createOptimistic: optimisticChange is required (use { event, data } or (current, args) => newValue)');
		}
		const wrapped = typeof optimisticChange === 'function'
			? (current) => optimisticChange(current, callArgs)
			: optimisticChange;
		return store.mutate(() => rpcCall(...callArgs), wrapped);
	};

	return rpcCall;
}

let _mpStubNoteFired = false;

/**
 * Build the namespace-level field-surface fallbacks of a generated
 * `live.multiplayer()` namespace: the `typing` / `locks` / `selections` /
 * `reactions` views (empty) and the `setTyping` / `acquireLock` / `releaseLock`
 * / `setSelection` / `react` methods. The live collaborative field surface lives
 * on the room instance returned by `namespace.room(...args)`, where the views
 * are reactive projections of the presence roster and the methods publish onto
 * it. These namespace-level members are the no-room fallback: reading a view
 * yields empty state and calling a method off the room is a safe no-op that
 * emits one dev-only note (so a render loop does not spam the console) pointing
 * the caller at `room(...)`.
 *
 * Spread into the generated namespace object: the live `data` / `presence` /
 * `cursors` / `status` / `move` / `reportViewport` members and the room actions
 * are added by the codegen and override nothing here.
 *
 * @returns {Record<string, any>}
 */
export function __mpFields() {
	const note = (method) => {
		if (_mpStubNoteFired) return;
		_mpStubNoteFired = true;
		if (typeof console !== 'undefined' && console.warn) {
			console.warn(
				`[svelte-realtime] multiplayer.${method}() off the room is a no-op; call it on the room instance from namespace.room(...args) to publish.\n  See: https://svti.me/multiplayer`
			);
		}
	};
	return {
		typing: [],
		locks: {},
		selections: {},
		reactions: [],
		setTyping() { note('setTyping'); },
		acquireLock() { note('acquireLock'); },
		releaseLock() { note('releaseLock'); },
		setSelection() { note('setSelection'); },
		react() { note('react'); }
	};
}

/**
 * Pending requests own their unsent frames. The adapter queue cannot remove a
 * frame when its promise settles, so only the non-queuing send is used here.
 * @param {any} conn
 * @param {any} frame
 * @param {string | string[]} requestIds
 * @param {string} [serialized]
 */
function _parkPendingFrame(conn, frame, requestIds, serialized) {
	const ids = typeof requestIds === 'string' ? [requestIds] : requestIds;
	// Capture cold-path JSON now: user getters and toJSON must never run from
	// a status subscriber, where a throw would interrupt every store update.
	try {
		if (serialized === undefined && !(frame instanceof ArrayBuffer) && !ArrayBuffer.isView(frame)) frame = JSON.parse(JSON.stringify(frame));
	} catch (cause) {
		for (const id of ids) _rejectSend(id, cause);
		return;
	}
	const wake = () => {
		if (!clientState.socketUp) return;
		const active = ids.filter(id => pending.has(id));
		if (active.length === 0) return;
		// A settled call must never ride along in an otherwise live batch.
		if (frame.batch && active.length !== ids.length) frame = { ...frame, batch: frame.batch.filter(call => pending.has(call.id)) };
		try {
			if (serialized !== undefined) {
				if (!conn.sendSerialized(serialized)) return;
			} else conn.send(frame);
		} catch (cause) {
			for (const id of active) _rejectSend(id, cause);
			return;
		}
		for (const id of active) {
			const entry = pending.get(id);
			if (!entry) continue;
			entry.rpcWaiting = false;
			entry.wake = null;
		}
	};
	for (const id of ids) {
		const entry = pending.get(id);
		if (entry) {
			entry.rpcWaiting = true;
			entry.wake = wake;
		}
	}
}

/** @param {unknown} cause */
function _serializationError(cause) {
	const error = new RpcError('INVALID_REQUEST', 'RPC request could not be encoded or sent');
	Object.defineProperty(error, 'cause', { value: cause, configurable: true, writable: true });
	return error;
}

// A throwing collector never hands its calls or nested results to Promise.all.
// Mark their rejections handled without changing what an awaiting caller sees.
function _observeInBatch(promise) {
	if (clientState.batchCollector) promise.catch(() => {});
	return promise;
}

/** @param {string} path @param {any[]} args @param {unknown} cause */
function _invalidArgs(path, args, cause) {
	const error = _serializationError(cause);
	if (clientState.batchCollector) clientState.batchCollector.error ??= error;
	if (devtools) {
		const id = _nextId();
		_devtoolsStart(path, id, args);
		_devtoolsEnd(id, false, error);
	}
	return _observeInBatch(Promise.reject(error));
}

/** @param {string} id @param {unknown} cause */
function _rejectSend(id, cause) {
	const entry = pending.get(id);
	if (!entry) return;
	pending.delete(id);
	if (entry.timer) clearTimer(entry.timer);
	entry.reject(_serializationError(cause));
}

/** What `_sendRpc` started last for a call with a key: the id of a request, or a queued call. @type {any} */
let _started = null;

/**
 * The time limits of a queued call, if its callers differ in them, with what
 * ends the wait of each.
 * @type {WeakMap<object, Map<number, (e: any) => void>>}
 */
const _queuedLimits = /* @__PURE__ */ new WeakMap();

/**
 * The promise for one more caller of a call made in this turn. Callers with the
 * same time limit share one. The others are in one flat list, so that the answer
 * reaches the last caller as directly as the first.
 * @param {string} path
 * @param {{ promise: Promise<any>, started: any, timeout: number, callers?: Map<number, any> }} shared
 * @param {number} timeout
 */
function _shareCall(path, shared, timeout) {
	const { promise, started } = shared;
	const entry = _OFFLINE_BUILD && started?.queuedAt ? started : pending.get(started);
	if (!entry || entry.settled || timeout === shared.timeout) return promise;
	let { callers } = shared;
	if (!callers) {
		const list = callers = shared.callers = new Map();
		if (_OFFLINE_BUILD && entry === started) {
			_queuedLimits.set(entry, new Map([[shared.timeout, entry.reject]]));
			entry.timeout = shared.timeout;
		}
		for (const end of ['resolve', 'reject']) {
			const first = entry[end];
			entry[end] = (/** @type {any} */ value) => {
				first(value);
				for (const caller of list.values()) {
					clearTimer(caller.timer);
					caller[end](value);
				}
			};
		}
	}
	let caller = callers.get(timeout);
	if (!caller) {
		/** @type {any} */
		const added = caller = {};
		callers.set(timeout, added);
		added.promise = new Promise((resolve, reject) => {
			added.resolve = resolve;
			added.reject = reject;
		});
		if (_OFFLINE_BUILD && entry === started) {
			_queuedLimits.get(entry)?.set(timeout, added.reject);
			if (timeout > entry.timeout) {
				// The request waits for the longest of them. Stored once for the turn.
				if (entry.timeout === shared.timeout) microtask(() => { void _storeAgain(entry); });
				entry.timeout = timeout;
			}
		} else {
			entry.others++;
			added.timer = _armTimeout(path, started, timeout, added.reject);
		}
	}
	return caller.promise;
}

/**
 * @internal A queued call was just sent. A caller whose time limit is shorter than
 * that of the request stops waiting at its own; the call itself goes on.
 * @param {any} entry
 * @returns {(() => void) | undefined} what to call once the request has ended
 */
export function _startCallerLimits(entry) {
	const limits = _queuedLimits.get(entry);
	if (!limits) return undefined;
	const since = now();
	/** @type {any[]} */
	const timers = [];
	for (const [timeout, reject] of limits) {
		if (timeout < entry.timeout) timers.push(setTimer(() => {
			// After a device sleep the call goes up again, and its time starts over.
			if (!_slept(since, timeout)) reject(_timedOut(entry.path, timeout));
		}, timeout));
	}
	return () => timers.forEach(clearTimer);
}

/** @param {string} path @param {number} timeout */
function _timedOut(path, timeout) {
	return new RpcError('TIMEOUT', `RPC '${path}' timed out after ${formatTimeout(timeout)}`);
}

/**
 * Whether a timer of `timeout` ms that fires now was held up by a sleeping
 * device. The threshold scales with the timeout so longer timeouts don't
 * misfire. Floor at 90s preserves the original heuristic for the 30s default.
 * @param {number} since @param {number} timeout
 */
function _slept(since, timeout) {
	return now() - since > Math.max(timeout * 3, 90000);
}

/**
 * End the wait of one caller after `timeout` ms. The request itself ends with
 * the last of its callers.
 * @param {string} path @param {string} id @param {number} timeout @param {(e: any) => void} reject
 */
function _armTimeout(path, id, timeout, reject) {
	const since = now();
	return setTimer(() => {
		const slept = _slept(since, timeout);
		const entry = pending.get(id);
		if (entry?.others) entry.others--;
		else {
			pending.delete(id);
			if (devtools) _devtoolsEnd(id, false, slept ? 'SLEEP_TIMEOUT' : 'TIMEOUT');
		}
		reject(slept ? _connectionLost('DISCONNECTED', 'Connection interrupted (device sleep)') : _timedOut(path, timeout));
	}, timeout);
}

/**
 * Whether `rpc.maxPending` calls already await a response. The cap rejects
 * at once rather than queueing: a call past it has nowhere to wait that the
 * offline queue or the server's own admission does not already cover.
 */
function _atPendingCap() {
	const max = clientState.config.rpc?.maxPending ?? DEFAULT_MAX_PENDING_CALLS;
	return max !== 0 && pending.calls >= max;
}

/**
 * Refuse a call at the `rpc.maxPending` cap. It is never sent, but DevTools
 * still records it as a failed call. Inside `batch()` only this call is
 * refused; the rest of the batch is sent, as each call of a batch succeeds
 * or fails on its own.
 * @param {string} path
 * @param {any} args
 */
function _refuseAtCap(path, args) {
	const error = _clientOverloaded();
	if (devtools) {
		const id = _nextId();
		_devtoolsStart(path, id, args);
		_devtoolsEnd(id, false, error);
	}
	return _observeInBatch(Promise.reject(error));
}

/**
 * Internal: send an RPC request over the WebSocket.
 * @param {string} path
 * @param {any[]} args
 * @param {string} [idempotencyKey] Optional envelope idempotency key. When set, the server-side
 *   `live.idempotent` wrapper uses it to dedup against its store.
 * @param {number} [timeout] Per-RPC timeout override in ms. Falls back to
 *   `configure({ timeout })` then to the 30s default.
 * @param {{ keep?: number, since?: string, age?: number | null }} [replay] A
 *   replay from the offline drain, sent only while the socket is open: the
 *   drain keeps a call the connection cuts off, and a frame left in the
 *   adapter's send queue would go out again after the reconnect, next to the
 *   drain's own resend. It tells the server for how many milliseconds the drain
 *   can repeat the call (`keep`) and, if it was sent before, when that was.
 * @param {boolean} [prepared] Arguments already captured as JSON by the callable.
 * @param {string} [serialized] Captured argument JSON, reused by text-capable adapters.
 * @param {string} [textPrefix] Encoded static path from the callable.
 * @returns {Promise<any>}
 */
export function _sendRpc(path, args, idempotencyKey, timeout, replay, prepared = false, serialized, textPrefix) {
	if (!prepared) {
		try { serialized = _serializeArgs(args, path); }
		catch (cause) { return _invalidArgs(path, args, cause); }
	}
	ensureListener();
	ensureDisconnectListener();

	// Fast-fail if connection is permanently dead
	if (clientState.terminated) {
		return _observeInBatch(Promise.reject(_connectionClosedError()));
	}

	// Offline queue: if disconnected and queue is enabled, defer the call
	if (_OFFLINE_BUILD && clientState.isOffline && clientState.config.offline?.queue && !clientState.batchCollector) {
		// Durable queues expose JSON values to hooks and persistence adapters.
		if (serialized !== undefined) args = JSON.parse(serialized);
		const maxQueue = _queueLimit(clientState.config.offline);
		return new Promise((resolve, reject) => {
			// Room for this one: the oldest go, settled once it is queued.
			const dropped = _trimQueue(maxQueue - 1);
			/** @type {any} */
			const entry = _started = { path, args, queuedAt: now(), resolve, reject, idempotencyKey, timeout };
			// Made again after the answer to a call with this key was lost.
			if (idempotencyKey) Object.assign(entry, _lostBefore(path, idempotencyKey));
			_offlineQueue.push(entry);
			// Durability write-through: stamps the monotone seq, synthesizes an
			// idempotency key when absent (a live.idempotent handler keyed by it
			// answers a replay after reload with its first result), and persists
			// when configured.
			_enqueuePersist(entry);
			_settleDropped(dropped);
		});
	}

	// A replay from the offline drain is bounded by the offline queue instead.
	if (!replay && _atPendingCap()) return _refuseAtCap(path, args);

	const id = _started = _nextId();
	/** @type {any} */
	let retry = replay;
	const lost = _OFFLINE_BUILD && idempotencyKey && !replay ? _lostBefore(path, idempotencyKey) : undefined;
	if (lost) retry = _sentBefore(lost, path);

	// If inside a batch() call, collect instead of sending. The batch-level
	// timer governs all collected calls; per-call `timeout` is intentionally
	// dropped here (documented limitation).
	const collector = clientState.batchCollector;
	if (collector) {
		if (serialized !== undefined) args = JSON.parse(serialized);
		/** @type {any} */
		const envelope = idempotencyKey ? { rpc: path, id, args, idempotencyKey } : { rpc: path, id, args };
		if (_OFFLINE_BUILD && lost) envelope.retry = retry;
		collector.calls.push(envelope);
		collector.remaining++;
		// This branch returns before the normal DevTools hooks. Track each
		// call separately so the panel shows its duration and outcome.
		if (devtools) _devtoolsStart(path, id, args);
		const promise = new Promise((resolve, reject) => {
			const answer = _OFFLINE_BUILD && lost ? _noteFound(path, idempotencyKey, resolve) : resolve;
			const refuse = _OFFLINE_BUILD && idempotencyKey ? _noteIfLost(path, idempotencyKey, reject) : reject;
			pending.set(id, new PendingEntry(
				(v) => { _endBatchCall(collector, id, true, v); answer(v); },
				(e) => { promise.catch(() => {}); _endBatchCall(collector, id, false, e); refuse(e); },
				null,
				true,
				false,
				false,
				null,
				null
			));
		});
		return promise;
	}

	// Registered with devtools after everything that can throw (binding the
	// connection, the argument check): an entry registered earlier would strand
	// its captured args with nothing to sweep them, since no timer is armed
	// until below.
	const conn = _conn();
	let text;
	if (serialized !== undefined) {
		if (typeof conn.sendSerialized === 'function') {
			text = (textPrefix ?? ('{"rpc":' + JSON.stringify(path) + ',"id":')) + JSON.stringify(id) + ',"args":' + serialized
				+ (idempotencyKey ? ',"idempotencyKey":' + JSON.stringify(idempotencyKey) + (_OFFLINE_BUILD && retry ? ',"retry":' + JSON.stringify(retry) : '') : '') + '}';
		} else args = JSON.parse(serialized);
	}
	if (devtools) _devtoolsStart(path, id, args);

	return new Promise((resolve, reject) => {
		const answer = _OFFLINE_BUILD && lost ? _noteFound(path, idempotencyKey, resolve) : resolve;
		const refuse = _OFFLINE_BUILD && idempotencyKey && !replay ? _noteIfLost(path, idempotencyKey, reject) : reject;
		const timer = _armTimeout(path, id, timeout || _getTimeout(), refuse);

		pending.set(id, new PendingEntry(
			devtools ? (v) => { _devtoolsEnd(id, true, v); answer(v); } : answer,
			devtools ? (e) => { _devtoolsEnd(id, false, e); refuse(e); } : refuse,
			timer,
			// An offline replay is bounded by the offline queue, not rpc.maxPending.
			!replay,
			!!replay,
			false,
			null,
			null
		));
		try {
			if (text !== undefined) {
				if (!(replay || clientState.socketUp) || !conn.sendSerialized(text)) _parkPendingFrame(conn, {}, id, text);
			} else {
				/** @type {any} */
				const envelope = idempotencyKey ? { rpc: path, id, args, idempotencyKey } : { rpc: path, id, args };
				if (_OFFLINE_BUILD && idempotencyKey && retry) envelope.retry = retry;
				if (replay || clientState.socketUp) conn.send(envelope);
				else _parkPendingFrame(conn, envelope, id);
			}
		} catch (cause) { _rejectSend(id, cause); }
	});
}

/**
 * Create a callable binary RPC function for a given path.
 * Sends the first argument as raw binary and remaining args as JSON in a header.
 *
 * @param {string} path - e.g. 'upload/avatar'
 * @param {{ timeout?: number }} [defaults] - the function's declared budget
 * @returns {(buffer: ArrayBuffer, ...args: any[]) => Promise<any>}
 */
/* @__NO_SIDE_EFFECTS__ */ export function __binaryRpc(path, defaults) {
	return function binaryRpcCall(buffer, ...args) {
		let serialized;
		try {
			serialized = _serializeArgs(args, path);
			if (serialized !== undefined) args = JSON.parse(serialized);
		} catch (cause) { return _invalidArgs(path, args, cause); }
		ensureListener();
		ensureDisconnectListener();
		if (clientState.terminated) {
			return Promise.reject(new RpcError('CONNECTION_CLOSED', 'Connection permanently closed'));
		}
		if (_atPendingCap()) return _refuseAtCap(path, args);

		const id = _nextId();

		// Devtools registers after binding, as in `_sendRpc`.
		const conn = _conn();
		if (devtools) _devtoolsStart(path, id, args);

		return new Promise((resolve, reject) => {
			const _startTime = now();
			const timeout = defaults?.timeout || _getTimeout();
			const timer = setTimer(() => {
				if (now() - _startTime > Math.max(timeout * 3, 90000)) {
					pending.delete(id);
					if (devtools) _devtoolsEnd(id, false, 'SLEEP_TIMEOUT');
					reject(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
					return;
				}
				pending.delete(id);
				if (devtools) _devtoolsEnd(id, false, 'TIMEOUT');
				reject(new RpcError('TIMEOUT', `Binary RPC '${path}' timed out after ${formatTimeout(timeout)}`));
			}, timeout);

			pending.set(id, new PendingEntry(
				devtools ? (v) => { _devtoolsEnd(id, true, v); resolve(v); } : resolve,
				devtools ? (e) => { _devtoolsEnd(id, false, e); reject(e); } : reject,
				timer,
				true,
				false,
				false,
				null,
				null
			));

			// Wire format: byte[0] = 0x00, byte[1-2] = header length (uint16 BE), then JSON header, then binary payload
			let header;
			try { header = JSON.stringify({ rpc: path, id, args: args.length > 0 ? args : undefined }); }
			catch (cause) { _rejectSend(id, cause); return; }
			const headerBytes = _textEncoder.encode(header);
			if (headerBytes.length > 0xFFFF) {
				pending.delete(id);
				clearTimer(timer);
				// `reject` here is the raw executor reject, NOT the instrumented wrapper
				// stored on the pending entry, and `pending` is the RPC map rather than
				// `__devtools.pending`. Without an explicit end the devtools ring never
				// learns this call settled and keeps the entry - with its args - for the
				// life of the page. The timeout branches above are the same shape and
				// stay correct the same way: by calling `_devtoolsEnd` explicitly, NOT
				// by going through the wrapper. Any new bail-out here owes one too.
				const err = new RpcError('PAYLOAD_TOO_LARGE', 'Binary RPC header exceeds 65535 bytes');
				if (devtools) _devtoolsEnd(id, false, err);
				reject(err);
				return;
			}
			// A DETACHED buffer (the payload was transferred to a worker - hash a File
			// off-thread, then upload it) throws here. Unguarded, the throw escapes the
			// executor as a bare TypeError with no `code`, breaking the binary-RPC error
			// contract, and leaves the pending entry with its timer armed: 30s later the
			// sweeper writes a FABRICATED TIMEOUT record for a call that was never sent.
			let bufBytes;
			try {
				bufBytes = ArrayBuffer.isView(buffer)
					? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
					: new Uint8Array(buffer);
			} catch {
				pending.delete(id);
				clearTimer(timer);
				const err = new RpcError('INVALID_REQUEST', 'Binary RPC payload is detached (transferred) and cannot be sent');
				if (devtools) _devtoolsEnd(id, false, err);
				reject(err);
				return;
			}
			const size = 3 + headerBytes.length + bufBytes.length;
			// Write directly into an exact-sized buffer so the payload is sent
			// without a second copy and without aliasing a shared scratch buffer
			// across concurrent async sends (e.g. Node ws / perMessageDeflate).
			const frame = new Uint8Array(size);
			frame[0] = 0x00;
			frame[1] = (headerBytes.length >> 8) & 0xFF;
			frame[2] = headerBytes.length & 0xFF;
			frame.set(headerBytes, 3);
			frame.set(bufBytes, 3 + headerBytes.length);

			const payload = frame.buffer;
			try {
				if (clientState.socketUp) conn.send(payload);
				else _parkPendingFrame(conn, payload, id);
			} catch (cause) { _rejectSend(id, cause); }
		});
	};
}

/** Default backpressure threshold for `.fireAndForget()`. When `conn.bufferedAmount`
 * exceeds this, the volatile send is dropped silently and the drop counter
 * ticks. Sized for 120Hz cursor + drag traffic (~24 KB/sec per client on
 * volatile paths): 4 MB gives ~170s of buffer headroom before drops kick
 * in - healthy demos never trip it; a genuinely dead connection does
 * before browser OOM. Override via `configure({ volatileBackpressureBytes })`. */
const _DEFAULT_VOLATILE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

/** Volatile-send drop counter. Incremented when a `.fireAndForget()` call is
 * dropped (offline, backpressure, terminated). Exposed to devtools as
 * `__devtools.volatileDropped`. */
let _volatileDropped = 0;

/** Dev-warn dedup: one-shot warn when the first volatile backpressure drop
 * happens, so apps notice in development that they're hitting the cap. */
let _volatileBackpressureWarned = false;

/**
 * Group multiple RPC calls into a single WebSocket frame.
 * Returns an array of results in the same order as the calls.
 *
 * @param {() => Promise<any>[]} fn - Function that returns an array of RPC call promises
 * @param {{ sequential?: boolean }} [options]
 * @returns {Promise<any[]>}
 */
export function batch(fn, options) {
	return _observeInBatch(_runBatch(fn, options));
}

function _runBatch(fn, options) {
	ensureListener();
	ensureDisconnectListener();
	if (clientState.terminated) {
		return Promise.reject(new RpcError('CONNECTION_CLOSED', 'Connection permanently closed'));
	}

	// A nested batch owns its frame, argument errors and timeout.
	const outer = clientState.batchCollector;
	const collector = clientState.batchCollector = { calls: [], error: null, timer: null, remaining: 0 };
	let collected = collector.calls;
	/** @type {any} */
	let promises;
	try {
		promises = fn();
	} catch (err) {
		_rejectBatch(collected, err);
		throw err;
	} finally {
		clientState.batchCollector = outer;
	}
	const argsError = collector.error;
	if (argsError) {
		_rejectBatch(collected, argsError);
		return Promise.all(promises).then(() => { throw argsError; });
	}

	// Closing or replacing the connection during collection can settle calls
	// before this frame is dispatched. Never send or arm a timer for them.
	if (collector.remaining !== collected.length) collected = collected.filter(call => pending.has(call.id));
	if (collected.length === 0) return Promise.all(promises);

	if (collected.length > MAX_RPC_BATCH_CALLS) {
		const error = new RpcError('INVALID_REQUEST', `Batch exceeds maximum of ${MAX_RPC_BATCH_CALLS} calls`);
		_rejectBatch(collected, error);
		return Promise.reject(error);
	}

	const conn = _conn();
	const effectiveTimeout = _getTimeout();

	// Batch-of-1: send the bare RPC frame instead of wrapping in a batch
	// envelope. Defensive callers (single writes wrapped in batch() for API
	// symmetry) should not pay envelope cost or the round-trip of a batch
	// response. The collected entry's pending entry was created with
	// timer: null inside the call's __rpc path; attach a per-call timer
	// here so the single call still times out cleanly.
	if (collected.length === 1) {
		const call = collected[0];
		const _startTime = now();
		const sleepThreshold = Math.max(effectiveTimeout * 3, 90000);
		const timer = setTimer(() => {
			const entry = pending.get(call.id);
			if (!entry) return;
			pending.delete(call.id);
			if (now() - _startTime > sleepThreshold) {
				entry.reject(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
			} else {
				entry.reject(new RpcError('TIMEOUT', `RPC '${call.rpc}' timed out after ${formatTimeout(effectiveTimeout)}`));
			}
		}, effectiveTimeout);
		const existing = pending.get(call.id);
		if (existing) existing.timer = timer;
		try {
			if (clientState.socketUp) conn.send(call);
			else _parkPendingFrame(conn, call, call.id);
		} catch (cause) { _rejectSend(call.id, cause); }
		return Promise.all(promises);
	}

	// Set a batch-level timeout (sleep-aware)
	const _batchStartTime = now();
	collector.timer = setTimer(() => {
		if (now() - _batchStartTime > Math.max(effectiveTimeout * 3, 90000)) {
			for (const call of collected) {
				const entry = pending.get(call.id);
				if (entry) {
					pending.delete(call.id);
					entry.reject(new RpcError('DISCONNECTED', 'Connection interrupted (device sleep)'));
				}
			}
			return;
		}
		for (const call of collected) {
			const entry = pending.get(call.id);
			if (entry) {
				pending.delete(call.id);
				entry.reject(new RpcError('TIMEOUT', `Batch timed out after ${formatTimeout(effectiveTimeout)}`));
			}
		}
	}, effectiveTimeout);

	// Send all calls as one frame
	const payload = { batch: collected };
	if (options?.sequential) payload.sequential = true;
	try {
		if (clientState.socketUp) conn.send(payload);
		else _parkPendingFrame(conn, payload, collected.map(call => call.id));
	} catch (cause) { for (const call of collected) _rejectSend(call.id, cause); }

	// The answers arrive one by one. Settle after the last one, also when one failed.
	return Promise.allSettled(promises).then(() => Promise.all(promises));
}

function _endBatchCall(collector, id, ok, value) {
	// A nested result can reject before this frame receives any replies.
	if (--collector.remaining === 0 && collector.timer !== null) clearTimer(collector.timer);
	if (devtools) _devtoolsEnd(id, ok, value);
}

function _rejectBatch(calls, error) {
	for (const { id } of calls) {
		const entry = pending.get(id);
		if (entry) {
			pending.delete(id);
			entry.reject(error);
		}
	}
}

/**
 * Dev-mode check for non-serializable arguments.
 * @param {string} path
 * @param {any[]} args
 */
function _checkArgs(path, args) {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const t = typeof arg;
		if (t === 'function' || t === 'symbol' || t === 'bigint' || t === 'undefined') {
			console.warn(
				`[svelte-realtime] RPC '${path}' called with non-JSON-serializable argument at index ${i} (${t}) - this will be lost during transmission\n  See: https://svti.me/rpc`
			);
		}
	}
}
