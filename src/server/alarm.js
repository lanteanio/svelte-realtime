// @ts-check
//
// Durable alarms for streams and rooms. A stream/room
// declares `{ alarm: { onAlarm } }`; a handler arms the room's single pending
// alarm with `ctx.setAlarm(at)`. When `at` arrives the framework rebuilds a fresh
// server ctx (no ws - the room may be empty) and runs `onAlarm`, even if everyone
// disconnected. Mirrors the cron engine's scheduler/leader/drain shape; durability
// + cluster single-fire ride a pluggable store seam (in-memory default; the
// extensions Postgres/Redis `createAlarmStore` is the durable layer), exactly like
// `live.idempotent({ store })` / `live.lock({ lock })`. A wired store also enables a
// leader-gated recovery poll that re-fires alarms an instance left behind on restart.

import { _requireClusterGenerationStore, _refreshAggregateTopology } from './aggregate-generation.js';
import { REALTIME_ERROR_IDS, ALARM_STORE_MIN_EXTENSIONS_VERSION, realtimeErrorMessage } from '../error-registry.js';
import { state, registry, modulePathFor } from './state.js';
import { _IS_DEV } from './env.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import { wallEpoch, monotonicNow, setTimer, clearTimer, setIntervalTimer, clearIntervalTimer } from '../shared/runtime.js';
import { _MAX_TIMER_DELAY_MS } from '../shared/function-timeout.js';
import { _isShuttingDown, _enterInFlight, _exitInFlight } from './lifecycle.js';
import { _afterInit, _resolveAllLazy, _isLazyResolved, _isHmrReloading } from './lazy.js';
import { _getCtxHelpers, _buildPersistedCtx } from './ctx.js';
import { _outsideLocks } from './lock-signal.js';
import { CALL_PATH } from './registration.js';
import { LiveError } from './live-error.js';
import { reportUnsharedState } from './deployment-error.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _bgClock, _bgCount, _bgDone, _bgInflight } from './background-metrics.js';
import { _validTenantId, _topicInTenant, _isSharedTopic } from './tenant.js';
import { _report } from './reporter.js';

/**
 * @typedef {{ alarmId?: string, path?: string, tenantId?: string | null, traceContext?: { traceparent: string, tracestate?: string } }} AlarmMeta
 * Opaque-to-the-store resolver metadata persisted alongside `{topic, at}`. `path`
 * is the stream's RPC registry key, so a cross-restart recovery poll can re-resolve
 * `onAlarm` from `registry.get(path)` (the in-memory `onAlarm` closure is gone after
 * a restart). The durable store treats it as an opaque blob; only the realtime poll
 * interprets it.
 */

/**
 * Per-room pending alarms (the in-memory store). One entry per room, keyed by the
 * WIRE topic (already tenant-scoped, so two tenants' same logical room never
 * collide). `setAlarm` replaces the entry.
 * @type {Map<string, { at: number, timer: any, onAlarm: Function, meta: AlarmMeta | null, misfireMs?: number, store?: any, generation?: string | null, epoch?: number, retryAt?: number }>}
 */
const _pending = new Map();
const _mutations = new Map();
// Mutation topics without an acknowledged local timer reserve capacity while writing.
const _reservedTopics = new Set();
const _alarmAcknowledged = Promise.resolve();
let _alarmEpoch = 0;

/** Cap on concurrently-pending alarms so a runaway setAlarm-per-unique-topic can't exhaust memory. */
const _MAX_ALARMS = 100000;
let _alarmPlatformWarnFired = false;
let _alarmDueWarnFired = false;
const _alarmUnresolvedWarned = new Set();
const _MAX_UNRESOLVED_WARNINGS = 256;
/** @type {Map<string, Function>} Modules whose current loader has already been reported. */
const _alarmFailedModules = new Map();
/** @type {Set<Function>} Loaders that a poll gave up on and that have not settled. */
const _alarmHungLoaders = new Set();
const _ALARM_LOAD_MS = 10_000;
/** @type {((path: string) => Promise<Function | null>) | null} */
let _resolveRegistryEntry = null;

/**
 * Connect registry lazy-entry resolution without creating a circular import
 * between alarm.js and server.js.
 * @param {{ resolveRegistryEntry: (path: string) => Promise<Function | null> }} seams
 */
export function installAlarms(seams) {
	_resolveRegistryEntry = seams.resolveRegistryEntry;
}

/**
 * Optional durable store seam (default null = in-memory live timers). A durable
 * store persists `{topic, at, meta}` so alarms survive a restart and each attempt
 * has one cluster-wide claim; set it via `configureAlarm({ store })`. The realtime layer stays
 * cluster-agnostic - the durable Postgres/Redis store is the extensions layer.
 *
 * - `nextGeneration(topic)` reserves a never-reused ordered generation.
 * - `get(topic)` reads the current row before cancellation.
 * - `set(topic, at, meta, generation)` commits only the latest reserved generation.
 * - `delete(topic, generation)` atomically cancels only that scheduled generation.
 * - `claim` moves that generation into retained execution storage before firing;
 *   `complete` removes it after success and `fail` records failure without deletion.
 *   All mutation results resolve after durable commit; allocation and committed
 *   watermarks survive deletion so delayed writes cannot resurrect consumed rows.
 * - `due(nowMs)` (optional) returns the alarms whose `at <= nowMs` for the recovery
 *   poll. Omit it and cross-restart recovery is disabled (a one-time dev warning) -
 *   the in-memory timers still fire while the process lives.
 * @type {{ nextGeneration: (topic: string) => any, get: (topic: string) => any, set: (topic: string, at: number, meta: AlarmMeta | null, generation: string) => any, delete: (topic: string, generation: string) => any, claim: Function, complete: Function, fail: Function, getExecution: Function, executions: Function, requeue: Function, due?: (nowMs: number, options?: { after?: { fireAt: number, topic: string } | null }) => any } | null}
 */
let _alarmStore = null;

const _REQUIRED_RUNTIME_STORE_METHODS = ['nextGeneration', 'get', 'set', 'delete', 'claim', 'complete', 'fail'];
const _REQUIRED_OPERATOR_STORE_METHODS = ['getExecution', 'executions', 'requeue'];
const _EXECUTION_RETENTION_STORE_METHODS = ['claim', 'complete', 'fail', 'getExecution', 'executions', 'requeue'];
const _CLOCK_CHECK_MS = 1000;
// Ignore small sampling differences between the monotonic and wall reads.
const _CLOCK_STEP_MS = 50;
let _alarmClockOffset = 0;
/** @type {any} */ let _alarmClockTimer = null;
let _alarmPollMs = 15000;
/** @type {any} */ let _alarmPollTimer = null;
/** @type {any} */ let _alarmStartupTimer = null;
// A new object invalidates progress from polls still awaiting a page or handler.
/** @type {{ after?: { fireAt: number, topic: string }, cutoff?: number }} */
let _alarmSweep = {};

/**
 * Emit `alarm.store.incompatible` and throw the registered contract error.
 * @param {string} detail
 * @param {Record<string, any>} attributes
 */
function _rejectAlarmStore(detail, attributes) {
	const message = realtimeErrorMessage(REALTIME_ERROR_IDS.ALARM_STORE_CONTRACT, detail);
	try {
		emitOperationalEvent({
			source: 'svelte-realtime',
			component: 'server.alarm',
			event: 'alarm.store.incompatible',
			severity: 'error',
			dataClass: 'operational',
			message: realtimeErrorMessage(REALTIME_ERROR_IDS.ALARM_STORE_CONTRACT, detail),
			attributes: {
				errorId: REALTIME_ERROR_IDS.ALARM_STORE_CONTRACT,
				...attributes
			}
		});
	} catch { /* Preserve the validation throw if the diagnostic sink fails. */ }
	throw new Error(message);
}

/**
 * Configure the alarm subsystem. `store` plugs a durable cluster store into the
 * seam; `leader` gates firing to one instance; `pollMs` sets the recovery-poll
 * cadence. All optional; `null` clears store + leader and resets the cadence.
 *
 * A store that implements `due(nowMs)` enables cross-restart recovery: the leader
 * polls `due(now)` every `pollMs` and fires any alarm an instance left behind when
 * it restarted before its in-memory timer ran. A store WITHOUT `due` still persists
 * `set`/`delete` but only the in-memory timers fire (a one-time dev warning notes
 * recovery is off). A `leader` without a `store` suppresses non-leader alarms with
 * no way to recover them - configure a store for real cluster durability.
 *
 * @param {{ store?: { nextGeneration: Function, get: Function, set: Function, delete: Function, claim: Function, complete: Function, fail: Function, getExecution: Function, executions: Function, requeue: Function, due?: Function } | null, leader?: (() => boolean) | null, pollMs?: number } | null} config
 */
export function configureAlarm(config) {
	if (config === null) { _alarmStore = null; state.alarmLeader = null; _alarmPollMs = 15000; _clearAlarmPoll(); _refreshAggregateTopology(); return; }
	if (typeof config !== 'object') {
		throw new Error('[svelte-realtime] configureAlarm: config must be an object or null');
	}
	const { store, leader, pollMs } = config;
	if (store === undefined && leader === undefined && pollMs === undefined) {
		throw new Error('[svelte-realtime] configureAlarm: config must include at least one of store or leader');
	}
	if (pollMs !== undefined) {
		if (typeof pollMs !== 'number' || !Number.isFinite(pollMs) || pollMs < 1 || pollMs > _MAX_TIMER_DELAY_MS) {
			throw new Error('[svelte-realtime] configureAlarm: pollMs must be a positive finite number <= 2147483647');
		}
	}
	if (store !== undefined && store !== null) {
		if (typeof store === 'function') {
			_rejectAlarmStore(' - expected a store object or null, got function (call the store factory first).', {
				reason: 'not-an-object',
				receivedType: 'function',
				missing: []
			});
		}
		if (typeof store !== 'object' || Array.isArray(store) || store instanceof Map || store instanceof WeakMap) {
			const receivedType = Array.isArray(store) ? 'array'
				: store instanceof Map ? 'Map'
					: store instanceof WeakMap ? 'WeakMap'
						: typeof store;
			_rejectAlarmStore(' - expected a store object or null, got ' + receivedType + '.', {
				reason: 'not-an-object',
				receivedType,
				missing: []
			});
		}
		const missingRuntime = _REQUIRED_RUNTIME_STORE_METHODS.filter(name => typeof store[name] !== 'function');
		const missingOperator = _REQUIRED_OPERATOR_STORE_METHODS.filter(name => typeof store[name] !== 'function');
		if (missingRuntime.length > 0 || missingOperator.length > 0) {
			const parts = [];
			if (missingRuntime.length > 0) parts.push('missing required method(s): ' + missingRuntime.join(', '));
			if (missingOperator.length > 0) parts.push('missing operator-contract method(s): ' + missingOperator.join(', ') + ' (required for execution inspection and explicit retry)');
			const missing = [...missingRuntime, ...missingOperator];
			const missingSet = new Set(missing);
			// Legacy extensions stores implemented either { set, delete, due? }
			// or { nextGeneration, get, set, delete, due? } without any execution-retention method.
			const isLegacyStore = !missingSet.has('set')
				&& !missingSet.has('delete')
				&& missingSet.has('nextGeneration') === missingSet.has('get')
				&& _EXECUTION_RETENTION_STORE_METHODS.every(name => missingSet.has(name));
			const upgradeHint = isLegacyStore
				? ` Redis and PostgreSQL alarm stores require svelte-adapter-uws-extensions ${ALARM_STORE_MIN_EXTENSIONS_VERSION} or later.`
				: '';
			_rejectAlarmStore(' - ' + parts.join('; ') + '.' + upgradeHint, {
				reason: isLegacyStore ? 'legacy-store' : 'missing-methods',
				missing
			});
		}
		const due = store.due;
		if (due !== undefined && typeof due !== 'function') {
			throw new Error('[svelte-realtime] configureAlarm: store.due, when provided, must be a function due(nowMs)');
		}
	}
	if (leader !== undefined) {
		if (leader !== null && typeof leader !== 'function') {
			throw new Error('[svelte-realtime] configureAlarm: leader must be a function or null');
		}
		_assertPlainOption(leader, 'configureAlarm: leader', 'Keep the lease up to date in the background and return its cached state.');
		if (typeof leader === 'function') _requireClusterGenerationStore('alarm-leader');
	}
	const resetSweep = (store !== undefined && store !== _alarmStore)
		|| (leader !== undefined && leader !== state.alarmLeader);
	if (pollMs !== undefined) _alarmPollMs = pollMs;
	if (store !== undefined) _alarmStore = store;
	if (leader !== undefined) {
		state.alarmLeader = leader;
		_refreshAggregateTopology();
	}
	// (Re)start or stop the recovery poll to match the current store. A store with
	// `due` polls; anything else does not (and a store without `due` warns once).
	_clearAlarmPoll(resetSweep);
	if (_alarmStore && typeof _alarmStore.due === 'function') {
		_ensureAlarmPoll();
	} else if (_alarmStore && !_alarmDueWarnFired && _IS_DEV) {
		_alarmDueWarnFired = true;
		console.warn(
			'[svelte-realtime] configureAlarm: the wired store has no due(nowMs); cross-restart alarm recovery is disabled.\n' +
			'  In-memory timers still fire while the process lives, but alarms armed before a restart will not re-fire.\n' +
			'  Provide due(nowMs) on the store for full durability.'
		);
	}
}

const _W3C_TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const _W3C_TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;
const _ZERO_TRACE_ID = '00000000000000000000000000000000';
const _ZERO_SPAN_ID = '0000000000000000';

/**
 * Validate a persisted or live W3C trace carrier before storing or restoring it.
 * Rejects malformed or all-zero traceparent strings and strips invalid or
 * oversized tracestate values so corrupted rows cannot inject headers or bloat storage.
 * @param {any} raw
 * @returns {{ traceparent: string, tracestate?: string } | null}
 */
function _normalizeAlarmTraceContext(raw) {
	if (!raw || typeof raw !== 'object' || typeof raw.traceparent !== 'string') return null;
	const match = _W3C_TRACEPARENT_RE.exec(raw.traceparent);
	if (!match || match[1] === _ZERO_TRACE_ID || match[2] === _ZERO_SPAN_ID) return null;
	if (typeof raw.tracestate === 'string' && _W3C_TRACESTATE_RE.test(raw.tracestate)) {
		return { traceparent: raw.traceparent, tracestate: raw.tracestate };
	}
	return { traceparent: raw.traceparent };
}

/**
 * Capture the active W3C trace context from the operation platform or call
 * context when present, returning a plain serializable carrier or null.
 * @param {any} ctx
 * @returns {{ traceparent: string, tracestate?: string } | null}
 */
function _captureAlarmTraceContext(ctx) {
	let raw = null;
	if (typeof ctx?.platform?.trace?.current === 'function') {
		try { raw = ctx.platform.trace.current(); } catch {}
	}
	if (!raw) raw = ctx?.traceContext ?? ctx?.platform?.traceContext ?? null;
	return _normalizeAlarmTraceContext(raw);
}

/**
 * Bind the alarm helpers onto a ctx for an alarm-enabled stream/room handler.
 * Shadows ctx.setAlarm/getAlarm/deleteAlarm with closures bound to the room's wire
 * topic + onAlarm handler, so the handler can arm/read/cancel the room's single
 * pending alarm. The ctx is per-call, so no restore is needed (mirrors the
 * ctx.compensate shadow lifecycle).
 *
 * `path` (the stream's RPC registry key) + `tenantId` are captured as the durable
 * row's resolver metadata so a cross-restart recovery poll can re-find `onAlarm`
 * via `registry.get(path)` (see `_pollAlarms`). They are optional - a bare bind
 * without them keeps the in-memory path working (durability just needs the live
 * dispatch bind, which always supplies `path`).
 * @param {any} ctx
 * @param {{ wireTopic: string, onAlarm: Function, alarmId?: string, path?: string, tenantId?: string | null, misfireMs?: number }} binding
 */
export function _bindAlarmCtx(ctx, binding) {
	const { wireTopic, onAlarm, alarmId, path, tenantId, misfireMs } = binding;
	let meta = null;
	if (alarmId !== undefined || path !== undefined || (tenantId !== undefined && tenantId !== null)) {
		meta = {};
		if (alarmId !== undefined) meta.alarmId = alarmId;
		if (path !== undefined) meta.path = path;
		meta.tenantId = tenantId ?? null;
	}
	const setAlarm = (at) => {
		const traceContext = _captureAlarmTraceContext(ctx);
		const nextMeta = traceContext ? { ...(meta || {}), traceContext } : meta;
		return _setAlarm(wireTopic, at, onAlarm, nextMeta, misfireMs);
	};
	const getAlarm = () => _getAlarm(wireTopic);
	const deleteAlarm = () => _deleteAlarm(wireTopic);
	// In two steps, as in bindSender().
	ctx.setAlarm = setAlarm;
	ctx.getAlarm = getAlarm;
	ctx.deleteAlarm = deleteAlarm;
}

function _reserveTopic(wireTopic) {
	if (_pending.has(wireTopic) || _reservedTopics.has(wireTopic)) return;
	if (_pending.size + _reservedTopics.size >= _MAX_ALARMS) {
		throw new LiveError('ALARM_CAPACITY', '[svelte-realtime] alarm registry reached its pending alarm limit');
	}
	_reservedTopics.add(wireTopic);
}

function _releaseTopic(wireTopic) {
	if (!_pending.has(wireTopic) && _mutations.has(wireTopic)) _reservedTopics.add(wireTopic);
	else _reservedTopics.delete(wireTopic);
}

function _queueMutation(wireTopic, work) {
	try { _reserveTopic(wireTopic); }
	catch (error) { return Promise.reject(error); }
	const previous = _mutations.get(wireTopic);
	const result = (previous || Promise.resolve()).then(work);
	const cleanup = () => {
		if (_mutations.get(wireTopic) === tail) _mutations.delete(wireTopic);
		_releaseTopic(wireTopic);
	};
	const tail = result.then(cleanup, cleanup);
	_mutations.set(wireTopic, tail);
	return result;
}

function _validGeneration(generation) {
	return typeof generation === 'string' && /^[1-9][0-9]*$/.test(generation);
}

function _armAlarm(wireTopic, at, onAlarm, meta, misfireMs, store, generation) {
	const existing = _pending.get(wireTopic);
	if (existing) clearTimer(existing.timer);
	else if (_pending.size + _reservedTopics.size >= _MAX_ALARMS && !_reservedTopics.has(wireTopic)) {
		throw new LiveError('ALARM_CAPACITY', '[svelte-realtime] alarm registry reached its pending alarm limit');
	}
	if (_reservedTopics.size) _reservedTopics.delete(wireTopic);
	const entry = store
		? { at, timer: null, onAlarm, meta, misfireMs, store, generation, epoch: _alarmEpoch }
		: { at, timer: null, onAlarm, meta, misfireMs };
	_pending.set(wireTopic, entry);
	_schedule(wireTopic, entry, _watchAlarmClock());
}

function _setAlarm(wireTopic, at, onAlarm, meta = null, misfireMs = undefined) {
	if (typeof at !== 'number' || !Number.isFinite(at)) {
		return Promise.reject(new LiveError('VALIDATION', '[svelte-realtime] ctx.setAlarm(at): at must be a finite epoch-ms number'));
	}
	const store = _alarmStore;
	if (!store) {
		try { _armAlarm(wireTopic, at, onAlarm, meta, misfireMs, null, null); }
		catch (error) { return Promise.reject(error); }
		reportUnsharedState('alarms',
			'An alarm of ctx.setAlarm() is known only to the worker that set it, so setAlarm or deleteAlarm on another worker neither moves nor cancels it, and a room whose alarm is set on two workers runs onAlarm twice. ' +
			'Call configureAlarm({ store }) with createAlarmStore from svelte-adapter-uws-extensions/redis/alarm-store or /postgres/alarm-store, or run one I/O worker.');
		return _alarmAcknowledged;
	}
	const epoch = _alarmEpoch;
	return _queueMutation(wireTopic, async () => {
		const generation = await store.nextGeneration(wireTopic);
		if (!_validGeneration(generation)) throw new Error('[svelte-realtime] alarm store returned an invalid generation');
		const committed = await store.set(wireTopic, at, meta, generation);
		if (committed !== true) throw new Error('[svelte-realtime] alarm schedule was superseded before durable commit');
		if (epoch === _alarmEpoch) _armAlarm(wireTopic, at, onAlarm, meta, misfireMs, store, generation);
	});
}

/**
 * Keep a single timer per alarm and reject a callback superseded by a clock
 * correction. Leave a spent handle during shutdown so dev resume can re-arm it.
 */
function _setAlarmTimer(wireTopic, entry, delay, run) {
	if (entry.timer !== null) clearTimer(entry.timer);
	const timer = setTimer(() => {
		if (_isShuttingDown() || _pending.get(wireTopic) !== entry || entry.timer !== timer) return;
		entry.timer = null;
		try {
			const out = run();
			if (out && typeof out.then === 'function') Promise.resolve(out).catch(() => {});
		} catch { /* contained on timer boundary */ }
	}, delay);
	entry.timer = timer;
	timer?.unref?.();
}

/**
 * Arm toward the absolute wall deadline, using capped hops for long waits.
 * A wake before the deadline rechecks the wall clock before claiming or firing.
 */
function _schedule(wireTopic, entry, now) {
	const wallDelay = entry.at - now;
	const retryDelay = entry.retryAt === undefined ? 0 : entry.retryAt - monotonicNow();
	const remaining = Math.max(0, wallDelay, retryDelay);
	if (remaining > _MAX_TIMER_DELAY_MS) {
		_setAlarmTimer(wireTopic, entry, _MAX_TIMER_DELAY_MS, () => {
			_schedule(wireTopic, entry, _watchAlarmClock());
		});
	} else {
		_setAlarmTimer(wireTopic, entry, remaining, () => _fire(wireTopic, entry));
	}
}

function _rescheduleAlarms(now) {
	for (const [wireTopic, entry] of _pending) {
		// A claim in flight already observed the deadline and owns its next step.
		if (entry.timer !== null) _schedule(wireTopic, entry, now);
	}
}

function _stopAlarmClock() {
	if (_alarmClockTimer !== null) clearIntervalTimer(_alarmClockTimer);
	_alarmClockTimer = null;
}

function _checkAlarmClock(now) {
	const offset = now - monotonicNow();
	if (Math.abs(offset - _alarmClockOffset) < _CLOCK_STEP_MS) return;
	_alarmClockOffset = offset;
	_rescheduleAlarms(now);
}

function _tickAlarmClock() {
	if (_pending.size === 0) _stopAlarmClock();
	else if (!_isShuttingDown()) _checkAlarmClock(wallEpoch());
}

function _watchAlarmClock() {
	// Use this same wall value when arming so a step between clock reads
	// cannot create a timer that the observer has no record of.
	const now = wallEpoch();
	if (_isShuttingDown()) return now;
	if (_alarmClockTimer !== null) {
		// Record a step seen on the arm path even if it is corrected before the
		// next sample. Otherwise a timer created during it could oversleep.
		_checkAlarmClock(now);
		return now;
	}
	_alarmClockOffset = now - monotonicNow();
	_alarmClockTimer = setIntervalTimer(_tickAlarmClock, _CLOCK_CHECK_MS);
	_alarmClockTimer?.unref?.();
	return now;
}

function _getAlarm(wireTopic) {
	const e = _pending.get(wireTopic);
	return e ? e.at : null;
}

function _deleteAlarm(wireTopic) {
	const store = _alarmStore;
	if (!store) {
		const entry = _pending.get(wireTopic);
		if (entry) { clearTimer(entry.timer); _pending.delete(wireTopic); }
		if (_mutations.size || _reservedTopics.size) _releaseTopic(wireTopic);
		return _alarmAcknowledged;
	}
	return _queueMutation(wireTopic, async () => {
		const entry = _pending.get(wireTopic);
		const row = await store.get(wireTopic);
		if (row) {
			if (!_validGeneration(row.generation)) throw new Error('[svelte-realtime] alarm store returned an invalid generation');
			const removed = await store.delete(wireTopic, row.generation);
			if (typeof removed !== 'boolean') throw new Error('[svelte-realtime] alarm store returned an invalid delete result');
		}
		if (entry && _pending.get(wireTopic) === entry) {
			clearTimer(entry.timer);
			_pending.delete(wireTopic);
		}
	});
}

// A durable claim can outlast a wall-clock adjustment. If its completion is
// now dated before the deadline, use the instant we observed that it was due.
function _fireTime(at, dueAt) {
	const now = wallEpoch();
	return at !== null && now < at ? dueAt : now;
}

async function _fire(wireTopic, entry) {
	if (_isShuttingDown()) return;
	_enterInFlight();
	try { await _fireClaim(wireTopic, entry); }
	finally { _exitInFlight(); }
}

function _reportAlarmMisfire(topic, lateMs, misfireMs, recovered) {
	emitRuntimeFailure({
		component: 'server.alarm', event: 'alarm.misfire.skipped', severity: 'warn',
		message: 'An alarm missed its configured window and was skipped.',
		attributes: { lateMs, misfireMs, recovered }
	}, { topic });
}

function _reportLeaderFailure(error, recovered) {
	emitRuntimeFailure({
		component: 'server.alarm', event: 'alarm.leader.failed', severity: 'error',
		message: 'The alarm leadership check failed. This worker skipped the alarm or recovery poll.',
		attributes: { recovered }
	}, { error });
}

async function _fireClaim(wireTopic, entry) {
	if (_isShuttingDown() || _pending.get(wireTopic) !== entry) return;
	const dueAt = wallEpoch();
	if (dueAt < entry.at) {
		// Record the stepped wall clock even if it moved between samples.
		_schedule(wireTopic, entry, _watchAlarmClock());
		return;
	}
	const leader = state.alarmLeader;
	if (leader !== null && !entry.store) {
		let isLeader;
		try { isLeader = _plainValue(leader(), 'leader'); }
		catch (err) {
			_reportLeaderFailure(err, false);
			isLeader = false;
		}
		if (!isLeader) {
			_pending.delete(wireTopic);
			_releaseTopic(wireTopic);
			return;
		}
	}
	let attempt = null;
	if (entry.store) {
		let claimed;
		try { claimed = await entry.store.claim(wireTopic, entry.generation); }
		catch {
			// Keep the row and retry its exact generation; never fire without a claim.
			if (_pending.get(wireTopic) === entry && entry.epoch === _alarmEpoch) {
				entry.retryAt = monotonicNow() + _alarmPollMs;
				_schedule(wireTopic, entry, _watchAlarmClock());
			}
			return;
		}
		if (!claimed || !Number.isSafeInteger(claimed.attempt) || claimed.attempt < 1) {
			if (_pending.get(wireTopic) === entry) _pending.delete(wireTopic);
			_releaseTopic(wireTopic);
			return;
		}
		attempt = claimed.attempt;
	}
	if (_pending.get(wireTopic) === entry) _pending.delete(wireTopic);
	_releaseTopic(wireTopic);

	// Misfire policy: with `misfireMs` set, an alarm firing later than its
	// deadline plus the threshold is dropped instead of run - AFTER the claim,
	// so the durable row is still consumed (a stale alarm is spent, not
	// re-fired forever). Default (unset) keeps fire-when-late: "fire ASAP" is
	// a valid intent for a merely-delayed timer.
	const firedAt = _fireTime(entry.at, dueAt);
	const lateMs = firedAt - entry.at;
	if (typeof entry.misfireMs === 'number' && lateMs > entry.misfireMs) {
		_reportAlarmMisfire(wireTopic, lateMs, entry.misfireMs, false);
		_bgCount('alarm', 'skipped');
		if (entry.store) await _settleAlarm(entry.store, wireTopic, entry.generation, attempt, true);
		return;
	}

	const succeeded = await _outsideLocks(_invokeAlarm, wireTopic, entry.onAlarm, entry.meta, { at: entry.at, firedAt, lateMs, recovered: false, misfireMs: entry.misfireMs, generation: entry.generation ?? null, attempt });
	if (entry.store) await _settleAlarm(entry.store, wireTopic, entry.generation, attempt, succeeded);
}

async function _settleAlarm(store, wireTopic, generation, attempt, succeeded) {
	if (!store || attempt === null) return;
	try {
		if (succeeded) await store.complete(wireTopic, generation, attempt);
		else await store.fail(wireTopic, generation, attempt, { errorClass: 'handler', failedAt: wallEpoch() });
	} catch {
		// claim already retained the execution. A failed acknowledgement or failure
		// annotation never triggers another callback. An unacknowledged completion
		// may already have removed the record, so operators inspect before retrying.
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.alarm',
			event: 'alarm.execution.retained', severity: 'error', dataClass: 'operational',
			message: 'An alarm execution outcome could not be confirmed; inspect retained executions before retrying.',
			attributes: { outcome: succeeded ? 'completed' : 'failed' }
		});
	}
}

function _alarmTenant(wireTopic, meta) {
	const tenantId = meta?.tenantId == null ? null : _validTenantId(meta.tenantId);
	if (_isSharedTopic(wireTopic)) {
		if (tenantId !== null) {
			throw new LiveError('VALIDATION', '[svelte-realtime] alarm tenant metadata must be null for a shared wire topic');
		}
		return null;
	}
	if (!_topicInTenant(tenantId, wireTopic)) {
		throw new LiveError('VALIDATION', '[svelte-realtime] alarm tenant metadata must match its wire topic');
	}
	return tenantId;
}

/**
 * Build a fresh ws-less server ctx for the room and run its `onAlarm`. Shared by
 * the precise in-memory timer (`_fire`) and the cross-restart recovery poll
 * (`_pollAlarms`); the caller has already claimed the alarm (one-shot / store
 * claim) and owns in-flight accounting through callback completion. This helper
 * reconstructs ctx and isolates handler errors, like a cron tick.
 * @param {string} wireTopic
 * @param {Function} onAlarm
 * @param {AlarmMeta | null} meta
 * @param {{ at: number, firedAt: number, lateMs: number, recovered: boolean, misfireMs?: number, generation?: string | null, attempt?: number | null } | null} fire
 *   Fire-time visibility surfaced to the handler as `ctx.alarm`: the scheduled
 *   deadline, when it actually ran, how late that is, and whether the recovery
 *   poll (not the precise in-memory timer) fired it. Without this, a restart-
 *   recovered alarm running hours late is indistinguishable from an on-time one.
 */
async function _invokeAlarm(wireTopic, onAlarm, meta, fire = null) {
	const platform = state.cronPlatform;
	if (!platform) {
		if (_IS_DEV && !_alarmPlatformWarnFired) {
			_alarmPlatformWarnFired = true;
			console.warn('[svelte-realtime] alarm fired but no platform captured. Wire setCronPlatform(platform) from your hooks.ws.js init({ platform }) hook.');
		}
		_bgCount('alarm', 'skipped');
		return false;
	}

	_bgInflight('alarm', 1);
	const startedAt = _bgClock();
	/** @type {'ok' | 'error'} */
	let outcome = 'error';
	try {
		const _h = _getCtxHelpers(platform);
		// Fresh ws-less server ctx (the room may be empty), exactly like a cron tick.
		const ctx = _buildPersistedCtx(platform, _h, _alarmTenant(wireTopic, meta));
		if (meta?.path) ctx[CALL_PATH] = meta.path + '//alarm';
		// Room-scope ctx.publish to the firing room's WIRE topic (already
		// tenant-scoped), so onAlarm publishes to its own room with `ctx.publish(event,
		// data)` - the same room-action ergonomic. Route through `_publishWire` (the
		// raw, non-prefixing publish for a topic that is ALREADY a wire topic) so a
		// pathological tenant resolver cannot double-prefix the already-scoped topic.
		const publish = (event, data) => ctx._publishWire(wireTopic, event, data, { seq: false });
		ctx.publish = publish;
		// Re-bind the alarm helpers so onAlarm can re-arm (TTL refresh from inside the
		// handler) or cancel its own room's alarm - carrying the same resolver meta so
		// a re-armed alarm stays recoverable across a restart, and the same misfire
		// policy so a re-armed alarm keeps it.
		_bindAlarmCtx(ctx, { wireTopic, onAlarm, alarmId: meta ? meta.alarmId : undefined, path: meta ? meta.path : undefined, tenantId: meta ? meta.tenantId : undefined, misfireMs: fire ? fire.misfireMs : undefined });
		if (fire) {
			ctx.alarm = Object.freeze({ at: fire.at, firedAt: fire.firedAt, lateMs: fire.lateMs, recovered: fire.recovered,
				generation: fire.generation ?? null, attempt: fire.attempt ?? 1,
				idempotencyKey: fire.generation ? JSON.stringify([wireTopic, fire.generation]) : null });
		}
		const parentTrace = _normalizeAlarmTraceContext(meta?.traceContext);
		const trace = platform?.trace;
		ctx.traceContext = null;
		const runInDetachedScope = (fn) => (typeof trace?.withContext === 'function' ? trace.withContext(null, fn) : fn());
		if (trace?.enabled && typeof trace.run === 'function') {
			const runSpan = () => trace.run('realtime.alarm', {
				kind: 'consumer',
				parent: parentTrace,
				attributes: { 'rpc.system': 'svelte-realtime', 'realtime.alarm.recovered': Boolean(fire?.recovered) }
			}, () => {
				let active = null;
				if (typeof trace.current === 'function') {
					try { active = trace.current(); } catch {}
				}
				ctx.traceContext = active ?? parentTrace;
				return onAlarm(ctx);
			});
			await (parentTrace ? runSpan() : runInDetachedScope(runSpan));
		} else if (parentTrace) {
			ctx.traceContext = parentTrace;
			if (typeof trace?.withContext === 'function') {
				await trace.withContext(parentTrace, () => onAlarm(ctx));
			} else {
				await onAlarm(ctx);
			}
		} else {
			await runInDetachedScope(() => onAlarm(ctx));
		}
		outcome = 'ok';
		return true;
	} catch (err) {
		_report(state, 'serverErrorHandler', wireTopic, err);
		emitOperationalEvent({
			source: 'svelte-realtime',
			component: 'server.alarm',
			event: 'alarm.execution.failed',
			severity: 'error',
			dataClass: 'operational',
			message: 'An alarm handler failed; the scheduler remains active.',
			attributes: { errorClass: 'handler', durable: !!fire?.generation }
		});
		return false;
	} finally {
		_bgInflight('alarm', -1);
		_bgDone('alarm', startedAt, outcome);
	}
}

/**
 * Recovery poll: the leader sweeps the durable store for alarms whose deadline has
 * passed but whose owning instance never fired them (it restarted/crashed before
 * its in-memory timer ran, so no `_pending` entry exists anywhere). For each, it
 * re-resolves `onAlarm` from the registry by the persisted RPC path, claims the row
 * atomically, and fires. Generations still live in `_pending` are skipped - the
 * owner's precise timer fires those. Mirrors `cron-engine._tickCron`'s leader gate + lazy
 * resolution + in-flight drain.
 */
export async function _pollAlarms() {
	if (_isShuttingDown()) return;
	_enterInFlight();
	try { await _pollAlarmRows(); }
	finally { _exitInFlight(); }
}

function _canRecoverAlarms() {
	const leader = state.alarmLeader;
	if (leader === null) return true;
	try { return _plainValue(leader(), 'leader'); }
	catch (err) {
		_reportLeaderFailure(err, true);
		return false;
	}
}

/** Checked before awaiting, so a poll without lazy modules stays synchronous here. */
function _hasLazyDeclarations() {
	for (const entry of registry.values()) if (/** @type {any} */ (entry)?.__lazy) return true;
	return false;
}

/**
 * Load every live module that nobody has used on this worker yet. A stream can
 * have moved to another path, and two of them can share an alarm id, so the
 * path of the row alone is not enough. A module that fails or does not finish
 * loading is reported once and must not hold up the alarms of the others.
 */
async function _loadLazyDeclarations() {
	/** @type {Set<string>} */
	const skip = new Set();
	// The iterator also visits entries registered while a module loads.
	for (const [path, value] of registry) {
		const entry = /** @type {any} */ (value);
		if (!entry?.__lazy) continue;
		const module = modulePathFor(path);
		if (skip.has(module)) continue;
		if (_alarmHungLoaders.has(entry)) { skip.add(module); continue; }
		const load = /** @type {(path: string) => Promise<any>} */ (_resolveRegistryEntry)(path);
		let timer;
		try {
			await Promise.race([load, new Promise((_, reject) => {
				timer = setTimer(() => {
					// Later polls do not wait for it again until it settles.
					_alarmHungLoaders.add(entry);
					const settled = () => { _alarmHungLoaders.delete(entry); };
					load.then(settled, settled);
					reject(new Error('The module did not finish loading.'));
				}, _ALARM_LOAD_MS);
			})]);
			_alarmFailedModules.delete(module);
		} catch (error) {
			skip.add(module);
			if (_alarmFailedModules.get(module) !== entry) {
				_alarmFailedModules.set(module, entry);
				emitRuntimeFailure({
					component: 'server.alarm', event: 'alarm.lazy.failed', severity: 'error',
					message: 'A lazy live module failed to load during alarm recovery. Its alarms were retained.'
				}, { path, error });
			}
		} finally { clearTimer(timer); }
		if (_isShuttingDown() || _isHmrReloading()) return;
	}
}

async function _pollAlarmRows() {
	if (_isShuttingDown()) return;
	const store = _alarmStore;
	if (!store || typeof store.due !== 'function') return;
	const sweep = _alarmSweep;
	const epoch = _alarmEpoch;
	// Drain deferred reactive/cron/room-action registrations before recovery.
	if (!_isLazyResolved()) {
		try { await _resolveAllLazy(); }
		catch (err) {
			emitRuntimeFailure({
				component: 'server.alarm', event: 'alarm.lazy.failed', severity: 'error',
				message: 'A lazy live module failed to load during alarm recovery. This poll was skipped.'
			}, { error: err });
			return;
		}
	}

	// Keep the cutoff across ticks so newly due alarms cannot keep extending
	// the tail while earlier rows wait for the next sweep.
	let pollNow = sweep.cutoff ?? wallEpoch();
	// Rows that came due since then would wait one more poll, so a resumed sweep
	// reads on to them once. The next poll must start at the head after that, or
	// if the store ignores the cursor.
	let extend = sweep.cutoff !== undefined;
	let carry = true;
	/** @type {Set<string>} */
	const seen = new Set();
	let cursor = sweep.after;
	const maxPages = 50;
	let loadedRevision = -1;

	let page = 0;
	pages: for (; page < maxPages; page++) {
		if (_isShuttingDown() || _isHmrReloading() || _alarmStore !== store || epoch !== _alarmEpoch) return;
		if (!_canRecoverAlarms()) break;
		if (_alarmSweep !== sweep) return;
		let due;
		try {
			due = cursor ? await store.due(pollNow, { after: cursor }) : await store.due(pollNow);
		} catch (err) {
			emitRuntimeFailure({
				component: 'server.alarm', event: 'alarm.due.failed', severity: 'error',
				message: 'The alarm store failed to list due alarms. This recovery poll was skipped.'
			}, { error: err });
			break;
		}
		if (!Array.isArray(due) || due.length === 0) {
			if (!extend) break;
			extend = carry = false;
			pollNow = wallEpoch();
			continue;
		}

		/** @type {{ fireAt: number, topic: string } | null} */
		let nextCursor = null;

		for (const row of due) {
			if (_isShuttingDown() || _isHmrReloading() || epoch !== _alarmEpoch) return;
			const wireTopic = row && row.topic;
			const rowAt = typeof row?.at === 'number' && Number.isFinite(row.at) ? row.at : null;
			if (typeof wireTopic === 'string' && wireTopic.length > 0 && rowAt !== null) {
				const seenKey = rowAt + '\0' + wireTopic;
				if (seen.has(seenKey)) {
					carry = false;
					continue;
				}
				seen.add(seenKey);
				nextCursor = { fireAt: rowAt, topic: wireTopic };
			} else if (typeof wireTopic === 'string') {
				const seenKey = 'na\0' + wireTopic + '\0' + String(row?.generation ?? '');
				if (seen.has(seenKey)) continue;
				seen.add(seenKey);
			}
			if (typeof wireTopic !== 'string' || !_validGeneration(row.generation)) continue;
			// The owner's live timer fires this one precisely - don't race it from the poll.
			const local = _pending.get(wireTopic);
			if (local?.store === store && local.generation === row.generation) continue;
			const meta = (row && row.meta) || null;
			// Invalid persisted scope must never consume a row or run in another tenant.
			try { _alarmTenant(wireTopic, meta); }
			catch { continue; }
			if (rowAt !== null && wallEpoch() < rowAt) continue;
			// Only an alarm that another worker left behind gets here.
			if (loadedRevision !== state.registrationRevision) {
				const lazy = _hasLazyDeclarations();
				if (lazy) await _loadLazyDeclarations();
				loadedRevision = state.registrationRevision;
				if (lazy) {
					if (_isShuttingDown() || _isHmrReloading() || epoch !== _alarmEpoch) return;
					const current = _pending.get(wireTopic);
					if (current?.store === store && current.generation === row.generation) continue;
				}
			}
			const path = meta && meta.path;
			const alarmId = meta && meta.alarmId;
			let fn;
			let duplicateId = false;
			if (typeof alarmId === 'string') {
				for (const raw of registry.values()) {
					const candidate = /** @type {any} */ (raw)?.__lazy ? /** @type {any} */ (raw).__loaded : raw;
					const options = /** @type {any} */ (candidate)?.__streamOptions?.alarm;
					if (!options || options.id !== alarmId) continue;
					if (fn && fn !== candidate) { duplicateId = true; break; }
					fn = candidate;
				}
			}
			// Rows written before stable ids were staged have no alarmId and keep
			// their legacy path resolver. Once a row carries an id, that identity is
			// authoritative: falling back to a reused path when the id is absent in
			// this release could execute retained work in the wrong handler.
			if (typeof alarmId !== 'string' && typeof path === 'string') {
				const raw = registry.get(path);
				fn = /** @type {any} */ (raw)?.__lazy ? /** @type {any} */ (raw).__loaded : raw;
			}
			const alarmOpts = fn && /** @type {any} */ (fn).__streamOptions
				&& /** @type {any} */ (fn).__streamOptions.alarm;
			const onAlarm = alarmOpts && alarmOpts.onAlarm;
			// Never consume an alarm this release cannot resolve. That preserves the row
			// for a compatible worker or rollback instead of turning a path rename into
			// silent data loss. The incident/release runbook owns terminal disposition.
			if (duplicateId || typeof onAlarm !== 'function') {
				const identity = typeof alarmId === 'string' ? 'id:' + alarmId : 'path:' + String(path);
				if (_alarmUnresolvedWarned.size < _MAX_UNRESOLVED_WARNINGS && !_alarmUnresolvedWarned.has(identity)) {
					_alarmUnresolvedWarned.add(identity);
					emitOperationalEvent({
						source: 'svelte-realtime',
						component: 'server.alarm',
						event: 'alarm.recovery.unresolved',
						severity: 'error',
						dataClass: 'code',
						message: 'A durable alarm could not be resolved by this release and was retained.',
						attributes: {
							alarmId: alarmId ?? null,
							path: path ?? null,
							reason: duplicateId ? 'duplicate-id'
								: typeof alarmId === 'string' ? 'missing-id' : 'missing-handler'
						}
					});
				}
				continue;
			}
			// Claim only after a unique resolver exists. The atomic transition arbitrates
			// the recovery poll against the precise timer and other workers.
			const at = rowAt;
			const dueAt = wallEpoch();
			if (at !== null && dueAt < at) continue;
			// A page belongs to its original store, but the worker can lose
			// leadership while awaiting due(), a claim or an earlier handler.
			if (!_alarmStore || !_canRecoverAlarms()) break pages;
			let claimed;
			try { claimed = await store.claim(wireTopic, row.generation); }
			catch { continue; }
			if (!claimed || !Number.isSafeInteger(claimed.attempt) || claimed.attempt < 1) continue;
			// Misfire policy on the recovery path: the stream's declared threshold is
			// re-resolved from the registry (the persisted row stays policy-free). The
			// claim above already consumed the row, so a skipped stale alarm is spent.
			const firedAt = _fireTime(at, dueAt);
			const lateMs = at !== null ? firedAt - at : 0;
			const misfireMs = typeof alarmOpts.misfireMs === 'number' ? alarmOpts.misfireMs : undefined;
			if (at !== null && misfireMs !== undefined && lateMs > misfireMs) {
				_reportAlarmMisfire(wireTopic, lateMs, misfireMs, true);
				_bgCount('alarm', 'skipped');
				await _settleAlarm(store, wireTopic, row.generation, claimed.attempt, true);
				continue;
			}
			const succeeded = await _invokeAlarm(wireTopic, onAlarm, meta, { at: at !== null ? at : firedAt, firedAt, lateMs, recovered: true, misfireMs, generation: row.generation, attempt: claimed.attempt });
			await _settleAlarm(store, wireTopic, row.generation, claimed.attempt, succeeded);
		}

		if (!nextCursor) break;
		cursor = nextCursor;
	}
	if (_alarmSweep === sweep) {
		_alarmSweep = carry && page === maxPages ? { after: cursor, cutoff: pollNow } : {};
	}
}

/** Start the recovery poll (idempotent). Only meaningful when a store with `due` is wired. */
function _ensureAlarmPoll() {
	if (_alarmPollTimer) return;
	const poll = () => { _afterInit(_pollAlarms).catch(() => {}); };
	_alarmPollTimer = setIntervalTimer(poll, _alarmPollMs);
	if (_alarmPollTimer && _alarmPollTimer.unref) _alarmPollTimer.unref();
	// A short startup tick so a freshly-(re)started leader recovers overdue orphans
	// promptly instead of waiting a full poll interval.
	_alarmStartupTimer = setTimer(poll, 1000);
	if (_alarmStartupTimer && _alarmStartupTimer.unref) _alarmStartupTimer.unref();
}

/** Stop the recovery poll (clears both timers). */
function _clearAlarmPoll(resetSweep = true) {
	if (resetSweep) _alarmSweep = {};
	if (_alarmPollTimer) { clearIntervalTimer(_alarmPollTimer); _alarmPollTimer = null; }
	if (_alarmStartupTimer) { clearTimer(_alarmStartupTimer); _alarmStartupTimer = null; }
}

/**
 * Rearm pending alarm timers (and recovery poll) after a dev lifecycle reload
 * clears the shutdown gate. An alarm whose timer fired while the gate was up
 * returned early leaving a spent timer in `_pending`; re-scheduling here fires
 * overdue alarms on the next tick and restores future deadlines.
 * @internal
 */
export function _resumeAlarms() {
	_stopAlarmClock();
	if (_pending.size > 0) _rescheduleAlarms(_watchAlarmClock());
	if (_alarmStore && typeof _alarmStore.due === 'function') {
		_ensureAlarmPoll();
	}
}

/** Stop the recovery poll and clock checks on graceful shutdown. @internal */
export function _stopAlarmPoll() {
	_clearAlarmPoll();
	_stopAlarmClock();
}

/**
 * Reset all alarms (clears timers + the pending map + warn-once flags). Tests +
 * HMR. The store + leader config are user-provided refs captured once per process,
 * so they are intentionally NOT cleared (mirrors `_clearCron`).
 * @internal
 */
export function _resetAlarms() {
	_alarmEpoch++;
	_mutations.clear();
	_reservedTopics.clear();
	for (const e of _pending.values()) clearTimer(e.timer);
	_pending.clear();
	_clearAlarmPoll();
	_stopAlarmClock();
	_alarmPlatformWarnFired = false;
	_alarmDueWarnFired = false;
	_alarmUnresolvedWarned.clear();
	_alarmFailedModules.clear();
	_alarmHungLoaders.clear();
}

/**
 * Read-only introspection: count of pending alarms (mirrors `_cronIntrospect`).
 * @returns {{ pending: number }}
 */
export function _alarmIntrospect() {
	return { pending: _pending.size };
}
