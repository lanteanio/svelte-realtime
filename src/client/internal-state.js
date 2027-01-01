// @ts-check
import { RpcError } from './rpc-error.js';
import { randomFloat } from '../client-runtime.js';

/**
 * Cross-module mutable client state. Only genuinely cross-module scalars live on
 * this holder; per-module lets travel with their owning module. The hot scalars
 * (batchCollector / terminated / config / isOffline) are plain properties - a
 * property read costs the same as a local read with no getter/setter call - so
 * the per-RPC and per-send gates keep their cost. Mirrors the server state holder.
 *
 * @type {{
 *   batchCollector: { calls: Array<{ rpc: string, id: string, args: any[] }>, error: RpcError | null, timer: any, remaining: number } | null,
 *   terminated: boolean,
 *   closedEpoch: number,
 *   bindEpoch?: any,
 *   resumed: number,
 *   config: any,
 *   isOffline: boolean,
 *   socketUp: boolean,
 *   uploadCap: number,
 *   uploadLegacy: boolean,
 *   maxOptimisticQueueDepth: number
 * }}
 */
export const clientState = {
	batchCollector: null,
	// The connection reported 'failed': closed for good. Requests fail at once
	// with CONNECTION_CLOSED and one-way sends drop. Kept by connection.js.
	terminated: false,
	closedEpoch: 0,
	// How often the app resumed a page it had paused with simulateOffline().
	resumed: 0,
	config: {},
	isOffline: false,
	// The adapter socket is open (or open behind a hidden tab), as its status
	// store said. Kept by connection.js.
	socketUp: false,
	// Per-socket upload facts, cleared when the socket goes down: the
	// server's announced frame cap (`__cap`, 0 until seen) and whether it
	// lacks receiver credits. Kept by connection.js and upload.js.
	uploadCap: 0,
	uploadLegacy: false,
	maxOptimisticQueueDepth: 1_000
};

const _textEncoder = /* @__PURE__ */ new TextEncoder();

/** Dev-mode flag. Statically folds to `false` under Vite/Rolldown production
 * builds (`import.meta.env.PROD === true`) and evaluates to `false` under
 * Rollup/esbuild `NODE_ENV=production` builds (and statically folds when
 * `import.meta.env.PROD` is also defined), while staying `true` in Vite dev
 * browsers and Vitest (unless a test sets `NODE_ENV=production`). Gates
 * dev-only warnings and instrumentation. */
const _IS_DEV = !(typeof import.meta !== 'undefined' && import.meta.env?.PROD) && (
	typeof process !== 'undefined' && process.env
		? process.env.NODE_ENV !== 'production'
		: (typeof import.meta !== 'undefined' && import.meta.env?.DEV === true)
);

// - Bounded-by-default capacity caps (client side) -------------------------
// Existing caps not re-declared (already enforced at their sites):
//   _historyMax           50    FIFO    per-stream undo/redo
//   _MAX_STREAM_EVENTS    20    FIFO    per-stream devtools event ring
//   _DEVTOOLS_HISTORY_MAX 50    FIFO    devtools call history ring
// See docs/capacity.md for the full taxonomy.

/** Max in-flight optimistic mutations per stream. REJECT on cap: `mutate()` throws synchronously. Bounds the worst-case display-recompute cost during slow-server scenarios. Matches svelte-adapter-uws `MAX_QUEUE_SIZE` (the per-connection client send queue) since both serve as UI-layer in-flight burglar alarms. */
export const MAX_OPTIMISTIC_QUEUE_DEPTH = 1_000;

/**
 * Override capacity caps for testing.
 * @internal
 * @param {{ optimisticQueueDepth?: number }} overrides
 */
export function _setCapsForTest(overrides) {
	if (overrides.optimisticQueueDepth !== undefined) clientState.maxOptimisticQueueDepth = overrides.optimisticQueueDepth;
}

/**
 * Restore capacity caps to defaults.
 * @internal
 */
export function _resetCapsForTest() {
	clientState.maxOptimisticQueueDepth = MAX_OPTIMISTIC_QUEUE_DEPTH;
}

/**
 * RAF-based event batching for high-frequency streams (cursors, presence).
 * In the browser, incoming pub/sub events are queued and flushed once per
 * animation frame, reducing Svelte reactive updates from N-per-event to
 * 1-per-frame. In Node/SSR, events apply synchronously (no DOM to protect).
 */
const _useRAF = typeof window !== 'undefined' && typeof requestAnimationFrame === 'function';

export { RpcError };

/**
 * The errors an RPC from `_sendRpc` is rejected with when its connection
 * goes away under it (a drop, a device sleep, the close for good), as
 * opposed to a server answer that carries the same code. Such a call may
 * never have reached the server, so the offline drain keeps a replay that
 * ends this way queued. Only the drain reads the mark; the client's other
 * paths raise these codes unmarked.
 * @type {WeakSet<object>}
 */
const _connectionLossErrors = /* @__PURE__ */ new WeakSet();

/**
 * @param {string} code
 * @param {string} message
 * @returns {RpcError}
 */
export function _connectionLost(code, message) {
	const err = new RpcError(code, message);
	_connectionLossErrors.add(err);
	return err;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function _isConnectionLoss(err) {
	return typeof err === 'object' && err !== null && _connectionLossErrors.has(err);
}

// Incrementing counter for short correlation IDs, prefixed to avoid cross-tab
// collision. The seeded RNG is the right primitive: this prefix is
// response-routing bookkeeping, not a session token or any value that crosses a
// trust boundary. Not security-relevant; routing it through the runtime RNG also
// lets a seeded harness reproduce request ids exactly.
const _idPrefix = /* @__PURE__ */ (() => randomFloat().toString(36).slice(2, 6))();
let idCounter = 0;

/** Generate a unique correlation ID, wrapping the counter before exceeding safe integer range */
function _nextId() {
	if (idCounter >= 0x1FFFFFFFFFFFFF) idCounter = 0;
	return _idPrefix + (idCounter++).toString(36);
}

/** The calls of this turn: a promise, or for one with a key what `_shareCall` needs. @type {Map<string, any>} */
const _dedupMap = /* @__PURE__ */ new Map();

/**
 * Per-path "have we warned about microtask dedup coalescing this path
 * in this session?" gate. Dev-only, fires once per RPC path on the
 * first coalesce so a developer running `Promise.allSettled([...rpc(),
 * ...rpc()])` and expecting N parallel wire requests gets a one-line
 * pointer to `rpc.fresh(...)`. Silent thereafter so a button-mash
 * double-click on the same path doesn't spam the console. Stripped
 * in production via the `_IS_DEV` gate at the call site.
 *
 * @type {Set<string>}
 */
const _dedupCoalesceWarned = /* @__PURE__ */ new Set();

// - Dev-mode publish-rate hint (client half) -------------------------------
// Mirrors the server-side sampler in `svelte-realtime/server.js`, but the
// signal source differs. The server reads `platform.pressure.topPublishers`
// (rates the adapter already computes); the client has no such snapshot, so
// it measures inbound frame rate directly at the dispatch hook. A per-topic
// fixed window counts frames; when a window closes over threshold, one warn
// fires per topic per session with the SAME wording, threshold (200), and
// `svti.me/highfreq` link as the server. The whole feature is gated by the
// `import.meta.env`-folded `_IS_DEV` const so a production build strips it to
// dead code, leaving zero residue on the inbound dispatch hot path.

/** Inbound events/sec at which a topic is considered high-frequency. Matches the server sampler default. */
const _PUBLISH_RATE_HINT_THRESHOLD = 200;

/** Measurement window for the client frame-rate counter, in ms. Rate = frames-in-window / window-seconds. */
const _PUBLISH_RATE_HINT_WINDOW_MS = 1000;

/** Max distinct topics tracked in the warned dedup set. FIFO-evict on cap: dropping the oldest entry just lets that topic re-warn on its next over-threshold window. Mirrors the server `PUBLISH_RATE_WARN_DEDUP_MAX` eviction shape. */
const _PUBLISH_RATE_HINT_DEDUP_MAX = 1_000_000;

/** @type {Map<string, { start: number, count: number }>} Per-topic fixed-window frame counter. */
const _publishRateWindows = /* @__PURE__ */ new Map();

/** @type {Set<string>} One-shot warned topics. FIFO-evicted at the dedup cap. */
const _publishRateHintWarned = /* @__PURE__ */ new Set();

/**
 * Reset the dedup-coalesce warned set. Tests only.
 * @internal
 */
export function _resetDedupCoalesceWarned() {
	_dedupCoalesceWarned.clear();
}

/**
 * Fixed-shape pending RPC / stream-subscribe record so V8 keeps all entries in
 * `pending` on one monomorphic hidden class without dictionary-mode transitions.
 */
class PendingEntry {
	/**
	 * @param {(v: any) => void} resolve
	 * @param {(e: any) => void} reject
	 * @param {any} timer
	 * @param {boolean} call
	 * @param {boolean} replay
	 * @param {boolean} stream
	 * @param {((topic: string | null | undefined) => void) | null} attach
	 * @param {(() => void) | null} wake
	 */
	constructor(resolve, reject, timer, call, replay, stream, attach, wake) {
		this.resolve = resolve;
		this.reject = reject;
		this.timer = timer;
		this.call = call;
		this.replay = replay;
		this.stream = stream;
		this.attach = attach;
		this.rpcWaiting = false;
		this.wake = wake;
		/** Callers beside the first one that wait with a time limit of their own. */
		this.others = 0;
	}
}

/**
 * Requests awaiting a response, keyed by correlation id. Counts the entries
 * that are calls (`call: true`), as opposed to stream subscribes, so the
 * `rpc.maxPending` cap reads one number however an entry leaves: an answer,
 * a timeout, a disconnect or a send failure.
 * @extends {Map<string, any>}
 */
class PendingRequests extends Map {
	calls = 0;
	/** @param {string} id @param {any} entry */
	set(id, entry) {
		const previous = super.get(id);
		if (previous !== undefined && previous.call === true) this.calls--;
		if (entry.call === true) this.calls++;
		return super.set(id, entry);
	}
	/** @param {string} id */
	delete(id) {
		const previous = super.get(id);
		if (previous !== undefined && previous.call === true) this.calls--;
		return super.delete(id);
	}
	clear() {
		this.calls = 0;
		super.clear();
	}
}

/** @type {PendingRequests} */
const pending = /* @__PURE__ */ new PendingRequests();

/** The default `rpc.maxPending`: calls one connection may have awaiting a response. */
export const DEFAULT_MAX_PENDING_CALLS = 256;

/**
 * The error a call gets when `rpc.maxPending` calls already await a
 * response. It is never sent.
 */
export function _clientOverloaded() {
	const err = new RpcError('OVERLOADED', 'Too many calls awaiting a response');
	/** @type {any} */ (err).reason = 'concurrency_limit';
	/** @type {any} */ (err).scope = 'client';
	return err;
}

/**
 * In-flight uploads keyed by numeric streamId. Cross-module: upload.js owns it
 * (creates/deletes handles); connection.js reads it to drain in-flight uploads
 * when the socket disconnects or terminally closes.
 * @type {Map<number, any>}
 */
export const pendingUploads = /* @__PURE__ */ new Map();

/**
 * Offline send queue. Cross-module: misc.js owns it (configure / _drainOfflineQueue
 * on reconnect); rpc.js enqueues a call when offline; connection.js drains it with
 * errors on terminal close.
 * @type {Array<{ path: string, args: any[], queuedAt: number, resolve: Function, reject: Function, idempotencyKey?: string, timeout?: number }>}
 */
export const _offlineQueue = [];

export { _textEncoder, _IS_DEV, _useRAF, _nextId, _dedupMap, _dedupCoalesceWarned, _PUBLISH_RATE_HINT_THRESHOLD, _PUBLISH_RATE_HINT_WINDOW_MS, _PUBLISH_RATE_HINT_DEDUP_MAX, _publishRateWindows, _publishRateHintWarned, PendingEntry, pending };
