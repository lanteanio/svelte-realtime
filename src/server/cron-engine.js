// @ts-check
import { _bgClock, _bgCount, _bgDone, _bgInflight } from './background-metrics.js';
import { state, cronRegistry, _lazyQueue } from './state.js';
import { _IS_DEV } from './env.js';
import { now as runtimeNow, wallEpoch, effectiveTimeZone, setTimer, clearTimer } from '../shared/runtime.js';
import { _isShuttingDown, _enterInFlight, _exitInFlight } from './lifecycle.js';
import { _cronDateParts, _cronFieldMatch } from './cron.js';
import { _getCtxHelpers, _buildCtx, _markWorkOrigin, _publishApplicationEvent, _fireInvalidation } from './ctx.js';
import { _ensureWrap } from './reactive.js';
import { _startTopicBroadcast } from './topic-broadcast.js';
import { _pageOf, _projectEvent, REDACT_DROP, UNSEQUENCED } from './publish-helpers.js';
import { _setBus } from './bus.js';
import { CALL_PATH } from './registration.js';
import { _requireClusterGenerationStore, _refreshAggregateTopology } from './aggregate-generation.js';
import { _afterInit, _queueLazy, _resolveAllLazy, _isLazyResolved, _isHmrReloading, _startPolicies, _untilInitEnds } from './lazy.js';
import { isPage } from '../shared/merge.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure, printDevStack } from './runtime-failure.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import { _report } from './reporter.js';

/** @type {ReturnType<typeof setTimeout> | null} */
let _cronInterval = null;
let _cronEpoch = 0;
let _cronStopped = false;

/**
 * Sticky-once-set: flips to true when a 6-field schedule (sub-minute
 * resolution) gets registered. Causes `_ensureCronInterval` to use a
 * second boundary instead of a minute boundary. Never flips back inside a process
 * lifetime; cleared by `_clearCron` (HMR + tests).
 */
let _cronAt1Hz = false;

/**
 * Set of cron paths whose previous invocation has not yet finished.
 * Single-flight guard: a tick that matches a path already in this set
 * skips with a `cronCount{status:'skipped'}` metric increment instead
 * of running concurrently. Cleared by `_clearCron`.
 * @type {Set<string>}
 */
const _cronRunning = new Set();

/**
 * One-shot flag for the "configureCron leader without bus" warning.
 * Setting `leader` declares cluster intent; not also wiring a bus
 * means leader-only cron ticks fan out only on the leader's worker,
 * which is almost certainly a config bug. Reset by `_clearCron` so
 * HMR / tests get a fresh slate.
 */
let _cronClusterWarnFired = false;

/**
 * One-shot flag for the "cron fired but no platform captured" warning.
 * Without dedup, a 6-field schedule + an idle server produces a per-second
 * stream of identical warnings until the first WS connection (or, post
 * adapter `init` hook wiring, the boot of the first worker). Reset by
 * `_clearCron` so HMR / tests get a fresh slate. Reset to false the
 * moment a platform is captured, so a subsequent platform-loss (today
 * impossible, but defensive) re-arms the warning once.
 */
let _cronPlatformWarnFired = false;

/**
 * Per-path ledger of the most recent scheduled slot and recent fixed-hour
 * wall-clock keys evaluated for each cron job, surviving HMR reloads
 * (`_clearCron({ preserveSlots: true })`) so a reload mid-minute, mid-second,
 * or across a DST fall-back overlap cannot fire the same job twice.
 * Cleared by plain `_clearCron()` for test isolation.
 * @type {Map<string, { slot: number, isSixField: boolean, recentWallKeys?: Map<string, number> }>}
 */
const _cronLastSlots = new Map();

// A leader function of the extensions carries this. `claim` asks the cluster
// whether the job may run for the slot beginning at `slotAt`, and `onLead` tells
// that this worker begins to lead. A leader of the application has neither.
const CRON_SLOTS = Symbol.for('svelte-realtime.cron-slots.v1');

/** @returns {{ claim: (path: string, slotAt: number, late: boolean) => Promise<boolean>, onLead: (() => void) | null } | undefined} */
function _leaderSlots() {
	return /** @type {any} */ (state.cronLeader)?.[CRON_SLOTS];
}

/** @param {(() => boolean) | null} leader */
function _setCronLeader(leader) {
	let slots = _leaderSlots();
	if (slots) slots.onLead = null;
	state.cronLeader = leader;
	slots = _leaderSlots();
	if (slots) slots.onLead = () => {
		if (!_cronStopped) void _tickCron(undefined, _cronEpoch, true).catch(() => {});
	};
}

// Three-hour dedup window (in slots) covers 30-minute, 1-hour, and 2-hour
// DST fall-back overlaps without ever colliding with the next day's match.
const _DST_FALLBACK_WINDOW_MINUTES = 180;
const _DST_FALLBACK_WINDOW_SECONDS = 10800;

/**
 * Return true when a schedule constrains the hour field to a strict subset of
 * the 24 hours, so a DST fall-back overlap should suppress repeated wall-clock
 * fires. Wildcard-hour and every-hour schedules (`*`, `*\/1`, `0-23`) return
 * false so interval jobs never pause across a fall-back overlap.
 * @param {(Set<number> | { step: number } | null)[]} schedule
 * @returns {boolean}
 */
function _isFixedHourSchedule(schedule) {
	const hf = schedule.length === 6 ? schedule[2] : schedule[1];
	if (hf === null) return false;
	if (hf instanceof Set) return hf.size < 24;
	return hf.step > 1;
}

/**
 * Prune expired or rolled-back wall-clock dedup entries from a ledger map.
 * @param {Map<string, number> | undefined} map
 * @param {number} currentSlot
 * @param {boolean} isSixField
 */
function _pruneWallKeys(map, currentSlot, isSixField) {
	if (!map || map.size === 0) return;
	const windowSlots = isSixField ? _DST_FALLBACK_WINDOW_SECONDS : _DST_FALLBACK_WINDOW_MINUTES;
	for (const [wk, prevSlot] of map) {
		if (prevSlot > currentSlot || currentSlot - prevSlot > windowSlots) {
			map.delete(wk);
		}
	}
}

function _pruneCronSlots() {
	if (_cronLastSlots.size === 0) return;
	const now = wallEpoch();
	const secSlot = Math.floor(now / 1000);
	const minSlot = Math.floor(now / 60000);
	for (const [k, v] of _cronLastSlots) {
		const currentSlot = v.isSixField ? secSlot : minSlot;
		_pruneWallKeys(v.recentWallKeys, currentSlot, v.isSixField);
		const hasActiveWallKeys = Boolean(v.recentWallKeys && v.recentWallKeys.size > 0);
		if (v.slot > currentSlot || (v.slot < currentSlot && !cronRegistry.has(k) && !hasActiveWallKeys)) {
			_cronLastSlots.delete(k);
		}
	}
}

/** @deprecated Use onError() instead. */
export function onCronError(handler) {
	state.serverErrorHandler = handler;
}

/**
 * Register a cron job. Called by the Vite-generated registry module.
 * @param {string} path
 * @param {Function} fn
 */
export function __registerCron(path, fn) {
	_pruneCronSlots();
	if (/** @type {any} */ (fn).__lazy) {
		_queueLazy({ type: 'cron', path, loader: fn });
		_ensureCronInterval();
		return;
	}
	const parsed = /** @type {any} */ (fn).__cronParsed;
	const topic = /** @type {any} */ (fn).__cronTopic;
	if (!parsed || !topic) return;
	const isSixField = parsed.length === 6;
	const existing = cronRegistry.get(path);
	const prior = existing
		? { slot: existing.lastSlot, isSixField: existing.schedule.length === 6, recentWallKeys: existing.recentWallKeys }
		: _cronLastSlots.get(path);
	const nowSlot = Math.floor(wallEpoch() / (isSixField ? 1000 : 60000));
	const lastSlot = prior && prior.isSixField === isSixField && prior.slot <= nowSlot ? prior.slot : -Infinity;
	let recentWallKeys;
	if (_isFixedHourSchedule(parsed) && prior && prior.isSixField === isSixField && prior.slot <= nowSlot && prior.recentWallKeys && prior.recentWallKeys.size > 0) {
		recentWallKeys = new Map(prior.recentWallKeys);
		_pruneWallKeys(recentWallKeys, nowSlot, isSixField);
		if (recentWallKeys.size === 0) recentWallKeys = undefined;
	}
	cronRegistry.set(path, { schedule: parsed, fn, topic, lastSlot, missedSlot: -1, recentWallKeys });
	// 6-field schedule means seconds-precision firing is required.
	// Upgrade the tick to 1 Hz once any such schedule registers.
	if (isSixField) _upgradeCronTo1Hz();
	_ensureCronInterval();
}

/**
 * Restore a snapshotted cron entry during HMR rollback, reconciling its
 * lastSlot and recentWallKeys against `_cronLastSlots` and re-enabling 1 Hz
 * ticking if needed.
 * @param {string} path
 * @param {{ schedule: any[], fn: Function, topic: string, lastSlot: number, missedSlot: number, recentWallKeys?: Map<string, number> }} entry
 */
export function _restoreCronEntry(path, entry) {
	_pruneCronSlots();
	const isSixField = entry.schedule.length === 6;
	const prior = _cronLastSlots.get(path);
	const nowSlot = Math.floor(wallEpoch() / (isSixField ? 1000 : 60000));
	if (prior && prior.isSixField === isSixField && prior.slot <= nowSlot && prior.slot > entry.lastSlot) {
		entry.lastSlot = prior.slot;
	}
	if (!_isFixedHourSchedule(entry.schedule)) {
		entry.recentWallKeys = undefined;
	} else {
		const merged = new Map(entry.recentWallKeys || []);
		if (prior && prior.isSixField === isSixField && prior.slot <= nowSlot && prior.recentWallKeys) {
			for (const [wk, s] of prior.recentWallKeys) {
				const prev = merged.get(wk);
				if (prev === undefined || s > prev) merged.set(wk, s);
			}
		}
		_pruneWallKeys(merged, nowSlot, isSixField);
		entry.recentWallKeys = merged.size > 0
			? new Map([...merged].sort((a, b) => a[1] - b[1]))
			: undefined;
	}
	cronRegistry.set(path, entry);
	if (isSixField) _upgradeCronTo1Hz();
}

/**
 * Capture a platform reference for cron jobs.
 *
 * **Recommended call site:** the
 * `init({ platform })` hook in `hooks.ws.js`. The adapter fires `init`
 * exactly once per worker after the listen socket is bound and before
 * any `upgrade` / `open` / `message` hook can run, so the cron tick has
 * a platform from the very first scheduled fire and no
 * "fired but no platform captured" warning is possible.
 *
 * **Fallback call site:** the `open(ws, platform)` hook. Works
 * but the platform is only captured on the first WebSocket connection,
 * so cron ticks during the boot-to-first-connect window are no-ops and
 * surface a single (deduped) warning. Prefer `init`.
 *
 * In clustered deployments (CLUSTER_MODE=reuseport on Linux, or
 * acceptor mode on Windows/macOS / multi-replica Docker), `init` fires
 * once per worker - so every worker captures its own platform and
 * every worker's cron tick fires every job in parallel by default. To
 * get single-fire semantics across the cluster, also wire a leader gate
 * via `configureCron({ leader })` (see that function's docs for
 * the canonical extensions-package implementation).
 *
 * @param {import('svelte-adapter-uws').Platform} platform
 * @returns {Promise<void> | void} a promise while modules with stream policies still load
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { realtime } from 'svelte-realtime/server';
 * export const { init, open, close, message, unsubscribe, shutdown } = realtime();
 * export function upgrade() { return {}; }
 * ```
 */
export function setCronPlatform(platform) {
	_captureCronPlatform(platform);
	if (!platform) return;
	_startTopicBroadcast(platform);
	if (_untilInitEnds(_startPolicies)) return;
	return _startPolicies() ?? undefined;
}

/** @param {import('svelte-adapter-uws').Platform} platform */
export function _captureCronPlatform(platform) {
	state.cronPlatform = platform;
	// Re-arm the dedup so a subsequent platform-loss (defensive only --
	// platform never goes null in practice) gets one fresh warning.
	_cronPlatformWarnFired = false;
	// Install the framework's publish wrap here too: pure-cron apps that
	// never call `_activateDerived` (no reactive primitives wired) still
	// need cluster routing when a bus is configured. The wrap is idempotent
	// via `_activatedPlatforms`, so when `realtime().init` calls both
	// `_captureCronPlatform` and `_activateDerived` the second call is a no-op.
	if (platform) _ensureWrap(platform);
}

/**
 * Configure cron behavior across the cluster.
 *
 * Currently exposes a single field, `leader`, which gates whether this
 * worker fires its registered cron jobs. Without a leader configured,
 * every worker fires every job on every matching tick - the correct
 * single-process default, and the only sane default for dev. In
 * clustered deployments (whether SO_REUSEPORT on Linux with N kernel
 * workers per replica, or N replicas with internal acceptor-mode
 * cluster on Windows / macOS, or both compounded) this is almost never
 * what you want for "send the daily summary email at 9am" - you want
 * exactly one fire across the cluster, regardless of how many JS heaps
 * are ticking.
 *
 * The `leader` function is consulted at the top of every tick. If it
 * returns falsy, the tick exits without firing any job. The expected
 * call shape is synchronous and very cheap (a boolean read from a
 * cached state); the canonical implementation is in
 * `svelte-adapter-uws-extensions/redis/leader`, which maintains a
 * background Redis SETNX lease (acquire-and-renew) and exposes the
 * cached "am I the leader right now" state as a synchronous getter.
 * svelte-realtime intentionally does not bundle the leader
 * implementation - the cluster transport (Redis or otherwise) is the
 * extensions package's domain, and pulling Redis into the realtime
 * layer would force a dependency on every consumer including
 * single-process apps that do not need it.
 *
 * Pass `null` (in place of the whole config object) to clear the
 * leader and revert to "every worker fires" behavior.
 *
 * @param {{ leader?: (() => boolean) | null } | null} config
 *
 * @example
 * ```js
 * // src/hooks.ws.js (clustered deployment)
 * import { setCronPlatform, configureCron } from 'svelte-realtime/server';
 * import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
 *
 * const leader = createLeader(redis);
 *
 * export async function init({ platform }) {
 *     await setCronPlatform(platform);
 *     configureCron({ leader: leader.isLeader });
 * }
 *
 * export async function shutdown() {
 *     // Best-effort lease release so a sibling can take over within
 *     // renewMs (default 10s) instead of waiting for the full lease.
 *     await leader.stop();
 * }
 * ```
 *
 * @example
 * ```js
 * // Tests / single-process: no configureCron call needed; the default
 * // "fires on every worker" is exactly right.
 * ```
 */
export function configureCron(config) {
	if (config === null) {
		_setCronLeader(null);
		_setBus(null);
		return;
	}
	if (typeof config !== 'object') {
		throw new Error('[svelte-realtime] configureCron: config must be an object or null');
	}
	if (config.leader === undefined && config.bus === undefined) {
		throw new Error('[svelte-realtime] configureCron: config must include at least one of leader or bus');
	}
	if (config.leader !== undefined) {
		if (config.leader === null) {
			_setCronLeader(null);
		} else if (typeof config.leader !== 'function') {
			throw new Error('[svelte-realtime] configureCron: leader must be a function or null');
		} else {
			_assertPlainOption(config.leader, 'configureCron: leader', 'Keep the lease up to date in the background and return its cached state.');
			_requireClusterGenerationStore('cron-leader');
			_setCronLeader(config.leader);
		}
		_refreshAggregateTopology();
	}
	if (config.bus !== undefined) {
		// Routes through `_setBus` so the canonical `state.bus` (consulted by
		// the reactive wrap, the RPC auto-wrap, and the top-level
		// `publish()` helper) stays in lockstep with the legacy
		// `state.cronBus` alias - one declaration of cluster intent covers
		// every framework seam, not just cron.
		if (config.bus !== null && (typeof config.bus !== 'object' || typeof config.bus.wrap !== 'function')) {
			throw new Error('[svelte-realtime] configureCron: bus must expose a .wrap(platform) method or be null');
		}
		_setBus(config.bus);
	}
	// Diagnostic: cluster intent (leader) without cluster fan-out (bus)
	// is almost always a misconfig. Leader-only cron ticks publish on the
	// leader worker only - subscribers on non-leader instances see
	// nothing. The user typically wants both wired together. Warn once
	// per process so the same hot-reload cycle doesn't spam.
	if (_IS_DEV && state.cronLeader !== null && state.cronBus === null && !_cronClusterWarnFired) {
		console.warn(
			"[svelte-realtime] configureCron({ leader }) was set without a `bus`. " +
			"Leader-only cron ticks publish on the elected worker only - " +
			"subscribers on other cluster instances will not see them. " +
			"Wire `bus` from svelte-adapter-uws-extensions/redis/pubsub or " +
			"sharded-pubsub:\n" +
			"  configureCron({ leader: leader.isLeader, bus });\n" +
			"  See: https://svti.me/cluster-cron"
		);
		_cronClusterWarnFired = true;
	}
}

/** @type {ReturnType<typeof setTimeout> | null} */
let _cronStartupTimer = null;

function _armCronTimer() {
	const resolution = _cronAt1Hz ? 1000 : 60000;
	const epoch = _cronEpoch;
	const now = wallEpoch();
	const timer = setTimer(() => {
		if (_cronEpoch !== epoch || _cronInterval !== timer) return;
		_cronInterval = null;
		_armCronTimer();
		void _tickCron(undefined, epoch).catch(() => {});
	}, (Math.floor(now / resolution) + 1) * resolution - now);
	_cronInterval = timer;
}

export function _ensureCronInterval() {
	if (_cronStopped || _cronInterval !== null) return;
	_armCronTimer();
	// Catch the current minute on startup; the slot ledger prevents a second
	// fire when startup and the next boundary land in the same wall-clock slot.
	const epoch = _cronEpoch;
	const timer = setTimer(() => {
		if (_cronEpoch !== epoch || _cronStartupTimer !== timer) return;
		_cronStartupTimer = null;
		void _tickCron(undefined, epoch).catch(() => {});
	}, 1000);
	_cronStartupTimer = timer;
}

/** Upgrade once to second boundaries; the already evaluated slots survive. */
function _upgradeCronTo1Hz() {
	if (_cronAt1Hz) return;
	_cronAt1Hz = true;
	if (_cronInterval !== null) {
		_cancelCronTimers();
		_armCronTimer();
	}
}

/**
 * Clear all cron timers. Called during HMR to prevent orphan intervals,
 * and from afterEach in tests. Also resets the sticky-1Hz flag, the
 * single-flight set, and the platform-missing warn-once flag so the
 * next registration round starts fresh.
 *
 * `state.cronPlatform` and `state.cronLeader` are intentionally NOT cleared: both
 * are user-provided refs captured once per process lifetime (typically
 * from the adapter's `init` hook), and clearing them would force every
 * HMR cycle to re-acquire them. Tests that need to swap a leader can
 * call `configureCron({ leader: null })` between cases.
 */
/**
 * Read-only cron state for the introspection snapshot (mirrors lifecycle's
 * `inFlightCount()`): whether the scheduler tick is armed, how many jobs are
 * mid-invocation (the single-flight set), and whether the 1Hz second-resolution
 * tick has engaged. Pure read, no mutation.
 * @returns {{ schedulerActive: boolean, running: number, secondResolution: boolean }}
 */
export function _cronIntrospect() {
	return { schedulerActive: _cronInterval !== null, running: _cronRunning.size, secondResolution: _cronAt1Hz };
}

/** @param {string} path */
export function _removeCronRegistration(path) {
	cronRegistry.delete(path);
	_cronLastSlots.delete(path);
	if (!cronRegistry.size && !_lazyQueue.some(entry => entry.type === 'cron')) {
		_stopCronScheduler();
		_cronStopped = false;
		_cronAt1Hz = false;
	}
}

/**
 * @param {{ preserveSlots?: boolean }} [options]
 */
export function _clearCron(options) {
	_stopCronScheduler();
	_cronStopped = false;
	cronRegistry.clear();
	_cronAt1Hz = false;
	_cronRunning.clear();
	_cronPlatformWarnFired = false;
	_cronClusterWarnFired = false;
	if (!options?.preserveSlots) _cronLastSlots.clear();
	else _pruneCronSlots();
}

/**
 * Stop the cron scheduler WITHOUT clearing the registry or the sticky-1Hz
 * flag. Called from the graceful-shutdown drain (wired via `_installLifecycle`
 * in server.js): no new ticks fire, but the registered jobs survive for
 * introspection. In-flight cron handlers are NOT cut - they participate in the
 * lifecycle in-flight counter, so the drain waits for them.
 */
export function _stopCronScheduler() {
	_cronEpoch++;
	_cronStopped = true;
	_cancelCronTimers();
}

/** Resume retained registrations after a development instance's shutdown. */
export function _resumeCronScheduler(platform) {
	_cronStopped = false;
	// Live modules may register their first job after this handover.
	if (state.cronPlatform !== platform) setCronPlatform(platform);
	if (cronRegistry.size === 0 && !_lazyQueue.some(entry => entry.type === 'cron')) return;
	_ensureCronInterval();
}

function _cancelCronTimers() {
	if (_cronInterval !== null) {
		clearTimer(_cronInterval);
		_cronInterval = null;
	}
	if (_cronStartupTimer !== null) {
		clearTimer(_cronStartupTimer);
		_cronStartupTimer = null;
	}
}

/**
 * Automatic ticks evaluate only the latest slot after a pause, without replaying
 * missed slots. An explicit no-argument call remains a forceable test trigger.
 * @param {unknown} [_at] - Reserved for the historical manual trigger argument.
 * @param {number} [epoch]
 * @param {boolean} [late] - This worker has just begun to lead: only look at the
 * jobs of the running minute that came due before that.
 */
export async function _tickCron(_at, epoch, late = false) {
	// Graceful shutdown: stop firing new cron jobs so the in-flight drain can
	// finish. The scheduler interval is also cleared in `_stopCronScheduler`;
	// this guards any tick already queued when the drain began.
	if (_isShuttingDown() || (epoch !== undefined && epoch !== _cronEpoch)) return;
	if (!_isLazyResolved()) {
		try {
			await _afterInit(_resolveAllLazy);
		} catch (err) {
			_report(state, 'serverErrorHandler', '*', err);
			emitOperationalEvent({
				source: 'svelte-realtime',
				component: 'server.cron',
				event: 'cron.execution.failed',
				severity: 'error',
				dataClass: 'application',
				message: 'A cron handler failed; the scheduler remains active.',
				attributes: { path: '*', error: diagnosticErrorMessage(err), help: 'https://svti.me/cron' }
			});
			printDevStack(err);
			return;
		}
	}
	// Re-check after the (possibly awaited) lazy-resolve: a drain may have begun
	// during that await on the very first uninitialized tick, or a stalled dev HMR
	// reload may still be unfinished.
	if (_isShuttingDown() || _isHmrReloading() || (epoch !== undefined && epoch !== _cronEpoch)) return;

	// Cluster-mode leader gate. Default (no leader configured) is "every
	// worker fires" - correct for single-process and dev. With a leader
	// wired via `configureCron({ leader })` (canonical implementation
	// in svelte-adapter-uws-extensions/redis/leader), only the
	// elected worker proceeds to evaluate the per-job schedule match.
	// The leader call must be cheap and synchronous; the extensions
	// implementation maintains the lease in the background and exposes
	// the "am I leader right now" state as a cached boolean read.
	let isLeader = true;
	const leader = state.cronLeader;
	if (leader !== null) {
		let leaderFailed = false;
		try {
			// A promise is truthy whatever it resolves to.
			isLeader = _plainValue(leader(), 'leader');
		} catch (err) {
			isLeader = false;
			leaderFailed = true;
			// Skip this tick to avoid double-firing while leadership is unknown.
			emitRuntimeFailure({
				component: 'server.cron', event: 'cron.leader.failed', severity: 'error',
				message: 'The configureCron leader function threw. This cron tick was skipped.'
			}, { error: err });
			printDevStack(err);
			if (state.metricsInstruments) state.metricsInstruments.cronCount.inc({ path: '*', status: 'leader-error' });
		}
		if (!isLeader && !leaderFailed) {
			if (state.metricsInstruments) state.metricsInstruments.cronCount.inc({ path: '*', status: 'not-leader' });
		}
	}

	// Scheduled ticks read the exact wall clock; manual ticks use the runtime
	// epoch. Calendar fields use local Date getters for the system zone or
	// Intl for an explicit zone, including a simulation's pinned time zone.
	const scheduled = epoch !== undefined;
	const slots = _leaderSlots();
	const evaluatedAt = scheduled ? wallEpoch() : runtimeNow();
	const { second, minute, hour, day, month, weekday } = _cronDateParts(
		evaluatedAt,
		effectiveTimeZone() || undefined
	);

	for (const [path, entry] of cronRegistry) {
		const schedule = entry.schedule;
		const isSixField = schedule.length === 6;

		const slot = scheduled ? Math.floor(evaluatedAt / (isSixField ? 1000 : 60000)) : -1;
		if (late) {
			if (slot !== entry.missedSlot) continue;
		} else if (scheduled) {
			if (slot <= entry.lastSlot) continue;
		} else if (!isSixField && _cronAt1Hz && second !== 0) continue;

		let sf, mf, hf, df, monthf, wf;
		if (isSixField) {
			[sf, mf, hf, df, monthf, wf] = schedule;
			if (!_cronFieldMatch(sf, second)) continue;
		} else {
			[mf, hf, df, monthf, wf] = schedule;
		}
		if (!_cronFieldMatch(mf, minute)) continue;
		if (!_cronFieldMatch(hf, hour)) continue;
		if (!_cronFieldMatch(df, day)) continue;
		if (!_cronFieldMatch(monthf, month)) continue;
		if (!_cronFieldMatch(wf, weekday)) continue;

		if (scheduled && !late) {
			// Fixed-hour schedules (e.g. '30 1 * * *', '*/15 1 * * *') must not
			// double-fire when a DST fall-back repeats the same local wall-clock
			// hour. Wildcard-hour / every-hour schedules ('* * * * *', '*/5 * * * *',
			// '0 * * * *', '0 */1 * * *', '0 0-23 * * *') keep firing on every real interval.
			const isFixedHour = _isFixedHourSchedule(schedule);
			if (isFixedHour) {
				const windowSlots = isSixField ? _DST_FALLBACK_WINDOW_SECONDS : _DST_FALLBACK_WINDOW_MINUTES;
				let recentWallKeys = entry.recentWallKeys;
				if (recentWallKeys) {
					for (const [wk, prevSlot] of recentWallKeys) {
						if (prevSlot > slot || slot - prevSlot > windowSlots) {
							recentWallKeys.delete(wk);
						} else {
							break;
						}
					}
				}
				const wallKey = isSixField
					? `${month}-${day}-${hour}-${minute}-${second}`
					: `${month}-${day}-${hour}-${minute}`;
				if (recentWallKeys && recentWallKeys.has(wallKey)) {
					entry.lastSlot = slot;
					_cronLastSlots.set(path, { slot, isSixField, recentWallKeys });
					continue;
				}
				if (!recentWallKeys) {
					recentWallKeys = new Map();
					entry.recentWallKeys = recentWallKeys;
				}
				recentWallKeys.set(wallKey, slot);
				entry.lastSlot = slot;
				_cronLastSlots.set(path, { slot, isSixField, recentWallKeys });
			} else {
				entry.recentWallKeys = undefined;
				entry.lastSlot = slot;
				_cronLastSlots.set(path, { slot, isSixField });
			}
		}
		// Followers consume matched slots too, so gaining leadership cannot
		// repeat a minute that the previous leader already had a chance to run.
		// Only a leader that can claim slots comes back to a missed minute.
		entry.missedSlot = isLeader || isSixField ? -1 : slot;
		if (!isLeader) continue;

		// Single-flight: a tick that matches a job whose previous run is
		// still in flight skips with a 'skipped' metric label instead of
		// invoking it again. Surfaces overlap to ops without breaking the
		// invariant that one cron path runs at most once concurrently.
		if (_cronRunning.has(path)) {
			if (state.metricsInstruments) state.metricsInstruments.cronCount.inc({ path, status: 'skipped' });
			_bgCount('cron', 'skipped');
			continue;
		}
		_cronRunning.add(path);
		// Count the in-flight cron handler so onShutdown's drain waits for it
		// to settle (paired with the _exitInFlight in the finally below).
		_enterInFlight();

		// Match - run the job
		(async () => {
			let startedAt = 0;
			let ran = false;
			/** @type {'ok' | 'error'} */
			let outcome = 'error';
			try {
				if (!state.cronPlatform) {
					// Warn at most once per process lifetime. Without dedup,
					// a 6-field schedule + idle server emits this line every
					// second across the boot-to-first-connect window,
					// drowning out other diagnostics. Reset by `_clearCron`
					// (HMR / tests) and by `setCronPlatform` so a fresh
					// capture re-arms the warning if platform later goes
					// missing again (defensive only - platform is sticky
					// across HMR by design, but we don't want to assume).
					if (_IS_DEV && !_cronPlatformWarnFired) {
						console.warn(`[svelte-realtime] Cron registered but no platform captured. Wire setCronPlatform(platform) from your hooks.ws.js init({ platform }) hook.\n  See: https://svti.me/cron`);
						_cronPlatformWarnFired = true;
					}
					_bgCount('cron', 'skipped');
					return;
				}
				// Cluster fan-out is the framework's publish wrap's job
				// now (one wrap site for the whole framework, installed
				// by `_ensureWrap` from `setCronPlatform`). The cron tick
				// uses the captured `state.cronPlatform` directly - its
				// `publish` is `derivedPublish`, which consults the
				// process-wide bus at publish time. No outer `bus.wrap(...)`
				// here, which eliminates the 0.5.6 double-relay class of
				// bugs by construction.
				const cronPub = state.cronPlatform;
				// A server that stopped a moment ago may have run this slot.
				if (scheduled && slots && (!(await slots.claim(path, slot * (isSixField ? 1000 : 60000), late))
					|| epoch !== _cronEpoch || _isHmrReloading() || cronRegistry.get(path) !== entry
					|| leader !== state.cronLeader || !leader?.())) {
					if (state.metricsInstruments) state.metricsInstruments.cronCount.inc({ path, status: 'skipped' });
					_bgCount('cron', 'skipped');
					return;
				}
				ran = true;
				_bgInflight('cron', 1);
				startedAt = _bgClock();
				const _h = _getCtxHelpers(cronPub);
				const ctx = _markWorkOrigin(_buildCtx(null, null, cronPub, _h, null), 'cron');
				ctx[CALL_PATH] = path;
				const result = await entry.fn(ctx);
				if (result !== undefined) {
					// Project and redact before replay and broadcast.
					// Clients take a page apart on `refreshed`, like the first load.
					const page = isPage(result), event = page ? 'refreshed' : 'set';
					const wire = _projectEvent(entry.topic, event, page ? _pageOf(result, result.data) : result);
					if (wire !== REDACT_DROP) {
						_publishApplicationEvent(cronPub, entry.topic, event, wire, UNSEQUENCED);
						// `refreshed` reloads nobody, because a reload sends it. A job is a source.
						if (page) _fireInvalidation(entry.topic);
					}
				}
				if (state.metricsInstruments) state.metricsInstruments.cronCount.inc({ path, status: 'ok' });
				outcome = 'ok';
			} catch (err) {
				if (state.metricsInstruments) {
					state.metricsInstruments.cronCount.inc({ path, status: 'error' });
					state.metricsInstruments.cronErrors.inc({ path });
				}
				_report(state, 'serverErrorHandler', path, err);
				emitOperationalEvent({
					source: 'svelte-realtime',
					component: 'server.cron',
					event: 'cron.execution.failed',
					severity: 'error',
					dataClass: 'application',
					message: 'A cron handler failed; the scheduler remains active.',
					attributes: { path, error: diagnosticErrorMessage(err), help: 'https://svti.me/cron' }
				});
				printDevStack(err);
			} finally {
				if (ran) {
					_bgInflight('cron', -1);
					_bgDone('cron', startedAt, outcome);
				}
				_cronRunning.delete(path);
				_exitInFlight();
			}
		})();
	}
}

// Accessors for the staying reactive leader gate (installReactive) and the HMR
// snapshot (_prepareHmr) - both stay in server.js and read these through here.
export function _getCronLeader() { return state.cronLeader; }
export function _cronTimerActive() { return _cronInterval !== null; }
