// @ts-check
import { _withCurrent, _peekCurrent, _canPeek, _currentVersion } from './snapshots.js';
import { _sampleCurrent } from './sample.js';
import { connectWith } from './adapter-link.js';
import { _onTopic } from './adapter-topics.js';
import { now, setTimer, clearTimer } from '../client-runtime.js';
import { RETRY_MARK_PATH } from '../shared/retry-mark.js';
import { clientState, RpcError, _offlineQueue, _IS_DEV, _isConnectionLoss } from './internal-state.js';
import { DEFAULT_RETENTION_MS } from './offline-store.js';
import { withRequests } from './requests.js';
import { _sendRpc } from './rpc.js';
import { _startCallerLimits } from './rpc-forms.js';
import { _conn, _closedForGoodNow, _connectionClosedError, _followBinding } from './connection.js';
import { _ensureProtocolNotices } from './protocol-notices.js';
import { _configureOfflinePersistence, _offlineReady, _offlineScope, _startOfflineDrain, _finishOfflineDrain, _ownOfflineReplay, _keepIfStored, _isHeldAfterClose, _settlePersist, _bumpPending, _setUploading, _clearGapIfClean, _trimQueue, _batchState, _beginBatch, _noteBatchFailure, _carryBatch, _endBatch, _queueLimit, _notifyReplayError, _settleDropped, _endReplies, _setRetryAt, _storeAgain, _markSent, _unmarkSent, _dropUnmarkedCopy, _sentBefore, _callOf, _onOfflineReset, _onOfflineRecover, _withOfflineFlushLock, _reconcileOfflineBeforeDrain, _flushOfflineWrites } from './offline.js';

// The plugin inlines this guard before bundling so dependency prebundles
// and production builds agree. Direct imports keep the default queue.
// @ts-ignore defined by the build or absent from an untransformed client
const _OFFLINE_BUILD = typeof __SVELTE_REALTIME_OFFLINE__ === 'undefined' || __SVELTE_REALTIME_OFFLINE__ !== false;

/**
 * @typedef {{ path: string, args: any[], queuedAt: number, resolve: Function, reject: Function, idempotencyKey?: string, timeout?: number, seq?: number, expiresAt?: number, retryAt?: number, persisted?: boolean, sentAt?: number, sentTick?: number, since?: string, keep?: number, sentAs?: string, idempotencyBackoff?: number, idempotencyHeld?: number, idempotencyLastTry?: boolean, refusedOn?: number, restored?: boolean }} OfflineEntry
 */

const _CONFLICT_RESOLUTIONS = new Set(['lww', 'server-win', 'custom']);

// The longest one call may hold the queue with idempotency refusals, in all.
// A refusal that names a longer wait, or one past this total, sets the call
// aside until then, and the calls behind it go ahead.
const _IDEMPOTENCY_REPLAY_HOLD_MS = 30000;
// A refusal that names no wait backs off from one second, doubling up to this.
const _IDEMPOTENCY_BACKOFF_MAX_MS = 300000;
// How long an upload waits for the server's mark before it starts without one.
const _MARK_TIMEOUT_MS = 5000;

// A wait cut short by the retention retries up to this long before it ends
// (half the time left, if that is less), so a timer that fires a few seconds
// late (a background tab) still finds the call in it.
const _LAST_TRY_MARGIN_MS = 5000;

/** Connections so far. A drain that is still running at the next one does not start another. */
let _reconnects = 0;

/**
 * A queued call set aside until its `retryAt`, or, refused for a guest, until
 * the app resumes the page. A reconnect that happens by itself does not count:
 * somebody else can have signed in on the device meanwhile.
 */
const _waiting = (entry, at) => (entry.retryAt !== undefined && entry.retryAt > at) || entry.refusedOn === clientState.resumed;

/**
 * Whether a queued call is past its retention at `at`.
 * @param {OfflineEntry} entry @param {number} at @param {number} maxAge
 */
const _expiredAt = (entry, at, maxAge) => (maxAge > 0 && at - entry.queuedAt > maxAge) || (entry.expiresAt !== undefined && entry.expiresAt <= at);

/**
 * The last moment a queued call is still within its retention.
 * @param {OfflineEntry} entry @param {number} maxAge
 */
const _lastLegalAt = (entry, maxAge) => Math.min(maxAge > 0 ? entry.queuedAt + maxAge : Infinity, entry.expiresAt !== undefined ? entry.expiresAt - 1 : Infinity);

/**
 * When a call that runs out of retention gets its last try, as seen at `at`.
 * @param {OfflineEntry} entry @param {number} maxAge @param {number} at
 */
const _lastTryAt = (entry, maxAge, at) => {
	const last = _lastLegalAt(entry, maxAge);
	return last - Math.min(_LAST_TRY_MARGIN_MS, Math.floor((last - at) / 2));
};

// The longest delay a timer can take; a later drain re-arms for the rest.
const _MAX_TIMER_MS = 2147483647;

/** @type {{ handle: any, at: number, early: boolean } | null} The one pending re-drain of the queue. */
let _redrain = null;

/**
 * No full re-drain of `scope` before `at` (wall ms): the latest backoff or
 * server hint a refusal asked the queue head to wait. Until then a drain
 * replays only set-aside calls that are due, so the head is never retried
 * early, and a wake comes sooner only for a set-aside call that would expire
 * by then.
 * A reconnect cancels the local backoff but keeps the server deadline.
 * @type {{ scope: any, at: number, hint: number }}
 */
let _redrainNotBefore = { scope: null, at: 0, hint: 0 };

/** @param {any} scope */
const _floorOf = (scope) => _redrainNotBefore.scope === scope ? _redrainNotBefore.at : 0;

/**
 * Whether a set-aside call due by `at` would expire before `floorAt`, the end
 * of the latest backoff: it may go up ahead of the held head.
 * @param {OfflineEntry} entry @param {number} at @param {number} floorAt
 * @param {number} maxAge
 */
const _urgent = (entry, at, floorAt, maxAge) => entry.retryAt !== undefined && entry.retryAt <= at && entry.retryAt < floorAt && _expiredAt(entry, floorAt, maxAge);

/**
 * Drain the current queue again after `delay` ms, unless a pending re-drain
 * comes sooner. No sooner than the latest backoff unless `early`. Only while
 * connected: the next open drains anyway.
 * @param {number} delay @param {boolean} [early]
 */
function _scheduleRedrain(delay, early = false) {
	if (clientState.isOffline || clientState.terminated) return;
	const floor = _floorOf(_offlineScope());
	const at = Math.max(now() + delay, early ? 0 : floor);
	delay = at - now();
	if (_redrain !== null) {
		// A wake armed before the latest backoff moves out to its end. A drain
		// before then sends only urgent set-aside calls, which is what keeps
		// the held head back; this saves the drain that would find none.
		if (_redrain.at <= at && (_redrain.early || _redrain.at >= floor)) return;
		clearTimer(_redrain.handle);
	}
	_redrain = { at, early, handle: setTimer(() => {
		_redrain = null;
		if (_redrainNotBefore.at <= now()) _redrainNotBefore = { scope: null, at: 0, hint: 0 };
		void _drainOfflineQueue();
	}, Math.min(_MAX_TIMER_MS, delay)) };
}

function _cancelRedrain(disconnect = false) {
	if (disconnect && _redrainNotBefore.hint > now()) _redrainNotBefore.at = _redrainNotBefore.hint;
	else _redrainNotBefore = { scope: null, at: 0, hint: 0 };
	if (_redrain === null) return;
	clearTimer(_redrain.handle);
	_redrain = null;
}
if (_OFFLINE_BUILD) _onOfflineReset(_cancelRedrain);

/** @type {boolean} */
let _configListenerAttached = false;

/** The active drain belongs to one queue scope. Older in-flight RPCs settle separately. */
let _replayingScope = null;

/**
 * Configure client-side connection hooks, RPC timeout, stream resume
 * grace window, and offline queue.
 *
 * `resumeGraceMs` (default 60000) controls how long a stream retains its
 * data model after the last subscriber unsubs. A new subscribe within the
 * window resumes from the retained seq/version/cursor so the server can
 * gap-fill instead of cold-rehydrating. Set to 0 to disable.
 *
 * `resumeMaxCursorAgeMs` (default 60000) bounds how long a still-subscribed
 * stream trusts its retained replay cursor across a reconnect. A brief socket
 * bounce resumes from the retained seq (the server gap-fills); after an outage
 * longer than this - a backgrounded tab, a device sleep, a tunnel drop - the
 * stream drops the cursor and takes a full rehydrate, since the server may
 * have pruned data by time in a way the seq alone does not reveal. Set to 0 to
 * always rehydrate on reconnect. A subscribe within `resumeGraceMs` is bound by
 * it too: once the cursor is older than this, the retained rows stay visible
 * while a full snapshot loads. Raise both to gap-fill after a longer pause.
 *
 * `volatileBackpressureBytes` (default 4 MB) is the `WS.bufferedAmount`
 * threshold at which `.fireAndForget()` sends are dropped silently and
 * `__devtools.volatileDropped` increments. Sized for 120Hz cursor + drag
 * traffic; raise it if your app legitimately bursts above 4 MB of in-flight
 * volatile traffic, lower it on mobile-constrained targets where the OS
 * send buffer is tighter.
 *
 * `publishRateHint` (default enabled in dev) controls the one-shot console
 * hint logged when an inbound stream's frame rate crosses the high-frequency
 * threshold. Set `false` to silence it. Production builds strip the hint
 * regardless, so this only matters in development.
 *
 * `protocolVersion` is an opt-in integer the app bumps only on a BREAKING
 * wire/contract change, declared identically here and in `realtime({ protocolVersion })`
 * on the server (one shared constant). The client advertises it once on connect; a
 * server running a higher version replies with a one-shot `protocol-stale` notice,
 * which surfaces the `health` store as `'outdated'` and logs a dev console warning so
 * a long-lived client running a stale bundle after a breaking deploy knows to reload.
 * Omit it to leave the signal off.
 *
 * The `offline` object grows the durable-queue options: `persist` (true =
 * IndexedDB in a browser, in-memory elsewhere; or a custom store) makes
 * queued mutations survive a reload, `persistKey` scopes the persisted queue
 * (use an opaque account key so one browser profile never replays user A's mutations
 * as user B), and `conflictResolution` + `onConflict` decide what a REPLAYED
 * mutation does when the server rejects it with `LiveError('CONFLICT')`:
 * `'server-win'` (default) drops it, `'lww'` re-issues it once (the local
 * write wins by being applied last), `'custom'` asks `onConflict(call, error)`
 * - return an args array to re-issue once with merged args, anything else to
 * drop. The `'batch'` replay strategy is an alias of `'concurrent'`.
 *
 * `rpc.maxPending` (default 256) bounds the calls awaiting a response on the
 * connection. A call past it rejects at once with `RpcError('OVERLOADED')`,
 * `reason: 'concurrency_limit'`, `scope: 'client'`. Stream subscribes and
 * the offline queue do not count. Set 0 to disable the cap.
 *
 * @param {{ url?: string, auth?: boolean | string, onConnect?: () => void, onDisconnect?: () => void, timeout?: number, rpc?: { maxPending?: number }, resumeGraceMs?: number, resumeMaxCursorAgeMs?: number, volatileBackpressureBytes?: number, publishRateHint?: boolean, protocolVersion?: number, offline?: { queue?: boolean, maxQueue?: number, maxAge?: number, retentionMs?: number, replay?: 'sequential' | 'concurrent' | 'batch' | ((queue: OfflineEntry[]) => Array<OfflineEntry | null>), beforeReplay?: (call: { path: string, args: any[], queuedAt: number, sentAt?: number }) => boolean, onReplayError?: (call: { path: string, args: any[], queuedAt: number, sentAt?: number }, error: any) => void, persist?: boolean | import('./offline-store.js').OfflineStore, persistKey?: string, conflictResolution?: 'lww' | 'server-win' | 'custom', onConflict?: (call: { path: string, args: any[], queuedAt: number, sentAt?: number }, error: any) => any } }} config
 */
export function configure(config) {
	if (config.rpc !== undefined) {
		if (config.rpc === null || typeof config.rpc !== 'object' || Array.isArray(config.rpc)) {
			throw new Error('[svelte-realtime] configure({ rpc }): must be an object');
		}
		const max = config.rpc.maxPending;
		if (max !== undefined && (!Number.isSafeInteger(max) || max < 0)) {
			throw new Error('[svelte-realtime] configure({ rpc.maxPending }): must be a non-negative integer (0 disables the cap)');
		}
	}
	if (config.offline && !_OFFLINE_BUILD) {
		throw new Error('[svelte-realtime] configure({ offline }): this client was built without the offline queue, because the Vite plugin found no offline configuration in src/ or in a dependency that uses svelte-realtime, or realtime({ offline: false }) is set. Set realtime({ offline: true }) in vite.config to keep it.');
	}
	const previousScope = _OFFLINE_BUILD ? _offlineScope() : null;
	clientState.config = config;

	if (_OFFLINE_BUILD && config.offline) {
		const cr = config.offline.conflictResolution;
		if (cr !== undefined && !_CONFLICT_RESOLUTIONS.has(cr)) {
			throw new Error("[svelte-realtime] configure({ offline.conflictResolution }): must be 'lww', 'server-win', or 'custom'");
		}
		if (config.offline.onConflict !== undefined && typeof config.offline.onConflict !== 'function') {
			throw new Error('[svelte-realtime] configure({ offline.onConflict }): must be a function');
		}
		if (cr === 'custom' && typeof config.offline.onConflict !== 'function') {
			throw new Error("[svelte-realtime] configure({ offline }): conflictResolution 'custom' requires an onConflict hook");
		}
		_onOfflineRecover(() => {
			if (!clientState.isOffline && !clientState.terminated && clientState.socketUp) void _drainOfflineQueue();
		});
		_configureOfflinePersistence(config.offline);
	}

	// Mirror the server's realtime({ protocolVersion }) integer validation so the
	// shared-constant contract is symmetric and a typo (null / float) cannot quietly
	// advertise a bad version that latches the client to a permanent 'outdated'.
	if (config.protocolVersion !== undefined && !Number.isInteger(config.protocolVersion)) {
		throw new Error('[svelte-realtime] configure({ protocolVersion }): must be an integer');
	}

	if (config.url !== undefined || config.auth !== undefined) {
		if (_closedForGoodNow()) {
			// A client whose connection closed for good stays closed; building a
			// connection here would only open a socket nothing listens on.
			if (_IS_DEV) {
				console.warn('[svelte-realtime] configure({ url, auth }) is ignored once the connection has closed for good; call the adapter connect() explicitly to connect again.');
			}
		} else {
			/** @type {{ url?: string, auth?: boolean | string }} */
			const connectArgs = {};
			if (config.url !== undefined) connectArgs.url = config.url;
			if (config.auth !== undefined) connectArgs.auth = config.auth;
			connectWith(connectArgs);
		}
	}

	// Protocol-compat signal opt-in: ensure the __realtime listener is active so a
	// server `protocol-stale` notice is observed (health -> 'outdated' + dev warn)
	// even if the app never reads the `health` store directly. Idempotent. MUST run
	// AFTER the url/auth `_connect(connectArgs)` above: _ensureProtocolNotices
	// binds the connection, creating it if none exists yet, and whichever call
	// creates it fixes the endpoint - so creating the listener's connection before
	// the configured one would pin the default same-origin URL and make the
	// adapter ignore url/auth.
	if (config.protocolVersion !== undefined) _ensureProtocolNotices();

	// A server renders many pages with one client. Each page that configures it
	// opens the connection in the browser, and the adapter learns that here.
	// After a url or auth above this changes nothing: the first report counts.
	if (typeof window === 'undefined') /** @type {any} */ (globalThis)[Symbol.for('svelte-adapter-uws.early')]?.();

	if (!_configListenerAttached) {
		// Binding the connection attaches its own status listener first, so the
		// onDisconnect callback below already sees a close for good as terminated.
		const conn = _conn();
		_configListenerAttached = true;
		let awaitingFirstOpen = true;
		let hasBeenUp = false;
		/** @type {string | null} */
		let prevStatus = null;
		conn.status.subscribe((s) => {
			const prev = prevStatus;
			prevStatus = s;
			if (prev === null) {
				hasBeenUp = s === 'open' || s === 'suspended';
				awaitingFirstOpen = s !== 'open';
				if (s === 'disconnected' || s === 'failed') clientState.isOffline = true;
				return;
			}
			if (s === 'open' || s === 'suspended') {
				// A hidden socket can drain work immediately. Defer the first
				// application callback until visible, but report a reconnect even
				// in the background. A visibility change alone is not a reconnect.
				const recovered = clientState.isOffline || (prev !== 'open' && prev !== 'suspended');
				const notify = s === 'open'
					? awaitingFirstOpen || prev !== 'suspended' || recovered
					: !awaitingFirstOpen && recovered;
				hasBeenUp = true;
				if (s === 'open') awaitingFirstOpen = false;
				clientState.isOffline = false;
				if (notify) _callConnectionHook('onConnect');
				if (_OFFLINE_BUILD && (notify || recovered)) {
					_reconnects++;
					_drainOfflineQueue();
				}
			} else if (s === 'disconnected' || s === 'failed') {
				// A failed attempt before any socket came up still waits for the
				// first visible open.
				if (hasBeenUp) awaitingFirstOpen = false;
				clientState.isOffline = true;
				_cancelRedrain(true);
				_callConnectionHook('onDisconnect');
			}
		});
	}
	if (_OFFLINE_BUILD && previousScope !== _offlineScope() && (_replayingScope || previousScope.configuredStore)) void _drainOfflineQueue();
}

/** Call an app observer without interrupting the connection status store. */
function _callConnectionHook(name) {
	const hook = clientState.config[name];
	if (typeof hook !== 'function') return;
	const report = (err) => {
		if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
		else console.error('[svelte-realtime] ' + name + ' threw:', err);
	};
	try {
		const result = hook.call(clientState.config);
		if (result && typeof result.then === 'function') Promise.resolve(result).catch(report);
	} catch (err) {
		report(err);
	}
}

/**
 * Drain the offline queue on reconnection. Awaits the one-shot persistence
 * rehydrate first (a drain must never race the restore and replay a
 * half-loaded queue), holds the `uploading` backpressure signal while
 * replaying, settles each entry's durability (persisted copy dropped,
 * checkpoint advanced on success), and routes CONFLICT rejections through
 * the configured resolution instead of the plain error path. When the
 * connection goes away during the drain, it stops and puts what it has not
 * settled back in the queue for the next reconnect.
 */
async function _drainOfflineQueue() {
	const closedEpoch = clientState.closedEpoch;
	const closed = () => closedEpoch !== clientState.closedEpoch;
	const scope = _offlineScope();
	if (_replayingScope === scope) return;
	_replayingScope = scope;
	const reconnects = _reconnects;
	_startOfflineDrain(scope);
	let again = false, retryIdempotency = false, reachedQueue = false, contendedRetry = false;
	let verified = true;
	const eligible = entry => (verified || !entry.restored) && !_isHeldAfterClose(entry);
	// Calls an idempotency refusal holds the queue for: when each was refused,
	// when its wait ends, the soonest the server allows it again, and the
	// refusal; and when the last of the waits ends.
	/** @type {Map<OfflineEntry, { refusedAt: number, until: number, notBefore: number, err: any }>} */
	const held = new Map();
	let heldUntil = 0, hint = 0;
	// Whether the drain ran before the latest backoff ended, and the drain's
	// retention.
	let earlyDrain = false;
	let maxAge = 0;
	try {
		await _offlineReady();
		if (scope !== _offlineScope()) return;
		// Gone again while the restore was read, or the socket is being
		// replaced (a replay is sent only on an open socket): the next open
		// drains.
		if (closed() || clientState.isOffline || clientState.terminated || !clientState.socketUp) return;
		const lockOutcome = await _withOfflineFlushLock(scope, async (lock) => {
		if (scope !== _offlineScope()) return;
		if (lock.isReleased() || closed() || clientState.isOffline || clientState.terminated || !clientState.socketUp) return;
		// Before the first send of a call its stored copy gets a mark of the
		// server, and the server judges a repeat by that: the clock of the device
		// can be corrected at any time. A server that does not know the question
		// gives no mark, and then that clock has to do.
		const ask = () => _sendRpc(RETRY_MARK_PATH, [], undefined, _MARK_TIMEOUT_MS, {});
		/** @type {ReturnType<typeof ask> | undefined} */
		let asked;
		if (lock.shared) {
			// The answer comes while the store is read.
			if (_offlineQueue.some(entry => entry.sentAt === undefined && !_waiting(entry, now()))) (asked = ask()).catch(() => {});
			verified = await _reconcileOfflineBeforeDrain(scope);
			if (scope !== _offlineScope() || lock.isReleased() || closed() || clientState.isOffline || clientState.terminated || !clientState.socketUp) return;
			if (scope.rereadIn) {
				contendedRetry = true;
				return;
			}
		}
		const readyAt = now();
		// Before the latest backoff ends only set-aside calls that are due and
		// would expire by then go up: the held head and the rest wait for it.
		const floorAt = _floorOf(scope);
		const early = earlyDrain = readyAt < floorAt;
		maxAge = clientState.config.offline?.maxAge || 0;
		const ready = (/** @type {OfflineEntry} */ entry, /** @type {number} */ at) => eligible(entry) && (early ? _urgent(entry, at, floorAt, maxAge) : !_waiting(entry, at));
		if (!_offlineQueue.some(entry => ready(entry, readyAt))) return;
		_setUploading(true);
		if (scope !== _offlineScope()) return;

		/** @type {string | undefined} */
		let since;
		if (_offlineQueue.some(entry => entry.sentAt === undefined)) {
			try {
				const mark = await (reconnects === _reconnects && asked || ask());
				if (typeof mark === 'string') since = mark;
			} catch (err) {
				// Gone again. After a device sleep nothing else may say so.
				if (_isConnectionLoss(err)) {
					again = !closed() && !clientState.isOffline && !clientState.terminated;
					return;
				}
			}
			if (scope !== _offlineScope() || lock.isReleased() || closed() || clientState.isOffline || clientState.terminated || !clientState.socketUp) return;
		}

		const offlineOpts = clientState.config.offline;
		const beforeReplay = offlineOpts?.beforeReplay;
		const onConflict = offlineOpts?.onConflict;
		const conflictResolution = offlineOpts?.conflictResolution || 'server-win';
		const nowMs = now();
		// Whether a call is past its retention at `at`.
		const expiredAt = (/** @type {OfflineEntry} */ entry, /** @type {number} */ at) => _expiredAt(entry, at, maxAge);

		// Whether the batch went up in order with nothing failing (a clean
		// drain closes the gap), and the lowest seq that failed in it: a
		// success above it leaves a hole in the upload order (gapDetected). A
		// drain that carries on one a lost connection or a closed page cut off
		// starts from where that one stopped.
		const batch = _batchState();
		let clean = batch.clean;
		let lowestFailedSeq = batch.failedSeq;
		// A call that goes up ahead of one still held back leaves a hole too.
		let heldBackSeq = Infinity;
		_beginBatch();
		if (scope !== _offlineScope()) return;
		// The connection went away during the drain: nothing more is sent.
		let cut = false;
		/** @type {Set<OfflineEntry>} */
		const settled = new Set();
		/** @type {Set<OfflineEntry>} Calls set aside until their retryAt; still queued. */
		const deferred = new Set();
		/**
		 * The path and args a replay function gave a call in place of its own.
		 * @type {Map<OfflineEntry, { path: string, args: any[] }>}
		 */
		const overrides = new Map();
		/**
		 * Calls whose stored copy says that they were sent, with the write to wait
		 * for before they are. A call is marked when its turn has come and not
		 * earlier: if the page dies before that, nobody could tell the next one
		 * that it never left, and it would be given up once its key is forgotten.
		 * @type {Map<OfflineEntry, Promise<boolean> | undefined>}
		 */
		const marked = new Map();
		// The store refused a mark in this drain, so it is not asked again.
		let storeFails = false;
		/** @param {OfflineEntry} entry */
		const keepOf = (entry) => entry.keep ?? Math.min(_lastLegalAt(entry, maxAge) - now(), DEFAULT_RETENTION_MS);
		/** @param {OfflineEntry} entry */
		const mark = (entry) => {
			if (!storeFails && !marked.has(entry) && entry.sentAt === undefined) marked.set(entry, _markSent(entry, (overrides.get(entry) ?? entry).path, keepOf(entry), since));
		};
		/** Functions that refused a call again after the app resumed the page. */
		const signedOut = new Set();

		/** @param {OfflineEntry} entry @param {any} result */
		function settleOk(entry, result) {
			if (entry.settled) return;
			settled.add(entry);
			const hole = Math.min(lowestFailedSeq, heldBackSeq) < (entry.seq ?? 0);
			if (hole) clean = false;
			_settlePersist(entry, true, hole, result);
			entry.resolve(result);
		}

		/** @param {OfflineEntry} entry */
		function setAside(entry) {
			deferred.add(entry);
			clean = false;
			lowestFailedSeq = Math.min(lowestFailedSeq, entry.seq ?? 0);
			if (typeof entry.seq === 'number') _noteBatchFailure(entry.seq);
		}

		/**
		 * Set a call aside: reported like a failure and counted as a hole in the
		 * upload order, but kept with its stored copy and pending caller. Without
		 * `retryAt` it waits until the app resumes the page.
		 * @param {OfflineEntry} entry @param {any} err @param {number} [retryAt]
		 */
		function defer(entry, err, retryAt) {
			if (scope !== _offlineScope() || entry.settled) return;
			setAside(entry);
			if (retryAt !== undefined) _setRetryAt(entry, retryAt);
			const over = overrides.get(entry);
			_notifyReplayError(_callOf(entry, over), err);
		}

		/** @param {OfflineEntry} entry @param {any} err */
		function settleFail(entry, err) {
			if (scope !== _offlineScope() || entry.settled) return;
			settled.add(entry);
			clean = false;
			lowestFailedSeq = Math.min(lowestFailedSeq, entry.seq ?? 0);
			if (typeof entry.seq === 'number') _noteBatchFailure(entry.seq);
			_settlePersist(entry, false, false, err);
			if (scope !== _offlineScope()) return;
			const over = overrides.get(entry);
			_notifyReplayError(_callOf(entry, over), err, undefined, entry.restored);
			entry.reject(err);
		}

		/**
		 * Replay one entry, applying the conflict stance: a CONFLICT rejection
		 * (the canonical app-thrown "server state moved under this write" code)
		 * resolves per policy - server-win drops, lww re-issues the same call
		 * once, custom asks onConflict for merged args (array = one re-issue,
		 * anything else = drop). One retry ever; a second CONFLICT drops.
		 * @param {OfflineEntry} entry
		 */
		async function replayOne(entry) {
			const over = overrides.get(entry);
			const path = over ? over.path : entry.path;
			let args = over ? over.args : entry.args;
			let retried = false;
			// Nothing is sent once the drain was cut, nor while the connection
			// is down: `_sendRpc` would queue the call again as a new entry, and
			// this drain would wait on that. Nor while the socket is being
			// replaced (app code run by the last settle can start that): a
			// replay is sent only on an open socket, and on the closing one it
			// would go nowhere and wait for its timeout.
			const gone = () => scope !== _offlineScope() || closed() || lock.isReleased() || cut || clientState.isOffline || clientState.terminated || !clientState.socketUp;
			for (;;) {
				if (entry.settled) return;
				if (gone()) {
					cut = true;
					return;
				}
				const resumed = clientState.resumed;
				if (entry.refusedOn !== undefined && signedOut.has(path)) {
					entry.refusedOn = resumed;
					setAside(entry);
					return;
				}
				mark(entry);
				const first = marked.has(entry) || entry.sentAt === undefined;
				const stored = marked.get(entry);
				// The stored copy must not go on saying that the call was never sent.
				let unstorable = storeFails && first && entry.persisted === true;
				if (!unstorable && stored && !await stored && !await _dropUnmarkedCopy(entry)) unstorable = storeFails = true;
				// Its copy was lost to a store that failed. Maybe it works again.
				if (!first && !entry.persisted) void _storeAgain(entry);
				if (entry.settled) return;
				if (gone()) {
					cut = true;
					// Marked for nothing. Without the lock the stored copy can belong to
					// another tab by now, so it keeps the mark.
					if (marked.delete(entry)) _unmarkSent(entry, scope === _offlineScope() && !lock.isReleased());
					return;
				}
				marked.delete(entry);
				/** @type {(() => void) | undefined} */
				let endLimits;
				try {
					if (unstorable) throw new RpcError('OFFLINE_STORE_FAILED', 'The stored copy of this call could be neither updated nor deleted, so the call was not sent');
					if (stored) scope.storeGivenUp = false;
					const sent = _sendRpc(path, args, entry.idempotencyKey, entry.timeout, { keep: keepOf(entry), ...(first ? null : _sentBefore(entry, path)) });
					endLimits = _startCallerLimits(entry);
					const result = await sent;
					settleOk(entry, result);
					return;
				} catch (err) {
					if (scope !== _offlineScope() || entry.settled) return;
					// The connection went away under the replay (a drop, a device
					// sleep, the close for good) and it may never have reached the
					// server: not a replay failure.
					if (_isConnectionLoss(err)) {
						cut = true;
						return;
					}
					// The session ended while the page was offline, and the server let
					// it in as a guest. That says who is connected and nothing about
					// the edit. Only a key says whose edit it is: without one it could
					// go out as the next user.
					const { code, retryAfter } = err ?? {};
					// The server refused the only send there was, or there was none, so
					// the call did not run. Running out of time is no answer, and neither
					// is that the call still runs.
					const unsent = first && code !== 'TIMEOUT' && code !== 'IDEMPOTENCY_IN_PROGRESS';
					if (unsent) _unmarkSent(entry, false);
					if (code === 'UNAUTHENTICATED' && offlineOpts?.persistKey !== undefined) {
						if (entry.refusedOn !== undefined) signedOut.add(path);
						entry.refusedOn = resumed;
						if (unsent) _unmarkSent(entry, true);
						defer(entry, err);
						return;
					}
					// Admission marks its own refusals with a scope. A rate limit
					// or service outage needs an explicit invitation to retry.
					const hinted = typeof retryAfter === 'number';
					if (unstorable || code === 'IDEMPOTENCY_IN_PROGRESS' || code === 'IDEMPOTENCY_CAPACITY' ||
						(code === 'OVERLOADED' && err.scope) || (hinted && (code === 'RATE_LIMITED' || code === 'UNAVAILABLE'))) {
						// The server's hint says when the call can be admitted; without
						// one the call backs off. Holding the queue longer than the hold
						// in all would stall every call queued behind it.
						let wait;
						if (hinted) wait = Math.max(1000, retryAfter);
						else wait = entry.idempotencyBackoff = entry.idempotencyBackoff ? Math.min(entry.idempotencyBackoff * 2, _IDEMPOTENCY_BACKOFF_MAX_MS) : 1000;
						const refusedAt = now();
						// A server that names a time past the retention can only see
						// the call expire, and so does a refused last try.
						const serverLate = hinted && expiredAt(entry, refusedAt + retryAfter);
						if (serverLate || entry.idempotencyLastTry || expiredAt(entry, refusedAt)) {
							/** @type {any} */
							const stale = new RpcError('STALE', serverLate ? 'Offline mutation expired: the server asked to retry it after its retention ends' : 'Offline mutation expired');
							stale.cause = err;
							settleFail(entry, stale);
							return;
						}
						// The client's own wait (its backoff, or the one-second
						// minimum on a hint) is cut to one last try within it.
						if (expiredAt(entry, refusedAt + wait)) {
							entry.idempotencyLastTry = true;
							// Never before the server's hint, which fits (it is not late).
							wait = Math.max(hinted ? retryAfter : 0, _lastTryAt(entry, maxAge, refusedAt) - refusedAt);
						}
						// A call sent ahead of the held head is set aside again: a
						// hold would keep it until the head's backoff ends.
						if (early || wait > _IDEMPOTENCY_REPLAY_HOLD_MS || (entry.idempotencyHeld || 0) + wait > _IDEMPOTENCY_REPLAY_HOLD_MS || (unstorable && scope.storeGivenUp)) {
							entry.idempotencyHeld = 0;
							// What fails is the store and not this call: no other one holds
							// the queue for it until it works again.
							if (unstorable) scope.storeGivenUp = true;
							defer(entry, err, refusedAt + wait);
							return;
						}
						// The queue waits for the last of the waits of the calls it
						// holds, and for the rest of the drain.
						if (unsent) _unmarkSent(entry, true);
						held.set(entry, { refusedAt, until: refusedAt + wait, notBefore: hinted ? refusedAt + retryAfter : refusedAt, err });
						heldUntil = Math.max(heldUntil, refusedAt + wait);
						cut = true;
						retryIdempotency = true;
						return;
					}
					if (code === 'CONFLICT' && !retried) {
						const call = _callOf(entry, { path, args });
						if (conflictResolution === 'lww') {
							retried = true;
							continue;
						}
						if (conflictResolution === 'custom') {
							let merged;
							// Taken as JSON now: args that cannot be sent drop the call.
							try {
								merged = onConflict ? onConflict(call, err) : undefined;
								if (Array.isArray(merged)) merged = _jsonCopy(merged);
							} catch {
								merged = undefined;
							}
							if (Array.isArray(merged)) {
								retried = true;
								args = merged;
								continue;
							}
							settleFail(entry, err);
							return;
						}
						// server-win: the server state stands; notify and drop.
						if (onConflict) {
							try { onConflict(call, err); } catch { /* observer only */ }
						}
						settleFail(entry, err);
						return;
					}
					settleFail(entry, err);
					return;
				} finally { endLimits?.(); }
			}
		}

		// Filter the queue
		/** @type {OfflineEntry[]} */
		let queue = [];
		let asyncFilterWarned = false;
		let throwingFilterWarned = false;
		const expired = (/** @type {OfflineEntry} */ entry) => expiredAt(entry, nowMs);
		// A call set aside stays queued until it is due, unless it expired.
		reachedQueue = true;
		const captured = new Set(_offlineQueue.filter(entry => ready(entry, nowMs) || (eligible(entry) && expired(entry))));
		if (early || !verified) for (const entry of _offlineQueue) if (!captured.has(entry)) heldBackSeq = Math.min(heldBackSeq, entry.seq ?? 0);
		for (const entry of captured) {
			if (entry.settled) continue;
			if (scope !== _offlineScope()) return;
			if (expired(entry)) {
				settleFail(entry, new RpcError('STALE', 'Offline mutation expired'));
				continue;
			}
			if (beforeReplay) {
				let keep;
				/** @type {any} */
				let refused = null;
				try {
					keep = beforeReplay(_callOf(entry));
					// A promise is truthy, but it is no answer yet.
					if (keep !== null && typeof keep === 'object' && typeof keep.then === 'function') {
						Promise.resolve(keep).catch(() => {});
						refused = new RpcError('STALE', 'Offline mutation dropped: beforeReplay returned a promise');
						if (_IS_DEV && !asyncFilterWarned) {
							asyncFilterWarned = true;
							console.warn('[svelte-realtime] offline.beforeReplay returned a promise; it must answer synchronously, so the call is dropped as STALE.');
						}
					}
				} catch (err) {
					// The filter's own error counts as a refusal: the call is dropped
					// and reported, never sent past a guard that could not decide.
					// Holding it back instead would send it later, after calls
					// queued behind it and calls made since. A restored call has no
					// promise to report it, hence the warning.
					refused = new RpcError('STALE', 'Offline mutation dropped: beforeReplay threw');
					refused.cause = err;
					if (_IS_DEV && !throwingFilterWarned) {
						throwingFilterWarned = true;
						console.warn('[svelte-realtime] offline.beforeReplay threw, so the call is dropped as STALE, with the error as the cause of its rejection.' + _causeOf(err));
					}
				}
				if (refused) {
					settleFail(entry, refused);
					continue;
				}
				if (!keep) {
					settleFail(entry, new RpcError('STALE', 'Offline mutation dropped by beforeReplay filter'));
					continue;
				}
			}
			// Picked up: it is held back no longer, here and in its stored copy.
			if (entry.retryAt !== undefined) _setRetryAt(entry, undefined);
			queue.push(entry);
		}
		if (scope !== _offlineScope()) return;
		// Queued entries already belong to the live array. Track them separately
		// only while a drain takes ownership, avoiding a second enqueue index.
		queue = queue.filter(entry => !entry.settled);
		_ownOfflineReplay(scope, queue);
		let remaining = 0;
		for (const entry of _offlineQueue) if (!captured.has(entry)) _offlineQueue[remaining++] = entry;
		_offlineQueue.length = remaining;
		_bumpPending();
		if (scope !== _offlineScope()) return;

		// A custom replay function picks the calls to replay and their order.
		// It gets copies, so changing one changes no queued call (its seq or
		// idempotency key least of all). One it leaves out is dropped like a
		// beforeReplay drop; an answer that decides nothing (see
		// `_readReplayAnswer`) replays the queue as it is. The queue was emptied
		// above, so nothing here may throw.
		if (typeof offlineOpts?.replay === 'function') {
			/** @type {ReturnType<typeof _readReplayAnswer>} */
			let answer;
			/** @type {OfflineEntry[]} */
			const given = [];
			/** @type {OfflineEntry[]} */
			const sendable = [];
			for (const entry of queue) {
				let args;
				try {
					args = _jsonCopy(entry.args);
				} catch (error) {
					// Stored args that cannot be serialized (a custom store, or a call an
					// earlier version stored with a BigInt or a cycle in it) can never
					// be sent: the call is dropped before the function sees the rest.
					/** @type {any} */
					const stale = new RpcError('STALE', 'Offline mutation dropped: its stored args cannot be sent');
					stale.cause = error;
					settleFail(entry, stale);
					continue;
				}
				sendable.push(entry);
				given.push({ ...entry, args });
			}
			queue = sendable;
			try {
				const picked = offlineOpts.replay(given);
				try {
					answer = _readReplayAnswer(picked, queue);
				} catch {
					answer = 'returned an answer that could not be read';
				}
			} catch (err) {
				answer = 'threw' + _causeOf(err);
			}
			if (typeof answer === 'string') {
				if (_IS_DEV) console.warn('[svelte-realtime] offline.replay ' + answer + ', so the queue replays as it is.');
			} else {
				if (answer.foreign > 0 && _IS_DEV) {
					console.warn('[svelte-realtime] offline.replay returned ' + answer.foreign + ' item(s) that are not queued calls, so they are ignored. Return the entries it was given, or copies of them.');
				}
				for (const [entry, over] of answer.overrides) overrides.set(entry, over);
				const keptSet = new Set(answer.kept);
				for (const entry of queue) {
					if (keptSet.has(entry)) continue;
					const unsendable = answer.unsendable.get(entry);
					if (unsendable === undefined) {
						settleFail(entry, new RpcError('STALE', 'Offline mutation dropped by the replay function'));
					} else {
						/** @type {any} */
						const stale = new RpcError('STALE', 'Offline mutation dropped: the replay function gave it args that cannot be sent');
						stale.cause = unsendable.error;
						settleFail(entry, stale);
					}
				}
				queue = answer.kept;
			}
		}

		// Replay using the configured strategy
		const strategy = offlineOpts?.replay;
		if ((strategy === 'concurrent' || strategy === 'batch') && queue.length > 0) {
			// Concurrent strategy: up to ten calls are under way, so as not to flood
			// the server. They go in fives, which are stored as sent in one write,
			// and while one five waits for that write the other is on its way.
			let at = 0;
			const fives = async () => {
				while (at < queue.length) await Promise.all(queue.slice(at, at += 5).map(replayOne));
			};
			await Promise.all([fives(), fives()]);
		} else {
			// Sequential strategy (default)
			for (const entry of queue) {
				await replayOne(entry);
			}
		}

		// A held call whose retention ends before the queue goes again is set
		// aside instead, so its own wake still gives it its try; one that has
		// expired already is dropped. A connection loss cuts short a local
		// backoff, even while a companion call is still in flight.
		for (const [entry, hold] of held) {
			if (!entry.settled && typeof hold.err.retryAfter === 'number') hint = Math.max(hint, hold.until);
		}
		if (closed() || clientState.isOffline || reconnects !== _reconnects) {
			for (const [entry, hold] of held) {
				if (entry.settled) continue;
				delete entry.idempotencyLastTry;
				// Let a shorter-lived companion go first on the next open.
				// Like the hold itself this deadline belongs to the open page.
				if (expiredAt(entry, hint)) entry.retryAt = typeof hold.err.retryAfter === 'number' ? hold.until : hold.refusedAt;
			}
		} else if (held.size) {
			const redrainAt = Math.max(now(), heldUntil);
			heldUntil = 0;
			for (const [entry, hold] of held) {
				if (entry.settled) { held.delete(entry); continue; }
				if (!expiredAt(entry, redrainAt)) {
					heldUntil = Math.max(heldUntil, hold.until);
					continue;
				}
				held.delete(entry);
				entry.idempotencyHeld = 0;
				if (expiredAt(entry, now())) {
					/** @type {any} */
					const stale = new RpcError('STALE', 'Offline mutation expired');
					stale.cause = hold.err;
					settleFail(entry, stale);
					continue;
				}
				let retryAt = hold.until;
				// Never before the server's hint, which fits (it is not late).
				const lastTry = Math.max(hold.notBefore, _lastTryAt(entry, maxAge, hold.refusedAt));
				if (retryAt > lastTry) {
					entry.idempotencyLastTry = true;
					retryAt = lastTry;
				}
				defer(entry, hold.err, retryAt);
			}
		}
		if (scope !== _offlineScope()) return;
		// A replay that was cut off may have been applied: the drain is not clean.
		if (closed() || lock.isReleased()) cut = true;
		if (cut) clean = false;
		if (cut) {
			// What the drain did not settle goes back to the front of the queue
			// as it was queued (same seq, idempotency key and stored copy, call
			// still pending), in seq order and ahead of anything queued since, so
			// a custom `replay` function sees it as before at the next drain.
			const back = queue.filter((entry) => !settled.has(entry) && !entry.settled).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
			// The next drain carries on this batch: a call queued after one that
			// failed here still leaves a hole when it goes up then.
			if (!scope.peerSettled) _carryBatch(lowestFailedSeq);
			if (scope !== _offlineScope()) return;
			// A copy that the store refused or lost can work now.
			for (const entry of back) if (!entry.persisted) void _storeAgain(entry);
			_offlineQueue.unshift(...back);
			// After the close for good the queue is kept as it is for a later page
			// load: trimming it would delete stored copies the close keeps.
			const dropped = (closed() || clientState.terminated) ? [] : _trimQueue(_queueLimit(offlineOpts));
			if (closed() || clientState.terminated) {
				// Handled as the queue was at the close: kept with a stored copy,
				// rejected without one.
				for (const entry of back) _keepIfStored(entry, _connectionClosedError);
			} else if (!clientState.isOffline && !lock.isReleased()) {
				// Up again already (its reconnect found this drain still running),
				// or the drop was never reported, as after a device sleep.
				again = true;
			}
			_settleDropped(dropped);
		} else {
			// The batch went up in full. A clean one (no failure, no hole,
			// nothing left queued) closes any upload-order hole an EARLIER batch
			// left; one that failed or left a hole keeps the gap visible for the
			// app to act on. The next drain starts a new batch.
			if (!scope.peerSettled && clean && !early) _clearGapIfClean();
			if (scope !== _offlineScope()) return;
			// Calls set aside go back to the front of the queue, in seq order.
			if (deferred.size) _offlineQueue.unshift(...[...deferred].filter(entry => !entry.settled).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)));
			// While any call is set aside the batch carries on: one going up after
			// calls queued behind it is an upload-order hole no drain may close.
			// So does a drain that left the held head waiting.
			if (!scope.peerSettled) {
				if (early || _offlineQueue.some(entry => entry.retryAt !== undefined || entry.refusedOn !== undefined)) _carryBatch(lowestFailedSeq);
				else _endBatch();
			}
		}
		_endReplies(scope);
		if (lock.shared && !lock.isReleased()) await _flushOfflineWrites(scope);
		});
		if (!lockOutcome.acquired && !lockOutcome.released && scope === _offlineScope() && !closed() && !clientState.isOffline && !clientState.terminated && clientState.socketUp && _offlineQueue.length > 0) {
			contendedRetry = true;
		}
	} finally {
		// First, so nothing that runs app code below can leave every later
		// drain a no-op.
		_finishOfflineDrain(scope);
		if (_replayingScope !== scope) return;
		_replayingScope = null;
		_bumpPending();
		// A reconnect found this drain still running, maybe only waiting for its
		// last writes or the lock: what is queued goes up now, not at the next one.
		if (reconnects !== _reconnects && _offlineQueue.length > 0) again = true;
		// Calls set aside: one that came due while this drain ran goes next, a
		// later one when it is due, and before the latest backoff ends only if
		// it would expire by then. A drain that returned before reading the
		// queue leaves due calls to the next open, so this never spins.
		const at = now();
		if (held.size && scope === _offlineScope()) {
			// A reconnect may already have arrived while the other calls settled.
			// Count the time spent waiting even if the socket is still down.
			if (closed() || clientState.isOffline || reconnects !== _reconnects) heldUntil = hint;
			const until = Math.max(at, heldUntil);
			_redrainNotBefore = { scope, at: Math.max(_floorOf(scope), until), hint };
			for (const [entry, hold] of held) entry.idempotencyHeld = (entry.idempotencyHeld || 0) + Math.max(0, Math.min(until, entry.retryAt ?? Infinity) - hold.refusedAt);
		}
		let floorAt = _floorOf(scope);
		let due = false;
		for (const entry of _offlineQueue) {
			if (entry.retryAt === undefined || entry.retryAt > at || !eligible(entry)) continue;
			if (at >= floorAt || _urgent(entry, at, floorAt, maxAge)) due = true;
		}
		// Draining again keeps `uploading` up: what was put back still waits to
		// go out, and that drain clears it when it ends.
		if (!retryIdempotency && (again || (due && reachedQueue && clientState.socketUp))) void _drainOfflineQueue();
		else {
			_setUploading(false);
			if (again && !clientState.isOffline && !clientState.terminated) {
				_scheduleRedrain(Math.max(0, heldUntil - at));
			} else if (contendedRetry && !clientState.isOffline && !clientState.terminated && clientState.socketUp && _offlineQueue.length > 0) {
				_scheduleRedrain(scope.rereadIn || 250);
			}
		}
		// The wakes: the next set-aside call to come due, sooner for one that
		// would expire before the latest backoff ends, and that end itself.
		floorAt = _floorOf(scope);
		let wakeAt = Infinity, urgentAt = Infinity, waitsForFloor = false;
		for (const entry of _offlineQueue) {
			if (!eligible(entry) || entry.refusedOn === clientState.resumed) continue;
			if (entry.retryAt !== undefined && _urgent(entry, entry.retryAt, floorAt, maxAge)) urgentAt = Math.min(urgentAt, entry.retryAt);
			else if (entry.retryAt !== undefined && entry.retryAt > at) wakeAt = Math.min(wakeAt, entry.retryAt);
			else waitsForFloor = true;
		}
		if (urgentAt !== Infinity && (urgentAt > at || reachedQueue)) _scheduleRedrain(Math.max(0, urgentAt - at), true);
		if (wakeAt !== Infinity) _scheduleRedrain(wakeAt - at);
		// A drain before the backoff ended may end after it, with no wake left
		// for the held head.
		if (waitsForFloor && (floorAt > at || earlyDrain)) _scheduleRedrain(Math.max(0, floorAt - at));
	}
}

/**
 * What a custom `replay` function answered, read as untrusted: the queued
 * calls it picked, in its order, and the path and args a copy replays a call
 * with in place of its own (never the call's idempotency key or stored copy).
 * A copy is matched to its call by `resolve`, unique per call; one without a
 * `resolve` function, as a JSON copy is, by its `seq` and `idempotencyKey`.
 * A call returned twice replays once, and a `null` item is a call left out
 * (`undefined` is not: it reads as a forgotten `return`, so it counts as an
 * item that is not a queued call). A copy's args are taken as the JSON the
 * wire would carry, here, so what is sent cannot change or fail to serialize
 * later; a copy whose args cannot be taken that way is in `unsendable`, its
 * call dropped. The answer decides nothing (a reason string is returned)
 * when it is a promise, not an array, or holds items but not a single queued
 * call, which reads as copies that lost what identifies them (or a map
 * callback without `return`), not as a choice to drop every call.
 * @param {any} picked
 * @param {OfflineEntry[]} queue
 * @returns {{ kept: OfflineEntry[], overrides: Map<OfflineEntry, { path: string, args: any[] }>, unsendable: Map<OfflineEntry, { error: unknown }>, foreign: number } | string}
 */
function _readReplayAnswer(picked, queue) {
	if (picked !== null && typeof picked === 'object' && typeof picked.then === 'function') {
		// Its rejection is not the drain's to report.
		Promise.resolve(picked).catch(() => {});
		return 'returned a promise; it must return the calls to replay synchronously';
	}
	if (!Array.isArray(picked)) return 'did not return an array of queued calls';
	const byResolve = new Map(queue.map((entry) => [entry.resolve, entry]));
	/** @type {Map<string, OfflineEntry>} */
	const bySeqAndKey = new Map();
	for (const entry of queue) {
		if (typeof entry.seq === 'number' && entry.seq > 0 && typeof entry.idempotencyKey === 'string') {
			bySeqAndKey.set(entry.seq + '\0' + entry.idempotencyKey, entry);
		}
	}
	/** @type {OfflineEntry[]} */
	const kept = [];
	const keptSet = new Set();
	/** @type {Map<OfflineEntry, { path: string, args: any[] }>} */
	const overrides = new Map();
	/** @type {Map<OfflineEntry, { error: unknown }>} */
	const unsendable = new Map();
	let foreign = 0;
	let items = 0;
	const n = picked.length;
	for (let i = 0; i < n; i++) {
		const item = picked[i];
		if (item === null) continue;
		items++;
		let original;
		if (typeof item === 'object') {
			const resolve = item.resolve;
			if (typeof resolve === 'function') {
				original = byResolve.get(resolve);
			} else if (typeof item.seq === 'number' && typeof item.idempotencyKey === 'string') {
				original = bySeqAndKey.get(item.seq + '\0' + item.idempotencyKey);
			}
		}
		if (!original) {
			foreign++;
			continue;
		}
		// A sendable copy of a call wins over an unsendable one before it.
		if (keptSet.has(original)) continue;
		if (item !== original) {
			const path = item.path;
			const args = item.args;
			if (path !== original.path || args !== original.args) {
				let sendArgs = original.args;
				if (Array.isArray(args)) {
					try {
						sendArgs = _jsonCopy(args);
					} catch (error) {
						unsendable.set(original, { error });
						continue;
					}
				}
				overrides.set(original, { path: typeof path === 'string' ? path : original.path, args: sendArgs });
			}
		}
		keptSet.add(original);
		kept.push(original);
	}
	if (items > 0 && kept.length === 0 && unsendable.size === 0) return 'returned ' + items + ' item(s) and none of them is a queued call';
	return { kept, overrides, unsendable, foreign };
}

/**
 * A copy of call args in the form the wire carries them.
 * @param {any[]} args
 * @returns {any[]}
 */
function _jsonCopy(args) {
	return JSON.parse(JSON.stringify(args));
}

/**
 * The message of a thrown error for a dev warning, read without trusting it.
 * @param {unknown} err
 * @returns {string}
 */
function _causeOf(err) {
	try {
		return err instanceof Error ? ' Cause: ' + err.message : '';
	} catch {
		return '';
	}
}

/**
 * Combine multiple stores into a single derived store.
 * The combining function receives the current value of each source store
 * and returns the combined value. When any source updates, the function re-runs.
 *
 * @param {...any} args - Source stores followed by a combining function as the last argument
 * @returns {import('svelte/store').Readable<any>}
 */
export function combine(...args) {
	const fn = args.pop();
	const sources = args;

	if (typeof fn !== 'function') {
		throw new Error('combine() requires a combining function as the last argument\n  See: https://svti.me/client');
	}
	if (sources.length < 2) {
		throw new Error('combine() requires at least 2 source stores\n  See: https://svti.me/client');
	}

	const values = new Array(sources.length);
	let subCount = 0;
	/** @type {Set<(v: any) => void>} */
	const subscribers = new Set();
	/** @type {Array<() => void>} */
	let sourceUnsubs = [];
	let currentValue;
	let lastEmitted;
	let sourceVersions;
	let currentVersion = 0;
	const cacheable = sources.every(_canPeek);

	function compute(nextValues) {
		const versions = cacheable ? sources.map(_currentVersion) : null;
		if (versions && sourceVersions && versions.every((version, i) => version === sourceVersions[i])) return currentValue;
		const next = fn(...(cacheable ? sources.map(_peekCurrent) : nextValues));
		sourceVersions = versions;
		currentVersion++;
		return next;
	}

	// Reuse a detached snapshot when the first subscription supplies the
	// same inputs, including when the combiner allocates a new object.
	function mixedSnapshot(next) {
		const tokens = next.map((value, i) => _canPeek(sources[i]) ? _currentVersion(sources[i]) : value);
		const unchanged = sourceVersions && tokens.every((token, i) => {
			if (!Object.is(token, sourceVersions[i])) return false;
			// A foreign store can set the same object after mutating it.
			return _canPeek(sources[i]) || token === null || (typeof token !== 'object' && typeof token !== 'function');
		});
		if (!unchanged) {
			currentValue = compute(next);
			sourceVersions = tokens;
		}
		return currentValue;
	}

	function snapshot() {
		if (!cacheable) return subCount > 0 ? currentValue : mixedSnapshot(sources.map(_sampleCurrent));
		currentValue = compute(sources.map(_peekCurrent));
		return currentValue;
	}

	function notify() {
		const next = compute(values);
		if (next === lastEmitted) return;
		currentValue = next;
		lastEmitted = next;
		for (const sub of subscribers) sub(currentValue);
	}

	function startSources() {
		let initializing = true;
		for (let i = 0; i < sources.length; i++) {
			sourceUnsubs[i] = sources[i].subscribe((v) => {
				values[i] = v;
				if (!initializing) {
					notify();
				}
			});
		}
		initializing = false;
		// Compute once after all sources have emitted their initial values
		currentValue = cacheable ? compute(values) : mixedSnapshot(values);
		lastEmitted = currentValue;
	}

	function stopSources() {
		const unsubs = sourceUnsubs;
		sourceUnsubs = [];
		for (const unsub of unsubs) unsub();
	}

	function subscribe(sub) {
		if (subCount++ === 0) {
			try { startSources(); }
			catch (error) {
				subCount--;
				stopSources();
				throw error;
			}
		}
		const size = subscribers.size;
		subscribers.add(sub);
		if (subscribers.size === size) {
			const duplicate = sub;
			sub = value => duplicate(value);
			subscribers.add(sub);
		}
		try { sub(currentValue); }
		catch (error) {
			subscribers.delete(sub);
			if (--subCount === 0) stopSources();
			throw error;
		}
		return () => {
			if (!sub) return;
			subscribers.delete(sub);
			sub = null;
			if (--subCount === 0) stopSources();
		};
	}

	return _withCurrent({ subscribe }, snapshot, (fresh) => { if (!fresh) snapshot(); return currentVersion; });
}

/**
 * Register a handler for point-to-point signals.
 * Signals are sent by `ctx.signal(userId, event, data)` on the server.
 *
 * The userId must match the one used by `enableSignals()` on the server,
 * because the server publishes to `__signal:${userId}`.
 *
 * @param {string} userId - The current user's id (must match server-side enableSignals)
 * @param {(event: string, data: any) => void} callback
 * @returns {() => void} Unsubscribe function
 */
export function onSignal(userId, callback) {
	// Support legacy call signature: onSignal(callback)
	if (typeof userId === 'function' && callback === undefined) {
		callback = /** @type {(event: string, data: any) => void} */ (/** @type {unknown} */ (userId));
		userId = '';
	}
	const topic = userId || /** @type {any} */ (userId) === 0 ? ('__signal:' + userId) : '__signal';
	const store = _onTopic(topic);
	let initial = true;
	const unsub = store.subscribe((envelope) => {
		// The adapter's topic store synchronously emits its last dispatched
		// signal to every new listener; ignore that stale retained frame.
		if (initial || !envelope) return;
		callback(envelope.event, envelope.data);
	});
	initial = false;
	return unsub;
}

// - onPush -------------------------------------------------------------------
//
// Multiplexes server-initiated request frames by event name. The adapter's
// onRequest takes a single (event, data) handler; we keep a Map<event, fn>
// and install one shared dispatcher on first registration so apps register
// multiple events without overwriting each other.

/** @type {Map<string, (data: any) => any | Promise<any>>} */
const _pushHandlers = new Map();
/** @type {(() => void) | null} */
let _pushDispatcherUnsub = null;

function _ensurePushDispatcher() {
	if (_pushDispatcherUnsub) return;
	_conn();
	_pushDispatcherUnsub = _followBinding((connection) => withRequests(connection).onRequest(async (/** @type {string} */ event, /** @type {any} */ data) => {
		const handler = _pushHandlers.get(event);
		if (!handler) {
			throw new Error("[svelte-realtime] no push handler registered for event '" + event + "'");
		}
		return await handler(data);
	}))(() => {});
}

/**
 * Register a handler for a server-initiated push event. The server calls
 * `live.push({ userId }, event, data)` and awaits a reply; this handler
 * receives the data and the value it returns (sync or async) becomes the
 * reply to the server. Throwing rejects the server-side promise.
 *
 * Multiple events register independently. Calling `onPush` again with the
 * same event name replaces the previous handler. The returned function
 * unregisters the handler if it is still the active one.
 *
 * Internally backed by the adapter's `onRequest`; the realtime client
 * multiplexes by event name so apps install one handler per event without
 * overwriting each other.
 *
 * A push to `{ userId }` or `{ sessionId }` goes only to the newest connection,
 * so register the handler where every tab runs it, for example in the root
 * `+layout.svelte`. A newest tab that never called `onPush` drops the request:
 * `live.push` rejects with `TIMEOUT` and `live.notify` is lost.
 *
 * @param {string} event
 * @param {(data: any) => any | Promise<any>} handler
 * @returns {() => void} Unsubscribe function.
 *
 * @example
 * ```js
 * import { onPush } from 'svelte-realtime/client';
 *
 * // In the root +layout.svelte
 * $effect(() => onPush('confirm-delete', ({ itemId }) => {
 *   return { confirmed: confirm('Delete item ' + itemId + '?') };
 * }));
 * ```
 */
export function onPush(event, handler) {
	if (typeof event !== 'string' || event.length === 0) {
		throw new Error('[svelte-realtime] onPush: event must be a non-empty string');
	}
	if (typeof handler !== 'function') {
		throw new Error('[svelte-realtime] onPush: handler must be a function');
	}
	_pushHandlers.set(event, handler);
	_ensurePushDispatcher();
	return () => {
		if (_pushHandlers.get(event) === handler) {
			_pushHandlers.delete(event);
			if (_pushHandlers.size === 0 && _pushDispatcherUnsub) {
				_pushDispatcherUnsub();
				_pushDispatcherUnsub = null;
			}
		}
	};
}

/**
 * Reset the push handler registry. Tests only.
 * @internal
 */
export function _resetPushHandlers() {
	_pushHandlers.clear();
	if (_pushDispatcherUnsub) {
		_pushDispatcherUnsub();
		_pushDispatcherUnsub = null;
	}
}
