// @ts-check
import { derived, readable } from 'svelte/store';
import { _withCurrent, _localValue, _notifyCurrent } from './current.js';
import { __devtools, _devtoolsConnectionStatus, _devtoolsConnectionFailure } from './devtools-instrument.js';
import { connect as _connect, status as _adapterStatus, failure as _adapterFailure, revoked as _adapterRevoked } from 'svelte-adapter-uws/client';
import { now, clearTimer } from '../client-runtime.js';
import { clientState, RpcError, pending, pendingUploads, _IS_DEV, _connectionLost } from './internal-state.js';
import { _closeOfflineQueue } from './offline.js';

// The plugin inlines this guard before bundling so dependency prebundles
// and production builds agree. Direct imports keep the default queue.
// @ts-ignore defined by the build or absent from an untransformed client
const _OFFLINE_BUILD = typeof __SVELTE_REALTIME_OFFLINE__ === 'undefined' || __SVELTE_REALTIME_OFFLINE__ !== false;

/**
 * Current connection object. The module status follows explicit adapter
 * replacements; all realtime consumers follow this binding without creating
 * a connection merely because an API is used after close().
 * @type {any}
 */
let _bound = null;

/**
 * The bound connection, binding it (and attaching the status listener, so a
 * close for good is seen) on first use.
 * @returns {any}
 */
export function _conn() {
	if (_bound === null) ensureDisconnectListener();
	return _following;
}

/** @type {Set<(connection: any) => void>} */
const _followers = new Set();

/** Subscribe to one bound connection, then move only on explicit replacement. */
function _followBinding(subscribe) {
	return (fn) => {
		let active = true;
		let generation = 0;
		let stop = () => {};
		const follow = (connection) => {
			const own = ++generation;
			stop();
			stop = () => {};
			if (!active || connection !== _bound) return;
			const cleanup = subscribe(connection, value => {
				if (active && own === generation && connection === _bound) fn(value);
			});
			if (active && own === generation && connection === _bound) stop = cleanup;
			else cleanup();
		};
		_followers.add(follow);
		follow(_bound);
		return () => { active = false; generation++; _followers.delete(follow); stop(); };
	};
}

let _cachedSendTarget = null;
let _cachedSendRaw;
let _cachedSendBound;

// Sends never call connect(). Store consumers survive an explicit replacement
// while remaining attached to the closed connection until that happens.
const _following = {
	send(a, b) { return arguments.length > 1 ? _bound.send(a, b) : _bound.send(a); },
	get sendSerialized() {
		const target = _bound;
		const raw = target?.sendSerialized;
		if (target === _cachedSendTarget && raw === _cachedSendRaw) return _cachedSendBound;
		_cachedSendTarget = target;
		_cachedSendRaw = raw;
		_cachedSendBound = typeof raw === 'function' ? raw.bind(target) : undefined;
		return _cachedSendBound;
	},
	sendQueued(a, b) { return arguments.length > 1 ? _bound.sendQueued(a, b) : _bound.sendQueued(a); },
	get bufferedAmount() { return _bound.bufferedAmount; },
	status: { subscribe: _followBinding((connection, fn) => connection.status.subscribe(fn)) },
	// A connection from an adapter without a failure store reports none.
	failure: { subscribe: _followBinding((connection, fn) => connection.failure ? connection.failure.subscribe(fn) : () => {}) },
	revoked: { subscribe: _followBinding((connection, fn) => {
		if (connection.revoked) return connection.revoked.subscribe(fn);
		fn(null);
		return () => {};
	}) },
	denials: { subscribe: _followBinding((connection, fn) => connection.denials.subscribe(fn)) },
	events: { subscribe: _followBinding((connection, fn) => {
		if (connection.events) return connection.events.subscribe(fn);
		fn(null);
		return () => {};
	}) },
	liveEvents: { subscribe: (fn) => {
		let initialized = false;
		return _followBinding((connection, emit) => {
			if (!initialized) {
				initialized = true;
				emit(null);
			}
			if (!connection.events) return () => {};
			let live = false;
			const unsub = connection.events.subscribe((ev) => {
				if (live) emit(ev);
			});
			live = true;
			return unsub;
		})(fn);
	} },
	on: (topic) => ({ subscribe: _followBinding((connection, fn) => connection.on(topic).subscribe(fn)) }),
	onRequest: (handler) => _followBinding((connection) => connection.onRequest(handler))(() => {}),
	_onLeaseDegraded: _followBinding((connection, fn) => {
		fn(false);
		return typeof connection._onLeaseDegraded === 'function' ? connection._onLeaseDegraded(fn) : () => {};
	})
};

/** @type {boolean} */
let listenerAttached = false;

/**
 * Dev-warn dedup for server-signaled deprecations: at most one warning per
 * deprecated path per session. The server sends the `deprecation` signal once
 * per connection; this set also suppresses a re-warn after a reconnect.
 * @type {Set<string>}
 */
const _deprecationWarned = new Set();

/**
 * Surface a server `deprecation` signal (from a `live.deprecate`-marked handler)
 * as a single dev-mode console warning. Dead code in production (gated on the
 * `import.meta.env`-folded `_IS_DEV`).
 * @param {{ path: string, message?: string, since?: string, use?: string, removeBy?: string } | undefined} dep
 */
function _warnDeprecation(dep) {
	if (!_IS_DEV || !dep || !dep.path || _deprecationWarned.has(dep.path)) return;
	_deprecationWarned.add(dep.path);
	let msg = `'${dep.path}' is deprecated`;
	if (dep.since) msg += ` (since ${dep.since})`;
	if (dep.message) msg += `: ${dep.message}`;
	if (dep.use) msg += `\n  Use '${dep.use}' instead.`;
	if (dep.removeBy) msg += `\n  Scheduled for removal in ${dep.removeBy}.`;
	console.warn('[svelte-realtime] ' + msg);
}

/** @type {boolean} */
let disconnectListenerAttached = false;
/**
 * Set while a simulateOffline() pause holds the bound connection down;
 * cleared by resumeOnline() and by any later connect or open.
 */
let _offlinePaused = false;
let _applyStatus;

/** @type {boolean} */
let denialsListenerAttached = false;

/**
 * Topic -> set of stream-error setters. When the adapter emits a
 * subscribe-denied frame for a topic, every stream subscribed to that
 * topic gets its `error` store populated with a typed `RpcError` whose
 * `code` is the canonical denial reason (`UNAUTHENTICATED` /
 * `FORBIDDEN` / `INVALID_TOPIC` / `RATE_LIMITED`) or any custom string
 * the server's `subscribe` hook returned.
 *
 * @type {Map<string, Set<(err: any) => void>>}
 */
const _streamErrorByTopic = new Map();

export function _registerTopicErrorSetter(topic, setError) {
	let set = _streamErrorByTopic.get(topic);
	if (!set) { set = new Set(); _streamErrorByTopic.set(topic, set); }
	set.add(setError);
}

export function _unregisterTopicErrorSetter(topic, setError) {
	const set = _streamErrorByTopic.get(topic);
	if (!set) return;
	set.delete(setError);
	if (set.size === 0) _streamErrorByTopic.delete(topic);
}

/**
 * Attach the subscribe-denial listener once. Routes each adapter denial
 * (`{topic, reason, ref}`) to the per-topic error setters registered by
 * stream stores, so apps see a typed `error.code` (the denial reason)
 * instead of the generic `INTERNAL_ERROR` the framework's earlier error
 * mapping produced.
 */
export function ensureDenialsListener() {
	if (denialsListenerAttached) return;
	const denials = _conn().denials;
	denialsListenerAttached = true;
	denials.subscribe((denial) => {
		if (!denial) return;
		const setters = _streamErrorByTopic.get(denial.topic);
		if (!setters || setters.size === 0) return;
		const code = typeof denial.reason === 'string' && denial.reason
			? denial.reason
			: 'FORBIDDEN';
		const message = `Subscribe to topic '${denial.topic}' denied: ${code}`;
		for (const setError of setters) setError(new RpcError(code, message));
	});
}

const _DEFAULT_TIMEOUT = 30000;

/** @returns {number} Configured or default RPC timeout in ms */
export function _getTimeout() {
	return clientState.config.timeout || _DEFAULT_TIMEOUT;
}

const _DEFAULT_RESUME_GRACE_MS = 60000;

/**
 * Stream resume-grace window in ms. When the last subscriber unsubs, the
 * stream releases its WS subscription immediately but keeps the in-memory
 * data model (currentValue, _lastSeq, _lastVersion, _cursor) for this
 * long. A new subscribe() within the window resumes from the retained
 * cursor so the server can fill the gap from its replay buffer instead
 * of cold-rehydrating. Set to 0 to disable the grace window (every
 * cleanup is a full reset).
 *
 * @returns {number}
 */
export function _getResumeGraceMs() {
	const v = clientState.config.resumeGraceMs;
	if (typeof v === 'number' && v >= 0) return v;
	return _DEFAULT_RESUME_GRACE_MS;
}

const _DEFAULT_RESUME_MAX_CURSOR_AGE_MS = 60000;

/**
 * Maximum connection-downtime in ms for which a live stream still trusts its
 * retained replay cursor on reconnect. A socket that bounces briefly resumes
 * from the retained seq/version so the server gap-fills from its replay
 * buffer; but after a long outage (a backgrounded tab, a device sleep, a
 * tunnel drop) the cursor can be stale in a way seq alone does not reveal -
 * the server may have pruned data by TIME while the seq is still within the
 * ring - so a gap-fill would silently miss it. Beyond this bound the stream
 * drops its cursor and takes a full rehydrate instead. Set to 0 to always
 * rehydrate on reconnect; a very large value restores the old trust-the-seq
 * behavior. A subscribe within `resumeGraceMs` drops an older cursor the same
 * way; that option only bounds how long the data model is retained.
 *
 * @returns {number}
 */
export function _getResumeMaxCursorAgeMs() {
	const v = clientState.config.resumeMaxCursorAgeMs;
	if (typeof v === 'number' && v >= 0) return v;
	return _DEFAULT_RESUME_MAX_CURSOR_AGE_MS;
}

/**
 * Attach the __rpc topic listener once.
 * Listens for RPC responses and resolves/rejects the matching pending promise.
 */
export function ensureListener() {
	if (listenerAttached) return;
	const store = _conn().on('__rpc');
	listenerAttached = true;
	store.subscribe((envelope) => {
		if (!envelope) return;
		const { event: correlationId, data } = envelope;
		// The first response on a connection may announce the upload frame cap.
		if (data && typeof data.__cap === 'number' && data.__cap > 0) clientState.uploadCap = data.__cap;
		if (correlationId === '__topic_error' && typeof data?.topic === 'string') {
			const setters = _streamErrorByTopic.get(data.topic);
			if (setters) for (const setError of setters) setError(new RpcError(data.code || 'FORBIDDEN', data.error || 'Stream access changed'));
			return;
		}

		// Batch response
		if (correlationId === '__batch' && data?.ok === false && data.batchRejected === true) {
			// A malformed envelope has no trusted per-call correlation. The
			// server closes this connection after its bounded failure notice.
			for (const [id, entry] of pending) {
				pending.delete(id);
				if (entry.timer) clearTimer(entry.timer);
				entry.reject(new RpcError(data.code || 'INVALID_REQUEST', data.error || 'Batch rejected', data));
			}
			return;
		}
		if (correlationId === '__batch' && data?.batch) {
			for (const result of data.batch) {
				const entry = pending.get(result.id);
				if (!entry) continue;
				pending.delete(result.id);
				if (entry.timer) clearTimer(entry.timer);
				if (result.ok) {
					entry.resolve(entry.stream ? result : result.data);
					_warnDeprecation(result.deprecation);
				} else {
					entry.reject(new RpcError(result.code || 'UNKNOWN', result.error || 'Unknown error', result));
				}
			}
			return;
		}

		// Single response
		const entry = pending.get(correlationId);
		if (!entry) return;
		// Early attach for a stream subscribe: the server names the wire topic
		// once it subscribed the socket and before its loader runs, so the
		// stream can install its listener ahead of every frame the snapshot
		// cannot contain. The subscribe itself is still
		// pending (its response follows, possibly inside a batch), so the entry
		// and its timer stay.
		if (data && data.attach === true) {
			if (entry.stream && typeof entry.attach === 'function') entry.attach(data.topic);
			return;
		}
		pending.delete(correlationId);
		if (entry.timer) clearTimer(entry.timer);

		if (data && data.ok) {
			entry.resolve(entry.stream ? data : data.data);
			_warnDeprecation(data.deprecation);
		} else if (data) {
			entry.reject(new RpcError(data.code || 'UNKNOWN', data.error || 'Unknown error', data));
		}
	});
}

/**
 * Attach the connection status listener once, binding the connection if
 * nothing has yet. It is the first realtime listener on the status store, so
 * it sees 'failed' before the others.
 *
 * - 'disconnected' rejects pending requests with DISCONNECTED, except unsent
 *   RPCs parked in their own pending entries: those keep waiting within their
 *   existing timeout. Uploads are drained. The adapter reconnects unless the
 *   drop used up the last attempt, in which case 'failed' follows at once.
 * - 'failed' means closed for good (an explicit close, a terminal close code,
 *   an auth preflight failure or exhausted retries; the adapter reports
 *   nothing else for that connection afterwards). The client is `terminated`
 *   from then on and settles what it still holds with CONNECTION_CLOSED.
 * - 'connecting' while a socket was up means the adapter replaced it with no
 *   'disconnected' in between. Every sent non-stream request is rejected with
 *   DISCONNECTED; stream subscribes and parked, unsent RPCs keep waiting.
 *
 * RPC frames never enter the adapter's send queue. A non-queuing send that
 * returns false while status still says open drops the frame; its request
 * waits for disconnection or its existing timeout to reject it.
 *
 * `clientState.socketUp` follows whether a socket is up ('open' or
 * 'suspended'); the offline drain starts only while one is.
 *
 * Also detects the Cloudflare-Tunnel "Set-Cookie on 101" symptom: repeated
 * fast open->close cycles with no time spent in the open state.
 */
export function ensureDisconnectListener() {
	if (disconnectListenerAttached) return;
	// Bind the connection. If none exists yet it is created the way the
	// adapter's own stores create one, implicitly, so the adapter still warns
	// when options passed to a later connect() cannot apply; connect() without
	// options then returns it. Marked attached only once bound, so a throw here
	// is retried by the next call.
	let initialStatus;
	_adapterStatus.subscribe(s => { initialStatus = s; })();
	// A first realtime consumer can arrive after the app already closed the
	// adapter. Reading that closed status must not call explicit connect().
	_bound = initialStatus === 'failed' ? {
		status: readable('failed'), failure: _adapterFailure, denials: readable(null), events: readable(null),
		get revoked() { return _adapterRevoked; },
		on: () => readable(null), onRequest: () => () => {},
		send: () => false, sendQueued: () => false
	} : _connect();
	disconnectListenerAttached = true;
	let restartingServer = false;
	_following.failure.subscribe((failure) => {
		if (__devtools) _devtoolsConnectionFailure(failure);
		// Going away and service restart are expected during dev-server reloads.
		// The adapter emits the failure before the corresponding status change.
		restartingServer = failure?.kind === 'ws-close' && (failure.code === 1001 || failure.code === 1012);
	});

	let lastOpenAt = 0;
	let fastCloseCount = 0;
	let cfTunnelWarned = false;

	_applyStatus = (s) => {
		// Only a live module status can authorize looking up a replacement.
		// The bound status also catches close/connect in a queued store update.
		const candidate = s !== 'failed' && _closedForGoodNow() ? _connect() : _bound;
		const replaced = candidate !== _bound;
		if (replaced) {
			if (!clientState.terminated) {
				clientState.closedEpoch++;
				clientState.terminated = true;
				_settleClosedForGood();
			}
			_bound = candidate;
			_cachedSendTarget = null;
			_cachedSendRaw = undefined;
			_cachedSendBound = undefined;
			clientState.terminated = false;
			clientState.socketUp = false;
		}
		notifyStatus?.();
		if (__devtools) _devtoolsConnectionStatus(s);
		if (s === 'failed') {
			// Before anything that can run app code: a call it makes must see it.
			if (!clientState.terminated) clientState.closedEpoch++;
			clientState.terminated = true;
			_settleClosedForGood();
		} else if (s === 'disconnected') {
			clientState.socketUp = false;
			_forgetUploadServer();
			for (const [id, entry] of pending) {
				// Calls made before an open still own their frames and may wait
				// through failed connection attempts, bounded by their timeout.
				if (entry.rpcWaiting) continue;
				pending.delete(id);
				if (entry.timer) clearTimer(entry.timer);
				entry.reject(_connectionLost('DISCONNECTED', 'WebSocket connection lost'));
			}
			_drainPendingUploadsOnDisconnect();
		}
		if (s === 'disconnected' || s === 'failed') {
			// A close the app asked for with simulateOffline() is no symptom.
			if (_offlinePaused) lastOpenAt = 0;
			if (lastOpenAt > 0) {
				const openDuration = now() - lastOpenAt;
				lastOpenAt = 0;
				if (openDuration < 1000 && !restartingServer) {
					fastCloseCount++;
					if (fastCloseCount >= 2 && !cfTunnelWarned && !clientState.config.auth) {
						cfTunnelWarned = true;
						console.warn(
							'[svelte-realtime] WebSocket opened then closed in ' + openDuration + 'ms ' +
							'with no traffic, repeatedly. This is the classic Cloudflare-Tunnel ' +
							'"Set-Cookie on 101" symptom: the proxy silently drops cookies on ' +
							'WebSocket upgrade responses.\n' +
							'  Fix: add `configure({ auth: true })` on the client and an ' +
							'`authenticate` hook in `hooks.ws.js` (svelte-adapter-uws >= 0.4.12).\n' +
							'  See: https://svti.me/cf-cookies'
						);
					}
				} else {
					fastCloseCount = 0;
				}
			}
		}
		if (s === 'open') lastOpenAt = now();
		// A connection that connects or opens is not paused, including a
		// replacement bound after the paused one closed for good.
		if (s === 'open' || s === 'connecting') _offlinePaused = false;
		// A backgrounded tab's socket ('suspended') is still up and carries frames.
		const up = s === 'open' || s === 'suspended';
		if (up && !clientState.socketUp) {
			clientState.socketUp = true;
			// Advertise before waking request-owned frames or any later status
			// subscribers can send application work through strict admission.
			if (clientState.config.protocolVersion !== undefined) {
				try { _bound.send({ type: 'proto', v: clientState.config.protocolVersion }); } catch { /* transport can close during the transition */ }
			}
			// Entries parked while the socket was down (a stream subscribe whose
			// stream moved on, its request possibly still in the adapter's send
			// queue) start waiting for their answer now.
			for (const entry of pending.values()) {
				if (typeof entry.wake === 'function') entry.wake();
			}
		} else if (!up) {
			if (clientState.socketUp && s === 'connecting') {
				// The adapter replaced a socket it was closing, with no
				// 'disconnected' in between. Calls already sent on that socket
				// cannot receive an answer; unsent calls still own their frames.
				for (const [id, entry] of pending) {
					if (entry.stream || entry.rpcWaiting) continue;
					pending.delete(id);
					if (entry.timer) clearTimer(entry.timer);
					entry.reject(_connectionLost('DISCONNECTED', 'WebSocket connection replaced'));
				}
				_forgetUploadServer();
			}
			clientState.socketUp = false;
		}
		if (replaced) {
			const connection = _bound;
			for (const follow of [..._followers]) {
				if (_bound !== connection) break;
				follow(connection);
			}
		}
	};
	_adapterStatus.subscribe(_applyStatus);
}

/**
 * Whether the bound connection has closed for good, reading its status store
 * now. Unlike `clientState.terminated` this already holds while the store is
 * still to deliver 'failed' (a close() made inside another store's update
 * defers that delivery). For cold paths only.
 * @returns {boolean}
 */
export function _closedForGoodNow() {
	if (clientState.terminated) return true;
	if (_bound === null) return false;
	let s;
	_bound.status.subscribe((/** @type {string} */ v) => { s = v; })();
	return s === 'failed';
}

// An explicit close clears the adapter's failure. A terminal socket error
// keeps its cause, so a detached view can still show its last good snapshot.
export function _explicitlyClosed() {
	return _closedForGoodNow() && (!_bound?.failure || _localValue(_bound.failure) === null);
}

/** @returns {RpcError} */
export function _connectionClosedError() {
	return _connectionLost('CONNECTION_CLOSED', 'Connection permanently closed');
}

/**
 * The connection closed for good: settle every request and upload with
 * CONNECTION_CLOSED, and the offline queue as `_closeOfflineQueue` says. A
 * stream subscribe rejected here releases what it held without sending, so
 * nothing is left waiting for an answer that cannot come.
 */
function _settleClosedForGood() {
	for (const [id, entry] of pending) {
		pending.delete(id);
		if (entry.timer) clearTimer(entry.timer);
		entry.reject(_connectionClosedError());
	}
	if (pendingUploads.size > 0) {
		for (const handle of [...pendingUploads.values()]) handle._settle(false, _connectionClosedError());
	}
	if (_OFFLINE_BUILD) _closeOfflineQueue(_connectionClosedError);
}

/**
 * A new socket may reach a different server: relearn its upload frame cap and
 * whether it grants receiver credits.
 */
function _forgetUploadServer() {
	clientState.uploadCap = 0;
	clientState.uploadLegacy = false;
}

/**
 * Drain in-flight uploads on disconnect. Called from `ensureDisconnectListener`.
 */
function _drainPendingUploadsOnDisconnect() {
	if (pendingUploads.size === 0) return;
	const snapshot = [...pendingUploads.values()];
	for (const handle of snapshot) handle._onDisconnect();
}

// RPC-only applications observe socket transitions without reading a store.
// Register the detached-reader notification on the first snapshot so that
// these applications can leave the entire Svelte store bridge out.
/** @type {(() => void) | undefined} */
let notifyStatus;

/**
 * The status store of the bound connection. Subscribing binds first, so the
 * client's own status listener runs before any subscriber made here (a call
 * made on 'failed' already fails fast), and subscribing after a close for good
 * reports 'failed' instead of building a new connection.
 * @type {import('svelte/store').Readable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>}
 */
export const status = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().status.subscribe(fn);
	}
}, () => {
	notifyStatus ??= () => _notifyCurrent(status);
	return _bound === null ? 'disconnected' : _localValue(_bound.status);
});

/**
 * Raw inbound topic-event stream of the bound connection, used by generated
 * smooth views to receive cell-scoped discrete events without adding an adapter
 * import to the smooth rune module.
 * @type {import('svelte/store').Readable<import('svelte-adapter-uws/client').WSEvent | null>}
 * @internal
 */
export const __events = {
	subscribe(fn) {
		return _conn().liveEvents.subscribe(fn);
	}
};

/**
 * Take the bound connection offline as a dropped network would: the socket
 * closes, `status` reads 'disconnected', calls queue (with the offline queue
 * enabled) and streams wait to resubscribe. Nothing reconnects until
 * `resumeOnline()`, and the pause spends none of the reconnect budget.
 * Repeated calls do nothing; after a close for good it does nothing.
 */
export function simulateOffline() {
	_conn();
	const conn = _bound;
	if (typeof conn.simulateOffline !== 'function') return;
	const before = _statusOf(conn);
	const wasPaused = _offlinePaused;
	// Set before the call: the 'disconnected' the pause emits reaches the
	// status listener while it runs.
	_offlinePaused = true;
	conn.simulateOffline();
	// The adapter does nothing on a connection closed for good, already
	// paused, or without a URL during SSR; only a live status it took down
	// marks a pause. A pause of a socket already waiting to reconnect emits
	// nothing and needs no mark.
	if (before === 'disconnected' || before === 'failed' || _statusOf(conn) !== 'disconnected') _offlinePaused = wasPaused;
}

/** @param {{ status: import('svelte/store').Readable<string> }} conn */
function _statusOf(conn) {
	let s;
	conn.status.subscribe((/** @type {string} */ v) => { s = v; })();
	return s;
}

/**
 * Reconnect a connection `simulateOffline()` paused, at once: streams
 * resubscribe and queued calls replay as after any reconnect. Does nothing
 * when the connection is not paused.
 */
export function resumeOnline() {
	_conn();
	_offlinePaused = false;
	_bound.resumeOnline?.();
}

/**
 * The failure store of the bound connection (see `status`).
 * @type {import('svelte/store').Readable<any>}
 */
export const failure = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().failure.subscribe(fn);
	}
}, () => _bound?.failure ? _localValue(_bound.failure) : null);

/**
 * The revocation reported by the bound connection, or null until one arrives.
 * @type {import('svelte/store').Readable<import('svelte-adapter-uws/client').ConnectionRevocation | null>}
 */
export const revoked = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		return _conn().revoked.subscribe(fn);
	}
}, () => _bound?.revoked ? _localValue(_bound.revoked) : null);

/**
 * The adapter's `onDerived`, with its topic stores on the bound connection
 * (see `status`).
 * @template T
 * @param {(value: T) => string} topicFn
 * @param {import('svelte/store').Readable<T>} store
 * @returns {import('svelte/store').Readable<any>}
 */
export function onDerived(topicFn, store) {
	let current = null;
	const out = derived(store, ($value, set) => {
		const publish = value => { current = value; set(value); };
		if ($value == null) {
			publish(null);
			return;
		}
		return _conn().on(topicFn($value)).subscribe(publish);
	}, null);
	return _withCurrent(out, () => current);
}
