// @ts-check
import { setIntervalTimer, clearIntervalTimer, monotonicNow } from '../shared/runtime.js';
import { state } from './state.js';
import { _reactiveDepth, _stack } from './reactive-hops.js';
import { _leaveLocks, _mayHoldLock } from './lock-signal.js';
import { _bgDone, _bgCount, _bgTotals, _bgChanged, _bgQueuedAt, _bgQueueWaiting, _bgQueueIdle } from './background-metrics.js';
import { _report } from './reporter.js';

// Bounded execution for work a publish schedules off its own path: effect
// handlers and outbound webhook deliveries. Each effect and each outbound
// webhook owns one lane. A lane runs at most `maxConcurrent` jobs and holds at
// most `maxQueued` more in FIFO order; a job past both limits overflows and is
// never started. Without a lane, a handler that stalls (a slow query, a hung
// HTTP endpoint) turns every later publish into one more pending promise and
// one more held payload, with no limit.
//
// A job is admitted in a microtask after its publish, so the publish path pays
// one scheduled callback. A job that finishes synchronously gives its slot
// back at once; only work that is still pending holds a slot, so a burst of
// fast handlers never queues.
//
// A pending job holds its slot for at most the lane's `timeoutMs`. Instead of
// one timer per job, a lane that has pending jobs ticks four times per
// timeout; each job remembers the tick it started in, and a tick releases the
// slots of every job that started five or more ticks earlier. A job is so
// released between `timeoutMs` and 1.25 x `timeoutMs` after it started, and
// starting one costs a counter, not a timer.
//
// A released job keeps running: nothing can stop a handler. Released jobs
// count against a total of twice `maxConcurrent` jobs alive, so a lane whose
// jobs never settle stops starting jobs until one settles; its queue and then
// its overflow report that. An abandoned job that settles frees its place and
// changes nothing else.
//
// A graceful stop waits for the jobs that are there when it begins and for
// those they cause, but not for jobs that other servers' events start
// meanwhile. Every job therefore carries the number of the stop round it was
// submitted in. A stop opens a new round: jobs of an older round are awaited,
// and a job submitted from the async frame of an awaited job joins that older
// round.

let _round = 0;
let _stopping = false;
/** Calls that wait for the first time and so have no async frame to carry their round: the lane or the run of each. */
export const _unframed = new Set();

/** Lanes that take part in the wait of the current stop. @type {Set<WorkLane>} */
const _awaitedLanes = new Set();

/**
 * Replay writes that have no answer yet.
 * @type {Set<{ round: number, at: number }>}
 */
const _writes = new Set();

/** @returns {{ round: number, at: number }} the write, for `_endWrite` */
export function _beginWrite() {
	const write = { round: _workRound(), at: monotonicNow() };
	_writes.add(write);
	return write;
}

/** @param {{ round: number, at: number }} write */
export function _endWrite(write) {
	_writes.delete(write);
}

/** Replay writes the current stop still waits for. One that is as old as an effect may get is given up. */
export function _awaitedWrites() {
	if (_writes.size === 0) return 0;
	const oldest = monotonicNow() - EFFECT_TIMEOUT_MS;
	let writes = 0;
	for (const write of _writes) if (write.round < _round && write.at > oldest) writes++;
	return writes;
}

/** The round of work submitted now. */
export function _workRound() {
	if (!_stopping) return _round;
	const frame = _reactiveDepth.getStore();
	if (frame !== undefined && frame.active) return frame.round < _round ? _round - 1 : _round;
	// It may come from a call without a frame, and that one ran before the stop.
	return _unframed.size > 0 ? _round - 1 : _round;
}

/**
 * Whether a call needs an async frame of its own: when it may still run after an
 * `await`, when a stop has to know what it causes, and when the frame around it
 * would otherwise count for the timers that it leaves behind.
 * @param {boolean | undefined} answersLater
 */
export function _needsFrame(answersLater) {
	return answersLater !== false || _stopping || _reactiveDepth.getStore()?.active === true;
}

/** Whether a running stop waits for work of `round`. @param {number} round */
export function _isAwaited(round) {
	return _stopping && round < _round;
}

/** The round of work that a stop waits for, or that of any new work. @param {boolean} awaited */
export function _roundFor(awaited) {
	return awaited && _stopping ? _round - 1 : _round;
}

/**
 * Open a stop round. The jobs in `lanes` that run or wait now are awaited;
 * jobs past their deadline have given their slot back and are not.
 * @param {Iterable<WorkLane>} lanes
 */
export function _beginStopRound(lanes) {
	_round++;
	_stopping = true;
	for (const lane of lanes) {
		lane.awaited = lane.active + lane.queue.length - lane.head;
		lane.awaitedByTick = lane.pendingByTick && lane.pendingByTick.slice();
		_awaitedLanes.add(lane);
	}
}

/** Jobs the current stop still waits for. */
export function _awaitedJobs() {
	let jobs = 0;
	for (const lane of _awaitedLanes) jobs += lane.awaited;
	return jobs;
}

/** Close the stop round. Returns the lanes with awaited jobs left. */
export function _endStopRound() {
	const left = [];
	for (const lane of _awaitedLanes) if (lane.awaited > 0) left.push({ kind: lane.kind, path: lane.id, calls: lane.awaited });
	_awaitedLanes.clear();
	_stopping = false;
	return left;
}

/** @param {WorkLane} lane @param {number} round */
function _countAwaited(lane, round) {
	if (round < _round && _awaitedLanes.has(lane)) lane.awaited++;
}

/** @param {WorkLane} lane @param {number} round @param {number} tick */
function _awaitedDone(lane, round, tick) {
	if (round >= _round || !_awaitedLanes.has(lane)) return;
	lane.awaited--;
	if (tick >= 0) /** @type {Int32Array} */ (lane.awaitedByTick)[tick & (_TICK_RING - 1)]--;
}

/** Default limits for `live.effect`: high enough that a small app never meets them. */
export const EFFECT_MAX_CONCURRENT = 32;
export const EFFECT_MAX_QUEUED = 10000;
export const EFFECT_TIMEOUT_MS = 30000;
/**
 * Default limits for `live.webhooks.outbound`, per webhook. A delivery holds
 * its slot through its retries, so throughput is `maxConcurrent` divided by
 * the delivery time: 64 slots carry 128 events/s to an endpoint that answers
 * in 500 ms. Only the leader delivers when one is configured, so this is the
 * ceiling of the whole cluster.
 */
export const WEBHOOK_MAX_CONCURRENT = 64;
export const WEBHOOK_MAX_QUEUED = 10000;

/**
 * What a lane's `run` returns, or resolves to, for a job that failed after
 * reporting its own error. No value a handler returns can equal it.
 */
export const LANE_FAILED = Symbol('lane-failed');
/** A job deliberately skipped before its first attempt. */
export const LANE_SKIPPED = Symbol('lane-skipped');

/** @param {unknown} value */
function _jobResult(value) {
	if (value === LANE_FAILED) return 'error';
	return value === LANE_SKIPPED ? 'skipped' : 'ok';
}

/** Queue slots consumed at the front before the backing array is compacted. */
const _COMPACT_AT = 1024;

/** Deadline ticks per `timeoutMs`, and the tick age at which a pending job is released. */
const _TICKS_PER_TIMEOUT = 4;
const _EXPIRE_AFTER_TICKS = _TICKS_PER_TIMEOUT + 1;
/** Pending-job counts are kept per start tick in a ring this large (a power of two above the live span). */
const _TICK_RING = 8;
/** The largest delay a timer accepts. */
const _MAX_TIMEOUT_MS = 2147483647;
/** The shortest deadline: its ticks stay well above a timer's granularity. */
const _MIN_TIMEOUT_MS = 100;

/**
 * @typedef {object} WorkLane
 * @property {'effect' | 'webhook'} kind
 * @property {string} [id] - the owning registration path, for reports
 * @property {number} maxConcurrent
 * @property {number} maxQueued
 * @property {'reject' | 'coalesce'} overflow
 * @property {boolean} metered - false for framework-internal watchers kept out of the app's series
 * @property {{ inflight: number, queued: number }} totals - the counts the lane adds to: its kind's, or its own when not metered
 * @property {(a: any, b: any, c: any, d: any) => any} run - returns `LANE_FAILED` (or a promise of it) when the job failed
 * @property {import('node:async_hooks').AsyncLocalStorage<{ depth: number, active: boolean, round: number }>} [effectScope]
 * @property {boolean | undefined} answersLater - whether a job has ever returned a promise; undefined before the first answer
 * @property {((err: unknown) => void) | undefined} onError - hears a throw from `run` or the rejection of a promise it returned
 * @property {(lane: WorkLane, a: any, b: any, c: any, d: any) => void} [onReject]
 * @property {(lane: WorkLane, rejected: number) => void} [onOverflowEnded]
 * @property {(lane: WorkLane, released: number) => void} [onTimeout]
 * @property {number} timeoutMs - how long a pending job may hold its slot; Infinity for no limit
 * @property {number} active - jobs holding a slot
 * @property {number} abandoned - jobs released at their deadline that are still running
 * @property {number} limit - how many slots may be held now: maxConcurrent, or fewer while abandoned jobs fill the 2 x maxConcurrent alive total
 * @property {Array<(go: boolean) => void>} queue - waiting jobs, as the resolvers of their waits
 * @property {number[]} since - when each waiting job was queued (monotonic ms, 0 while metrics are off), aligned with `queue`
 * @property {number} head
 * @property {number} rejected - jobs rejected in the current overflow episode
 * @property {number} resumeDepth - the queue depth at or below which an overflow episode ends
 * @property {number} pending - running jobs that returned a promise, while timeoutMs is finite
 * @property {Int32Array | null} pendingByTick - `pending` split by start tick, indexed by tick % _TICK_RING
 * @property {number} tick
 * @property {number} releasedThrough - the newest start tick whose jobs were released
 * @property {any} ticker
 * @property {{ tick: number, round: number, ok: (v: unknown) => void, err: (e: unknown) => void } | null} shared - settlement handlers shared by untimed jobs of one tick and round
 * @property {number} awaited - jobs that the current stop waits for
 * @property {Int32Array | null} awaitedByTick - the pending ones among them by start tick, like `pendingByTick`
 */

/**
 * @param {'effect' | 'webhook'} kind
 * @param {{ maxConcurrent: number, maxQueued: number, overflow?: 'reject' | 'coalesce', metered?: boolean, timeoutMs?: number }} limits
 * @param {(a: any, b: any, c: any, d: any) => any} run - starts one job from its submitted arguments; a returned promise holds its slot until it settles. `LANE_FAILED` counts an error and `LANE_SKIPPED` counts work skipped before its first attempt.
 * @param {{ onError?: (err: unknown) => void, onReject?: (lane: WorkLane, a: any, b: any, c: any, d: any) => void, onOverflowEnded?: (lane: WorkLane, rejected: number) => void, onTimeout?: (lane: WorkLane, released: number) => void }} [hooks]
 *   `onError` hears a throw from `run` or the rejection of a promise it
 *   returned (the job then counts as an error); `onReject` hears each rejected job (`lane.rejected` is 1 for the first of
 *   an overflow episode); `onOverflowEnded` hears when the episode ends, with
 *   its count of rejections; `onTimeout` hears each deadline tick that
 *   released pending jobs, with their count.
 * @returns {WorkLane}
 */
export function _createLane(kind, limits, run, hooks = {}) {
	/** @type {WorkLane} */
	const lane = {
		kind,
		maxConcurrent: limits.maxConcurrent,
		maxQueued: limits.maxQueued,
		overflow: limits.overflow || 'reject',
		metered: limits.metered !== false,
		totals: limits.metered !== false ? _bgTotals(kind) : { inflight: 0, queued: 0 },
		run,
		answersLater: undefined,
		onError: hooks.onError,
		onReject: hooks.onReject,
		onOverflowEnded: hooks.onOverflowEnded,
		onTimeout: hooks.onTimeout,
		timeoutMs: limits.timeoutMs ?? Infinity,
		active: 0,
		abandoned: 0,
		limit: limits.maxConcurrent,
		queue: [],
		since: [],
		head: 0,
		rejected: 0,
		resumeDepth: Math.floor(limits.maxQueued / 2),
		pending: 0,
		pendingByTick: null,
		tick: 0,
		releasedThrough: -1,
		ticker: null,
		shared: null,
		awaited: 0,
		awaitedByTick: null
	};
	if (_stopping && lane.metered) _awaitedLanes.add(lane);
	return lane;
}

/**
 * Validate a lane limit option. `Infinity` is the explicit opt-out.
 * @param {string} where
 * @param {string} name
 * @param {unknown} value
 * @param {number} min
 */
export function _validateLaneLimit(where, name, value, min) {
	if (value === undefined || value === Infinity) return;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
		throw new Error('[svelte-realtime] ' + where + ': ' + name + ' must be an integer >= ' + min + ' (or Infinity)');
	}
}

/**
 * Validate a lane deadline option: an integer of milliseconds from
 * `_MIN_TIMEOUT_MS` to what a timer can hold, or `Infinity` for no deadline.
 * @param {string} where
 * @param {unknown} value
 */
export function _validateLaneTimeout(where, value) {
	if (value === undefined || value === Infinity) return;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < _MIN_TIMEOUT_MS || value > _MAX_TIMEOUT_MS) {
		throw new Error('[svelte-realtime] ' + where + ': timeoutMs must be an integer from ' + _MIN_TIMEOUT_MS + ' to ' + _MAX_TIMEOUT_MS + ' (or Infinity)');
	}
}

/**
 * Submit a job as up to four arguments for the lane's `run`, so the publish
 * path allocates nothing beyond the one scheduled callback. It is admitted in a
 * microtask, never on the caller's stack.
 * @param {WorkLane} lane
 * @param {any} a
 * @param {any} b
 * @param {any} c
 * @param {any} [d]
 * @param {number} [round]
 */
export function _laneSubmit(lane, a, b, c, d, round = _workRound()) {
	if (_mayHoldLock()) _resolved.then(() => { _leaveLocks(); _admit(lane, a, b, c, d, round); });
	else _resolved.then(() => _admit(lane, a, b, c, d, round));
}

/** One settled promise to schedule admissions on, instead of a new one per job. */
const _resolved = Promise.resolve();

/**
 * Start the job when a slot is free and nothing waits ahead of it, else queue
 * it, else apply the lane's overflow policy.
 * @param {WorkLane} lane
 * @param {any} a
 * @param {any} b
 * @param {any} c
 * @param {any} d
 * @param {number} round
 */
function _admit(lane, a, b, c, d, round) {
	const depth = lane.queue.length - lane.head;
	if (depth === 0 && lane.active < lane.limit) {
		lane.active++;
		lane.totals.inflight++;
		if (lane.metered) _bgChanged();
		if (_stopping) _countAwaited(lane, round);
		_start(lane, a, b, c, d, round);
		return;
	}
	if (depth < lane.maxQueued) {
		_wait(lane, a, b, c, d, round);
		lane.totals.queued++;
		if (lane.metered) _bgChanged();
		if (depth === 0 && lane.metered) _bgQueueWaiting(lane);
		return;
	}
	if (lane.overflow === 'coalesce' && depth > 0) {
		/** @type {(go: boolean) => void} */ (lane.queue.pop())(false);
		lane.since.pop();
		_wait(lane, a, b, c, d, round);
		_countOverflow(lane, 'coalesced');
		return;
	}
	lane.rejected++;
	_countOverflow(lane, 'rejected');
	if (lane.onReject) {
		try { lane.onReject(lane, a, b, c, d); } catch {}
	}
}

/**
 * Count one overflowed job under `result` in `svelte_realtime_background_total`.
 * @param {WorkLane} lane
 * @param {'rejected' | 'coalesced'} result
 */
function _countOverflow(lane, result) {
	if (lane.metered) _bgCount(lane.kind, result);
}

/**
 * Hold a job in the queue until a slot passes to it (`true`) or a coalesce
 * drops it (`false`). Waiting on a promise, rather than parking the job in a
 * plain entry, resumes the job in the async context of its publish (the
 * active trace, for one), not in that of the job whose settlement freed the
 * slot.
 * @param {WorkLane} lane
 * @param {any} a
 * @param {any} b
 * @param {any} c
 * @param {any} d
 * @param {number} round
 */
function _wait(lane, a, b, c, d, round) {
	if (_stopping) _countAwaited(lane, round);
	new Promise((resolve) => {
		lane.queue.push(resolve);
		lane.since.push(_bgQueuedAt());
	}).then((go) => {
		if (go) _start(lane, a, b, c, d, round);
		else if (_stopping) _awaitedDone(lane, round, -1);
	});
}

/**
 * @param {WorkLane} lane
 * @param {any} a
 * @param {any} b
 * @param {any} c
 * @param {any} d
 * @param {number} round
 */
function _start(lane, a, b, c, d, round) {
	if (!lane.effectScope) return _runJob(lane, a, b, c, d, round, false);
	// Enter only for admitted effects. Attach the normal settlement handlers
	// inside the same scope so each can retire its own chain without another
	// promise or a per-job closure.
	if (_needsFrame(lane.answersLater)) return lane.effectScope.run({ depth: d, active: true, round }, _runJob, lane, a, b, c, d, round, true);
	// An effect that has only ever answered at once is over before anything can
	// await, so the hop count on the stack is enough for it.
	const previous = _stack.depth;
	_stack.depth = d;
	try { _runJob(lane, a, b, c, d, round, false); }
	finally { _stack.depth = previous; }
}

/** @param {WorkLane} lane */
function _endEffect(lane) {
	const frame = lane.effectScope?.getStore();
	if (frame) frame.active = false;
}

/** A call that waited has settled. @param {WorkLane} lane @param {boolean} framed */
function _endFrame(lane, framed) {
	if (framed) _endEffect(lane);
	else _unframed.delete(lane);
}

/** @param {WorkLane} lane @param {any} a @param {any} b @param {any} c @param {any} d @param {number} round @param {boolean} framed whether the job has an async frame of its own */
function _runJob(lane, a, b, c, d, round, framed) {
	const startedAt = lane.metered && state.metricsInstruments ? monotonicNow() : 0;
	let result;
	/** @type {Promise<unknown> | null} */
	let promise = null;
	try {
		result = lane.run(a, b, c, d);
		// Promise.resolve can return a native promise with a custom then.
		// Only the built-in then may receive the lane's settlement callbacks.
		const then = result && result.then;
		if (typeof then === 'function') {
			promise = then === Promise.prototype.then ? Promise.resolve(result) : _adoptJob(result, then);
		}
	} catch (err) {
		if (framed) _endEffect(lane);
		_reportRejection(lane, err);
		if (_stopping) _awaitedDone(lane, round, -1);
		_settle(lane, startedAt, 'error');
		return;
	}
	if (promise) {
		const isFirst = lane.answersLater === false;
		if (!framed && lane.effectScope) _unframed.add(lane);
		lane.answersLater = true;
		const tick = lane.timeoutMs === Infinity ? -1 : _holdPending(lane, round);
		// An untimed job needs nothing of its own to settle, so jobs that start
		// in the same deadline tick share one pair of handlers and a pending job
		// allocates no closures.
		const h = startedAt || isFirst ? _handlers(lane, tick, startedAt, round, framed)
			: lane.shared && lane.shared.tick === tick && lane.shared.round === round ? lane.shared
			: (lane.shared = _handlers(lane, tick, 0, round, framed));
		try { Promise.prototype.then.call(promise, h.ok, h.err); }
		catch (error) { h.err(error); }
	} else {
		if (framed) _endEffect(lane);
		lane.answersLater ??= false;
		if (_stopping) _awaitedDone(lane, round, -1);
		_settle(lane, startedAt, _jobResult(result));
	}
}

/** @param {any} result @param {Function} then */
function _adoptJob(result, then) {
	return Promise.resolve({ then(resolve, reject) { Reflect.apply(then, result, [resolve, reject]); } });
}

/**
 * The settlement handlers of jobs that started in deadline tick `tick` (-1
 * when the lane has no deadline) at `startedAt` (0 when not timed).
 * @param {WorkLane} lane
 * @param {number} tick
 * @param {number} startedAt
 * @param {number} round
 * @param {boolean} framed
 * @returns {{ tick: number, round: number, ok: (v: unknown) => void, err: (e: unknown) => void }}
 */
function _handlers(lane, tick, startedAt, round, framed) {
	return {
		tick,
		round,
		ok: (v) => {
			_endFrame(lane, framed);
			if (tick < 0 || _releasePending(lane, tick)) {
				if (_stopping) _awaitedDone(lane, round, tick);
				_settle(lane, startedAt, _jobResult(v));
			} else _abandonedSettled(lane);
		},
		err: (e) => {
			_endFrame(lane, framed);
			_reportRejection(lane, e);
			if (tick < 0 || _releasePending(lane, tick)) {
				if (_stopping) _awaitedDone(lane, round, tick);
				_settle(lane, startedAt, 'error');
			} else _abandonedSettled(lane);
		}
	};
}

/**
 * Hand a job's failure to the lane's `onError`; a job released at its
 * deadline still reports how it failed.
 * @param {WorkLane} lane
 * @param {unknown} err
 */
function _reportRejection(lane, err) {
	_report(lane, 'onError', err);
}

/**
 * Count a pending job against the current deadline tick, starting the ticker
 * when the lane has none.
 * @param {WorkLane} lane
 * @param {number} round
 * @returns {number} the job's start tick
 */
function _holdPending(lane, round) {
	const ring = lane.pendingByTick || (lane.pendingByTick = new Int32Array(_TICK_RING));
	ring[lane.tick & (_TICK_RING - 1)]++;
	lane.pending++;
	if (_stopping && round < _round && _awaitedLanes.has(lane)) {
		(lane.awaitedByTick ??= new Int32Array(_TICK_RING))[lane.tick & (_TICK_RING - 1)]++;
	}
	if (!lane.ticker) {
		lane.ticker = setIntervalTimer(() => _deadlineTick(lane), lane.timeoutMs / _TICKS_PER_TIMEOUT);
		if (lane.ticker && lane.ticker.unref) lane.ticker.unref();
	}
	return lane.tick;
}

/**
 * A pending job settled. False when its slot was already released at its
 * deadline, so the settlement must change nothing.
 * @param {WorkLane} lane
 * @param {number} tick
 */
function _releasePending(lane, tick) {
	if (tick <= lane.releasedThrough) return false;
	/** @type {Int32Array} */ (lane.pendingByTick)[tick & (_TICK_RING - 1)]--;
	lane.pending--;
	return true;
}

/**
 * Advance the lane's deadline tick and release the slots of pending jobs past
 * their deadline. The ticker stops once nothing is pending.
 * @param {WorkLane} lane
 */
function _deadlineTick(lane) {
	const tick = ++lane.tick;
	const ring = /** @type {Int32Array} */ (lane.pendingByTick);
	let released = 0;
	for (let t = lane.releasedThrough + 1; t <= tick - _EXPIRE_AFTER_TICKS; t++) {
		const at = t & (_TICK_RING - 1);
		released += ring[at];
		ring[at] = 0;
		if (lane.awaitedByTick) {
			lane.awaited -= lane.awaitedByTick[at];
			lane.awaitedByTick[at] = 0;
		}
		// The first call that ever waited in a lane started in its first tick.
		if (t === 0) _unframed.delete(lane);
		lane.releasedThrough = t;
	}
	if (released) {
		lane.pending -= released;
		for (let i = 0; i < released; i++) _settle(lane, 0, 'timeout');
		if (lane.onTimeout) {
			try { lane.onTimeout(lane, released); } catch {}
		}
	}
	if (lane.pending === 0) {
		clearIntervalTimer(lane.ticker);
		lane.ticker = null;
	}
}

/**
 * @param {WorkLane} lane
 * @param {number} startedAt - 0 for a job that was not timed
 * @param {'ok' | 'error' | 'timeout' | 'skipped'} result
 */
function _settle(lane, startedAt, result) {
	if (lane.metered && state.metricsInstruments) _bgDone(lane.kind, startedAt, result);
	if (result === 'timeout') {
		// The handler runs on without its slot, so it stays in the running count.
		lane.abandoned++;
		_updateLimit(lane);
		lane.totals.inflight++;
	}
	if (lane.head < lane.queue.length && lane.active <= lane.limit) {
		// The slot passes straight to the next job.
		_dequeue(lane)(true);
		return;
	}
	lane.active--;
	lane.totals.inflight--;
	if (lane.metered) _bgChanged();
	if (lane.rejected && lane.queue.length - lane.head <= lane.resumeDepth) _overflowEnded(lane);
}

/**
 * An abandoned job settled: its place in the cap is free, and waiting jobs
 * may take the slots that frees.
 * @param {WorkLane} lane
 */
function _abandonedSettled(lane) {
	lane.abandoned--;
	_updateLimit(lane);
	lane.totals.inflight--;
	if (lane.metered) _bgChanged();
	while (lane.head < lane.queue.length && lane.active < lane.limit) {
		lane.active++;
		lane.totals.inflight++;
		_dequeue(lane)(true);
	}
}

/** @param {WorkLane} lane */
function _updateLimit(lane) {
	lane.limit = Math.max(0, Math.min(lane.maxConcurrent, 2 * lane.maxConcurrent - lane.abandoned));
}

/**
 * Take the job at the head of the queue.
 * @param {WorkLane} lane
 * @returns {(go: boolean) => void} its wait's resolver
 */
function _dequeue(lane) {
	const next = /** @type {(go: boolean) => void} */ (lane.queue[lane.head]);
	lane.queue[lane.head] = /** @type {any} */ (undefined);
	lane.since[lane.head++] = /** @type {any} */ (undefined);
	if (lane.head === lane.queue.length) {
		lane.queue.length = 0;
		lane.since.length = 0;
		lane.head = 0;
		if (lane.metered) _bgQueueIdle(lane);
	} else if (lane.head >= _COMPACT_AT && lane.head * 2 >= lane.queue.length) {
		lane.queue.splice(0, lane.head);
		lane.since.splice(0, lane.head);
		lane.head = 0;
	}
	lane.totals.queued--;
	if (lane.metered) _bgChanged();
	if (lane.rejected && lane.queue.length - lane.head <= lane.resumeDepth) _overflowEnded(lane);
	return next;
}

/**
 * End an overflow episode. It ends once the queue is back to half its limit,
 * not at the first free place: a handler that only just keeps up would
 * otherwise start and end an episode, and report both, on every job.
 * @param {WorkLane} lane
 */
function _overflowEnded(lane) {
	const rejected = lane.rejected;
	lane.rejected = 0;
	if (lane.onOverflowEnded) {
		try { lane.onOverflowEnded(lane, rejected); } catch {}
	}
}
