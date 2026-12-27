// @ts-check
import { live, getPlatform, publish } from '../server.js';
import { _activateDynamicDerived, _deactivateDynamicDerived, _computeAggregateState, _createAggregateState, _computeWindowState, _rollTumblingWindow } from './reactive.js';
import { wallEpoch } from '../shared/runtime.js';
import { _MAX_TIMER_DELAY_MS } from '../shared/function-timeout.js';
import { _derivedScope, _derivedTopic } from './derived-topic.js';
import { _aggregateByTopic } from './state.js';
import { _normalizeAggregatePrivacy } from './differential-privacy.js';
import { _awaitAggregateGeneration } from './aggregate-generation.js';
import { _setResponseFence } from './response-fence.js';
import { _declareReplayTopic, _noteReplayStream } from './replay-routing.js';
import { UNSEQUENCED } from './publish-helpers.js';
import { _assertMergeStrategy, _assertStreamLoaderTransport, _markLayer } from './stream-declaration.js';
import { _latestFlag, _publishFlag, _refreshFlag } from './flag-value.js';
import { _validateLaneLimit, _validateLaneTimeout, EFFECT_MAX_CONCURRENT, EFFECT_MAX_QUEUED, EFFECT_TIMEOUT_MS } from './work-lane.js';
import { _validateScope, _sharedTopic, _assertLogicalSharedTopic, _SHARED_TOPIC_NS } from './tenant.js';
import { LiveError } from './live-error.js';
import { _assertPlainOption } from './plain-value.js';
import { _checkOptionNames } from './option-names.js';

// Seam: the flag cell/watcher, window-spec validator, and scoped-loader
// helpers stay in server.js (shared with live.stream and live.room); the
// reactive families reach them through this, set at init (mirrors installSmooth).
let _flagCell, _installFlagWatcher, _validateWindowSpec, _publishSharedTopic;
let _leadingScopedLoaderChecks, _scopedStreamFilter, _copyLoaderGate, _handlerExport, _hasNestedStream, _nestedStreamError;
export function installReactiveFamilies(seams) {
	_flagCell = seams.flagCell;
	_installFlagWatcher = seams.installFlagWatcher;
	_validateWindowSpec = seams.validateWindowSpec;
	_publishSharedTopic = seams.publishShared;
	_leadingScopedLoaderChecks = seams.leadingScopedLoaderChecks;
	_scopedStreamFilter = seams.scopedStreamFilter;
	_copyLoaderGate = seams.copyLoaderGate;
	_handlerExport = seams.handlerExport;
	_hasNestedStream = seams.hasNestedStream;
	_nestedStreamError = seams.nestedStreamError;
}

// Derived streams take a stable per-registration id from this counter; its
// sole reader/writer is the derived body, so it travels with the family.
let _derivedIdCounter = 0;

/**
 * Declare a server-side feature flag exposed as a readable stream.
 *
 * A flag is a thin wrapper over `live.stream`: it declares a `merge: 'set'`
 * topic carrying the flag value, and any `.set(value)` pushes the new value
 * to every subscriber. On the client, `$live/<module>` exposes the export as
 * a readable store carrying the current value.
 *
 * Flags are cluster-consistent by default: a single-entry shared replay
 * buffer is enabled, so `.set()` writes the cluster-shared buffer and a
 * subscriber that connects fresh - to any replica, including one that never
 * set the flag locally - is served the cluster-latest value. Already-
 * subscribed clients stay in sync across the cluster as `.set()` relays the
 * update. Pass a custom `replay` object to size the buffer, or
 * `replay: false` to opt out (single-process apps lose nothing, since the
 * locally cached value is authoritative in one process).
 *
 * On every running replica an internal watcher keeps the cached value fresh
 * from boot. The watcher is installed when the registry module loads (the
 * same moment `live.effect` watchers become active), so it does not wait for
 * the flag module's first local import or subscribe: an inbound `set` relayed
 * from any replica updates the cached value within a tick. A `set` that did not
 * arrive, or that is older than this server, is read from the shared buffer in
 * the background, at most every 10 seconds and only while `.get()` is called.
 * The asynchronous `getLatest()` reads the buffer directly.
 *
 * The `.set(value)` method publishes through the framework-owned platform
 * (the same path as the top-level `publish()` helper), so the new value
 * reaches every local subscriber and relays across the cluster when a bus
 * is wired. Call it from any server context after the platform has been
 * captured (RPC handler, cron tick, effect, an admin `+server.js` route).
 *
 * @param {string} topic - Topic carrying the flag value
 * @param {any} [initialValue] - Value served to subscribers before the first `.set`
 * @param {{ replay?: boolean | { size?: number } }} [options]
 * @returns {Function & { set(value: any): any, get(): any, getLatest(): Promise<any> }}
 *
 * @example
 * ```js
 * // src/live/flags.js
 * // realtime-allow-public: every client may read the flag
 * import { live } from 'svelte-realtime/server';
 * export const maintenance = live.flag('flag:maintenance', false);
 *
 * // src/live/admin.js, since a guard in flags.js would also stop clients from reading the flag
 * import { live, guard, LiveError } from 'svelte-realtime/server';
 * import { maintenance } from './flags.js';
 *
 * export const _guard = guard((ctx) => {
 *   if (ctx.user?.role !== 'admin') throw new LiveError('FORBIDDEN');
 * });
 *
 * export const setMaintenance = live(async (ctx, on) => {
 *   maintenance.set(on);
 * });
 * ```
 *
 * ```svelte
 * <script>
 *   import { maintenance } from '$live/flags';
 * </script>
 * {#if maintenance.current}<Banner />{/if}
 * ```
 */
export const _flagRegister = function flag(topic, initialValue, options) {
	_checkOptionNames('live.flag', options);
	const scope = _validateScope(options?.scope);
	const isShared = scope === 'shared';
	if (typeof topic !== 'string' || topic.length === 0) {
		throw new Error('[svelte-realtime] live.flag topic must be a non-empty string');
	}
	if (topic.startsWith('__')) {
		throw new Error(`[svelte-realtime] live.flag topic '${topic}' uses reserved prefix '__'\n  See: https://svti.me/streams`);
	}
	if (topic.startsWith('@t/')) {
		throw new Error(`[svelte-realtime] live.flag topic '${topic}' uses reserved tenant prefix '@t/'\n  See: https://svti.me/streams`);
	}
	if (topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new Error(`[svelte-realtime] live.flag topic '${topic}' uses reserved shared prefix '@s/' - pass the logical topic with { scope: 'shared' }\n  See: https://svti.me/streams`);
	}
	const wireTopic = isShared ? _sharedTopic(topic) : topic;
	// The flag's value lives in a per-topic cell shared with the eager
	// registry-load watcher (installed by `__registerFlag`). Binding to the
	// cell instead of a private closure variable decouples the value from this
	// module's import: a `set` that arrives before the module is first imported
	// is captured into the cell by the eager watcher, so the first `.get()`
	// after import reads the cluster-latest value rather than a stale init.
	const cell = _flagCell(wireTopic, initialValue);
	const initFn = async function flagInit() { return cell.value; };
	// Replay is ON by default with a single-entry buffer so the flag's
	// topic is replay-eligible at declaration: `.set() -> publish() ->
	// _maybeReplayPublish` writes the cluster-shared buffer, and a fresh
	// subscriber (or a just-booted replica) is served the cluster-latest
	// value through the seeding branch in `_executeStreamRpc`. Pass a
	// custom `replay` object to override the buffer size, or `replay: false`
	// to opt out (single-process apps lose nothing - the cached value is
	// authoritative in one process).
	/** @type {any} */
	const streamOpts = isShared ? { merge: 'set', scope: 'shared' } : { merge: 'set' };
	let implicitReplay = false;
	if (options && options.replay === false) {
		// opt out: leave replay unset
	} else if (options && options.replay) {
		streamOpts.replay = options.replay;
	} else {
		streamOpts.replay = { size: 1 };
		implicitReplay = true;
	}
	const stream = live.stream(topic, initFn, streamOpts);
	/** @type {any} */ (stream).__isFlag = true;
	// The default single-entry buffer is a framework default the user never
	// opted into, so mark the topic implicit: a single-process app (no
	// `platform.replay`) must not get the "install the replay extension" warn -
	// live.flag's contract is that single-process apps lose nothing. The topic
	// is already replay-eligible (registered inside live.stream); this
	// re-registration only adds the implicit marker. A flag with an EXPLICIT
	// `replay` is a real opt-in and stays un-marked, so it still warns.
	if (implicitReplay) {
		_declareReplayTopic(wireTopic, true);
		/** @type {any} */ (stream).__implicitReplay = true;
	}
	cell.follows = cell.due = Boolean(streamOpts.replay);
	/**
	 * Read the flag's current value on the server (synchronous). The watcher
	 * brings every `set` that reaches this server. A call at least 10 seconds
	 * after the last read of the shared buffer also starts one in the
	 * background, so a missed `set` shows in a later call.
	 */
	/** @type {any} */ (stream).get = function get() {
		if (cell.due) _refreshFlag(cell, wireTopic, getPlatform());
		return cell.value;
	};
	/**
	 * Read the cluster-latest flag value (asynchronous). Reads the shared
	 * replay buffer when one is wired and non-empty; otherwise falls back to
	 * the locally cached value. Serves the strict read-after-cold-boot
	 * case where a replica may not yet have observed the cluster-latest set.
	 */
	/** @type {any} */ (stream).getLatest = async function getLatest() {
		// Resolve the captured platform the same way `.set()` does (via the
		// top-level `publish()` helper), so `getLatest()` reads the shared
		// buffer whether the platform was captured by `_activateDerived` or
		// `setCronPlatform`.
		const platform = getPlatform();
		const replay = platform && /** @type {any} */ (platform).replay;
		if (replay && typeof replay.since === 'function') {
			try {
				const last = await _latestFlag(replay, wireTopic);
				if (last) return last.data;
			} catch {}
		}
		return cell.value;
	};
	/** Publish a new flag value to every subscriber. */
	/** @type {any} */ (stream).set = function set(value) {
		return _publishFlag(cell, wireTopic, value, () => isShared
			? _publishSharedTopic(topic, 'set', value, UNSEQUENCED)
			: publish(topic, 'set', value, UNSEQUENCED));
	};
	// Ensure the per-topic refresh watcher is installed. This is idempotent
	// with the eager `__registerFlag` install the registry module emits, and
	// covers the cases where a flag module is imported without a generated
	// registry (the dev-mode direct-load fallback, or a flag declared inline
	// in tests).
	_installFlagWatcher(wireTopic);
	return /** @type {any} */ (stream);
};

/**
 * Validate an optional debounce delay against the 32-bit timer cap.
 * @param {string} label
 * @param {unknown} debounce
 * @returns {number}
 */
function _validateDebounce(label, debounce) {
	if (debounce === undefined) return 0;
	if (typeof debounce !== 'number' || !Number.isFinite(debounce) || debounce < 0 || debounce > _MAX_TIMER_DELAY_MS) {
		throw new Error(`[svelte-realtime] ${label}: debounce must be a non-negative finite number <= ${_MAX_TIMER_DELAY_MS}`);
	}
	return debounce;
}

/**
 * Create a server-side computed stream that recomputes when any source topic publishes.
 *
 * Static form: sources is a string[] of topic names.
 * Dynamic form: sources is a synchronous function (...args) => string[] that resolves topics at subscribe time.
 *
 * With `leaderOnly` (static form only) the worker elected by
 * `realtime({ bus, leader })` recomputes and publishes for all of them.
 *
 * @param {string[] | Function} sources - Topic names to watch, or a factory that receives runtime args
 * @param {Function} fn - Async function that computes the derived value
 * @param {{ merge?: string, debounce?: number, scopeKey?: Function, leaderOnly?: boolean }} [options]
 * @returns {Function}
 */
export const _derivedRegister = function derived(sources, fn, options) {
	_checkOptionNames('live.derived', options);
	const scope = _validateScope(options?.scope);
	const isShared = scope === 'shared';
	if (_hasNestedStream(fn)) throw _nestedStreamError('live.derived()');
	_assertStreamLoaderTransport('live.derived() loader', fn);
	const scopedChecks = typeof fn === 'function' ? _leadingScopedLoaderChecks(fn, 'live.derived()') : [];
	const { merge = 'set' } = options || {};
	_assertMergeStrategy(merge, 'live.derived');
	const baseTopic = /** @type {any} */ (fn).__derivedTopic || ('__derived:' + (_derivedIdCounter++));
	const debounce = _validateDebounce('live.derived()', options?.debounce);
	const dynamic = typeof sources === 'function';
	if (dynamic) _assertPlainOption(sources, 'live.derived: sources', 'Return source topics directly; keep asynchronous work in the compute function.');
	if (options?.scopeKey !== undefined && typeof options.scopeKey !== 'function') {
		throw new Error('[svelte-realtime] live.derived() scopeKey must be a function');
	}
	if (!dynamic && options?.scopeKey) throw new Error('[svelte-realtime] live.derived() scopeKey requires dynamic sources');
	let normalizedSources = sources;
	if (!dynamic && Array.isArray(sources)) {
		if (isShared) {
			normalizedSources = sources.map((s) => {
				_assertLogicalSharedTopic(s);
				return _sharedTopic(s);
			});
		} else {
			for (const s of sources) {
				if (typeof s === 'string' && s.startsWith(_SHARED_TOPIC_NS)) {
					throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
				}
			}
		}
	}

	// Wrap a fresh function so tagging stream metadata never leaks back onto
	// a shared compute function or scoped wrapper passed in by the caller.
	const inner = fn;
	const derivedFn = typeof inner === 'function'
		? Object.assign(function derivedLoader(/** @type {any[]} */ ...args) {
			return inner(...args);
		}, inner)
		: fn;
	if (typeof inner === 'function') {
		const w = /** @type {any} */ (derivedFn);
		_copyLoaderGate(w, inner, 'live.derived()');
		delete w.__isRateLimited;
		delete w.__rateLimitPath;
		delete w.__isIdempotent;
		delete w.__idempotencyPath;
		delete w.__isScoped;
		delete w.__scopedPredicate;
		w.__isDerivedWrapper = true;
		_markLayer(w);
		w.__wrappedFn = inner;
	}

	if (options?.leaderOnly !== undefined && typeof options.leaderOnly !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.derived(): leaderOnly must be a boolean');
	}
	if (dynamic && options?.leaderOnly) {
		throw new LiveError(
			'VALIDATION',
			'[svelte-realtime] live.derived() cannot combine leaderOnly with a source function - such a stream runs only on the workers with its subscribers, so the leader cannot update it for them. Use a fixed source list or drop leaderOnly.'
		);
	}
	/** @type {any} */ (derivedFn).__derivedScopeKey = options?.scopeKey;
	/** @type {any} */ (derivedFn).__derivedLeaderOnly = options?.leaderOnly === true;

	/** @type {any} */ (derivedFn).__isDerived = true;
	/** @type {any} */ (derivedFn).__isStream = true;
	/** @type {any} */ (derivedFn).__isLive = true;
	/** @type {any} */ (derivedFn).__streamScope = scope;
	/** @type {any} */ (derivedFn).__streamOptions = merge === 'crud' ? { merge, key: 'id' } : { merge };
	/** @type {any} */ (derivedFn).__derivedDebounce = debounce;
	if (options?.replay) {
		/** @type {any} */ (derivedFn).__replay = typeof options.replay === 'object' ? options.replay : {};
		_noteReplayStream(derivedFn);
	}
	if (scopedChecks.length > 0) {
		/** @type {any} */ (derivedFn).__streamFilter = _scopedStreamFilter(null, scopedChecks);
	}

	if (dynamic) {
		/** @type {any} */ (derivedFn).__derivedDynamic = true;
		/** @type {any} */ (derivedFn).__derivedSourceFactory = sources;
		_configureDynamicDerived(derivedFn, baseTopic);
	} else {
		/** @type {any} */ (derivedFn).__streamTopic = baseTopic;
		/** @type {any} */ (derivedFn).__derivedSources = normalizedSources;
	}
	/** @type {any} */ (derivedFn).__onSubscribeSuccess = options?.onSubscribe;
	/** @type {any} */ (derivedFn).__onUnsubscribePublic = options?.onUnsubscribe;

	return derivedFn;
};

/** @param {any} fn @param {string} baseTopic */
export function _configureDynamicDerived(fn, baseTopic) {
	const isShared = fn.__streamScope === 'shared';
	fn.__streamTopic = (ctx, ...args) => _derivedTopic(baseTopic, _derivedScope(ctx, args, fn.__derivedScopeKey, isShared), args);
	fn.__onSubscribe = (ctx, topic, args, resolvedSources) => _activateDynamicDerived(fn, topic, ctx, args, resolvedSources);
	fn.__onUnsubscribe = (ctx, topic) => {
		// A revoked scope already drained this lifetime synchronously.
		if (ctx?._releasedDerived !== fn) _deactivateDynamicDerived(fn, topic, ctx);
	};
}

/**
 * Create a server-side reactive side effect.
 * Effects fire when source topics publish. They are fire-and-forget - no data, no topic.
 *
 * Each effect runs at most `maxConcurrent` handler calls at once (default 32)
 * and queues at most `maxQueued` more (default 10000) in publish order. A
 * publish past both limits is the effect's overflow: `'reject'` (default)
 * skips that call, reports an `OVERLOADED` LiveError to `onError` once per
 * overflow episode and counts it; `'coalesce'` replaces the newest waiting
 * call with the new one, so the effect still sees the latest event. A call
 * still pending `timeoutMs` after it started (default 30000) gives its slot
 * back and is reported as `TIMEOUT`; the handler itself is not stopped.
 *
 * Every worker that receives an event runs the effect. With `leaderOnly` only
 * the worker elected by `realtime({ bus, leader })` does.
 *
 * @param {string[]} sources - Topic names to watch
 * @param {Function} fn - Async function (event, data, platform) called on each matching publish
 * @param {{ debounce?: number, leaderOnly?: boolean, maxConcurrent?: number, maxQueued?: number, overflow?: 'reject' | 'coalesce', timeoutMs?: number }} [options]
 * @returns {Function}
 */
export const _effectRegister = function effect(sources, fn, options) {
	_checkOptionNames('live.effect', options);
	const scope = _validateScope(options?.scope);
	const debounce = _validateDebounce('live.effect()', options?.debounce);
	_validateLaneLimit('live.effect()', 'maxConcurrent', options?.maxConcurrent, 1);
	_validateLaneLimit('live.effect()', 'maxQueued', options?.maxQueued, 0);
	_validateLaneTimeout('live.effect()', options?.timeoutMs);
	if (options?.leaderOnly !== undefined && typeof options.leaderOnly !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.effect(): leaderOnly must be a boolean');
	}
	const overflow = options?.overflow ?? 'reject';
	if (overflow !== 'reject' && overflow !== 'coalesce') {
		throw new Error("[svelte-realtime] live.effect(): overflow must be 'reject' or 'coalesce'");
	}
	if (overflow === 'coalesce' && options?.maxQueued === 0) {
		throw new Error("[svelte-realtime] live.effect(): overflow 'coalesce' needs a queue to coalesce into; use maxQueued >= 1");
	}
	let watchedSources = sources;
	if (Array.isArray(sources)) {
		if (scope === 'shared') {
			watchedSources = sources.map((s) => {
				_assertLogicalSharedTopic(s);
				return _sharedTopic(s);
			});
		} else {
			for (const s of sources) {
				if (typeof s === 'string' && s.startsWith(_SHARED_TOPIC_NS)) {
					throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
				}
			}
		}
	}
	fn = _handlerExport(fn);
	delete /** @type {any} */ (fn).__isLive;
	delete /** @type {any} */ (fn).__isBinary;
	delete /** @type {any} */ (fn).__isUpload;
	/** @type {any} */ (fn).__isEffect = true;
	/** @type {any} */ (fn).__effectScope = scope;
	/** @type {any} */ (fn).__effectSources = watchedSources;
	/** @type {any} */ (fn).__effectDebounce = debounce;
	/** @type {any} */ (fn).__effectLeaderOnly = options?.leaderOnly === true;
	/** @type {any} */ (fn).__effectLimits = {
		maxConcurrent: options?.maxConcurrent ?? EFFECT_MAX_CONCURRENT,
		maxQueued: options?.maxQueued ?? EFFECT_MAX_QUEUED,
		overflow,
		timeoutMs: options?.timeoutMs ?? EFFECT_TIMEOUT_MS
	};
	return fn;
};

/**
 * Create a real-time incremental aggregation over a source topic.
 * Each event runs O(1) reducers instead of requerying the database.
 *
 * **Single-state form** (no `windows`): the original behavior. One
 * state slice per reducer field, one output topic, one snapshot.
 *
 * **Windowed form** (`windows: { ... }`): declarative time-windowed
 * aggregation. One state slice per (reducer field x window), per-window
 * output topic at `${topic}:${windowName}`, per-window debounce + snapshot.
 * Supports three window types:
 *
 * - `lifetime` - never resets; equivalent to a single-state aggregate
 *   exposed as a named output for symmetry.
 * - `tumbling` - boundary-anchored. `period: 'minute' | 'hour' | 'daily'
 *   | 'monthly'` resets at the configured tz's natural boundary;
 *   `durationMs + anchor` resets at fixed intervals from a custom epoch.
 *   On boundary cross, the closing window publishes one final pre-reset
 *   state, then state is `init()`-cleared for the new window.
 * - `sliding` - hop-window with `durationMs / slideMs` buckets. Each
 *   event reduces into the current hop; on each slide, drop the oldest
 *   bucket and start a new current bucket. Reducers MUST provide a
 *   `combine(...buckets)` field so cross-bucket state can be recomputed
 *   on each publish; built-in helpers `combineSum`, `combineCounts`,
 *   `combineMax`, `combineMin`, `combineMerge` cover the common shapes.
 *
 * Output relays by default so workers that do not fold the source can deliver
 * it. Set `relayOutput: false` only when every serving worker folds the same
 * source history and can deliver its own aggregate output. With `leaderOnly`
 * every worker counts and only the worker elected by `realtime({ bus, leader })`
 * publishes.
 *
 * @param {string} source - Topic to watch for events
 * @param {Record<string, { init?: () => any, reduce?: (acc: any, event: string, data: any) => any, compute?: (state: any) => any, combine?: (...buckets: any[]) => any }>} reducers
 * @param {{ topic: string, snapshot?: () => Promise<any>, snapshots?: Record<string, () => Promise<any>>, debounce?: number, relayOutput?: boolean, leaderOnly?: boolean, windows?: Record<string, any>, forget?: 'reset' | 'retain' }} options
 * @returns {Function}
 */
export const _aggregateRegister = function aggregate(source, reducers, options) {
	_checkOptionNames('live.aggregate', options);
	const scope = _validateScope(options?.scope);
	const isShared = scope === 'shared';
	const topic = options.topic;
	if (isShared) {
		_assertLogicalSharedTopic(source);
		_assertLogicalSharedTopic(topic);
	} else {
		if ((typeof source === 'string' && source.startsWith(_SHARED_TOPIC_NS))
			|| (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS))) {
			throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
		}
	}
	const wireSource = isShared ? _sharedTopic(source) : source;
	const wireBaseTopic = isShared ? _sharedTopic(topic) : topic;
	for (const [field, reducer] of Object.entries(reducers || {})) for (const part of ['init', 'reduce', 'combine', 'compute']) {
		_assertPlainOption(reducer?.[part], `live.aggregate: ${part} of '${field}'`, 'Look values up before you publish the event.');
	}
	const debounce = _validateDebounce('live.aggregate()', options?.debounce);
	const windowsSpec = options?.windows || null;
	if (options.relayOutput !== undefined && typeof options.relayOutput !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.aggregate: relayOutput must be a boolean');
	}
	if (options.leaderOnly !== undefined && typeof options.leaderOnly !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.aggregate: leaderOnly must be a boolean');
	}
	const relayOutput = options.relayOutput !== false;
	const leaderOnly = options.leaderOnly === true;
	// k-anonymity + aggregate-noise config; validated + normalized here so a
	// bad shape throws at declaration, not on the first publish. null when absent.
	const privacy = _normalizeAggregatePrivacy(options?.privacy, wireBaseTopic);

	const forget = options?.forget;
	if (forget !== undefined && forget !== 'reset' && forget !== 'retain') throw new Error("[svelte-realtime] live.aggregate: forget must be 'reset' or 'retain'");
	const replayOpt = options?.replay;
	if (replayOpt && !relayOutput) {
		throw new LiveError(
			'VALIDATION',
			'[svelte-realtime] live.aggregate cannot combine relayOutput: false with replay - local-only aggregate outputs bypass replay buffering. Drop replay or enable relayOutput.'
		);
	}
	if (leaderOnly && !relayOutput) {
		throw new LiveError(
			'VALIDATION',
			'[svelte-realtime] live.aggregate cannot combine leaderOnly with relayOutput: false - only the leader publishes, and a local-only output never reaches the subscribers of other workers. Drop one of them.'
		);
	}
	if (replayOpt && forget === 'reset') {
		throw new LiveError(
			'VALIDATION',
			"[svelte-realtime] live.aggregate cannot combine forget: 'reset' with replay - replay buffers retain pre-erasure aggregate values across resets. Drop replay or use forget: 'retain' for non-personal aggregates."
		);
	}

	// ---- Windowed form ----
	if (windowsSpec) {
		const windowKeys = Object.keys(windowsSpec);
		if (windowKeys.length === 0) {
			throw new Error('[svelte-realtime] live.aggregate: windows must declare at least one window');
		}
		for (const [name, spec] of Object.entries(windowsSpec)) {
			_validateWindowSpec(name, spec, reducers);
		}

		// The "root" function. It is NOT a stream itself; the per-window
		// streams attached as `__windowStreams` are what the Vite plugin
		// generates client stubs for. Calling the root directly throws --
		// the user's per-window subscribe path is the intended entry.
		const root = function aggregateRoot() {
			throw new Error('[svelte-realtime] Windowed aggregate is not a single stream; subscribe via its per-window children (e.g. `myAggregate.last10min`).');
		};

		/** @type {any} */ (root).__isAggregate = true;
		/** @type {any} */ (root).__isLive = true;
		/** @type {any} */ (root).__streamScope = scope;
		/** @type {any} */ (root).__aggregateSource = wireSource;
		/** @type {any} */ (root).__aggregateReducers = reducers;
		/** @type {any} */ (root).__aggregateForget = forget;
		/** @type {any} */ (root).__aggregateBaseTopic = wireBaseTopic;
		/** @type {any} */ (root).__aggregateSnapshot = options?.snapshot || null;
		/** @type {any} */ (root).__aggregateSnapshots = options?.snapshots || null;
		/** @type {any} */ (root).__aggregateDebounce = debounce;
		/** @type {any} */ (root).__aggregateWindows = windowsSpec;
		/** @type {any} */ (root).__aggregateWindowKeys = windowKeys;
		/** @type {any} */ (root).__aggregatePrivacy = privacy;
		/** @type {any} */ (root).__aggregateRelayOutput = relayOutput;
		/** @type {any} */ (root).__aggregateLeaderOnly = leaderOnly;
		if (replayOpt) /** @type {any} */ (root).__replay = typeof replayOpt === 'object' ? replayOpt : {};

		// Build per-window stream functions. Each is registered separately
		// via the Vite plugin's per-window registry lines and exposed on
		// the client as `myAggregate.windowName`.
		const windowStreams = {};
		for (const wn of windowKeys) {
			const outputTopic = `${topic}:${wn}`;
			const wireOutputTopic = isShared ? _sharedTopic(outputTopic) : outputTopic;
			const perWindowInit = async function aggregatePerWindowInit(ctx) {
				const entry = _aggregateByTopic.get(wireBaseTopic);
				if (!entry || !entry.windowStates) {
					return _computeAggregateState(_createAggregateState(reducers, forget), reducers);
				}
				for (;;) {
					await _awaitAggregateGeneration(entry, entry.windowStates.get(wn));
					const generation = entry._generation;
					const winState = entry.windowStates.get(wn);
					if (!winState) return _computeAggregateState(_createAggregateState(reducers, forget), reducers);
					// A load after the boundary, before the boundary timer has run,
					// closes the ended window first, as the timer would have.
					if (winState.type === 'tumbling') _rollTumblingWindow(entry, winState, wallEpoch());
					if (generation !== entry._generation) continue;
					// With privacy, serve the last gated window value (see aggregateInit).
					const value = winState.privacy ? winState._lastWire : _computeWindowState(winState, reducers, entry._reducerEntries);
					if (generation === entry._generation && !entry._aggregateBlocked && !entry._requiresGenerationStore) {
						_fenceAggregateLoad(ctx, entry, wireBaseTopic, generation);
						return value;
					}
				}
			};
			/** @type {any} */ (perWindowInit).__isStream = true;
			/** @type {any} */ (perWindowInit).__isLive = true;
			/** @type {any} */ (perWindowInit).__isAggregateWindow = true;
			/** @type {any} */ (perWindowInit).__streamScope = scope;
			/** @type {any} */ (perWindowInit).__streamTopic = outputTopic;
			/** @type {any} */ (perWindowInit).__streamOptions = { merge: 'set' };
			if (replayOpt) {
				/** @type {any} */ (perWindowInit).__replay = typeof replayOpt === 'object' ? replayOpt : {};
				_noteReplayStream(perWindowInit);
				_declareReplayTopic(wireOutputTopic);
			}
			/** @type {any} */ (perWindowInit).__aggregateRoot = root;
			/** @type {any} */ (perWindowInit).__aggregateWindowName = wn;
			/** @type {any} */ (perWindowInit).__onSubscribeSuccess = options?.onSubscribe;
			/** @type {any} */ (perWindowInit).__onUnsubscribePublic = options?.onUnsubscribe;
			windowStreams[wn] = perWindowInit;
		}
		/** @type {any} */ (root).__windowStreams = windowStreams;

		return root;
	}

	// ---- Single-state form ----
	const initFn = async function aggregateInit(ctx) {
		const entry = _aggregateByTopic.get(wireBaseTopic);
		if (entry) {
			for (;;) {
				await _awaitAggregateGeneration(entry);
				const generation = entry._generation;
				// With privacy, serve the last gated value, never live below-k state.
				const value = entry.privacy ? entry._lastWire : _computeAggregateState(entry.state, reducers, entry._reducerEntries);
				if (generation === entry._generation && !entry._aggregateBlocked && !entry._requiresGenerationStore) {
					_fenceAggregateLoad(ctx, entry, wireBaseTopic, generation);
					return value;
				}
			}
		}
		return _computeAggregateState(_createAggregateState(reducers, forget), reducers);
	};

	/** @type {any} */ (initFn).__isAggregate = true;
	/** @type {any} */ (initFn).__isStream = true;
	/** @type {any} */ (initFn).__isLive = true;
	/** @type {any} */ (initFn).__streamScope = scope;
	/** @type {any} */ (initFn).__streamTopic = topic;
	/** @type {any} */ (initFn).__streamOptions = { merge: 'set' };
	if (replayOpt) {
		/** @type {any} */ (initFn).__replay = typeof replayOpt === 'object' ? replayOpt : {};
		_noteReplayStream(initFn);
		_declareReplayTopic(wireBaseTopic);
	}
	/** @type {any} */ (initFn).__aggregateSource = wireSource;
	/** @type {any} */ (initFn).__aggregateBaseTopic = wireBaseTopic;
	/** @type {any} */ (initFn).__aggregateReducers = reducers;
	/** @type {any} */ (initFn).__aggregateForget = forget;
	/** @type {any} */ (initFn).__aggregateSnapshot = options?.snapshot || null;
	/** @type {any} */ (initFn).__aggregateDebounce = debounce;
	/** @type {any} */ (initFn).__aggregatePrivacy = privacy;
	/** @type {any} */ (initFn).__aggregateRelayOutput = relayOutput;
	/** @type {any} */ (initFn).__aggregateLeaderOnly = leaderOnly;
	/** @type {any} */ (initFn).__onSubscribeSuccess = options?.onSubscribe;
	/** @type {any} */ (initFn).__onUnsubscribePublic = options?.onUnsubscribe;
	return initFn;
};

/** @param {any} ctx @param {any} entry @param {string} topic @param {number} generation */
function _fenceAggregateLoad(ctx, entry, topic, generation) {
	_setResponseFence(ctx, () => entry._generation === generation && !entry._aggregateBlocked && !entry._requiresGenerationStore && _aggregateByTopic.get(topic) === entry,
		{ code: 'UNAVAILABLE', error: 'Aggregate state changed while preparing the response. Retry the request.' });
}
