// @ts-check
import { serialize, deserialize } from 'node:v8';
import { _plainValue } from './plain-value.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { now as runtimeNow, wallEpoch, setTimer, clearTimer } from '../shared/runtime.js';
import { isPage } from '../shared/merge.js';
import { SOURCE_GAP_EVENT, isPlainObject, isValidSourceGapPayload } from '../shared/source-gap.js';
import { state, _derivedBySource, _effectBySource, _webhookOutBySource, _aggregateBySource, _aggregateByTopic, _watchedTopics, _dynamicDerivedByFn, _lazyWatchers, effectRegistry, webhookOutRegistry, aggregateRegistry, derivedRegistry, _topicWsCounts } from './state.js';
import { WATCHERS, _earlyReceivers, _erasedUntil, _eraseEarly, _keepEarly, _keepUntilGeneration, _reportLostEvents, _stopGenerationWait, _takeEarly } from './early-events.js';
import { _loadForEvents } from './lazy.js';
import { _getBus, _registerBusRelaySync, COALESCED_RELAY_AVAILABLE } from './bus.js';
import { releaseWatcherSource, refreshWatcherSources } from './watcher-sources.js';
import { _isReloading, _noteReloadEvent, _receiveList } from './reload-events.js';
import { _getCtxHelpers, _buildCtx } from './ctx.js';
import { _carriesLock, _outsideLocks } from './lock-signal.js';
import { _canDeferOptions, _publishRefusal, _reportDeferredPublish, _takeQueued } from './publish-guard.js';
import { CALL_PATH } from './registration.js';
import { _submitWebhookOut } from './webhook-out.js';
import { _currentHops, _reactiveDepth, _stack, mayBeWatched, _wireCopy } from './reactive-hops.js';
import { _createLane, _laneSubmit, _workRound, _isAwaited, _needsFrame, _unframed, EFFECT_MAX_CONCURRENT, EFFECT_MAX_QUEUED, EFFECT_TIMEOUT_MS } from './work-lane.js';
import { _bgClock, _bgDone, _bgInflight } from './background-metrics.js';
import { LiveError } from './live-error.js';
import { _resolveTenant, _resolveSurfaceTopic, _isTenancyEnabled } from './tenant.js';
import { _pageOf, _projectAndRedactOrDrop, _projectEvent, REDACT_DROP, _platformPublish, _platformTopics, _noteTopicPublish, _projecting, _projectingBatch, _projectingList, _projectNotify, _noteDelivered, UNSEQUENCED, _watchesSilence, _wait, HeldRow } from './publish-helpers.js';
import { heldPublishes } from './held-publishes.js';
import { _maybeReplayPublish } from './replay-routing.js';
import { _gateAggregate, _cohortAdd } from './differential-privacy.js';
import { _invalidateAggregateGeneration, _invalidateAggregatePublication, _advanceAggregateGeneration, _advanceLocalAggregateGeneration, _captureAggregateCoordinator, _missingAggregateGenerationStore } from './aggregate-generation.js';
import { _enumGates, _enumGateIntercept, _enumGateInterceptBatch } from './rooms-gate.js';
import { _isRoomTopic, _orderRoomFrame, _orderPlatform, _installLocalRoomPublish } from './room-order.js';
import { diagnosticErrorMessage, emitOperationalEvent, formatDiagnostic } from '../shared/diagnostic.js';
import { emitRuntimeFailure, printDevStack } from './runtime-failure.js';
import { _isRetiredLifecyclePlatform, _isShuttingDown } from './lifecycle.js';
import { _cancelRetry, _retriesFailure, _runTracked, _scheduleRetry, _trackFallback } from './breaker.js';
import { _derivedScope, _matchesDerivedScope } from './derived-topic.js';
import { _runtimeRandom, _localHlc } from './runtime-fallbacks.js';
import { hasPlatformCapability, NOTIFY_COALESCED } from './platform-contract.js';
import { _report } from './reporter.js';
import { _multiWorker, _relayingPublish } from './worker-sequence.js';

// Seam: the cron leader gate lives in server.js (configureCron). The webhook
// fan-out in fireWatchers consults it through this getter, injected at init.
let _cronLeaderGet = () => null;
// Seam: the tumbling boundary scheduler lives in server.js with the rest of the
// window registration; a window closed outside its timer re-arms through this.
let _scheduleBoundary = (/** @type {any} */ entry, /** @type {any} */ win) => {};
// Drain framework ownership when a derived subscriber no longer belongs to its scope.
let _releaseStream = (ws, topic, platform, fn, tenantId) => {};
// Seam: the global middleware chain lives in server.js. A per-argument derived
// recompute runs inside it with the selected subscriber's ctx.
let _runWithMiddleware = (/** @type {any} */ ctx, /** @type {() => any} */ handler) => handler();
export function installReactive(seams) {
	_cronLeaderGet = seams.cronLeader;
	_scheduleBoundary = seams.scheduleBoundary;
	_releaseStream = seams.releaseStream;
	_runWithMiddleware = seams.runWithMiddleware;
}

/**
 * Compute the public-facing state for one window. For lifetime/tumbling
 * windows this is just `_computeAggregateState(winState.state, reducers)`.
 * For sliding windows the per-bucket state is collapsed via each reducer's
 * `combine` first (oldest bucket first), then `compute` runs against the combined result.
 *
 * @param {any} winState
 * @param {Record<string, any>} reducers
 * @param {[string, any][]} [entries]
 * @returns {any}
 */
export function _computeWindowState(winState, reducers, entries = Object.entries(reducers)) {
	if (winState.type === 'sliding') {
		const merged = {};
		const { buckets, bucketIndex } = winState;
		for (const [field, r] of entries) {
			if (r.combine) {
				// The buckets are a ring, and the one after the current bucket is the
				// oldest. A combine where the order matters gets them oldest first.
				const slices = new Array(buckets.length);
				for (let i = 0, at = bucketIndex; i < slices.length; i++) {
					if (++at >= slices.length) at = 0;
					slices[i] = buckets[at]?.[field];
				}
				merged[field] = _plainValue(r.combine(...slices), 'live.aggregate: combine');
			} else if (r.init) {
				merged[field] = _plainValue(r.init(), 'live.aggregate: init');
			}
		}
		return _computeAggregateState(merged, reducers, entries);
	}
	return _computeAggregateState(winState.state, reducers, entries);
}

/**
 * Compute aggregate state including computed fields.
 * @param {any} state
 * @param {Record<string, any>} reducers
 * @param {[string, any][]} [entries]
 * @returns {any}
 */
export function _computeAggregateState(state, reducers, entries = Object.entries(reducers)) {
	const result = { ...state };
	for (const [field, r] of entries) {
		if (r.compute) {
			result[field] = _plainValue(r.compute(result), 'live.aggregate: compute');
		}
	}
	return result;
}

/** Copy state without retaining references to application-owned seeds. */
export function _copyAggregateState(value) {
	return deserialize(serialize(value));
}

/** Build a new reducer state; reset policy never lends an initializer's seed to reducers. */
export function _createAggregateState(reducers, forget) {
	const fresh = {};
	for (const [field, r] of Object.entries(reducers)) {
		if (r.init) fresh[field] = _plainValue(r.init(), 'live.aggregate: init');
	}
	// Unlike structuredClone, this copies buffer views and rejects raw shared
	// memory instead of keeping writable aliases. Functions also reject.
	return forget === 'reset' ? _copyAggregateState(fresh) : fresh;
}

/** The keys of an object that `_copyEventData` copies, null for one that stays the same object. @param {any} value */
export function _copiedKeys(value) {
	const plain = isPlainObject(value);
	if (!plain && Object.getPrototypeOf(value) !== Array.prototype) return null;
	const keys = Object.keys(value);
	const hidden = Object.getOwnPropertyNames(value).length - keys.length;
	return (plain ? hidden === 0 : hidden === 1 && keys.length === value.length) ? keys : null;
}

/**
 * Keep the data of an event that waits for its watcher: later changes to the
 * published object must not reach it. Plain objects and arrays are copied.
 * Anything else, a row with a hidden property included, stays the same object:
 * a copy would lose its methods, and with a `toJSON` the fields it leaves out.
 * @param {any} value
 * @param {Map<any, any>} [seen]
 * @returns {any}
 */
export function _copyEventData(value, seen = new Map()) {
	// V8 keeps the whole text alive that a string was cut from. Joining makes a
	// text of its own. Strings below 13 characters are always copies.
	if (typeof value === 'string') return value.length < 13 ? value : (' ' + value).slice(1);
	if (value === null || typeof value !== 'object') return value;
	const known = seen.get(value);
	if (known) return known;
	const keys = _copiedKeys(value);
	if (!keys) return value;
	// Spread defines its keys, so an own `__proto__` from a client stays a key.
	const copy = Array.isArray(value) ? value.slice()
		: Object.getPrototypeOf(value) === null ? { __proto__: null, ...value } : { ...value };
	seen.set(value, copy);
	for (const key of keys) {
		const item = copy[key];
		if (typeof item === 'string' || (item !== null && typeof item === 'object')) copy[key] = _copyEventData(item, seen);
	}
	return copy;
}

/**
 * Run the reducers of one event over `target`. The event counts in every
 * field or in none: when a reducer throws, the fields before it get their
 * values back. False when the aggregate was reset or replaced meanwhile.
 * @param {any} entry @param {any} target @param {string} event @param {any} data
 * @param {number} generation
 */
function _foldEvent(entry, target, event, data, generation) {
	const reducers = entry._reducerEntries;
	const before = reducers.length > 1 ? [] : null;
	try {
		for (const [field, reducer] of reducers) {
			if (!reducer.reduce) continue;
			const previous = target[field];
			const value = _plainValue(reducer.reduce(previous, event, data), 'live.aggregate: reduce');
			if (generation !== entry._generation) return false;
			if (before !== null) before.push(field, previous);
			target[field] = value;
		}
	} catch (error) {
		if (before !== null) {
			for (let i = 0; i < before.length; i += 2) target[before[i]] = before[i + 1];
		}
		throw error;
	}
	return true;
}

/**
 * Fold one event into `holder.state` and count its contributor, unless an
 * erasure has cleared the cohort since the event (`boundary`). Returns false
 * after such an erasure, or when the aggregate was reset or replaced.
 * @param {any} entry @param {any} holder @param {string} event @param {any} data
 * @param {number} generation @param {any} boundary
 */
export function _reduceAggregate(entry, holder, event, data, generation, boundary) {
	if (!_foldEvent(entry, holder.state, event, data, generation)) return false;
	if (holder.privacy?.contributor) {
		try {
			const contributor = holder.privacy.contributor(data);
			if (boundary !== entry._generationChanged) return false;
			_cohortAdd(holder.cohort, contributor, holder.privacy.k);
		} catch {}
	}
	return generation === entry._generation;
}

/**
 * Pass a holder's current value through its privacy gate, outside the event
 * fold. Readers get the value that passed. Returns the value to publish, or
 * `REDACT_DROP`.
 * @param {any} entry @param {any} holder
 */
export function _gateRestoredAggregate(entry, holder) {
	const generation = entry._generation;
	const topic = holder.outputTopic ?? entry.topic;
	try {
		const raw = _computeAggregateState(holder.state, entry.reducers, entry._reducerEntries);
		if (generation !== entry._generation) return REDACT_DROP;
		const gated = _gateAggregate(holder, raw, topic);
		const wire = gated.publish ? _projectAndRedactOrDrop(topic, gated.value) : REDACT_DROP;
		return generation === entry._generation ? wire : REDACT_DROP;
	} catch (error) {
		_reportAggregateFailure(entry, error);
		return REDACT_DROP;
	}
}

/**
 * Publish a holder's current value outside the event fold, after its debounce.
 * @param {any} entry @param {any} holder @param {any} platform
 */
export function _publishRestoredAggregate(entry, holder, platform) {
	// A pending publish carries the value from before the load.
	_dropHeld(holder);
	const generation = entry._generation;
	const wire = _gateRestoredAggregate(entry, holder);
	if (wire === REDACT_DROP) return;
	_holdAggregateOutput(entry, holder, platform, wire, _currentHops(), generation);
	if (!(holder.debounce > 0)) _sendHeld(holder);
}

/**
 * Publish an aggregate value once its source has been quiet for the debounce.
 * @param {any} entry @param {any} holder @param {any} platform @param {any} wire
 * @param {number} depth @param {number} generation
 */
function _holdAggregateOutput(entry, holder, platform, wire, depth, generation) {
	_hold(holder, depth, (hops, round) => {
		if (generation !== entry._generation || entry._aggregateBlocked) return;
		const frame = { depth: hops, active: true, round };
		_reactiveDepth.run(frame, () => {
			try { _publishAggregateOutput(platform, entry, holder.outputTopic ?? entry.topic, 'set', wire); }
			catch (error) { _reportAggregateFailure(entry, error); }
			finally { frame.active = false; }
		});
	});
}

/**
 * Keep work of a debounced watcher until its source has been quiet. The work
 * runs at the lowest hop count of the events it stands for, and in the stop
 * round of the oldest. Later work replaces earlier work.
 * @param {any} holder an effect, derived or aggregate entry, or a window
 * @param {number} depth @param {(depth: number, round: number) => void} run
 */
function _hold(holder, depth, run) {
	const round = _workRound();
	const held = holder._held;
	if (held) {
		clearTimer(holder.timer);
		if (depth < held.depth) held.depth = depth;
		if (round < held.round) held.round = round;
		held.run = run;
	} else {
		holder._held = { depth, round, run };
	}
	holder.timer = setTimer(_sendHeld, holder.debounce, holder);
}

/** Drop what a debounced watcher holds. @param {any} holder */
export function _dropHeld(holder) {
	if (holder.timer) clearTimer(holder.timer);
	holder.timer = null;
	holder._held = null;
}

/** Run what a debounced watcher holds. @param {any} holder */
function _sendHeld(holder) {
	const held = holder._held;
	_dropHeld(holder);
	if (held) held.run(held.depth, held.round);
}

/**
 * How long before a tumbling boundary the event fold starts reading the exact
 * clock. The boundary timer wakes this far ahead and marks the window `near`;
 * from then until the window closes each event checks the exact clock, so an
 * event that arrives after the boundary starts the new window even when the
 * boundary timer runs a little late. The rest of the period an event costs a
 * flag check.
 */
export const _TUMBLE_LEAD_MS = 50;

/**
 * The boundary of the closing publish in progress (Infinity when none). A
 * closing state belongs to the period that ends at this boundary, so while it
 * is published a downstream window closes first only if its own boundary is
 * earlier.
 */
let _closingBoundary = Infinity;

/**
 * Report a window publish, or a reducer `init()` starting a new window, that
 * threw. Deliberately loud and repeated (once per window, not deduped): the
 * usual cause of a failed publish is a misconfiguration - a `perturb` /
 * `hybrid` aggregate with no `realtime({ privacySecret })` - and a silenced
 * one-shot warning is how that ships to production unnoticed.
 *
 * @param {any} entry
 * @param {unknown} err
 * @param {'publish' | 'init'} [what]
 */
export function _warnAggregateWindowFailure(entry, err, what = 'publish') {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.aggregate.window-failed', severity: 'error',
		message: 'A live.aggregate window operation failed. The window timer remains active.',
		attributes: { phase: what }
	}, { topic: entry?.baseTopic || entry?.topic, error: err });
	_reportReactiveError('aggregate', err, entry?.path);
}

/**
 * Publish options for worker-local aggregate output: unsequenced (`seq: false`,
 * matching aggregate `set` snapshots) and non-relayed (`relay: false`) so both
 * cluster buses and multi-worker IPC deliver strictly to this worker's local
 * subscribers and local watchers.
 */
const LOCAL_UNSEQUENCED = Object.freeze({ seq: false, relay: false });

/**
 * One-shot guard for an aggregate that explicitly publishes its output
 * locally. Keyed by both the wrap target and topic so a synchronous downstream
 * effect or user publish inside `fireWatchers` still relays normally.
 * @type {any}
 */
let _localOnlyTarget = null;
/** @type {string | null} */
let _localOnlyTopic = null;

/** The leader function whose failure has been reported, until it answers again. @type {any} */
let _failedLeader = null;
let _warnedLeaderWithoutBus = false;
/** Whether this worker left an event of an outbound webhook to the leader since it last led itself. */
let _webhookEventSkipped = false;

/**
 * Whether this worker runs `leaderOnly` watchers and outbound webhooks. True
 * without a configured leader. A leader function that throws counts as "no":
 * better to skip a call than to make it on every worker.
 */
function _isReactiveLeader() {
	const leader = _cronLeaderGet();
	if (leader === null) return true;
	try {
		const elected = !!_plainValue(leader(), 'leader');
		_failedLeader = null;
		if (elected) return true;
	} catch (error) {
		if (_failedLeader !== leader) {
			_failedLeader = leader;
			emitRuntimeFailure({
				component: 'server.reactive', event: 'reactive.leader.failed', severity: 'error',
				message: 'The leader function threw. This worker skips leaderOnly watchers and outbound webhooks until it answers.'
			}, { error });
		}
		return false;
	}
	if (!state.bus && !_warnedLeaderWithoutBus) {
		_warnedLeaderWithoutBus = true;
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.reactive', event: 'reactive.leader.no-bus',
			severity: 'warn', dataClass: 'operational',
			message: 'A worker that is not the leader skipped an event for a leaderOnly watcher or outbound webhook, and no bus takes the event to the leader. Pass a bus: realtime({ bus, leader }).'
		});
	}
	return false;
}

/**
 * Name the one moment at which a worker can know that webhooks may be missing:
 * it left events to a leader and leads now. Nobody posts what was published
 * after the previous leader stopped and before this one took over.
 */
function _reportWebhookTakeover() {
	_webhookEventSkipped = false;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.reactive', event: 'webhook.leader.taken-over',
		severity: 'warn', dataClass: 'operational',
		message: 'This worker leads now and sends the outbound webhooks. No worker has sent those for events published while nobody led.'
	});
}

/**
 * Ordinary output uses the configured bus or native worker relay. Bypass
 * those only when the declaration requires every serving worker to fold
 * the same source, and keep local watchers on that path.
 *
 * @param {any} platform
 * @param {any} entry
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 */
function _publishAggregateOutput(platform, entry, topic, event, data) {
	if (!platform) return;
	if (entry.leaderOnly && !_isReactiveLeader()) return;
	if (entry.relayOutput === false) return _publishOnlyLocal(platform, topic, event, data);
	// A second stream can register replay on this same name. Only an
	// aggregate's own opt-in can authorize retaining its computed values.
	if (entry.replay && _maybeReplayPublish(platform, topic, event, data)) return true;
	return _platformPublish(platform, topic, event, data, UNSEQUENCED);
}

/** @param {any} platform @param {string} topic @param {string} event @param {any} data */
function _publishOnlyLocal(platform, topic, event, data) {
	const prevTarget = _localOnlyTarget;
	const prevTopic = _localOnlyTopic;
	_localOnlyTarget = _resolveWrapTarget(platform);
	_localOnlyTopic = topic;
	try {
		return _platformPublish(platform, topic, event, data, LOCAL_UNSEQUENCED);
	} finally {
		_localOnlyTarget = prevTarget;
		_localOnlyTopic = prevTopic;
	}
}

// Each server loads a room again for its own viewers.
_installLocalRoomPublish(_publishOnlyLocal);

/**
 * Compute and publish a window's current state to its output topic. Defaults
 * to `state.cronPlatform` (the captured publish path used by cron and by
 * anything that runs outside an active connection), so boundary and slide
 * timers can publish without an active publish wrapping them. The event fold
 * passes the platform it is publishing through.
 *
 * @param {any} entry
 * @param {any} win
 * @param {any} [platform]
 * @param {any} [precomputed]
 */
export function _publishWindow(entry, win, platform = state.cronPlatform, precomputed) {
	if (!platform || entry._aggregateBlocked || entry._requiresGenerationStore) return;
	entry._aggregateUsed = true;
	const generation = entry._generation;
	const computed = precomputed !== undefined ? precomputed : _computeWindowState(win, entry.reducers, entry._reducerEntries);
	// Privacy gate (k-anon suppress / keyed noise) then piiRedact, mirroring the
	// event-fold publish in fireWatchers so the timer-driven boundary / slide
	// publishes are gated identically.
	if (generation !== entry._generation) return;
	const gated = _gateAggregate(win, computed, win.outputTopic);
	if (!gated.publish) return; // below k: hold the last published value
	const wire = _projectAndRedactOrDrop(win.outputTopic, gated.value);
	if (wire === REDACT_DROP || generation !== entry._generation) return;
	_publishAggregateOutput(platform, entry, win.outputTopic, 'set', wire);
}

/**
 * Close a tumbling window once the exact clock `wall` has reached its boundary:
 * publish the closing state, reset to init(), start a fresh k-anonymity cohort
 * and noise seed, and move `nextBoundary` to the first boundary after `wall`.
 * Before the boundary it does nothing, so the boundary timer, the event fold
 * and the window loader can all call it and the window closes once, by
 * whichever runs first.
 *
 * @param {any} entry
 * @param {any} win
 * @param {number} wall - exact wall clock (`wallEpoch()`)
 * @param {any} [platform] - publish path for the closing state
 */
export function _rollTumblingWindow(entry, win, wall, platform) {
	if (wall < win.nextBoundary) return;
	const generation = entry._generation;
	const closing = win.nextBoundary;
	// Advance before any app code runs, so nothing that throws below can leave
	// the window on a boundary that has already passed.
	win.nextBoundary = win.boundaryAfter(wall);
	win.near = win.nextBoundary - wall <= _TUMBLE_LEAD_MS;
	// Closed by an event or a load while the boundary timer still waits for the
	// old boundary, which after a wall clock jump can be further off than the
	// new one: arm it for the new boundary instead.
	if (win.boundaryTimer) {
		clearTimer(win.boundaryTimer);
		win.boundaryTimer = null;
		_scheduleBoundary(entry, win);
	}
	// A tumbling window that feeds this aggregate and closes at or before this
	// boundary closes first, whichever timer fires first: its closing state
	// belongs to the period that is ending here.
	_closeUpstream(entry.source, closing, wall, platform, 0);
	if (generation !== entry._generation) return;
	// A pending debounced publish carries the closing window's state; the final
	// publish below supersedes it rather than letting it land in the new window.
	_dropHeld(win);
	// A publish that throws (the privacy gate refusing to emit without an
	// operator secret, a redactor blowing up) must not take the window with it.
	// The closing state belongs to the period ending at `closing`; a downstream
	// window folds it into the window that holds that boundary.
	const outerClosing = _closingBoundary;
	_closingBoundary = closing;
	try {
		// A window whose start value never arrived has no closing value to publish.
		if (!win._snapshot || win._snapshot.closeWindow()) _publishWindow(entry, win, platform);
	} catch (err) {
		_warnAggregateWindowFailure(entry, err);
	} finally {
		_closingBoundary = outerClosing;
	}
	if (generation !== entry._generation) return;
	// An init() that throws keeps the window's previous state rather than
	// failing the publish or subscribe that happened to close the window.
	let reset = false;
	try {
		const initial = _createAggregateState(entry.reducers, entry.forget);
		if (generation !== entry._generation) return;
		win.state = initial;
		reset = true;
	} catch (err) {
		_warnAggregateWindowFailure(entry, err, 'init');
	}
	// A new window is a new k-anonymity cohort and a fresh noise seed. A window
	// that kept its state keeps both: fresh noise over the same state at every
	// boundary would let an observer average the noise away.
	if (reset) {
		if (win.cohort) win.cohort = new Set();
		if (win.privacy) win._windowStart = win.nextBoundary;
	}
}

/**
 * Walk up from `topic` through the aggregates that publish it and close every
 * tumbling window on the way whose boundary is at or before `boundary` (the
 * boundary the downstream window is closing at, which has passed). Other
 * windows and single-state aggregates are walked through. The depth bound
 * ends a cycle of aggregates feeding each other.
 *
 * @param {unknown} topic
 * @param {number} boundary
 * @param {number} wall
 * @param {any} platform
 * @param {number} depth
 */
function _closeUpstream(topic, boundary, wall, platform, depth) {
	if (depth > 16) return;
	const up = _aggregatePublishing(topic);
	if (!up) return;
	const win = up.win;
	if (win && win.type === 'tumbling' && win.nextBoundary <= boundary) _rollTumblingWindow(up.entry, win, wall, platform);
	_closeUpstream(up.entry.source, boundary, wall, platform, depth + 1);
}

/**
 * The aggregate that publishes `topic`, with the window when `topic` is a
 * window's output (`<aggregate topic>:<window name>`, where either part may
 * hold ':'), or null.
 *
 * @param {unknown} topic
 * @returns {{ entry: any, win: any } | null}
 */
function _aggregatePublishing(topic) {
	if (typeof topic !== 'string') return null;
	const single = _aggregateByTopic.get(topic);
	if (single && !single.windowStates) return { entry: single, win: null };
	for (let i = topic.lastIndexOf(':'); i > 0; i = topic.lastIndexOf(':', i - 1)) {
		const entry = _aggregateByTopic.get(topic.slice(0, i));
		const win = entry && entry.windowStates ? entry.windowStates.get(topic.slice(i + 1)) : undefined;
		if (win) return { entry, win };
	}
	return null;
}

/**
 * Tracks platforms whose `publish` has been swapped to `derivedPublish`
 * by `_wrapPlatformPublish`. WeakSet so per-connection platform clones
 * inherit the mutation via prototype chain without forcing the base
 * platform to live longer than the adapter intends - entries clear
 * naturally when the platform itself becomes GC-eligible. The WeakSet
 * is the only source for "is this platform's publish path
 * framework-owned?" - consulted by `_ensureWrap` (the universal idempotent
 * installer), referenced indirectly by every publish surface (RPC, cron,
 * reactive, top-level `publish()`).
 *
 * @type {WeakSet<object>}
 */
const _activatedPlatforms = new WeakSet();

/**
 * Universal install point for the framework's publish wrap. Idempotent
 * against `_activatedPlatforms`, safe under HMR, called from every site
 * that captures or first sees a platform reference:
 * - `setCronPlatform(platform)` - call from `realtime().init` or
 *   directly from `hooks.ws.js`'s `init({ platform })`.
 * - `_activateDerived(platform)` - same call site, alternative entry.
 * - The default `message` hook + `createMessage` returned hook - first
 *   message per platform installs the wrap, so apps that wire only
 *   `setBus(bus)` and re-export `message` (no init hook, no
 *   `_activateDerived` call) still get cluster routing on first RPC.
 *
 * Single install site eliminates the entire class of "outer wrap stacks
 * on inner wrap" bugs: there is only ONE `bus.wrap(...)` call in the
 * whole framework (inside `_wrapPlatformPublish`'s `_refreshBusCache`)
 * and it's composed with everything else (reactive watchers, batched
 * fast path, replay routing) at publish time via the mutated
 * `derivedPublish` / `derivedPublishBatched`.
 *
 * @param {any} platform
 * @param {object} [ws]
 * @param {boolean} [failClosed]
 * @returns {boolean} false when `failClosed` refused an unconfirmable connection
 */
export function _ensureWrap(platform, ws, failClosed = false) {
	if (!platform) {
		return failClosed ? _armWireSubscribe(platform, ws, true) : true;
	}
	// Per platform object, before the wrap memo below: a platform that did not
	// confirm strict mode is asked again on its next frame.
	if (!_armWireSubscribe(platform, ws, failClosed)) return false;
	// svelte-adapter-uws hands hooks a per-connection platform created via
	// Object.create(basePlatform). Wrapping that per-connection object would
	// leave every other connection's inherited publish / publishBatched
	// untouched, because their lookups walk the prototype chain to the
	// original base. Resolve to the base prototype so the wrap is visible
	// to all connections that share it. Test mocks pass plain objects whose
	// proto is Object.prototype - in that case wrap the object itself.
	if (_activatedPlatforms.has(platform)) return true;
	const target = _resolveWrapTarget(platform);
	_captureAggregateCoordinator(platform);
	if (_activatedPlatforms.has(target)) {
		_activatedPlatforms.add(platform);
		return true;
	}
	_activatedPlatforms.add(target);
	if (target !== platform) _activatedPlatforms.add(platform);
	_wrapPlatformPublish(target);
	return true;
}

/** Platforms whose publish methods `_relayUnwrapped` replaced. */
const _relaying = new WeakSet();

/**
 * With several workers, let a platform that only `handleRpc` sees publish
 * without a number. The full wrap comes from `init`, `message` or
 * `setCronPlatform` and may still be installed on top.
 * @param {any} platform
 */
export function _relayUnwrapped(platform) {
	if (!_multiWorker || !platform || _activatedPlatforms.has(platform) || !hasPlatformCapability(platform, 'publish')) return;
	const target = _resolveWrapTarget(platform);
	if (_activatedPlatforms.has(target) || _relaying.has(target)) return;
	_relaying.add(target);
	target.publish = _relayingPublish(target.publish.bind(target));
	for (const name of ['publishBatched', 'batch']) {
		if (hasPlatformCapability(target, name)) target[name] = _relayingPublish(target[name].bind(target), true);
	}
}

/**
 * Platform owners (or objects) that reached a confirmed strict arm: a base
 * platform, a standalone platform object, or a bus seam. Held here, never
 * written onto the adapter's objects, so a platform built from another one's
 * own keys (a dev server reload copies them) is asked again.
 */
const _wireArmedVia = new WeakSet();

/**
 * Platform owners already armed by a pre-frame hook (`init`, `open`,
 * `subscribe`, or `subscribeBatch`), distinct from `_wireArmedVia` which is
 * also populated on the message lane after an early raw subscribe may already
 * have landed.
 */
const _wireEarlyArmedVia = new WeakSet();

/**
 * Sockets whose frames already reached a confirmed arm through `handleRpc`,
 * which an app may hand a fresh platform wrapper on every frame.
 */
const _wireArmedSockets = new WeakSet();

/**
 * Platform owners / sockets that have already reported an unconfirmed arm, so
 * one unconfirmable platform (or a retiring dev platform) cannot silence a
 * later real failure on another platform.
 */
const _wireArmFailureReported = new WeakSet();

/** @param {any} obj */
function _isClassPrototype(obj) {
	return Object.hasOwn(obj, 'constructor') && typeof obj.constructor === 'function' && obj.constructor.prototype === obj;
}

/**
 * Find the plain-object owner in `platform`'s prototype chain that defines
 * `authorizeWireSubscribe`, so per-connection `Object.create(basePlatform)`
 * views share one confirmed memo on their base platform without mutating it.
 * Never returns a class/constructor prototype shared across distinct instances.
 * @param {any} platform
 * @returns {object | null}
 */
function _wireSubscribeOwner(platform) {
	try {
		let depth = 0;
		for (let cur = platform; cur && cur !== Object.prototype && depth < 32; cur = Object.getPrototypeOf(cur), depth++) {
			if (Object.hasOwn(cur, 'authorizeWireSubscribe')) {
				if (cur !== platform && _isClassPrototype(cur)) return null;
				return cur;
			}
		}
	} catch {}
	return null;
}

/**
 * Find a shared plain-object base platform for deduping failure reports on
 * per-connection `Object.create(basePlatform)` views of an older adapter that
 * lacks `authorizeWireSubscribe`. Never returns a class/constructor prototype.
 * @param {any} platform
 * @returns {object | null}
 */
function _wireSubscribeReportBase(platform) {
	try {
		const target = _resolveWrapTarget(platform);
		if (target && target !== platform && !_isClassPrototype(target)) return target;
	} catch {}
	return null;
}

/** The adapter's per-connection subscription registry, a registered slot. */
const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');

/**
 * The connections a late `init` has to close, as a filter over their user data.
 * An adapter up to 0.6.0-next.99 keeps a subscription the client made before
 * strict mode was on, so every topic held now needs a stream call behind it.
 * The registry does not say who made a subscription: one from the app's own
 * `platform.subscribe` counts as unproven and closes the connection too.
 */
function _holdsUnprovenTopic() {
	/** @type {Map<any, Set<string>>} */
	const streams = new Map();
	for (const [topic, sockets] of _topicWsCounts) {
		for (const ws of sockets) {
			let ud;
			try { ud = /** @type {any} */ (ws).getUserData(); } catch { continue; }
			const topics = streams.get(ud);
			if (topics) topics.add(topic);
			else streams.set(ud, new Set([topic]));
		}
	}
	return (/** @type {any} */ userData) => {
		const held = userData?.[WS_SUBSCRIPTIONS];
		if (!(held instanceof Set)) return true;
		const topics = streams.get(userData);
		for (const topic of held) if (!topics?.has(topic)) return true;
		return false;
	};
}

/**
 * Record that `realtime().init` confirmed strict wire-subscribe authorization
 * on `platform`, so later hooks on the same platform owner skip re-arming.
 * @param {any} platform
 */
export function _noteInitWireArmed(platform) {
	if (!platform || (typeof platform !== 'object' && typeof platform !== 'function')) return;
	const owner = _wireSubscribeOwner(platform) || platform;
	_wireArmedVia.add(owner);
	if (_wireEarlyArmedVia.has(owner)) return;
	_wireEarlyArmedVia.add(owner);
	// Listening starts before an asynchronous init finishes. If init is the
	// first hook to arm this worker, reconnect the clients from that interval
	// that may hold a topic nobody granted.
	// An adapter needs a positive window to send a reconnect advisory.
	let connections;
	try { connections = platform.connections; } catch { return; }
	if (!(connections > 0)) return;
	let advised = 0;
	try { advised = platform.adviseReconnect?.({ windowMs: 1000, close: true, filter: _holdsUnprovenTopic() }) ?? 0; }
	catch { /* An alternate platform may not support reconnects. */ }
	try {
		console.error(formatDiagnostic({
			source: 'svelte-realtime',
			component: 'server.wire-subscribe',
			event: 'wire-subscribe.late-init',
			severity: 'error',
			message: 'Clients connected before Realtime init enabled strict subscriptions. Call hooks.init(ctx) before awaiting setup or export open from the same hook set.',
			attributes: { connections, advised }
		}));
	} catch { /* Reporting cannot prevent startup. */ }
}

/** Sentinel key for reporting a missing platform when no socket is available. */
const _wireArmNoPlatformKey = {};

/** @param {any} socket */
function _closeWireSubscribeUnavailable(socket) {
	if (socket === null) return;
	try {
		if (typeof socket.end === 'function') socket.end(1011, 'Wire-subscribe authorization unavailable');
		else if (typeof socket.close === 'function') socket.close();
	} catch {}
}

/**
 * Emit the operational diagnostic for an unconfirmable wire-subscribe platform.
 * @param {boolean} failClosed
 * @param {boolean} threw
 * @param {any} arm
 * @param {any} mode
 * @param {unknown} failure
 */
function _reportWireSubscribeUnavailable(failClosed, threw, arm, mode, failure) {
	try {
		console.error(formatDiagnostic({
			source: 'svelte-realtime',
			component: 'server.wire-subscribe',
			event: 'wire-subscribe.unavailable',
			severity: 'error',
			message: 'This platform object did not confirm strict wire-subscribe authorization; connections without an armed hook are closed. Upgrade svelte-adapter-uws, or opt out with realtime({ authorizeWireSubscribe: false }).',
			attributes: {
				closeCode: failClosed ? 1011 : null,
				answer: threw ? null : typeof arm !== 'function' ? 'no authorizeWireSubscribe' : typeof mode === 'string' ? mode : typeof mode,
				error: threw ? diagnosticErrorMessage(failure) : null
			}
		}));
	} catch {}
}

/**
 * Arm the adapter's strict wire-subscribe authorization (default on): a
 * client's raw subscribe frame is then honored only for a topic the server
 * already granted that connection through a stream RPC. Called from every
 * point realtime first sees a platform: `realtime().init`, `open`
 * (`pushHooks.open`), `subscribe`, `subscribeBatch`, `setCronPlatform`,
 * `_activateDerived`, the `message` hooks and the exported `handleRpc`.
 *
 * `init` confirms strict mode and fails startup closed before reaching this
 * point. Connection hooks (`open`, `subscribe`, `subscribeBatch`, `message`,
 * `createMessage`, `handleRpc`) pass `failClosed = true`: once a platform
 * confirms strict, both the platform owner and socket are recorded so an app
 * exporting the hook set is never hit even when it hands `handleRpc` a seam
 * without `authorizeWireSubscribe`. If the platform cannot confirm strict and
 * the socket was not already recorded as armed, the connection is closed with
 * code 1011 and `wire-subscribe.unavailable` is reported once per platform
 * owner or socket.
 *
 * @param {any} platform
 * @param {object} [ws] The socket whose connection or frame is being handled, if any
 * @param {boolean} [failClosed] Close `ws` with 1011 and return false when strict cannot be confirmed
 * @returns {boolean} true if the connection/frame may proceed
 */
/**
 * Arm strict wire-subscribe authorization and return:
 * - `0`: `failClosed` refused an unconfirmable connection (closed with 1011)
 * - `1`: already armed (or opted out / retired dev platform / non-failClosed)
 * - `2`: this call newly confirmed `'strict'` on `platform`'s owner
 *
 * @param {any} platform
 * @param {object} [ws] The socket whose connection or frame is being handled, if any
 * @param {boolean} [failClosed] Close `ws` with 1011 and return 0 when strict cannot be confirmed
 * @param {boolean} [early] True for connection/subscription hooks (`open`, `subscribe`, `subscribeBatch`) that arm before a raw subscribe can bypass strict mode
 * @returns {0 | 1 | 2}
 */
export function _armWireSubscribeStatus(platform, ws, failClosed = false, early = false) {
	if (!state.authorizeWireSubscribe) return 1;
	const socket = ws !== undefined && ws !== null && typeof ws === 'object' ? ws : null;
	const hasPlatform = !!platform && (typeof platform === 'object' || typeof platform === 'function');
	if (socket !== null && _wireArmedSockets.has(socket)) {
		if (early && hasPlatform) _wireEarlyArmedVia.add(_wireSubscribeOwner(platform) || platform);
		return 1;
	}
	if (!hasPlatform) {
		if (!failClosed) return 1;
		const reportKey = socket || _wireArmNoPlatformKey;
		if (!_wireArmFailureReported.has(reportKey)) {
			_wireArmFailureReported.add(reportKey);
			_reportWireSubscribeUnavailable(true, false, undefined, undefined, undefined);
		}
		_closeWireSubscribeUnavailable(socket);
		return 0;
	}
	if (_wireArmedVia.has(platform)) {
		if (early) _wireEarlyArmedVia.add(_wireSubscribeOwner(platform) || platform);
		if (socket !== null) _wireArmedSockets.add(socket);
		return 1;
	}
	const owner = _wireSubscribeOwner(platform);
	const memoKey = owner || platform;
	if (memoKey !== platform && _wireArmedVia.has(memoKey)) {
		// The record of the socket answers first, so one record is enough.
		if (socket !== null) _wireArmedSockets.add(socket);
		else _wireArmedVia.add(platform);
		if (early) _wireEarlyArmedVia.add(memoKey);
		return 1;
	}
	// Nothing here may throw out of a hook or frame handler: a getter or Proxy
	// on the platform, the adapter call, the report and the close are contained.
	/** @type {any} */
	let arm;
	let mode;
	let threw = false;
	let failure;
	try {
		arm = platform.authorizeWireSubscribe;
		if (typeof arm === 'function') mode = arm.call(platform, 'strict');
	} catch (error) {
		threw = true;
		failure = error;
	}
	if (mode === 'strict') {
		_wireArmedVia.add(memoKey);
		if (early) _wireEarlyArmedVia.add(memoKey);
		// Only after a confirmed answer: a socket recorded here is never asked again.
		if (socket !== null) _wireArmedSockets.add(socket);
		return 2;
	}
	try {
		if (_isRetiredLifecyclePlatform(platform)) return 1;
	} catch {}
	const baseKey = owner || _wireSubscribeReportBase(platform);
	let shouldReport;
	if (baseKey) {
		shouldReport = !_wireArmFailureReported.has(baseKey);
		if (shouldReport) _wireArmFailureReported.add(baseKey);
	} else {
		shouldReport = !_wireArmFailureReported.has(platform) && (socket === null || !_wireArmFailureReported.has(socket));
		if (shouldReport) {
			_wireArmFailureReported.add(platform);
			if (socket !== null) _wireArmFailureReported.add(socket);
		}
	}
	if (shouldReport) _reportWireSubscribeUnavailable(failClosed, threw, arm, mode, failure);
	if (failClosed) {
		_closeWireSubscribeUnavailable(socket);
		return 0;
	}
	return 1;
}

/**
 * Boolean wrapper over `_armWireSubscribeStatus` for hooks that only need to
 * know whether the connection/frame may proceed.
 * @param {any} platform
 * @param {object} [ws]
 * @param {boolean} [failClosed]
 * @param {boolean} [early]
 * @returns {boolean}
 */
export function _armWireSubscribe(platform, ws, failClosed = false, early = false) {
	return _armWireSubscribeStatus(platform, ws, failClosed, early) !== 0;
}

/**
 * Install the publish wrap retroactively if `_activateDerived(platform)`
 * was called against an empty registry and a registration has now landed
 * to populate one. Idempotent: if the wrap is already installed (or no
 * platform was ever activated), this is a no-op. Called from every
 * registration path that populates a `_*BySource` index, including the
 * dynamic-derived bind path.
 *
 * Without this hook, registrations that resolve via the lazy queue
 * (which drains on first cron tick / RPC) - or via direct
 * `__registerXxx(path, fn)` calls in dev-mode SSR fallback - would
 * leave the platform unwrapped, and the very first publish from a
 * cron firehose / startup task / autonomous worker would silently
 * miss every watcher (aggregate / effect / static derived). Manifests
 * as empty leaderboards and `silentTopicWarning` after 30s.
 */
export function _maybeLateActivate(dynamic = false) {
	if (!state.derivedPlatform) return;
	_ensureWrap(state.derivedPlatform);
	if (!dynamic) refreshWatcherSources();
}

/**
 * Walk one prototype hop to find the platform object that OWNS `publish`,
 * so the wrap applies to every per-connection clone created via
 * Object.create(basePlatform). Falls back to the input when there is no
 * useful prototype (test mocks).
 * @param {any} p
 */
function _resolveWrapTarget(p) {
	const proto = Object.getPrototypeOf(p);
	if (proto && proto !== Object.prototype && typeof proto.publish === 'function') {
		return proto;
	}
	return p;
}

/**
 * Publish batch entries one at a time and keep batch's commit reports: each
 * committed entry reports to its own onCommit, then to the call-level
 * `options.onCommit` with its index and entry. Callback errors are rethrown
 * after the last entry, one as it is and several as an AggregateError.
 * @param {any[]} messages @param {any} options
 * @param {(topic: string, event: string, data: any, options?: any) => any} publishOne
 */
function _publishBatchEntries(messages, options, publishOne) {
	const callCommit = options == null ? undefined : options.onCommit;
	if (callCommit !== undefined && typeof callCommit !== 'function') throw new TypeError('batch options.onCommit must be a function');
	/** @type {unknown[]} */
	const errors = [];
	let done = false;
	const results = messages.map((m, index) => {
		let opts = m.options;
		const perCommit = opts == null ? undefined : opts.onCommit;
		// A malformed entry hook reaches the publish unchanged, which refuses it.
		if (callCommit !== undefined && (perCommit === undefined || typeof perCommit === 'function')) {
			opts = { ...opts, onCommit: (/** @type {any} */ commit) => {
				const sink = done ? [] : errors;
				if (perCommit !== undefined) { try { perCommit(commit); } catch (err) { sink.push(err); } }
				try { callCommit({ index, topic: m.topic, event: m.event, data: m.data, ...commit }); } catch (err) { sink.push(err); }
				// A commit reported after the batch returned throws at its own report.
				if (done) _throwCommitErrors(sink);
			} };
		}
		return publishOne(m.topic, m.event, m.data, opts);
	});
	done = true;
	_throwCommitErrors(errors);
	return results;
}

/**
 * Observe bus work after a list has been sent locally. Keep the original
 * results for callers that inspect or await them, while reporting a relay
 * that rejects after the call returns.
 * @param {{ topic: unknown, sent: any }[]} attempts
 * @param {number} total
 * @param {boolean} completed
 */
function _observeBusBatch(attempts, total, completed) {
	Promise.allSettled(attempts.map(({ sent }) => sent)).then((results) => {
		let failed = 0, firstError, topic;
		for (let i = 0; i < results.length; i++) {
			if (results[i].status !== 'rejected') continue;
			if (failed++ === 0) { firstError = /** @type {PromiseRejectedResult} */ (results[i]).reason; topic = attempts[i].topic; }
		}
		if (failed > 0) _reportDeferredPublish('batch', topic, firstError, failed, completed && failed < total);
	});
}

/** @param {any} result @param {any[]} messages */
function _observeBusBatchReturn(result, messages) {
	if (Array.isArray(result)) {
		/** @type {{ topic: unknown, sent: any }[] | null} */
		let later = null;
		for (let i = 0; i < result.length; i++) {
			const sent = result[i];
			if (sent !== null && typeof sent === 'object' && typeof sent.then === 'function') {
				(later ??= []).push({ topic: messages?.[i]?.topic, sent });
			}
		}
		if (later !== null) _observeBusBatch(later, messages?.length ?? result.length, true);
	} else if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
		Promise.resolve(result).then(
			value => { if (Array.isArray(value)) _observeBusBatchReturn(value, messages); },
			error => _reportDeferredPublish('batch', messages?.[0]?.topic, error, 1, false)
		);
	}
	return result;
}

/** @param {unknown[]} errors */
function _throwCommitErrors(errors) {
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, 'batch onCommit callbacks failed');
}

/** @param {unknown} topic the source topic @param {unknown} error */
export function _reportWatcherFailure(topic, error) {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.watcher.failed', severity: 'error',
		message: 'A watcher of a published event failed after the event was sent.'
	}, { topic, error });
}

/** Report an aggregate that failed after its source event was sent. @param {any} entry @param {unknown} error */
export function _reportAggregateFailure(entry, error) {
	_reportWatcherFailure(entry.source, error);
	_reportReactiveError('aggregate', error, entry.path);
}

// A bus can replace data with a JSON projection for commit receipts. Classify
// the original input before that happens or an onCommit callback changes it.
// The private mark survives the bus's shallow copies and stays off the wire.
const GAP_INPUT = Symbol();

/** @param {string} topic @param {any} data @param {any} opts */
function captureGap(topic, data, opts) {
	return { ...opts, [GAP_INPUT]: { data, notice: opts?.seq === false && isValidSourceGapPayload(topic, data) } };
}

/**
 * Hand a watcher that a lazy module has just registered the events that were
 * published before, each in the async context of its publish. A derived stream
 * reads its sources itself, so one recompute covers them all.
 * @param {string} type @param {string} path
 */
export function _deliverEarly(type, path) {
	const entry = WATCHERS[type].get(path);
	const sources = entry?.sources ?? (entry?.source ? [entry.source] : null);
	if (!sources) return;
	const events = _takeEarly(type + ':' + path, sources);
	let clears = type === 'aggregate' && events[0]?.order < _erasedUntil;
	for (const { order, deliver } of type === 'derived' ? events.slice(-1) : events) {
		if (clears) {
			if (order >= _erasedUntil) {
				_clearCohorts(entry);
				clears = false;
			} else if (entry.forget === 'reset') continue;
		}
		deliver({ [type]: [entry] });
	}
	if (clears) _clearCohorts(entry);
}

/** Forget who contributed to an aggregate. @param {any} entry */
function _clearCohorts(entry) {
	for (const holder of entry.windowStates ? entry.windowStates.values() : [entry]) {
		holder.cohort?.clear();
		if (holder.bucketCohorts) for (const cohort of holder.bucketCohorts) cohort.clear();
	}
}

/** A development reload was undone: give the restored watchers the events of the meantime. */
export function _deliverRestored() {
	for (const watcher of _earlyReceivers()) {
		const at = watcher.indexOf(':');
		_deliverEarly(watcher.slice(0, at), watcher.slice(at + 1));
	}
}

/**
 * An aggregate has read its reset generation: count the events of that time.
 * With an error it never will, and they are lost.
 * @param {any} entry @param {unknown} [error]
 */
export function _endGenerationWait(entry, error) {
	const kept = _stopGenerationWait(entry);
	if (!kept) return;
	if (error !== undefined && kept.events.length > 0) _reportAggregateFailure(entry, error);
	const lost = kept.dropped + (error === undefined ? 0 : kept.events.length);
	if (lost > 0) _reportLostEvents(lost, entry.source);
	if (error === undefined) for (const deliver of kept.events) deliver({ aggregate: [entry] });
}

/** @param {any} batch */
function captureBatchGaps(batch) {
	if ((!_watchedTopics.size && !_lazyWatchers.size) || !Array.isArray(batch)) return batch;
	let result = batch;
	for (let i = 0; i < batch.length; i++) {
		const item = batch[i];
		if (item?.event !== SOURCE_GAP_EVENT || !mayBeWatched(item.topic)) continue;
		if (result === batch) result = batch.slice();
		const options = captureGap(item.topic, item.data, item.options);
		result[i] = { ...item, options, [GAP_INPUT]: options[GAP_INPUT] };
	}
	return result;
}

/**
 * Changes of a room reach this server in the order the other servers sent them.
 * One that a newer change has overtaken goes to the watchers only.
 * @param {any} platform @param {any[]} batch @param {((data: any) => any) | null} resolve
 * @returns {{ deliver: any[], watch: any[] } | null} null when the batch has none
 */
function _orderRoomBatch(platform, batch, resolve) {
	let first = 0;
	while (first < batch.length && !_isRoomTopic(batch[first]?.topic)) first++;
	if (first === batch.length) return null;
	let out = null;
	for (let i = first; i < batch.length; i++) {
		const item = batch[i];
		const frame = _isRoomTopic(item?.topic) ? _orderRoomFrame(platform, item.topic, item.event, resolve ? resolve(item.data) : item.data) : null;
		if (frame === null) {
			if (out) { out.deliver.push(item); out.watch.push(item); }
			continue;
		}
		out ??= { deliver: batch.slice(0, i), watch: batch.slice(0, i) };
		if (!frame.stale) out.deliver.push({ ...item, event: frame.event, data: frame.data });
		if (!frame.reload) out.watch.push({ ...item, data: frame.data });
	}
	return out;
}

function _wrapPlatformPublish(platform) {
	_orderPlatform(platform);
	// A NOTIFY row is still raw here. Redis deliveries share the receive
	// path but already carry the producer's projection.
	platform[Symbol.for('svelte-realtime.project-notify.v1')] = _projectNotify;

	const originalPublish = _relayingPublish(platform.publish.bind(platform));
	const originalPublishBatched = hasPlatformCapability(platform, 'publishBatched')
		? _relayingPublish(/** @type {any} */ (platform).publishBatched.bind(platform), true)
		: null;
	const originalBatch = hasPlatformCapability(platform, 'batch')
		? _relayingPublish(/** @type {any} */ (platform).batch.bind(platform), true)
		: null;
	// An adapter that has deliverReceived (0.6.0-next.98 and later) publishes
	// batch entries through its built-in publish; an older one calls
	// platform.publish, which must be the raw publish while its batch runs.
	const batchCallsPublish = typeof /** @type {any} */ (platform).deliverReceived !== 'function';
	// A bus hands a message from another instance to deliverReceived when the
	// adapter has it, where an older adapter got publish with relay: false.
	const originalDeliverReceived = typeof /** @type {any} */ (platform).deliverReceived === 'function'
		? /** @type {any} */ (platform).deliverReceived.bind(platform)
		: null;
	const originalRelayCoalescedRaw = hasPlatformCapability(platform, 'relayCoalesced')
		? /** @type {any} */ (platform).relayCoalesced
		: null;
	const originalRelayCoalesced = originalRelayCoalescedRaw
		? originalRelayCoalescedRaw.bind(platform)
		: null;

	// Memoized bus-wrapped surrogate. Recomputed when the process-wide
	// bus changes (detected via `state.busEpoch`). The surrogate's `publish`
	// is `derivedPublishLocal` (local broadcast + watcher fan-out, no
	// re-relay), so inbound bus deliveries fire watchers on the
	// receiving instance without bouncing the message back out onto the
	// bus. The wrapped surrogate's `publish` (set up by the extension's
	// `bus.wrap`) does relay + delegate-to-surrogate; outbound publishes
	// from user code go through `derivedPublish` below, which routes via
	// this cache when a bus is configured.
	let _cachedBusEpoch = -1;
	let _wrappingBus = false;
	/** @type {((topic: string, event: string, data: any, opts?: any) => any) | null} */
	let _busPublish = null;
	/** @type {((batch: any) => any) | null} */
	let _busPublishBatched = null;
	/** The bus publish, when the bus has no publishBatched of its own. @type {((topic: string, event: string, data: any, opts?: any) => any) | null} */
	let _busPublishEach = null;
	/** @type {((messages: any, options?: any) => any) | null} */
	let _busBatch = null;
	/** @type {((topic: string, event: string, data: any, coalesceKey?: any) => any) | null} */
	let _busRelayCoalesced = null;
	/** @type {any} */
	let _replacedRelay = undefined;
	function _refreshBusCache() {
		if (_wrappingBus) return;
		const epoch = state.busEpoch;
		const bus = _getBus();
		_busPublish = null;
		_busPublishBatched = null;
		_busPublishEach = null;
		_busBatch = null;
		_busRelayCoalesced = null;
		if (!bus) {
			_cachedBusEpoch = epoch;
			return;
		}
		// Surrogate holds derivedPublishLocal as its publish so inbound
		// cluster relays still fire reactive watchers on this instance
		// but do not bounce back out. Delegate the remaining platform
		// surface so changing accessors, including active trace and request
		// identity, are read at publication instead of captured at wrap time.
		/** @type {any} */
		const surrogate = Object.create(platform);
		// A bus can reserve a JSON projection for the adapter. Only that bus
		// knows how to recover the logical value, including when a commit
		// callback publishes again or replaces the process-wide bus.
		const resolve = typeof bus.resolvePublishData === 'function' ? bus.resolvePublishData.bind(bus) : null;
		surrogate.publish = resolve
			? (topic, event, data, opts) => derivedPublishLocal(topic, event, data, opts, resolve)
			: derivedPublishLocal;
		if (originalPublishBatched) surrogate.publishBatched = resolve
			? (messages, opts) => derivedPublishBatchedLocal(messages, opts, resolve)
			: derivedPublishBatchedLocal;
		const localBatch = resolve ? (messages, opts) => derivedBatchLocal(messages, opts, resolve) : derivedBatchLocal;
		if (originalBatch) surrogate.batch = localBatch;
		const localPublish = surrogate.publish, localPublishBatched = surrogate.publishBatched;
		const hasNativeRelay = originalRelayCoalesced !== null
			&& (/** @type {any} */ (platform).relayCoalesced === originalRelayCoalescedRaw || _replacedRelay !== undefined);
		surrogate.relayCoalesced = hasNativeRelay ? originalRelayCoalesced : undefined;
		_wrappingBus = true;
		try {
			const wrapped = bus.wrap(surrogate);
			const publish = typeof wrapped.publish === 'function' ? wrapped.publish.bind(wrapped) : null;
			// A bus that wraps publish alone can still hand the local
			// publishBatched on, which relays nothing.
			const wrappedBatched = /** @type {any} */ (wrapped).publishBatched;
			const batched = typeof wrappedBatched === 'function' && wrappedBatched !== localPublishBatched
				? wrappedBatched.bind(wrapped)
				: null;
			const wrappedRelay = /** @type {any} */ (wrapped).relayCoalesced;
			const relay = typeof wrappedRelay === 'function' && wrappedRelay !== originalRelayCoalesced
				? wrappedRelay.bind(wrapped)
				: null;
			// A bus that does not wrap batch leaves the surrogate's local batch
			// inherited; its entries then relay one publish at a time.
			const wrappedBatch = /** @type {any} */ (wrapped).batch;
			_busBatch = typeof wrappedBatch === 'function' && wrappedBatch !== localBatch ? wrappedBatch.bind(wrapped) : null;
			_busPublish = publish;
			_busPublishBatched = batched;
			_busPublishEach = batched === null && wrapped.publish !== localPublish ? publish : null;
			_busRelayCoalesced = relay;
			_cachedBusEpoch = epoch;
		} finally {
			_wrappingBus = false;
		}
	}

	let collecting = false;
	// Queue only the outputs that actually exist. A synchronous aggregate can
	// update several sources of the same derived stream before it recomputes.
	/** @typedef {{entry: any, generation: number, topic: string, data: any, depth: number, next: Output | null}} Output */
	/** @type {Output | null} */
	let firstOutput = null;
	/** @type {Output | null} */
	let lastOutput = null;
	// Each platform reuses its own queue links. Two servers can share the
	// declarations and still publish into one another during a reducer.
	/** @typedef {{entry: any, depth: number, next: DerivedLink | null}} DerivedLink */
	/** @type {WeakMap<object, DerivedLink>} */
	const links = new WeakMap();
	/** @type {DerivedLink | null} */
	let firstDerived = null;
	/** @type {DerivedLink | null} */
	let lastDerived = null;
	let draining = false;

	function enqueueOutput(entry, generation, topic, data, depth) {
		const out = { entry, generation, topic, data, depth, next: null };
		if (lastOutput) lastOutput.next = out;
		else firstOutput = out;
		lastOutput = out;
	}

	/** Keep an event for watchers that are not registered yet. */
	function keepForWatchers(topic, event, logical, notice) {
		try { _keepEarly(topic, logical, () => replayOf(topic, event, logical, notice)); }
		catch (error) { _reportWatcherFailure(topic, error); }
		_outsideLocks(_loadForEvents);
	}

	/**
	 * A function that delivers this event again later, to one watcher, in the
	 * async context of now.
	 */
	function replayOf(topic, event, logical, notice) {
		const value = _copyEventData(logical);
		const input = event === SOURCE_GAP_EVENT ? { [GAP_INPUT]: { data: value, notice } } : undefined;
		const inContext = AsyncLocalStorage.snapshot();
		return only => inContext(fireWatchers, topic, event, value, input, null, only);
	}

	// The event is already out, so a watcher that throws is reported and never
	// thrown at the publisher: the bus would skip the relay to the other servers,
	// a batch would look refused and its streams would not reload.
	// `only` names the one watcher that an event from before its registration goes to.
	function fireWatchers(topic, event, data, publication, resolve = null, only = null) {
		const waited = only === null && _lazyWatchers.size !== 0;
		const watched = only !== null || _watchedTopics.has(topic);
		if (!waited && !watched) return;
		const input = event === SOURCE_GAP_EVENT ? publication?.[GAP_INPUT] : null;
		let logical;
		try { logical = input ? input.data : resolve ? resolve(data) : data; }
		catch (error) { return _reportWatcherFailure(topic, error); }
		if (watched && !input && only === null) _noteReloadEvent(topic, event, logical, publication);
		if (waited) keepForWatchers(topic, event, logical, input?.notice);
		if (!watched) return;

		const depth = _currentHops();
		if (depth > _MAX_REACTIVE_DEPTH) return _reportReactiveCycle(topic);
		const prevDepth = _stack.depth;
		_stack.depth = depth + 1;
		const nested = collecting;
		collecting = true;
		try {
			_fireWatchersInner(topic, event, logical, input?.notice, depth + 1, only);
			// Follow aggregate outputs breadth first. A reset during a sibling
			// reducer invalidates even the values we have already computed.
			if (!nested) for (let out = firstOutput; out; out = out.next) {
				if (out.entry._aggregateBlocked || out.generation !== out.entry._generation) continue;
				_stack.depth = out.depth;
				try { _publishAggregateOutput(platform, out.entry, out.topic, 'set', out.data); }
				catch (error) { _reportAggregateFailure(out.entry, error); }
			}
		} catch (error) {
			_reportWatcherFailure(topic, error);
		} finally {
			_stack.depth = prevDepth;
			collecting = nested;
			if (!nested) {
				firstOutput = lastOutput = null;
				if (firstDerived && !draining) drainDerived();
			}
		}
	}

	// A compute can publish synchronously. Take its entry off the list first
	// so it can be invalidated again while the current compute is running.
	function drainDerived() {
		draining = true;
		try {
			while (firstDerived) {
				const link = firstDerived;
				const depth = link.depth;
				firstDerived = link.next;
				if (!firstDerived) lastDerived = null;
				link.next = null;
				link.depth = 0;
				_triggerDerived(link.entry, platform, depth);
			}
		} finally {
			draining = false;
		}
	}

	function _fireWatchersInner(topic, event, data, notice, depth, only) {
		const derivedEntries = only ? only.derived : _derivedBySource.get(topic);
		if (derivedEntries) {
			for (const entry of derivedEntries) {
				// With a debounce every worker waits and asks when its timer fires, so
				// the run goes to whoever leads then.
				if (entry.leaderOnly && !(entry.debounce > 0) && !_isReactiveLeader()) continue;
				let link = links.get(entry);
				if (!link) {
					link = { entry, depth, next: null };
					links.set(entry, link);
				} else if (link.depth) {
					if (depth < link.depth) link.depth = depth;
					continue;
				} else link.depth = depth;
				if (lastDerived) lastDerived.next = link;
				else firstDerived = link;
				lastDerived = link;
			}
		}

		// A gap invalidates derived values but carries no application event.
		if (notice) return;

		// Fire matching effects. An effect gets every event of every source it
		// watches: each call goes through its lane, which starts it off the publish
		// path, after the synchronous aggregates of this event have settled.
		const effectEntries = only ? only.effect : _effectBySource.get(topic);
		if (effectEntries) {
			for (const entry of effectEntries) {
				if (entry.leaderOnly && !(entry.debounce > 0) && !_isReactiveLeader()) continue;
				_fireEffect(entry, event, data, platform, depth);
			}
		}

		// Fire matching outbound webhooks. The leader is asked here, before any
		// scheduling, so the other workers do almost nothing. Each POST carries an
		// idempotency-key header, because a retry can deliver an event twice.
		const webhookOutEntries = only ? only.webhookOut : _webhookOutBySource.get(topic);
		if (webhookOutEntries) {
			if (_isReactiveLeader()) {
				if (_webhookEventSkipped) _reportWebhookTakeover();
				for (const entry of webhookOutEntries) _submitWebhookOut(entry, topic, event, data, platform);
			} else _webhookEventSkipped = true;
		}

		// An unrelated reducer must still see the event if a sibling throws.
		const aggregateEntries = only ? only.aggregate : _aggregateBySource.get(topic);
		if (aggregateEntries) {
			for (const entry of aggregateEntries) try {
				if (entry._aggregateBlocked || entry._requiresGenerationStore) {
					if (entry._untilGeneration) _keepUntilGeneration(entry, data, () => replayOf(topic, event, data, undefined));
					continue;
				}
				entry._aggregateUsed = true;
				const generation = entry._generation;
				const boundary = entry._generationChanged;
				if (entry.windowed) {
					// Windowed branch: each window holds its own state slice
					// (or hop-bucket array for sliding) and publishes to its
					// own output topic. Per-window debounce overrides the
					// aggregate-level default.
					// A tumbling window whose boundary has passed closes before the
					// event folds in, so the event lands in the window the wall
					// clock puts it in even when the boundary timer has not run yet.
					// Near a boundary the exact clock decides; the cached clock
					// already past it catches a wall clock that jumped forward while
					// the timer waits. Either way the roll itself checks the exact
					// clock. An upstream window's closing state closes only a window
					// whose boundary comes before the one that state belongs to, and
					// such a window is due: that boundary has passed.
					const cached = entry._tumbling ? runtimeNow() : 0;
					// Each window counts on its own; one that throws does not keep the
					// event from the others.
					let failed = false, failure;
					for (const win of entry.windowStates.values()) try {
						if (win.type === 'tumbling' && win.nextBoundary < _closingBoundary && (win.near || cached >= win.nextBoundary || _closingBoundary !== Infinity)) {
							_rollTumblingWindow(entry, win, wallEpoch(), platform);
						}
						if (generation !== entry._generation) break;
						// A loader reads what was published before it was called.
						if (win._snapshot && (only || win._snapshot.capture(event, data, platform, boundary))) continue;
						if (win.type === 'sliding') {
							if (!_foldEvent(entry, win.buckets[win.bucketIndex], event, data, generation)) break;
							if (win.privacy?.contributor) {
								try {
									const contributor = win.privacy.contributor(data);
									if (boundary !== entry._generationChanged) break;
									_cohortAdd(win.bucketCohorts[win.bucketIndex], contributor, win.privacy.k);
								} catch {}
							}
						} else if (!_reduceAggregate(entry, win, event, data, generation, boundary)) break;
						const winRef = win;
						// Privacy gate (k-anon suppress / keyed noise), then uniform piiRedact
						// (a no-op unless this output topic is also a declared piiRedact stream).
						const raw = _computeWindowState(win, entry.reducers, entry._reducerEntries);
						if (generation !== entry._generation) break;
						const _gw = _gateAggregate(winRef, raw, winRef.outputTopic);
						if (!_gw.publish) continue; // below k: hold the last published value
						const computed = _projectAndRedactOrDrop(winRef.outputTopic, _gw.value);
						if (computed === REDACT_DROP || generation !== entry._generation) continue;
						if (winRef.debounce > 0) {
							_holdAggregateOutput(entry, winRef, platform, computed, depth, generation);
						} else if (_closingBoundary !== Infinity) {
							_publishAggregateOutput(platform, entry, winRef.outputTopic, 'set', computed);
						} else {
							enqueueOutput(entry, generation, winRef.outputTopic, computed, depth);
						}
					} catch (error) {
						if (!failed) failure = error;
						failed = true;
					}
					if (failed) _reportAggregateFailure(entry, failure);
					continue;
				}

				if (entry._snapshot && (only || entry._snapshot.capture(event, data, platform, boundary))) continue;
				if (!_reduceAggregate(entry, entry, event, data, generation, boundary)) continue;
				// Privacy gate (k-anon suppress / keyed noise), then uniform piiRedact.
				const raw = _computeAggregateState(entry.state, entry.reducers, entry._reducerEntries);
				if (generation !== entry._generation) continue;
				const _ga = _gateAggregate(entry, raw, entry.topic);
				if (!_ga.publish) continue; // below k: hold the last published value
				const computed = _projectAndRedactOrDrop(entry.topic, _ga.value);
				if (computed === REDACT_DROP || generation !== entry._generation) continue;

				if (entry.debounce > 0) {
					_holdAggregateOutput(entry, entry, platform, computed, depth, generation);
				} else if (_closingBoundary !== Infinity) {
					_publishAggregateOutput(platform, entry, entry.topic, 'set', computed);
				} else {
					enqueueOutput(entry, generation, entry.topic, computed, depth);
				}
			} catch (error) {
				_reportAggregateFailure(entry, error);
			}
		}
	}

	// Inner publish used by the bus-wrap surrogate. Does the local
	// broadcast + watcher fan-out but NEVER relays - relay is the
	// outer `derivedPublish`'s job (via the wrapped surrogate). This
	// is also what runs when an inbound message arrives from another
	// instance, so cluster-relayed events fire derived / effect /
	// aggregate watchers on the receiving instance.
	//
	// It is also the single seam where a per-caller-gated room enumeration
	// channel diverts from the shared broadcast: local-origin AND cluster-
	// inbound deltas both land here immediately before the local fan-out, so
	// the gate's per-subscriber walk always runs on the instance that holds
	// the sockets. Watchers still fire on the raw delta - server-side derived
	// / effect / aggregate code is trusted; only the wire is per-caller.
	function derivedPublishLocal(topic, event, data, opts, resolve = null, noted = false) {
		// Local delivery is also where a bus relay from another instance lands:
		// an instance holding only subscribers receives every event this way, so
		// the silent-topic watchdog must see it here, not only on the publisher.
		// Only the synchronous handoff from _platformPublish already did it.
		// Never carry that fact across a bus or an application wrapper.
		if (!noted) _noteTopicPublish(topic);
		const frame = _isRoomTopic(topic) ? _orderRoomFrame(platform, topic, event, resolve ? resolve(data) : data) : null;
		if (frame !== null) {
			data = frame.data;
			if (frame.stale) {
				if (!frame.reload) fireWatchers(topic, event, data, opts);
				return true;
			}
		}
		const logical = resolve && _enumGates.has(topic) ? resolve(data) : data;
		if (_enumGates.size !== 0 && _enumGateIntercept(platform, topic, event, logical)) {
			fireWatchers(topic, event, logical, opts);
			return true;
		}
		const result = originalPublish(topic, frame === null ? event : frame.event, data, opts);
		if (_watchedTopics.size !== 0 || _lazyWatchers.size !== 0) fireWatchers(topic, event, data, opts, resolve);
		return result;
	}

	/** @param {Function} deliver @param {string} topic @param {any} event @param {any} row @param {any} opts */
	function deliverRow(deliver, topic, event, row, opts) {
		const data = _projectEvent(topic, event, row);
		return data !== REDACT_DROP && deliver(topic, event, data, opts);
	}

	// The bus reads deliverReceived from the platform at each delivery, so
	// replacing it here holds whichever of bus activation and this wrap ran first.
	if (originalDeliverReceived) {
		/** @type {any} */ (platform).deliverReceived = function derivedDeliverReceived(topic, event, data, opts) {
			if (heldPublishes !== null && data instanceof HeldRow) return _wait(topic, deliverRow, [derivedDeliverReceived, topic, event, data.row, opts], 3);
			if (event === SOURCE_GAP_EVENT && mayBeWatched(topic)) opts = captureGap(topic, data, opts);
			_noteTopicPublish(topic);
			_noteDelivered();
			const frame = _isRoomTopic(topic) ? _orderRoomFrame(platform, topic, event, data) : null;
			if (frame !== null) {
				data = frame.data;
				if (frame.stale) {
					if (!frame.reload) fireWatchers(topic, event, data, opts);
					return true;
				}
			}
			if (_enumGates.size !== 0 && _enumGateIntercept(platform, topic, event, data)) {
				fireWatchers(topic, event, data, opts);
				return true;
			}
			const result = originalDeliverReceived(topic, frame === null ? event : frame.event, data, opts);
			if (event === 'refreshed') _receiveList(() => fireWatchers(topic, event, data, opts));
			else fireWatchers(topic, event, data, opts);
			return result;
		};
	}

	if (typeof /** @type {any} */ (platform).deliverReceivedBatch === 'function') {
		const receive = /** @type {any} */ (platform).deliverReceivedBatch.bind(platform);
		/** @type {any} */ (platform).deliverReceivedBatch = (batch, opts) =>
			deliverBatch(captureBatchGaps(batch), opts, null, receive, false);
	}

	// A coalesced value goes to each socket and to the bus by itself and never
	// passes a publish. The publisher calls this once per value, and a bus once
	// per value that it receives. A bus passes the object that its sockets got,
	// so there the watchers get the copy.
	platform[NOTIFY_COALESCED] = (topic, event, data, isOwn) => {
		_noteTopicPublish(topic);
		if (mayBeWatched(topic)) fireWatchers(topic, event, isOwn ? data : _wireCopy(data));
	};

	function derivedPublishBatchedLocal(batch, opts, resolve = null) {
		return deliverBatch(batch, opts, resolve, originalPublishBatched, batchCallsPublish);
	}

	// Received batches use the same per-viewer checks and observers, but must
	// stay on the adapter's inbound path to avoid publishing them again.
	function deliverBatch(batch, opts, resolve, deliver, callsPublish) {
		if (_watchesSilence() && Array.isArray(batch)) {
			for (const item of batch) if (item && typeof item.topic === 'string') _noteTopicPublish(item.topic);
		}
		const rooms = Array.isArray(batch) ? _orderRoomBatch(platform, batch, resolve) : null;
		if (rooms) batch = rooms.deliver;
		let rest = batch;
		if (_enumGates.size !== 0 && Array.isArray(batch)) {
			// Divert gated enumeration deltas to the per-subscriber walk; only
			// the remainder broadcasts. Untouched batches come back as the same
			// array, so the common case stays allocation-free.
			rest = _enumGateInterceptBatch(platform, batch, resolve);
		}
		let result;
		if (deliver && (!Array.isArray(rest) || rest.length > 0)) {
			// Only older adapters re-enter platform.publish for the fallback.
			// Keep nested publishes from onCommit on the wrapped platform.
			if (callsPublish) {
				const publish = platform.publish;
				platform.publish = originalPublish;
				try { result = deliver(rest, opts); }
				finally { platform.publish = publish; }
			} else {
				result = deliver(rest, opts);
			}
		}
		if (rooms) batch = rooms.watch;
		if (Array.isArray(batch) && (_watchedTopics.size > 0 || _lazyWatchers.size > 0)) {
			for (const item of batch) {
				if (!item || typeof item.topic !== 'string') continue;
				if (item.event === 'refreshed' && deliver !== originalPublishBatched) _receiveList(() => fireWatchers(item.topic, item.event, item.data, item, resolve));
				else fireWatchers(item.topic, item.event, item.data, item, resolve);
			}
		}
		return result;
	}

	/**
	 * Local batch with watcher fan-out. The adapter keeps its own batch rules
	 * (all-or-nothing validation, delivery authorization, commit hooks); an
	 * adapter whose batch publishes through platform.publish gets the raw
	 * publish meanwhile, so watchers fire once, here. On such an adapter an
	 * entry a delivery policy defers is published after the swap ends, and its
	 * watchers can fire a second time.
	 * @param {any} messages @param {any} [options]
	 * @param {((data: any) => any) | null} [resolve]
	 */
	function derivedBatchLocal(messages, options, resolve = null) {
		if (!Array.isArray(messages)) return originalBatch(messages, options);
		// Gated enumeration deltas need the per-subscriber walk of the single publish.
		if (_enumGates.size !== 0) return _publishBatchEntries(messages, options, resolve
			? (topic, event, data, opts) => derivedPublishLocal(topic, event, data, opts, resolve)
			: derivedPublishLocal);
		if (_watchesSilence()) {
			for (const m of messages) if (m && typeof m.topic === 'string') _noteTopicPublish(m.topic);
		}
		let results;
		if (batchCallsPublish) {
			const publish = platform.publish;
			platform.publish = originalPublish;
			try { results = originalBatch(messages, options); }
			finally { platform.publish = publish; }
		} else {
			results = originalBatch(messages, options);
		}
		if (_watchedTopics.size > 0 || _lazyWatchers.size > 0) {
			for (const m of messages) {
				if (m && typeof m.topic === 'string') fireWatchers(m.topic, m.event, m.data, m, resolve);
			}
		}
		return results;
	}

	/**
	 * Publish a batch through a bus that relays single events only. Like the
	 * adapter, refuse a list with an entry it cannot send before the first one
	 * leaves, and send the last entry of each `coalesceKey`. Every entry is
	 * tried. The caller of a list then gets the first failure. The queue behind
	 * ctx.publish has nobody to tell and would send the events again, so there
	 * a failure is reported, as is a relay that fails later.
	 * @param {any[]} batch @param {any} options
	 * @param {(topic: string, event: string, data: any, options?: any) => any} publish
	 */
	function relayEach(batch, options, publish) {
		const queued = _takeQueued(), alone = batch.length === 1, last = new Map();
		batch.forEach((item, i) => { if (item.coalesceKey !== undefined) last.set(item.coalesceKey, i); });
		if (last.size > 0) batch = batch.filter((item, i) => item.coalesceKey === undefined || last.get(item.coalesceKey) === i);
		if (!queued && !alone) for (const item of batch) {
			const refusal = _publishRefusal(null, item.topic, item.event, item.data);
			if (refusal !== null) throw refusal;
			const opts = item.options;
			if (opts != null && !_canDeferOptions(typeof opts.seq === 'bigint' && opts.seq > 0n ? { ...opts, seq: true } : opts)) throw new LiveError('VALIDATION', 'A publish has an invalid seq, epoch or onCommit option');
		}
		const compress = options?.compress === true;
		/** @type {{ topic: string, error: unknown }[]} */
		const failures = [];
		/** @type {{ topic: string, sent: PromiseLike<unknown> }[]} */
		const later = [];
		/** @type {{ error: unknown } | null} */
		let commit = null;
		try {
			_publishBatchEntries(batch, options, (topic, event, data, opts) => {
				try {
					const sent = publish(topic, event, data, compress ? { ...opts, compress } : opts);
					if (sent !== null && typeof sent === 'object' && typeof sent.then === 'function') later.push({ topic, sent });
					return sent;
				} catch (error) { failures.push({ topic, error }); }
			});
		} catch (error) { commit = { error }; }
		if (later.length > 0) Promise.allSettled(later.map(({ sent }) => sent)).then((results) => {
			const lost = later.flatMap(({ topic }, i) => results[i].status === 'rejected' ? [{ topic, error: /** @type {PromiseRejectedResult} */ (results[i]).reason }] : []);
			if (lost.length > 0) _reportDeferredPublish('batch', lost[0].topic, lost[0].error, lost.length, lost.length + failures.length < batch.length);
		});
		if (failures.length > 0) {
			if (alone || !queued) throw failures[0].error;
			_reportDeferredPublish('batch', failures[0].topic, failures[0].error, failures.length, failures.length < batch.length);
		}
		if (commit !== null) throw commit.error;
	}

	// Outbound user-facing publish. When a bus is configured, routes
	// through the wrapped surrogate so the publish both broadcasts
	// locally (with watchers) and relays to the cluster in one step.
	// Without a bus, identical to the legacy local-only path.
	// The application's rows are projected before any of that. Rows this
	// package projected take the inner function (see PROJECTED).
	platform.publish = _projecting(function derivedPublish(topic, event, data, opts, noted = false) {
		if (event === SOURCE_GAP_EVENT && mayBeWatched(topic)) opts = captureGap(topic, data, opts);
		if (_localOnlyTarget === platform && _localOnlyTopic === topic) {
			_localOnlyTarget = null;
			_localOnlyTopic = null;
			return derivedPublishLocal(topic, event, data, opts);
		}
		if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
		if (_busPublish) return _busPublish(topic, event, data, opts);
		return derivedPublishLocal(topic, event, data, opts, null, noted);
	}, true);
	// The adapter's own helper keeps the publish it saw first.
	if (typeof /** @type {any} */ (platform).topic === 'function') {
		/** @type {any} */ (platform).topic = _platformTopics(platform);
	}

	if (originalPublishBatched) {
		// Wrap publishBatched too: ctx.publish takes the batched fast path
		// (queueMicrotask + platform.publishBatched) when no coalesce / transform
		// is registered, which is the default with the uWS adapter. Without
		// this wrap, derived / effect / aggregate watchers never fire on
		// publishes from the batched path - they only fire from the unbatched
		// platform.publish path that some test mocks happen to use.
		// An extension without deliverReceivedBatch hands a batch from another
		// instance to publishBatched, projected there, with every relay off.
		const receivesHere = typeof /** @type {any} */ (platform).deliverReceivedBatch !== 'function';
		/** @type {any} */ (platform).publishBatched = _projectingBatch(function derivedPublishBatched(batch, opts) {
			batch = captureBatchGaps(batch);
			if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
			if (_busPublishBatched) return _observeBusBatchReturn(_busPublishBatched(batch, opts), batch);
			if (_busPublishEach && Array.isArray(batch)) return relayEach(batch, opts, _busPublishEach);
			return derivedPublishBatchedLocal(batch, opts);
		}, true, receivesHere);
	}

	if (originalBatch) {
		// ctx.batch publishes through platform.batch. An adapter that runs batch
		// entries through its built-in publish never reaches the wrap above, so
		// batch takes the same bus relay and watcher fan-out itself.
		/** @type {any} */ (platform).batch = _projectingList(function derivedBatch(messages, options) {
			messages = captureBatchGaps(messages);
			if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
			if (_busBatch) return _observeBusBatchReturn(_busBatch(messages, options), messages);
			const publish = _busPublish;
			if (publish && Array.isArray(messages)) {
				/** @type {{ topic: string, sent: any }[] | null} */
				let attempts = null;
				let completed = false;
				try {
					const results = _publishBatchEntries(messages, options, (topic, event, data, opts) => {
						const sent = publish(topic, event, data, opts);
						if (sent !== null && typeof sent === 'object' && typeof sent.then === 'function') {
							(attempts ??= []).push({ topic, sent });
						}
						return sent;
					});
					completed = true;
					return results;
				} finally { if (attempts !== null) _observeBusBatch(attempts, messages.length, completed); }
			}
			return derivedBatchLocal(messages, options);
		}, true);
	}

	// Route platform.relayCoalesced through the active cluster bus when that
	// bus implements relayCoalesced (e.g. Redis pub/sub). Without a bus, leave
	// platform.relayCoalesced untouched so single-process / worker-cluster
	// platforms keep their native method and zero-bus platforms stay falsy.
	function derivedRelayCoalesced(topic, event, data, coalesceKey) {
		if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
		if (_busRelayCoalesced) {
			const accepted = _busRelayCoalesced(topic, event, data, coalesceKey);
			if (accepted !== false) return accepted;
		}
		return originalRelayCoalesced ? originalRelayCoalesced(topic, event, data, coalesceKey) : false;
	}
	// Used when the platform currently has no native relayCoalesced so a
	// publish-only bus falls back to ordinary fan-out without calling a
	// previously removed native hook, while native multi-worker platforms keep
	// derivedRelayCoalesced without a capability callback on hot writes.
	function derivedBusRelayCoalesced(topic, event, data, coalesceKey) {
		if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
		return _busRelayCoalesced ? _busRelayCoalesced(topic, event, data, coalesceKey) : false;
	}
	derivedBusRelayCoalesced[COALESCED_RELAY_AVAILABLE] = () => {
		if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
		return _busRelayCoalesced !== null;
	};
	function syncRelayCoalesced() {
		const current = /** @type {any} */ (platform).relayCoalesced;
		if (_getBus()) {
			if (originalRelayCoalesced !== null && current === originalRelayCoalescedRaw) {
				_replacedRelay = current;
				/** @type {any} */ (platform).relayCoalesced = derivedRelayCoalesced;
			} else if (current === undefined) {
				_replacedRelay = undefined;
				/** @type {any} */ (platform).relayCoalesced = derivedBusRelayCoalesced;
			}
		} else if (current === derivedRelayCoalesced || current === derivedBusRelayCoalesced) {
			if (_replacedRelay !== undefined) /** @type {any} */ (platform).relayCoalesced = _replacedRelay;
			else delete /** @type {any} */ (platform).relayCoalesced;
			_replacedRelay = undefined;
		}
	}
	if (_getBus()) syncRelayCoalesced();
	_registerBusRelaySync(platform, syncRelayCoalesced);
}

/**
 * Resolve a live context and revoke sockets whose identity/tenant scope changed.
 * With `cursor` (an iterator over `entry.subscribers.values()`), the scan
 * resumes where the previous selection stopped, so a caller can move on to
 * the next valid subscriber without re-checking the ones before it.
 */
function _currentDerivedContext(entry, platform, select = true, cursor = null) {
	let scopeKey = entry.fn.__derivedScopeKey;
	const isShared = entry.fn?.__streamScope === 'shared';
	// This scratch context is used only by internal identity helpers and never
	// escapes to scope callbacks or compute functions.
	const identityCtx = scopeKey ? null : { user: null, ws: null, tenantId: null };
	if (scopeKey) {
		try {
			const now = platform?.now || runtimeNow;
			const random = platform?.random || _runtimeRandom;
			const hlc = platform?.hlc || _localHlc;
			const previous = entry.scopeRuntime;
			if (!previous || previous.now !== now || previous.random !== random || previous.hlc !== hlc) {
				entry.scopeRuntime = { now, random, hlc };
				// Invalidate every view before selecting a compute context; the
				// later delivery scan must also rebuild the remaining members.
				for (const member of entry.subscribers.values()) member.scopeCtx = null;
			}
		} catch {
			// A failed runtime lookup denies every member through the ordinary
			// scope-validation path, including its client notification/cleanup.
			scopeKey = () => null;
		}
	}
	// A Map iterator has no return(), so leaving the loop early keeps the
	// cursor where it stopped.
	for (const subscriber of cursor || entry.subscribers.values()) {
		const ws = subscriber.ctx.ws || null;
		const subTenantId = subscriber.tenantId !== undefined ? subscriber.tenantId : entry.tenantId;
		const subUnscoped = subTenantId === null && !_isTenancyEnabled();
		let user, ctx, valid = false;
		try {
			user = ws?.getUserData ? ws.getUserData() : subscriber.ctx.user;
			const resolvedTenant = subUnscoped ? null : _resolveTenant(user);
			if (subUnscoped || resolvedTenant === subTenantId) {
				// Default identity checks need only user/ws. Build the full public
				// context only for a custom scope callback or the selected compute.
				if (scopeKey) {
					ctx = subscriber.scopeCtx;
					if (!ctx || ctx.user !== (user || null) || subscriber.scopePlatform !== platform ||
						subscriber.scopeTenancy !== _isTenancyEnabled() ||
						ctx.requestId !== platform?.requestId ||
						ctx.connectionId !== (ws ? platform?.connectionId ?? platform?.requestId : undefined)) {
						ctx = subscriber.scopeCtx = _buildCtx(user || null, ws, platform, _getCtxHelpers(platform), null);
						subscriber.scopePlatform = platform;
						subscriber.scopeTenancy = _isTenancyEnabled();
					}
					ctx.user = user || null;
					ctx.traceContext = platform?.traceContext ?? null;
					ctx.trace = platform?.trace ?? null;
				}
				else { identityCtx.user = user; identityCtx.ws = ws; identityCtx.tenantId = resolvedTenant; ctx = identityCtx; }
				valid = _matchesDerivedScope(ctx, entry.args, scopeKey, entry.scope, isShared);
			}
		} catch { valid = false; }
		if (valid) {
			// Before compute only select one valid context. The mandatory scan
			// after compute checks every recipient before any output is delivered.
			if (select) {
				// A derived output can serve several sockets. Preserve the historic
				// detached compute context while selecting current user data.
				const selected = _buildCtx(user || null, null, platform, _getCtxHelpers(platform), null);
				selected[CALL_PATH] = entry.fn.__routePath;
				return selected;
			}
			continue;
		}
		// Remove transport membership before another member of this scope can
		// publish. Drain our records synchronously; deferred hooks are idempotent.
		const count = subscriber.count;
		try {
			if (ws) {
				try { platform.send(ws, '__rpc', '__topic_error', { topic: entry.topic, code: 'FORBIDDEN', error: 'Stream access changed; subscribe again to refresh your view' }); } catch {}
				try { _releaseStream(ws, entry.topic, platform, entry.fn, subTenantId); }
				finally {
					// The adapter may synchronously invoke the public unsubscribe
					// hook; ownership has already been drained with our lifetime mark.
					if (hasPlatformCapability(platform, 'unsubscribe')) platform.unsubscribe(ws, entry.topic);
					else for (let i = 0; i < count; i++) ws.unsubscribe?.(entry.topic);
				}
			}
		} finally {
			for (let i = 0; i < count; i++) _deactivateDynamicDerived(entry.fn, entry.topic, subscriber.ctx);
		}
	}
	return null;
}

/**
 * The registered export path is shared across all instances. Never use a
 * resolved topic, event, or subscriber context to identify a failure.
 * @param {'derived' | 'effect' | 'aggregate'} kind
 * @param {unknown} err
 * @param {string} path
 */
export function _reportReactiveError(kind, err, path) {
	_report(state, 'serverErrorHandler', kind, err, { kind, path });
}

function _releaseDerivedRun(entry, run, outcome) {
	entry.running = null;
	if (run.deadline !== null) clearTimer(run.deadline);
	_bgInflight('derived', -1);
	_bgDone('derived', run.startedAt, outcome);
}

const _MAX_REACTIVE_DEPTH = 8;

/** Keep a bounded record even when applications create dynamic topics. */
const _reportedCycles = new Set();

/**
 * Report a chain of reactive hops that was cut, once per topic.
 * @param {string} topic
 */
function _reportReactiveCycle(topic) {
	if (_reportedCycles.has(topic) || _reportedCycles.size >= 1000) return;
	_reportedCycles.add(topic);
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.reactive', event: 'reactive.chain.stopped',
		severity: 'error', dataClass: 'application',
		message: realtimeErrorMessage(REALTIME_ERROR_IDS.REACTIVE_CHAIN_STOPPED),
		attributes: { topic, maxHops: _MAX_REACTIVE_DEPTH + 1 }
	});
}

/** @param {any} entry @param {any} platform @param {number} depth */
function _triggerDerived(entry, platform, depth) {
	if (!entry.active) return;
	_cancelRetry(entry);
	entry.generation++;
	entry.pending = true;
	const round = _workRound();
	if (entry._pendingDepth === undefined) {
		entry._pendingDepth = depth;
		entry._pendingRound = round;
	} else {
		if (depth < entry._pendingDepth) entry._pendingDepth = depth;
		if (round < entry._pendingRound) entry._pendingRound = round;
	}
	if (entry.debounce > 0) {
		entry._heldFor = platform;
		if (entry.timer) clearTimer(entry.timer);
		entry.timer = setTimer(() => {
			entry.timer = null;
			_recomputeHeld(entry, platform);
		}, entry.debounce);
	} else {
		_recomputeDerived(entry, platform);
	}
}

/** Start the recompute of a debounced derived stream. @param {any} entry @param {any} platform */
function _recomputeHeld(entry, platform) {
	if (entry.leaderOnly && !_isReactiveLeader()) {
		entry.pending = false;
		entry._pendingDepth = undefined;
		return;
	}
	_recomputeDerived(entry, platform);
}

/** @param {any} entry @param {string} event @param {any} data @param {any} platform @param {number} depth */
function _fireEffect(entry, event, data, platform, depth) {
	if (!(entry.debounce > 0)) return _submitEffect(entry, event, data, platform, depth);
	_hold(entry, depth, (hops, round) => {
		if (entry.leaderOnly && !_isReactiveLeader()) return;
		_submitEffect(entry, event, data, platform, hops, round);
	});
}

/** Whether anybody misses the result of a watcher that never finishes. @param {any} entry @param {string} topic */
function _isMissed(entry, topic) {
	return entry.leaderOnly || _watchedTopics.has(topic);
}

/**
 * Start what debounced watchers hold when a stop waits for it. A derived
 * stream or aggregate only counts when no other server publishes its result, or
 * when something here watches it: every server with viewers computes its own.
 * @returns {boolean} whether anything was started
 */
export function _startHeldWork() {
	let started = false;
	const send = (/** @type {any} */ holder) => {
		if (!holder._held || !_isAwaited(holder._held.round)) return;
		started = true;
		_sendHeld(holder);
	};
	for (const entry of effectRegistry.values()) send(entry);
	for (const entry of aggregateRegistry.values()) {
		if (!entry.windowStates) { if (_isMissed(entry, entry.topic)) send(entry); }
		else for (const win of entry.windowStates.values()) if (_isMissed(entry, win.outputTopic)) send(win);
	}
	for (const entry of _derivedEntries()) {
		if (!entry.timer || !_isAwaited(entry._pendingRound) || !_isMissed(entry, entry.topic)) continue;
		started = true;
		clearTimer(entry.timer);
		entry.timer = null;
		_recomputeHeld(entry, entry._heldFor);
	}
	return started;
}

/** How many debounced effects a stop has not started. */
export function _countHeldEffects() {
	let held = 0;
	for (const entry of effectRegistry.values()) if (entry._held && _isAwaited(entry._held.round)) held++;
	return held;
}

/** The recomputes that a stop waits for. @returns {Array<{ kind: string, path: string, calls: number }>} */
export function _awaitedDerived() {
	const left = [];
	for (const entry of _derivedEntries()) {
		if (entry.running && _isAwaited(entry.running.round) && _isMissed(entry, entry.topic)) left.push({ kind: 'derived', path: entry.id, calls: 1 });
	}
	return left;
}

function* _derivedEntries() {
	for (const entry of derivedRegistry.values()) {
		if (entry.instances) yield* entry.instances.values();
		else yield entry;
	}
}

/** @param {any} entry */
export function _stopEffectEntry(entry) {
	_dropHeld(entry);
}

// HMR can restore the same entry. Invalidate the run itself, including delayed
// middleware callbacks, before a restored entry is allowed to recompute.
export function _stopDerivedEntry(entry) {
	entry.active = false;
	entry.generation++;
	entry.pending = false;
	entry._pendingDepth = undefined;
	entry.blockedPlatform = null;
	_cancelRetry(entry);
	if (entry.timer) clearTimer(entry.timer);
	entry.timer = null;
	if (entry.running) {
		entry.abandoned++;
		_releaseDerivedRun(entry, entry.running, 'skipped');
	}
}

/**
 * Recompute again later when an open breaker answered or its probe failed. The
 * page would miss the change otherwise: no other source event has to follow.
 */
function _retryDerived(entry, platform) {
	if (!entry.active || entry.pending) return;
	_scheduleRetry(entry, () => { if (!_isShuttingDown()) _triggerDerived(entry, platform, 1); });
}

function _derivedTimedOut(entry, run, platform) {
	if (entry.running !== run) return;
	// The default is a stall detector. Existing slow queries can still supply
	// their value if it remains current. Explicit deadlines discard it.
	run.allowLate = entry.timeoutMs === undefined;
	_unframed.delete(run);
	entry.abandoned++;
	_releaseDerivedRun(entry, run, 'timeout');
	const timeoutMs = entry.timeoutMs ?? EFFECT_TIMEOUT_MS;
	const err = new LiveError('TIMEOUT', 'live.derived() recomputation exceeded timeoutMs ' + timeoutMs);
	_reportReactiveError('derived', err, entry.id);
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.reactive', event: 'reactive.derived.timeout',
		severity: 'warn', dataClass: 'operational',
		message: 'A derived recomputation exceeded its deadline and released its slot.',
		attributes: { path: entry.id, timeoutMs }
	});
	if (_trackFallback(entry.fn)) _retryDerived(entry, platform);
	if (entry.active && entry.pending && !entry.timer) _recomputeDerived(entry, platform);
}

function _mayFinishDerived(entry, run, generation) {
	return entry.running === run || (run.allowLate && entry.active && entry.generation === generation);
}

/**
 * Recompute a derived stream and publish the result.
 * For dynamic instances, entry.args holds the runtime args and a ctx is built from the platform.
 * @param {any} entry
 * @param {import('svelte-adapter-uws').Platform} platform
 */
function _recomputeDerived(entry, platform) {
	if (entry.running || !entry.active) return;
	if (_carriesLock()) return _outsideLocks(_recomputeDerived, entry, platform);
	// A deadline frees the slot, but cannot cancel application work. Keep at
	// most two calls alive per output, with one latest invalidation behind them.
	if (entry.abandoned >= 2) {
		entry.blockedPlatform = platform;
		return;
	}
	const round = entry._pendingDepth === undefined ? _workRound() : entry._pendingRound;
	const frame = { depth: entry._pendingDepth ?? 1, active: true, round };
	entry._pendingDepth = undefined;
	const run = entry.running = { startedAt: _bgClock(), deadline: null, allowLate: false, round, isSettled: false };
	entry.pending = false;
	_bgInflight('derived', 1);
	// A compute that answers at once is over before anything can await, so the
	// hop count on the stack is enough for it.
	if (_needsFrame(entry.answersLater)) _reactiveDepth.run(frame, _runDerived, entry, platform, run, frame);
	else {
		const previous = _stack.depth;
		_stack.depth = frame.depth;
		try {
			const done = _runDerived(entry, platform, run, frame);
			if (!run.isSettled) {
				_unframed.add(run);
				done.finally(() => _unframed.delete(run));
			}
		} finally { _stack.depth = previous; }
	}
	// The first await resumes before this microtask for already-fulfilled
	// values. Only genuinely pending calls need a timer.
	if (!run.isSettled && entry.timeoutMs !== Infinity && entry.running === run) Promise.resolve().then(() => {
		if (entry.running !== run) return;
		run.deadline = setTimer(_derivedTimedOut, entry.timeoutMs ?? EFFECT_TIMEOUT_MS, entry, run, platform);
		run.deadline?.unref?.();
	});
}

/**
 * Learn from the answer of a compute whether its later runs need an async frame,
 * and whether this one can still hang.
 * @template T
 * @param {any} entry @param {{ isSettled: boolean }} run @param {T} answer
 * @returns {T}
 */
function _noteAnswer(entry, run, answer) {
	if (answer && typeof /** @type {any} */ (answer).then === 'function') entry.answersLater = true;
	else {
		run.isSettled = true;
		entry.answersLater ??= false;
	}
	return answer;
}

async function _runDerived(entry, platform, run, frame) {
	/** @type {'ok' | 'error'} */
	let outcome = 'ok';
	let generation = entry.generation;
	let previous = -1;
	try {
		let result;
		const tracked = _trackFallback(entry.fn);
		if (entry.args) {
			// Run under one valid subscriber's detached ctx (ws is null: the output
			// serves every subscriber). Middleware that throws before calling next
			// refuses that subscriber and the next one is tried; middleware that
			// returns without calling next skips the recompute; a compute throw
			// ends it.
			const cursor = entry.subscribers.values();
			let refused = null;
			for (;;) {
				const ctx = _currentDerivedContext(entry, platform, true, cursor);
				if (!_mayFinishDerived(entry, run, generation)) return;
				if (!ctx) {
					if (refused) throw refused.err;
					return;
				}
				ctx.rerun = 'derived';
				generation = entry.generation;
				entry.pending = false;
				let entered = false;
				try {
					result = await _noteAnswer(entry, run, _runTracked(tracked, _runWithMiddleware, ctx, () => {
						if (!_mayFinishDerived(entry, run, generation)) return;
						entered = true;
						return entry.fn(ctx, ...entry.args);
					}));
					if (!_mayFinishDerived(entry, run, generation) || !entered) return;
					break;
				} catch (err) {
					if (entry.running !== run) return;
					if (entered) throw err;
					refused = { err };
				}
			}
			_currentDerivedContext(entry, platform, false);
		} else {
			result = await _noteAnswer(entry, run, _runTracked(tracked, entry.fn));
		}
		// Nothing awaits from here on, so the hop count on the stack covers what
		// can publish the source again: a redactor, the publish and `onError`.
		previous = _stack.depth;
		_stack.depth = frame.depth;
		if (tracked?.failure) throw tracked.failure.err;
		// A source change invalidates the result immediately, including while
		// the next debounce timer is waiting. Only the current lifetime can emit.
		// A stop does not wait for the next run, so the result it did wait for counts.
		if ((entry.generation !== generation && !_isAwaited(run.round)) || !_mayFinishDerived(entry, run, generation)) return;
		if (tracked?.fallback) {
			_retryDerived(entry, platform);
			return;
		}
		_cancelRetry(entry);
		entry.retries = 0;
		// Uniform piiRedact: a derived stream recomputes from sources and may
		// carry PII; redact if its topic declared piiRedact (no-op otherwise).
		// Clients take a page apart on `refreshed`, like the first answer.
		// With latest, a list replaces all rows and a single value appends.
		const page = isPage(result);
		const list = Array.isArray(result) && (entry._declaration ?? entry.fn).__streamOptions?.merge === 'latest';
		const event = page || list ? 'refreshed' : entry.snapshotEvent;
		const wire = _projectEvent(entry.topic, event, page ? _pageOf(result, result.data) : result, true, !!entry.subscribers);
		if (wire !== REDACT_DROP && !(entry.replay && _maybeReplayPublish(platform, entry.topic, event, wire))) {
			_platformPublish(platform, entry.topic, event, wire, UNSEQUENCED);
		}
	} catch (err) {
		if (entry.running !== run) return;
		outcome = 'error';
		if (_retriesFailure(entry.fn, err)) _retryDerived(entry, platform);
		else entry.retries = 0;
		_reportReactiveError('derived', err, entry.id);
		emitOperationalEvent({
			source: 'svelte-realtime',
			component: 'server.reactive',
			event: 'reactive.derived.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'A derived stream recomputation failed; later source events may retry it.',
			attributes: { topic: entry.topic, error: diagnosticErrorMessage(err), help: 'https://svti.me/derived' }
		});
		printDevStack(err);
	} finally {
		frame.active = false;
		if (previous !== -1) _stack.depth = previous;
		if (entry.running === run) {
			_releaseDerivedRun(entry, run, outcome);
			if (entry.active && entry.pending && !entry.timer) _recomputeDerived(entry, platform);
		} else {
			// A stale settlement only frees capacity. It must not release a newer
			// slot, report another outcome or run ahead of a pending debounce.
			entry.abandoned--;
			const blocked = entry.blockedPlatform;
			entry.blockedPlatform = null;
			if (blocked && entry.active && entry.pending && !entry.timer) _recomputeDerived(entry, blocked);
		}
	}
}

/**
 * Arbitrary reducer state cannot be inverted or attributed from a bounded cohort.
 * An explicit reset policy clears every aggregate holder, across all contributors.
 * A retain policy keeps reducer state (declared non-personal) and clears the
 * k-anonymity cohorts whole, since a contributor id need not be the forgotten
 * userId (a numeric id, an email); they rebuild from new events. Missing
 * policies and failed resets are incomplete erasure, even if no cohort
 * currently contains the user. The historical surface name remains compatible.
 *
 * With `holders`, each aggregate holder (an aggregate, or one window of it) is
 * keyed by its output topic: one handled before is in `done` and never reset
 * again (it holds other users' data by then), one of an aggregate without an
 * erasure policy goes to `never` and is not tried again, and one whose reset
 * failed goes to `failed`, the only kind a later call retries. The first call
 * records the holders it finds in `known`; later calls touch no other holder,
 * since one registered since (a new or renamed aggregate after a reload) holds
 * only data written after the erasure. A failed holder that is gone moves to
 * `never`.
 * @param {string} contributorId
 * @param {any} [platform]
 * @param {{ done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }} [holders]
 * @param {any[]} [selected]
 * @returns {number}
 */
function _purgeAggregateEntries(contributorId, platform, holders, selected) {
	/** @param {any} entry @param {any} holder */
	const keyOf = (entry, holder) => holder.outputTopic || entry.topic;
	/** @param {any} entry */
	const allHolders = (entry) => (entry.windowStates ? [...entry.windowStates.values()] : [entry]);
	const all = [..._aggregateBySource.values()].flatMap(group => [...group]);
	if (holders) {
		const present = new Set(all.flatMap((entry) => allHolders(entry).map((holder) => keyOf(entry, holder))));
		if (!holders.scoped) for (const key of present) holders.known.add(key);
		for (const key of holders.failed) {
			if (present.has(key)) continue;
			holders.failed.delete(key);
			holders.never.add(key);
		}
		holders.scoped = true;
	}
	/** @param {any} entry */
	const pendingHolders = (entry) => allHolders(entry).filter((holder) => {
		if (!holders) return true;
		const key = keyOf(entry, holder);
		return holders.known.has(key) && !holders.done.has(key) && !holders.never.has(key);
	});
	const entries = new Set((selected || all).filter((entry) => pendingHolders(entry).length > 0));
	const quarantined = [];
	const failures = [];
	const resets = [];
	let count = 0;
	// Quarantine every aggregate before invoking application initializers or
	// publishers: reentrant source events must not repopulate an erased holder.
	for (const entry of entries) {
		if (entry._requiresGenerationStore) {
			failures.push(_missingAggregateGenerationStore());
			for (const holder of pendingHolders(entry)) holders?.failed.add(keyOf(entry, holder));
			entries.delete(entry);
			continue;
		}
		entry._aggregateUsed = true;
		quarantined.push([entry, entry._aggregateBlocked]);
		entry._aggregateBlocked = true;
	}
	try {
		for (const entry of entries) {
			if (entry.forget === 'reset') {
				_advanceLocalAggregateGeneration(entry);
				_invalidateAggregateGeneration(entry);
				entry._hydrationPromise = null;
			} else if (entry.forget === 'retain') _invalidateAggregatePublication(entry);
			for (const holder of pendingHolders(entry)) {
				if (entry.forget === 'retain') {
					if (holder.cohort) holder.cohort.clear();
					if (holder.bucketCohorts) for (const cohort of holder.bucketCohorts) cohort.clear();
					holders?.done.add(keyOf(entry, holder));
					continue;
				}
				if (entry.forget !== 'reset') {
					if (holder.cohort) holder.cohort.delete(contributorId);
					if (holder.bucketCohorts) for (const cohort of holder.bucketCohorts) cohort.delete(contributorId);
					failures.push(new Error('Aggregate has no erasure policy'));
					holders?.never.add(keyOf(entry, holder));
					continue;
				}
				_dropHeld(holder);
				holder._snapshotLoader = null;
				// Drop all old references first, including when init/compute/clone
				// fails. A subsequent live.forget retries the incomplete reset.
				if (holder.buckets) holder.buckets = Array.from({ length: holder.bucketCount }, () => ({}));
				else holder.state = {};
				holder._lastWire = undefined;
				if (holder.cohort) holder.cohort.clear();
				if (holder.bucketCohorts) for (const cohort of holder.bucketCohorts) cohort.clear();
				resets.push([entry, holder, entry._generation]);
			}
		}
		// All old holder references are gone before any initializer runs.
		for (const [entry, holder, generation] of resets) {
			try {
				if (entry._generation !== generation) throw new Error('Aggregate reset was superseded');
				if (holder.buckets) {
					const buckets = Array.from({ length: holder.bucketCount }, () => _createAggregateState(entry.reducers, entry.forget));
					if (entry._generation !== generation) throw new Error('Aggregate reset was superseded');
					holder.buckets = buckets;
					holder.bucketIndex = 0;
				} else {
					const initial = _createAggregateState(entry.reducers, entry.forget);
					if (entry._generation !== generation) throw new Error('Aggregate reset was superseded');
					holder.state = initial;
				}
				const clean = _copyAggregateState(entry.windowStates ? _computeWindowState(holder, entry.reducers, entry._reducerEntries) : _computeAggregateState(holder.state, entry.reducers, entry._reducerEntries));
				if (entry._generation !== generation) throw new Error('Aggregate reset was superseded');
				holder._lastWire = clean;
				const topic = holder.outputTopic || entry.topic;
				// A reset emits the clean initial value even below k, so clients
				// discard the previously held value containing erased input. Only
				// this worker's reset has completed, so do not replace peer output.
				const wire = _projectAndRedactOrDrop(topic, clean);
				if (wire === REDACT_DROP) throw new Error('Aggregate erasure reset was dropped by redaction');
				if (entry._generation !== generation) throw new Error('Aggregate reset was superseded');
				if (platform) _publishOnlyLocal(platform, topic, 'set', wire);
				count++;
				holders?.done.add(keyOf(entry, holder));
				holders?.failed.delete(keyOf(entry, holder));
			} catch (error) {
				failures.push(error);
				holders?.failed.add(keyOf(entry, holder));
			}
		}
	} finally {
		for (const [entry, blocked] of quarantined) entry._aggregateBlocked = blocked;
	}
	if (failures.length || (!selected && holders && holders.never.size > 0)) throw new AggregateError(failures, 'Aggregate erasure incomplete');
	return count;
}

/**
 * Reset local holders after advancing the optional durable generation. Entries
 * remain in the source index while awaiting storage so overlapping erasures
 * reach them, but source folds, timers and loaders cannot use their old state.
 * @param {string} contributorId @param {any} [platform] @param {any} [holders]
 * @param {any} [erasure] @param {(value: any) => any} [wait]
 * @returns {number | Promise<number>}
 */
export function _purgeAggregateCohorts(contributorId, platform = state.cronPlatform || state.derivedPlatform, holders, erasure, wait = value => value) {
	_eraseEarly();
	const all = [...new Set([..._aggregateBySource.values()].flatMap(group => [...group]))];
	const persisted = all.filter(entry => entry._persistedGeneration);
	if (!persisted.length) return _purgeAggregateEntries(contributorId, platform, holders);
	const failures = [];
	let count = 0;
	try { count = _purgeAggregateEntries(contributorId, platform, holders, all.filter(entry => !entry._persistedGeneration)); }
	catch (error) { failures.push(error); }
	const tasks = persisted.map(entry => {
		try {
			return _advanceAggregateGeneration(entry, erasure, () => {
				for (const holder of entry.windowStates ? entry.windowStates.values() : [entry]) {
					_dropHeld(holder);
					if (holder.buckets) holder.buckets = Array.from({ length: holder.bucketCount }, () => ({}));
					else holder.state = {};
					holder._lastWire = undefined;
					holder.cohort?.clear();
					if (holder.bucketCohorts) for (const cohort of holder.bucketCohorts) cohort.clear();
				}
			}, () => _purgeAggregateEntries(contributorId, platform, holders, [entry]), wait);
		} catch (error) { return Promise.reject(error); }
	});
	return Promise.allSettled(tasks).then(results => {
		for (const result of results) {
			if (result.status === 'fulfilled') count += result.value;
			else failures.push(result.reason);
		}
		if (failures.length || (holders && holders.never.size > 0)) throw new AggregateError(failures, 'Aggregate erasure incomplete');
		return count;
	});
}

/**
 * Validate and resolve the source topics returned by a dynamic `live.derived`
 * source factory. Refuses non-strings, reserved `__` system topics, and (on
 * unscoped connections) `@t/`-prefixed tenant namespaces.
 * @param {string | null | undefined} tenantId
 * @param {any} rawSources
 * @returns {string[] | null}
 */
function _resolveDerivedSources(scope, tenantId, rawSources) {
	if (!Array.isArray(rawSources) || rawSources.length === 0) return null;
	/** @type {string[]} */
	const resolved = new Array(rawSources.length);
	for (let i = 0; i < rawSources.length; i++) {
		const raw = rawSources[i];
		if (typeof raw !== 'string') {
			throw new LiveError('INVALID_REQUEST', 'Topic function must return a string, got ' + typeof raw);
		}
		if (raw.startsWith('__')) {
			throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
		}
		resolved[i] = _resolveSurfaceTopic(scope, tenantId, raw);
	}
	return resolved;
}

/**
 * Evaluate and validate a dynamic `live.derived` stream's watched sources once
 * per subscribe, after access filtering and before topic subscription. Reuses
 * the validated sources when an active instance already exists for this topic.
 * @param {any} fn
 * @param {string} resolvedTopic
 * @param {string | null | undefined} tenantId
 * @param {any[]} args
 * @returns {string[] | null | undefined}
 */
export function _prepareDynamicDerivedSources(fn, resolvedTopic, tenantId, args) {
	const entry = _dynamicDerivedByFn.get(fn);
	const existing = entry?.instances.get(resolvedTopic);
	if (existing) return existing.resolvedSources;
	const factory = entry ? entry.sourceFactory : fn.__derivedSourceFactory;
	if (typeof factory !== 'function') return undefined;
	return _resolveDerivedSources(fn.__streamScope, tenantId, _plainValue(factory(...args), 'live.derived: source factory'));
}

/**
 * Activate a dynamic derived instance for a resolved topic.
 * Wires the instance's resolved sources into _derivedBySource so publishes trigger recomputation.
 * @param {Function} fn - The derived compute function
 * @param {string} resolvedTopic - The resolved output topic
 * @param {any} ctx - The subscribing connection context
 * @param {any[]} [subscribeArgs] - Original stream arguments
 * @param {string[] | null} [preResolvedSources] - Pre-validated source topics from dispatch
 */
export function _activateDynamicDerived(fn, resolvedTopic, ctx, subscribeArgs, preResolvedSources) {
	ctx ||= {};
	const user = ctx.user;
	const entry = _dynamicDerivedByFn.get(fn);
	if (!entry) return;

	// The subscribe hook hands us the WIRE output topic (the dispatch chokepoint
	// prefixed it under a tenant or `@s/` for shared surfaces). Instances are
	// keyed by that wire topic, and each subscriber retains its own trusted
	// tenantId so shared derived instances verify each subscriber's tenant
	// stability independently.
	const tenantId = _resolveTenant(user);
	const streamScope = /** @type {any} */ (fn).__streamScope;
	const isShared = streamScope === 'shared';

	entry.fns.add(fn);
	const existing = entry.instances.get(resolvedTopic);
	if (existing) {
		existing.refCount++;
		const subscriber = existing.subscribers.get(ctx.ws || null);
		if (subscriber) subscriber.count++;
		else existing.subscribers.set(ctx.ws || null, { ctx: { ws: ctx.ws, user: ctx.ws ? undefined : ctx.user }, tenantId, count: 1 });
		return;
	}

	// Late activation: if _activateDerived returned early before dynamic
	// entries existed, wrap platform.publish now that we have something
	// to watch. Shared with the static aggregate / effect / derived
	// registration paths via `_maybeLateActivate`.
	_maybeLateActivate(true);

	const args = subscribeArgs;
	if (!args) return;

	const resolvedSources = preResolvedSources !== undefined
		? preResolvedSources
		: _resolveDerivedSources(streamScope, tenantId, _plainValue(entry.sourceFactory(...args), 'live.derived: source factory'));
	if (!resolvedSources || resolvedSources.length === 0) {
		emitRuntimeFailure({
			component: 'server.reactive', event: 'reactive.derived.empty-sources', severity: 'warn',
			message: 'A derived sourceFactory returned no sources. The stream will not recompute on publishes.'
		}, { topic: resolvedTopic });
		return;
	}

	const scopeCtx = ctx.tenantId !== undefined ? ctx : { ...ctx, tenantId };
	const instance = {
		id: entry.id,
		fn: entry.fn,
		args,
		topic: resolvedTopic,
		snapshotEvent: entry.snapshotEvent,
		replay: entry.replay,
		resolvedSources,
		debounce: entry.debounce,
		timeoutMs: entry.timeoutMs,
		timer: null,
		refCount: 1,
		active: true, generation: 0, running: null, abandoned: 0, pending: false, retryTimer: null, retries: 0,
		subscribers: new Map([[ctx.ws || null, { ctx: { ws: ctx.ws, user: ctx.ws ? undefined : ctx.user }, tenantId, count: 1 }]]),
		scope: _derivedScope(scopeCtx, args, /** @type {any} */ (fn).__derivedScopeKey, isShared),
		tenantId
	};

	entry.instances.set(resolvedTopic, instance);
	_watchDerived(instance);
}

/**
 * Hand the open views of a stream with dynamic sources to its registration
 * after a development reload, and compute their values again. A subscriber
 * leaves through the function it subscribed with, so `fns` keeps those.
 * @param {any} entry @param {any} previous
 */
export function _reopenDerived(entry, previous) {
	entry.instances = previous.instances;
	if (entry.instances.size === 0) return;
	entry.fns = previous.fns;
	for (const fn of entry.fns) _dynamicDerivedByFn.set(fn, entry);
	const platform = state.derivedPlatform;
	for (let [topic, instance] of entry.instances) {
		if (instance.fn !== entry.fn) {
			const { fn, snapshotEvent, replay, debounce, leaderOnly, timeoutMs } = entry;
			// A copy, because calls of the old function that hang still count in the old instance.
			instance = { ...instance, fn, snapshotEvent, replay, debounce, leaderOnly, timeoutMs, abandoned: 0 };
			entry.instances.set(topic, instance);
			let sourcePromised = false;
			try {
				const rawSources = entry.sourceFactory(...instance.args);
				sourcePromised = rawSources !== null && typeof rawSources === 'object' && typeof rawSources.then === 'function';
				instance.resolvedSources = _resolveDerivedSources(fn.__streamScope, instance.tenantId, _plainValue(rawSources, 'live.derived: source factory')) || [];
			}
			catch (err) {
				instance.resolvedSources = [];
				_reportReactiveError('derived', err, entry.id);
				if (sourcePromised) {
					for (const subscriber of [...instance.subscribers.values()]) {
						const ws = subscriber.ctx.ws;
						if (!ws || !platform) continue;
						try { platform.send(ws, '__rpc', '__topic_error', { topic, code: 'INTERNAL_ERROR', error: 'Derived sources could not be resolved; subscribe again after the stream is fixed' }); } catch {}
						try { _releaseStream(ws, topic, platform, null, subscriber.tenantId); }
						catch (releaseError) { _reportReactiveError('derived', releaseError, entry.id); }
						try {
							if (hasPlatformCapability(platform, 'unsubscribe')) platform.unsubscribe(ws, topic);
							else for (let i = 0; i < subscriber.count; i++) ws.unsubscribe?.(topic);
						}
						catch (releaseError) { _reportReactiveError('derived', releaseError, entry.id); }
					}
					_stopDerivedEntry(instance);
					_unwatchDerived(instance);
					entry.instances.delete(topic);
					continue;
				}
			}
		}
		instance.active = true;
		_watchDerived(instance);
		if (platform) _triggerDerived(instance, platform, 1);
	}
}

/** @param {any} instance */
function _watchDerived(instance) {
	for (const src of instance.resolvedSources) {
		let set = _derivedBySource.get(src);
		if (!set) { set = new Set(); _derivedBySource.set(src, set); }
		set.add(instance);
		_watchedTopics.add(src);
	}
}

/** @param {any} instance */
export function _unwatchDerived(instance) {
	for (const src of instance.resolvedSources) {
		const set = _derivedBySource.get(src);
		if (!set) continue;
		set.delete(instance);
		if (set.size === 0) {
			_derivedBySource.delete(src);
			_pruneWatchedTopic(src);
		}
	}
}

/**
 * Remove a source from the publish fast-path index once its last watcher is gone.
 * @param {string} src
 */
export function _pruneWatchedTopic(src) {
	releaseWatcherSource(src);
	_forgetWatchedTopic(src);
}

/** @param {string} src */
export function _forgetWatchedTopic(src) {
	if (!_derivedBySource.has(src) && !_effectBySource.has(src) && !_webhookOutBySource.has(src) && !_aggregateBySource.has(src) && !_isReloading(src)) {
		_watchedTopics.delete(src);
	}
}

/**
 * Deactivate a dynamic derived instance when the last subscriber disconnects.
 * Removes the instance from _derivedBySource and cleans up.
 * @param {Function} fn - The derived compute function
 * @param {string} resolvedTopic - The resolved output topic
 * @param {any} ctx - The departing connection context
 */
export function _deactivateDynamicDerived(fn, resolvedTopic, ctx) {
	ctx ||= {};
	const entry = _dynamicDerivedByFn.get(fn);
	if (!entry) return;

	const instance = entry.instances.get(resolvedTopic);
	if (!instance) return;

	const subscriber = instance.subscribers.get(ctx.ws || null);
	if (!subscriber) return;
	if (--subscriber.count === 0) {
		instance.subscribers.delete(ctx.ws || null);
		instance.generation++;
		if (instance.running) instance.pending = true;
	}
	instance.refCount--;
	if (instance.refCount > 0) return;
	_stopDerivedEntry(instance);
	_unwatchDerived(instance);
	entry.instances.delete(resolvedTopic);
}

/**
 * The effect's work lane, created on first use from the limits declared on
 * `live.effect` (framework watchers bring their own).
 * @param {any} entry
 */
function _effectLane(entry) {
	const limits = entry.limits || { maxConcurrent: EFFECT_MAX_CONCURRENT, maxQueued: EFFECT_MAX_QUEUED, timeoutMs: EFFECT_TIMEOUT_MS };
	const id = entry.id || 'unknown';
	const lane = _createLane('effect', limits, (event, data, platform) => entry.fn(event, data, platform), {
		onError: err => _reportEffectFailure(err, id),
		onReject: _effectRejected,
		onOverflowEnded: _effectOverflowEnded,
		onTimeout: _effectTimedOut
	});
	lane.effectScope = _reactiveDepth;
	lane.id = id;
	return entry.lane = lane;
}

/**
 * Hand one source event to an effect.
 * @param {any} entry
 * @param {string} event
 * @param {any} data
 * @param {any} platform
 * @param {number} [depth]
 * @param {number} [round]
 */
function _submitEffect(entry, event, data, platform, depth = 1, round = _workRound()) {
	_laneSubmit(entry.lane || _effectLane(entry), event, data, platform, depth, round);
}

/**
 * Report a rejected effect call. The lane counts every rejection; the first
 * of an overflow episode is reported, the rest stay quiet until the episode
 * ends.
 * @param {any} lane
 */
function _effectRejected(lane) {
	if (lane.rejected !== 1) return;
	const err = new LiveError('OVERLOADED',
		"live.effect '" + lane.id + "' is at its limit (maxConcurrent " + lane.maxConcurrent + ', maxQueued ' + lane.maxQueued +
		'); calls for new publishes are skipped until its queue has room.');
	_reportReactiveError('effect', err, lane.id);
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.reactive',
		event: 'reactive.effect.overflow',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A reactive effect is at its concurrency and queue limits; calls for new publishes are skipped.',
		attributes: { effect: lane.id, maxConcurrent: lane.maxConcurrent, maxQueued: lane.maxQueued }
	});
}

/**
 * Report effect calls whose slots were released at their deadline. The
 * handlers keep running; only the slots are given back.
 * @param {any} lane
 * @param {number} released
 */
function _effectTimedOut(lane, released) {
	const err = new LiveError('TIMEOUT',
		"live.effect '" + lane.id + "' calls did not settle within timeoutMs " + lane.timeoutMs + '; their slots were released.');
	_reportReactiveError('effect', err, lane.id);
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.reactive',
		event: 'reactive.effect.timeout',
		severity: 'warn',
		dataClass: 'operational',
		message: 'Reactive effect calls did not settle within their deadline; their slots were released.',
		attributes: { effect: lane.id, timeoutMs: lane.timeoutMs, released, abandoned: lane.abandoned }
	});
}

/** @param {any} lane @param {number} rejected */
function _effectOverflowEnded(lane, rejected) {
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.reactive',
		event: 'reactive.effect.overflow.ended',
		severity: 'info',
		dataClass: 'operational',
		message: 'A reactive effect queue is back to half its limit after skipping calls.',
		attributes: { effect: lane.id, rejected }
	});
}

/** @param {unknown} err @param {string} path */
function _reportEffectFailure(err, path) {
	_reportReactiveError('effect', err, path);
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.reactive',
		event: 'reactive.effect.failed',
		severity: 'error',
		dataClass: 'application',
		message: 'A reactive effect handler failed.',
		attributes: { effect: path, error: diagnosticErrorMessage(err) }
	});
	printDevStack(err);
}
