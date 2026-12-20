// @ts-check
import { serialize, deserialize } from 'node:v8';
import { AsyncLocalStorage } from 'node:async_hooks';
import { now as runtimeNow, wallEpoch, setTimer, clearTimer } from '../shared/runtime.js';
import { state, _derivedBySource, _effectBySource, _webhookOutBySource, _aggregateBySource, _aggregateByTopic, _watchedTopics, _dynamicDerivedByFn, _silentTopicWatch } from './state.js';
import { _getBus, _registerBusRelaySync, COALESCED_RELAY_AVAILABLE } from './bus.js';
import { _getCtxHelpers, _buildCtx } from './ctx.js';
import { _submitWebhookOut } from './webhook-out.js';
import { _createLane, _laneSubmit, EFFECT_MAX_CONCURRENT, EFFECT_MAX_QUEUED, EFFECT_TIMEOUT_MS } from './work-lane.js';
import { _bgClock, _bgDone, _bgInflight } from './background-metrics.js';
import { LiveError } from './live-error.js';
import { _resolveTenant, _resolveSurfaceTopic, _isTenancyEnabled } from './tenant.js';
import { _projectAndRedactOrDrop, REDACT_DROP, _platformPublish, _noteTopicPublish, UNSEQUENCED } from './publish-helpers.js';
import { _maybeReplayPublish } from './replay-routing.js';
import { _gateAggregate, _cohortAdd } from './differential-privacy.js';
import { _invalidateAggregateGeneration, _invalidateAggregatePublication, _advanceAggregateGeneration, _advanceLocalAggregateGeneration, _captureAggregateCoordinator, _missingAggregateGenerationStore } from './aggregate-generation.js';
import { _enumGates, _enumGateIntercept, _enumGateInterceptBatch } from './rooms-gate.js';
import { diagnosticErrorMessage, emitOperationalEvent, formatDiagnostic } from '../shared/diagnostic.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _isRetiredLifecyclePlatform } from './lifecycle.js';
import { _derivedScope, _matchesDerivedScope } from './derived-topic.js';
import { _runtimeRandom, _localHlc } from './runtime-fallbacks.js';
import { hasPlatformCapability } from './platform-contract.js';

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
				merged[field] = r.combine(...slices);
			} else if (r.init) {
				merged[field] = r.init();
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
			result[field] = r.compute(result);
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
		if (r.init) fresh[field] = r.init();
	}
	// Unlike structuredClone, this copies buffer views and rejects raw shared
	// memory instead of keeping writable aliases. Functions also reject.
	return forget === 'reset' ? _copyAggregateState(fresh) : fresh;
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

/**
 * Check whether this worker is allowed to run a `leaderOnly` reactive watcher.
 * When no cluster leader callback is configured via `configureCron({ leader })`,
 * single-node execution proceeds; when configured, fails closed if the callback throws.
 */
function _isReactiveLeader() {
	const leader = _cronLeaderGet();
	if (leader === null) return true;
	try { return !!leader(); } catch { return false; }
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
	if (entry.relayOutput === false) return _publishLocalAggregateOutput(platform, topic, event, data);
	// A second stream can register replay on this same name. Only an
	// aggregate's own opt-in can authorize retaining its computed values.
	if (entry.replay && _maybeReplayPublish(platform, topic, event, data)) return true;
	return _platformPublish(platform, topic, event, data, UNSEQUENCED);
}

/** @param {any} platform @param {string} topic @param {string} event @param {any} data */
function _publishLocalAggregateOutput(platform, topic, event, data) {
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
	if (win.timer) {
		clearTimer(win.timer);
		win.timer = null;
		win._pendingDepth = undefined;
	}
	// A publish that throws (the privacy gate refusing to emit without an
	// operator secret, a redactor blowing up) must not take the window with it.
	// The closing state belongs to the period ending at `closing`; a downstream
	// window folds it into the window that holds that boundary.
	const outerClosing = _closingBoundary;
	_closingBoundary = closing;
	try {
		_publishWindow(entry, win, platform);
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
 * is the single source of truth for "is this platform's publish path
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
	// first hook to arm this worker, reconnect any clients from that interval.
	// An adapter needs a positive window to send a reconnect advisory.
	let connections;
	try { connections = platform.connections; } catch { return; }
	if (!(connections > 0)) return;
	let advised = 0;
	try { advised = platform.adviseReconnect?.({ windowMs: 1000, close: true }) ?? 0; }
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
		_wireArmedVia.add(platform);
		if (early) _wireEarlyArmedVia.add(memoKey);
		if (socket !== null) _wireArmedSockets.add(socket);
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
export function _maybeLateActivate() {
	if (!state.derivedPlatform) return;
	_ensureWrap(state.derivedPlatform);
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

/** @param {unknown[]} errors */
function _throwCommitErrors(errors) {
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, 'batch onCommit callbacks failed');
}

/** @param {unknown} topic the source topic @param {unknown} error */
function _reportWatcherFailure(topic, error) {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.watcher.failed', severity: 'error',
		message: 'A watcher of a published event failed after the event was sent.'
	}, { topic, error });
}

function _wrapPlatformPublish(platform) {

	const originalPublish = platform.publish.bind(platform);
	const originalPublishBatched = hasPlatformCapability(platform, 'publishBatched')
		? /** @type {any} */ (platform).publishBatched.bind(platform)
		: null;
	const originalBatch = hasPlatformCapability(platform, 'batch')
		? /** @type {any} */ (platform).batch.bind(platform)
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
		const hasNativeRelay = originalRelayCoalesced !== null
			&& (/** @type {any} */ (platform).relayCoalesced === originalRelayCoalescedRaw || _replacedRelay !== undefined);
		surrogate.relayCoalesced = hasNativeRelay ? originalRelayCoalesced : undefined;
		_wrappingBus = true;
		try {
			const wrapped = bus.wrap(surrogate);
			const publish = typeof wrapped.publish === 'function' ? wrapped.publish.bind(wrapped) : null;
			const batched = typeof /** @type {any} */ (wrapped).publishBatched === 'function'
				? /** @type {any} */ (wrapped).publishBatched.bind(wrapped)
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
			_busRelayCoalesced = relay;
			_cachedBusEpoch = epoch;
		} finally {
			_wrappingBus = false;
		}
	}

	let _publishDepth = 0;
	/** @type {{ waveId: number, aggOutputs: Array<{ platform: any, entry: any, generation: number, topic: string, event: string, data: any, depth: number }>, derived: Map<any, { platform: any, depth: number }>, effects: Map<any, { event: string, data: any, platform: any, depth: number }> } | null} */
	let _activeWave = null;

	function fireWatchers(topic, event, data, resolve = null) {
		if (!_watchedTopics.has(topic)) return;

		const als = _reactiveDepth.getStore();
		const asyncDepth = als && als.active ? als.depth : 0;
		const depth = Math.max(_publishDepth, asyncDepth);

		// Guard against infinite recursion across sync AND async/debounced reactive hops.
		if (depth > _MAX_REACTIVE_DEPTH) return;
		const nextDepth = depth + 1;
		const prevDepth = _publishDepth;
		_publishDepth = nextDepth;
		const isRootWave = _activeWave === null;
		const waveId = isRootWave
			? ((als && als.active && als.waveId) ? als.waveId : ++_waveCounter)
			: _activeWave.waveId;
		if (isRootWave) {
			_activeWave = {
				waveId,
				aggOutputs: [],
				derived: new Map(),
				effects: new Map()
			};
		}
		/** @type {typeof _activeWave} */
		let completedWave = null;
		// try/finally, not a bare decrement at the end: a watcher that THROWS (the
		// aggregate privacy gate refuses to emit without an operator secret, a
		// redactor blows up, a compute() has a bug) would otherwise leak the
		// counter. Nine leaked throws and the guard above is permanently true, so
		// every derived stream, effect, flag cell and aggregate stops firing
		// silently for the rest of the process lifetime.
		try {
			_fireWatchersInner(topic, event, resolve ? resolve(data) : data, nextDepth, _activeWave);
			if (isRootWave) {
				const wave = _activeWave;
				// Synchronous pass: drain synchronous aggregate hops breadth-first so every
				// sync branch of a diamond settles before derived/effect dependents run.
				for (let i = 0; i < wave.aggOutputs.length; i++) {
					const out = wave.aggOutputs[i];
					if (out.depth > _MAX_REACTIVE_DEPTH) continue;
					if (out.entry._aggregateBlocked || out.generation !== out.entry._generation) continue;
					_publishDepth = out.depth;
					_publishAggregateOutput(out.platform, out.entry, out.topic, out.event, out.data);
				}
				completedWave = wave;
			}
		} finally {
			_publishDepth = prevDepth;
			if (isRootWave) _activeWave = null;
		}
		// The deferred pass runs AFTER `_activeWave` and `_publishDepth` are restored so any
		// synchronous publish inside a derived compute before its first `await`
		// starts its own root wave with accurate ALS depth instead of appending to
		// an already-drained synchronous queue.
		if (completedWave) {
			for (const entry of completedWave.derived.keys()) {
				if (entry.active) _markDerivedInWave(entry, completedWave.waveId);
			}
			for (const [entry, info] of completedWave.derived) {
				_dispatchDerivedOrDefer(entry, info.platform, info.depth, completedWave.waveId);
			}
			for (const [entry, info] of completedWave.effects) {
				_dispatchEffectOrDefer(entry, info.event, info.data, info.platform, info.depth, completedWave.waveId);
			}
		}
	}

	function _fireWatchersInner(topic, event, data, depth, wave) {
		// Collect derived streams watching this topic (deduplicated across sync diamond hops)
		const derivedEntries = _derivedBySource.get(topic);
		if (derivedEntries) {
			for (const entry of derivedEntries) {
				if (entry.leaderOnly && !_isReactiveLeader()) continue;
				const prev = wave.derived.get(entry);
				if (prev) {
					if (depth < prev.depth) prev.depth = depth;
				} else {
					wave.derived.set(entry, { platform, depth });
				}
			}
		}

		// Collect matching effects (deduplicated across sync diamond hops)
		const effectEntries = _effectBySource.get(topic);
		if (effectEntries) {
			for (const entry of effectEntries) {
				if (entry.leaderOnly && !_isReactiveLeader()) continue;
				const prev = wave.effects.get(entry);
				if (prev) {
					prev.event = event;
					prev.data = data;
					prev.platform = platform;
					if (depth < prev.depth) prev.depth = depth;
				} else {
					wave.effects.set(entry, { event, data, platform, depth });
				}
			}
		}

		// Fire matching outbound webhooks. Leader-gated SYNCHRONOUSLY here, before
		// scheduling, so non-leader replicas do ~zero work (one cached-boolean
		// read) - the fetch / signing / retries all run off the publish path.
		// Default (no leader) is "every worker fires", same as cron; wire
		// `configureCron({ leader })` for cluster dedup. At-least-once by design
		// (strict exactly-once over HTTP is unachievable); each POST carries an
		// idempotency-key header so receivers can dedup to effectively-once.
		const webhookOutEntries = _webhookOutBySource.get(topic);
		if (webhookOutEntries) {
			let _isLeader = true;
			const _cl = _cronLeaderGet();
			if (_cl !== null) {
				// Fail closed on a throwing leader fn, exactly like the cron tick:
				// better to skip a delivery than double-fire because election broke.
				try { _isLeader = !!_cl(); } catch { _isLeader = false; }
			}
			if (_isLeader) {
				for (const entry of webhookOutEntries) _submitWebhookOut(entry, topic, event, data, platform);
			}
		}

		// Run matching aggregates
		const aggregateEntries = _aggregateBySource.get(topic);
		if (aggregateEntries) {
			for (const entry of aggregateEntries) {
				if (entry._aggregateBlocked || entry._requiresGenerationStore) continue;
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
					for (const win of entry.windowStates.values()) {
						if (win.type === 'tumbling' && win.nextBoundary < _closingBoundary && (win.near || cached >= win.nextBoundary || _closingBoundary !== Infinity)) {
							_rollTumblingWindow(entry, win, wallEpoch(), platform);
						}
						if (win.type === 'sliding') {
							const bucket = win.buckets[win.bucketIndex];
							for (const [field, reducer] of entry._reducerEntries) {
								if (reducer.reduce) {
									const value = reducer.reduce(bucket[field], event, data);
									if (generation !== entry._generation) break;
									bucket[field] = value;
								}
							}
						} else {
							for (const [field, reducer] of entry._reducerEntries) {
								if (reducer.reduce) {
									const value = reducer.reduce(win.state[field], event, data);
									if (generation !== entry._generation) break;
									win.state[field] = value;
								}
							}
						}
						if (generation !== entry._generation) break;
						const winRef = win;
						// Track the k-anonymity cohort for this window from the event's
						// contributor before gating the publish.
						if (winRef.privacy && winRef.privacy.contributor) {
							try {
								const _c = winRef.privacy.contributor(data);
								if (boundary !== entry._generationChanged) break;
								const _k = winRef.privacy.k;
								if (winRef.bucketCohorts) _cohortAdd(winRef.bucketCohorts[winRef.bucketIndex], _c, _k);
								else if (winRef.cohort) _cohortAdd(winRef.cohort, _c, _k);
							} catch {}
						}
						// Privacy gate (k-anon suppress / keyed noise), then uniform piiRedact
						// (a no-op unless this output topic is also a declared piiRedact stream).
						const raw = _computeWindowState(win, entry.reducers, entry._reducerEntries);
						if (generation !== entry._generation) break;
						const _gw = _gateAggregate(winRef, raw, winRef.outputTopic);
						if (!_gw.publish) continue; // below k: hold the last published value
						const computed = _projectAndRedactOrDrop(winRef.outputTopic, _gw.value);
						if (computed === REDACT_DROP || generation !== entry._generation) continue;
						if (winRef.debounce > 0) {
							winRef._pendingDepth = winRef._pendingDepth === undefined ? depth : Math.min(winRef._pendingDepth, depth);
							if (winRef.timer) clearTimer(winRef.timer);
							winRef.timer = setTimer(() => {
								winRef.timer = null;
								const runDepth = winRef._pendingDepth ?? 1;
								winRef._pendingDepth = undefined;
								if (generation !== entry._generation) return;
								const frame = { depth: runDepth, waveId: 0, active: true };
								_reactiveDepth.run(frame, () => {
									try { _publishAggregateOutput(platform, entry, winRef.outputTopic, 'set', computed); }
									catch (err) { _reportWatcherFailure(entry.source, err); }
									finally { frame.active = false; }
								});
							}, winRef.debounce);
						} else if (_closingBoundary !== Infinity) {
							_publishAggregateOutput(platform, entry, winRef.outputTopic, 'set', computed);
						} else {
							wave.aggOutputs.push({ platform, entry, generation, topic: winRef.outputTopic, event: 'set', data: computed, depth });
						}
					}
					continue;
				}

				// Apply reducers (single-state)
				for (const [field, reducer] of entry._reducerEntries) {
					if (reducer.reduce) {
						const value = reducer.reduce(entry.state[field], event, data);
						if (generation !== entry._generation) break;
						entry.state[field] = value;
					}
				}

				if (generation !== entry._generation) continue;
				// Track the k-anonymity cohort from the event's contributor.
				if (entry.privacy && entry.privacy.contributor) {
					try {
						const contributor = entry.privacy.contributor(data);
						if (boundary !== entry._generationChanged) continue;
						_cohortAdd(entry.cohort, contributor, entry.privacy.k);
					} catch {}
				}
				// Privacy gate (k-anon suppress / keyed noise), then uniform piiRedact.
				const raw = _computeAggregateState(entry.state, entry.reducers, entry._reducerEntries);
				if (generation !== entry._generation) continue;
				const _ga = _gateAggregate(entry, raw, entry.topic);
				if (!_ga.publish) continue; // below k: hold the last published value
				const computed = _projectAndRedactOrDrop(entry.topic, _ga.value);
				if (computed === REDACT_DROP || generation !== entry._generation) continue;

				if (entry.debounce > 0) {
					entry._pendingDepth = entry._pendingDepth === undefined ? depth : Math.min(entry._pendingDepth, depth);
					if (entry.timer) clearTimer(entry.timer);
					entry.timer = setTimer(() => {
						entry.timer = null;
						const runDepth = entry._pendingDepth ?? 1;
						entry._pendingDepth = undefined;
						if (generation !== entry._generation) return;
						const frame = { depth: runDepth, waveId: 0, active: true };
						_reactiveDepth.run(frame, () => {
							try { _publishAggregateOutput(platform, entry, entry.topic, 'set', computed); }
							catch (err) { _reportWatcherFailure(entry.source, err); }
							finally { frame.active = false; }
						});
					}, entry.debounce);
				} else if (_closingBoundary !== Infinity) {
					_publishAggregateOutput(platform, entry, entry.topic, 'set', computed);
				} else {
					wave.aggOutputs.push({ platform, entry, generation, topic: entry.topic, event: 'set', data: computed, depth });
				}
			}
		}
	}

	// The events of a batch are already out, so a watcher that throws must not
	// look like a refused batch: the bus would withdraw its relay and the
	// deferred lane would send every event again.
	function fireWatchersContained(topic, event, data, resolve) {
		try { fireWatchers(topic, event, data, resolve); }
		catch (err) { _reportWatcherFailure(topic, err); }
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
	function derivedPublishLocal(topic, event, data, opts, resolve = null) {
		// Local delivery is also where a bus relay from another instance lands:
		// an instance holding only subscribers receives every event this way, so
		// the silent-topic watchdog must see it here, not only on the publisher.
		_noteTopicPublish(topic);
		const logical = resolve && _enumGates.has(topic) ? resolve(data) : data;
		if (_enumGates.size !== 0 && _enumGateIntercept(platform, topic, event, logical)) {
			fireWatchers(topic, event, logical);
			return true;
		}
		const result = originalPublish(topic, event, data, opts);
		fireWatchers(topic, event, data, resolve);
		return result;
	}

	// The bus reads deliverReceived from the platform at each delivery, so
	// replacing it here holds whichever of bus activation and this wrap ran first.
	if (originalDeliverReceived) {
		/** @type {any} */ (platform).deliverReceived = function derivedDeliverReceived(topic, event, data, opts) {
			_noteTopicPublish(topic);
			if (_enumGates.size !== 0 && _enumGateIntercept(platform, topic, event, data)) {
				fireWatchersContained(topic, event, data);
				return true;
			}
			const result = originalDeliverReceived(topic, event, data, opts);
			fireWatchersContained(topic, event, data);
			return result;
		};
	}

	if (typeof /** @type {any} */ (platform).deliverReceivedBatch === 'function') {
		const receive = /** @type {any} */ (platform).deliverReceivedBatch.bind(platform);
		/** @type {any} */ (platform).deliverReceivedBatch = (batch, opts) =>
			deliverBatch(batch, opts, null, receive, false);
	}

	function derivedPublishBatchedLocal(batch, opts, resolve = null) {
		return deliverBatch(batch, opts, resolve, originalPublishBatched, batchCallsPublish);
	}

	// Received batches use the same per-viewer checks and observers, but must
	// stay on the adapter's inbound path to avoid publishing them again.
	function deliverBatch(batch, opts, resolve, deliver, callsPublish) {
		if (_silentTopicWatch.size > 0 && Array.isArray(batch)) {
			for (const item of batch) if (item && typeof item.topic === 'string') _noteTopicPublish(item.topic);
		}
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
		if (Array.isArray(batch) && _watchedTopics.size > 0) {
			for (const item of batch) {
				if (!item || typeof item.topic !== 'string') continue;
				fireWatchersContained(item.topic, item.event, item.data, resolve);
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
		if (_silentTopicWatch.size > 0) {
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
		if (_watchedTopics.size > 0) {
			for (const m of messages) if (m && typeof m.topic === 'string') fireWatchers(m.topic, m.event, m.data, resolve);
		}
		return results;
	}

	// Outbound user-facing publish. When a bus is configured, routes
	// through the wrapped surrogate so the publish both broadcasts
	// locally (with watchers) and relays to the cluster in one step.
	// Without a bus, identical to the legacy local-only path.
	platform.publish = function derivedPublish(topic, event, data, opts) {
		if (_localOnlyTarget === platform && _localOnlyTopic === topic) {
			_localOnlyTarget = null;
			_localOnlyTopic = null;
			return derivedPublishLocal(topic, event, data, opts);
		}
		if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
		if (_busPublish) return _busPublish(topic, event, data, opts);
		return derivedPublishLocal(topic, event, data, opts);
	};

	if (originalPublishBatched) {
		// Wrap publishBatched too: ctx.publish takes the batched fast path
		// (queueMicrotask + platform.publishBatched) when no coalesce / transform
		// is registered, which is the default with the uWS adapter. Without
		// this wrap, derived / effect / aggregate watchers never fire on
		// publishes from the batched path - they only fire from the unbatched
		// platform.publish path that some test mocks happen to use.
		/** @type {any} */ (platform).publishBatched = function derivedPublishBatched(batch, opts) {
			if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
			if (_busPublishBatched) return _busPublishBatched(batch, opts);
			return derivedPublishBatchedLocal(batch, opts);
		};
	}

	if (originalBatch) {
		// ctx.batch publishes through platform.batch. An adapter that runs batch
		// entries through its built-in publish never reaches the wrap above, so
		// batch takes the same bus relay and watcher fan-out itself.
		/** @type {any} */ (platform).batch = function derivedBatch(messages, options) {
			if (_cachedBusEpoch !== state.busEpoch) _refreshBusCache();
			if (_busBatch) return _busBatch(messages, options);
			if (_busPublish && Array.isArray(messages)) return _publishBatchEntries(messages, options, _busPublish);
			return derivedBatchLocal(messages, options);
		};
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
				return _buildCtx(user || null, null, platform, _getCtxHelpers(platform), null);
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
 * @param {'derived' | 'effect'} kind
 * @param {unknown} err
 * @param {string} path
 */
function _reportReactiveError(kind, err, path) {
	if (state.serverErrorHandler) {
		try { state.serverErrorHandler(kind, err, { kind, path }); } catch {}
	}
}

function _releaseDerivedRun(entry, run, outcome) {
	entry.running = null;
	if (run.deadline !== null) clearTimer(run.deadline);
	_bgInflight('derived', -1);
	_bgDone('derived', run.startedAt, outcome);
}

/**
 * Async reactive hop depth + diamond wave correlation. Propagated across
 * async `live.derived`, `live.effect`, and debounced `live.aggregate` hops so
 * async cycles cannot bypass the depth cap (`> 8`), and deactivated in `finally`
 * so unrelated timers or listeners registered inside handlers never inherit
 * stale depth.
 * @type {AsyncLocalStorage<{ depth: number, waveId: number, active: boolean } | null>}
 */
const _reactiveDepth = new AsyncLocalStorage();
const _MAX_REACTIVE_DEPTH = 8;
let _waveCounter = 0;

/**
 * Derived entries currently in flight or scheduled within a reactive wave,
 * indexed by their output topic for async diamond barrier detection.
 * @type {Map<string, Set<any>>}
 */
const _inflightDerivedByTopic = new Map();

/** @param {any} entry @param {number} waveId */
function _markDerivedInWave(entry, waveId) {
	// Never downgrade an unsettled newer wave on `entry` when a slower older wave arrives.
	if (!entry._waveId || waveId >= entry._waveId || entry._wavePublished === entry._waveId) {
		entry._waveId = waveId;
		entry._wavePublished = 0;
	}
	if (typeof entry.topic === 'string') {
		let set = _inflightDerivedByTopic.get(entry.topic);
		if (!set) { set = new Set(); _inflightDerivedByTopic.set(entry.topic, set); }
		set.add(entry);
	}
}

/** @param {any} entry @param {number} waveId @param {() => void} wake */
function _addWaveWaiter(entry, waveId, wake) {
	if (!entry._waveWaiters) entry._waveWaiters = new Map();
	let set = entry._waveWaiters.get(waveId);
	if (!set) { set = new Set(); entry._waveWaiters.set(waveId, set); }
	set.add(wake);
}

/** @param {any} entry @param {number} [completedWaveId] */
function _settleDerivedInWave(entry, completedWaveId) {
	const ownsCurrentWave = completedWaveId === undefined || entry._waveId === completedWaveId;
	if (ownsCurrentWave) {
		if (completedWaveId !== undefined) entry._wavePublished = completedWaveId;
		if (typeof entry.topic === 'string') {
			const set = _inflightDerivedByTopic.get(entry.topic);
			if (set) {
				set.delete(entry);
				if (set.size === 0) _inflightDerivedByTopic.delete(entry.topic);
			}
		}
	}
	/** @type {Map<number, Set<() => void>> | null | undefined} */
	const waiters = entry._waveWaiters;
	if (waiters && waiters.size > 0) {
		/** @type {Array<() => void>} */
		const toWake = [];
		for (const [wId, set] of waiters) {
			if (completedWaveId === undefined || wId <= completedWaveId) {
				waiters.delete(wId);
				for (const wake of set) toWake.push(wake);
			}
		}
		if (waiters.size === 0) entry._waveWaiters = null;
		for (const wake of toWake) wake();
	}
}

/**
 * Return an active sibling derived entry in the same `waveId` that `target`
 * watches and should wait for before firing, or null if none (or if waiting
 * would create a cycle in the wait-for chain).
 * @param {any} target
 * @param {number} waveId
 * @returns {any}
 */
function _findWaveBlocker(target, waveId) {
	if (!waveId || _inflightDerivedByTopic.size === 0) return null;
	const sources = target.resolvedSources || target.sources;
	if (!Array.isArray(sources) || sources.length < 2) return null;
	for (const src of sources) {
		const set = _inflightDerivedByTopic.get(src);
		if (!set) continue;
		for (const sib of set) {
			if (sib === target || !sib.active) continue;
			if (sib._waveId !== waveId || sib._wavePublished === waveId) continue;
			// Break wait-for cycles: walk sib._waitingOn to ensure sib does not depend on target.
			let cur = sib._waitingOn;
			let cycles = false;
			while (cur) {
				if (cur === target) { cycles = true; break; }
				cur = cur._waitingOn;
			}
			if (!cycles) return sib;
		}
	}
	return null;
}

/** @param {any} entry @param {any} platform @param {number} depth @param {number} waveId */
function _dispatchDerivedOrDefer(entry, platform, depth, waveId) {
	if (!entry.active) return;
	if (entry._deferredWave && entry._deferredWave.waveId > waveId) return;
	const blocker = _findWaveBlocker(entry, waveId);
	if (blocker) {
		entry._deferredWave = {
			platform,
			waveId,
			depth: entry._deferredWave && entry._deferredWave.waveId === waveId
				? Math.min(entry._deferredWave.depth, depth)
				: depth
		};
		entry._waitingOn = blocker;
		const wake = () => {
			const deferred = entry._deferredWave;
			if (!entry.active || !deferred || deferred.waveId !== waveId) return;
			if (entry._waitingOn === blocker) entry._waitingOn = null;
			entry._deferredWave = null;
			_dispatchDerivedOrDefer(entry, deferred.platform, deferred.depth, deferred.waveId);
		};
		_addWaveWaiter(blocker, waveId, wake);
		return;
	}
	if (!entry._deferredWave || entry._deferredWave.waveId <= waveId) {
		entry._waitingOn = null;
		if (entry._deferredWave && entry._deferredWave.waveId === waveId && entry._deferredWave.depth < depth) {
			depth = entry._deferredWave.depth;
		}
		entry._deferredWave = null;
	}
	_triggerDerived(entry, platform, depth, waveId);
}

/** @param {any} entry @param {any} platform @param {number} depth @param {number} waveId */
function _triggerDerived(entry, platform, depth, waveId) {
	entry.generation++;
	entry.pending = true;
	entry._pendingDepth = entry._pendingDepth === undefined ? depth : Math.min(entry._pendingDepth, depth);
	const activeWaveId = (entry._waveId && entry._wavePublished !== entry._waveId) ? entry._waveId : 0;
	entry._pendingWaveId = Math.max(entry._pendingWaveId || 0, activeWaveId, waveId);
	if (entry.debounce > 0) {
		if (entry.timer) clearTimer(entry.timer);
		entry.timer = setTimer(() => {
			entry.timer = null;
			const runDepth = entry._pendingDepth ?? 1;
			const runWaveId = entry._pendingWaveId ?? 0;
			entry._pendingDepth = undefined;
			entry._pendingWaveId = 0;
			if (entry.leaderOnly && !_isReactiveLeader()) {
				entry.pending = false;
				_settleDerivedInWave(entry, runWaveId);
				return;
			}
			_recomputeDerived(entry, platform, runDepth, runWaveId);
		}, entry.debounce);
	} else {
		_recomputeDerived(entry, platform, depth, waveId);
	}
}

/** @param {any} entry @param {string} event @param {any} data @param {any} platform @param {number} depth @param {number} waveId */
function _dispatchEffectOrDefer(entry, event, data, platform, depth, waveId) {
	if (entry.active === false) return;
	if (entry._deferredWave && entry._deferredWave.waveId > waveId) return;
	const blocker = _findWaveBlocker(entry, waveId);
	if (blocker) {
		entry._deferredWave = {
			event,
			data,
			platform,
			waveId,
			depth: entry._deferredWave && entry._deferredWave.waveId === waveId
				? Math.min(entry._deferredWave.depth, depth)
				: depth
		};
		entry._waitingOn = blocker;
		const wake = () => {
			const deferred = entry._deferredWave;
			if (entry.active === false || !deferred || deferred.waveId !== waveId) return;
			if (entry._waitingOn === blocker) entry._waitingOn = null;
			entry._deferredWave = null;
			_dispatchEffectOrDefer(entry, deferred.event, deferred.data, deferred.platform, deferred.depth, deferred.waveId);
		};
		_addWaveWaiter(blocker, waveId, wake);
		return;
	}
	if (!entry._deferredWave || entry._deferredWave.waveId <= waveId) {
		entry._waitingOn = null;
		if (entry._deferredWave && entry._deferredWave.waveId === waveId && entry._deferredWave.depth < depth) {
			depth = entry._deferredWave.depth;
		}
		entry._deferredWave = null;
	}
	if (entry.debounce > 0) {
		entry._pendingDepth = entry._pendingDepth === undefined ? depth : Math.min(entry._pendingDepth, depth);
		if (entry.timer) clearTimer(entry.timer);
		entry.timer = setTimer(() => {
			entry.timer = null;
			const runDepth = entry._pendingDepth ?? 1;
			entry._pendingDepth = undefined;
			if (entry.active === false) return;
			if (entry.leaderOnly && !_isReactiveLeader()) return;
			_submitEffect(entry, event, data, platform, runDepth);
		}, entry.debounce);
	} else {
		_submitEffect(entry, event, data, platform, depth);
	}
}

/** @param {any} entry */
export function _stopEffectEntry(entry) {
	entry.active = false;
	entry._deferredWave = null;
	entry._waitingOn = null;
	entry._pendingDepth = undefined;
	if (entry.timer) {
		clearTimer(entry.timer);
		entry.timer = null;
	}
}

// HMR can restore the same entry. Invalidate the run itself, including delayed
// middleware callbacks, before a restored entry is allowed to recompute.
export function _stopDerivedEntry(entry) {
	entry.active = false;
	entry.generation++;
	entry.pending = false;
	entry._pendingDepth = undefined;
	entry._pendingWaveId = 0;
	entry._deferredWave = null;
	entry._waitingOn = null;
	entry.blockedPlatform = null;
	if (entry.timer) clearTimer(entry.timer);
	entry.timer = null;
	if (entry.running) {
		entry.abandoned++;
		_releaseDerivedRun(entry, entry.running, 'skipped');
	}
	_settleDerivedInWave(entry, undefined);
	entry._waveId = 0;
	entry._wavePublished = 0;
}

function _derivedTimedOut(entry, run, platform) {
	if (entry.running !== run) return;
	// The default is a stall detector. Existing slow queries can still supply
	// their value if it remains current. Explicit deadlines discard it.
	run.allowLate = entry.timeoutMs === undefined;
	entry.abandoned++;
	_releaseDerivedRun(entry, run, 'timeout');
	_settleDerivedInWave(entry, run.waveId);
	const timeoutMs = entry.timeoutMs ?? EFFECT_TIMEOUT_MS;
	const err = new LiveError('TIMEOUT', 'live.derived() recomputation exceeded timeoutMs ' + timeoutMs);
	_reportReactiveError('derived', err, entry.id);
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.reactive', event: 'reactive.derived.timeout',
		severity: 'warn', dataClass: 'operational',
		message: 'A derived recomputation exceeded its deadline and released its slot.',
		attributes: { path: entry.id, timeoutMs }
	});
	if (entry.active && entry.pending && !entry.timer) {
		const nextDepth = entry._pendingDepth ?? 1;
		const nextWaveId = entry._pendingWaveId ?? 0;
		entry._pendingDepth = undefined;
		entry._pendingWaveId = 0;
		_recomputeDerived(entry, platform, nextDepth, nextWaveId);
	}
}

function _mayFinishDerived(entry, run, generation) {
	return entry.running === run || (run.allowLate && entry.active && entry.generation === generation);
}

/**
 * Recompute a derived stream and publish the result.
 * For dynamic instances, entry.args holds the runtime args and a ctx is built from the platform.
 * @param {any} entry
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {number} [runDepth]
 * @param {number} [waveId]
 */
function _recomputeDerived(entry, platform, runDepth = 1, waveId = 0) {
	const activeWaveId = (entry._waveId && entry._wavePublished !== entry._waveId) ? entry._waveId : 0;
	const mergedWaveId = Math.max(entry._pendingWaveId || 0, activeWaveId, waveId);
	if (entry.running || !entry.active) {
		if (entry.running && entry.active) {
			entry._pendingDepth = entry._pendingDepth === undefined ? runDepth : Math.min(entry._pendingDepth, runDepth);
			if (mergedWaveId) entry._pendingWaveId = mergedWaveId;
		}
		return;
	}
	if (entry.leaderOnly && !_isReactiveLeader()) {
		entry.pending = false;
		entry._pendingDepth = undefined;
		entry._pendingWaveId = 0;
		if (mergedWaveId) _settleDerivedInWave(entry, mergedWaveId);
		return;
	}
	// A deadline frees the slot, but cannot cancel application work. Keep at
	// most two calls alive per output, with one latest invalidation behind them.
	if (entry.abandoned >= 2) {
		entry.blockedPlatform = platform;
		entry._pendingDepth = entry._pendingDepth === undefined ? runDepth : Math.min(entry._pendingDepth, runDepth);
		if (mergedWaveId) entry._pendingWaveId = mergedWaveId;
		// Do not leave diamond waiters hung behind already-stalled runs.
		if (mergedWaveId) _settleDerivedInWave(entry, mergedWaveId);
		return;
	}
	const effectiveDepth = entry._pendingDepth !== undefined ? Math.min(entry._pendingDepth, runDepth) : runDepth;
	const effectiveWaveId = mergedWaveId;
	entry._pendingDepth = undefined;
	entry._pendingWaveId = 0;
	const run = entry.running = { startedAt: _bgClock(), deadline: null, allowLate: false, waveId: effectiveWaveId };
	entry.pending = false;
	_bgInflight('derived', 1);
	const frame = { depth: effectiveDepth, waveId: effectiveWaveId, active: true };
	_reactiveDepth.run(frame, () => _runDerived(entry, platform, run, frame));
	// The first await resumes before this microtask for synchronous and
	// already-fulfilled values. Only genuinely pending calls need a timer.
	if (entry.timeoutMs !== Infinity && entry.running === run) Promise.resolve().then(() => {
		if (entry.running !== run) return;
		run.deadline = setTimer(_derivedTimedOut, entry.timeoutMs ?? EFFECT_TIMEOUT_MS, entry, run, platform);
		run.deadline?.unref?.();
	});
}

async function _runDerived(entry, platform, run, frame) {
	/** @type {'ok' | 'error'} */
	let outcome = 'ok';
	let generation = entry.generation;
	let publishedWave = false;
	try {
		let result;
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
					result = await _runWithMiddleware(ctx, () => {
						if (!_mayFinishDerived(entry, run, generation)) return;
						entered = true;
						return entry.fn(ctx, ...entry.args);
					});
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
			result = await entry.fn();
		}
		// A source change invalidates the result immediately, including while
		// the next debounce timer is waiting. Only the current lifetime can emit.
		if (entry.generation !== generation || !_mayFinishDerived(entry, run, generation)) return;
		// Uniform piiRedact: a derived stream recomputes from sources and may
		// carry PII; redact if its topic declared piiRedact (no-op otherwise).
		const wire = _projectAndRedactOrDrop(entry.topic, result, true, !!entry.subscribers);
		// Clear this node from the in-flight wave set BEFORE publishing so
		// downstream diamond dependents see this branch as completed, without
		// evicting a newer overlapping wave that already claimed `entry`.
		publishedWave = true;
		if (run.waveId && entry._waveId === run.waveId) {
			entry._wavePublished = run.waveId;
			if (typeof entry.topic === 'string') {
				const set = _inflightDerivedByTopic.get(entry.topic);
				if (set) {
					set.delete(entry);
					if (set.size === 0) _inflightDerivedByTopic.delete(entry.topic);
				}
			}
		}
		if (wire !== REDACT_DROP && !(entry.replay && _maybeReplayPublish(platform, entry.topic, entry.snapshotEvent, wire))) {
			_platformPublish(platform, entry.topic, entry.snapshotEvent, wire, UNSEQUENCED);
		}
	} catch (err) {
		if (entry.running !== run) return;
		outcome = 'error';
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
	} finally {
		// Deactivate this run's async depth frame before waking waiters or
		// starting a coalesced pending recompute so prior depth never leaks.
		frame.active = false;
		if (entry.running === run) {
			_releaseDerivedRun(entry, run, outcome);
			const pendingWaveId = Math.max(
				entry._pendingWaveId || 0,
				(entry._waveId && entry._wavePublished !== entry._waveId) ? entry._waveId : 0
			);
			const willCoalesceSameOrNewer = !publishedWave && entry.active && entry.pending && run.waveId > 0 && pendingWaveId >= run.waveId;
			if (!willCoalesceSameOrNewer) _settleDerivedInWave(entry, run.waveId);
			if (entry.active && entry.pending && !entry.timer) {
				const nextDepth = entry._pendingDepth ?? 1;
				const nextWaveId = entry._pendingWaveId ?? 0;
				entry._pendingDepth = undefined;
				entry._pendingWaveId = 0;
				_recomputeDerived(entry, platform, nextDepth, nextWaveId);
			}
		} else {
			if (!publishedWave) _settleDerivedInWave(entry, run.waveId);
			// A stale settlement only frees capacity. It must not release a newer
			// slot, report another outcome or run ahead of a pending debounce.
			entry.abandoned--;
			const blocked = entry.blockedPlatform;
			entry.blockedPlatform = null;
			if (blocked && entry.active && entry.pending && !entry.timer) {
				const nextDepth = entry._pendingDepth ?? 1;
				const nextWaveId = entry._pendingWaveId ?? 0;
				entry._pendingDepth = undefined;
				entry._pendingWaveId = 0;
				_recomputeDerived(entry, blocked, nextDepth, nextWaveId);
			}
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
				if (holder.timer) { clearTimer(holder.timer); holder.timer = null; holder._pendingDepth = undefined; }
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
				if (platform) _publishLocalAggregateOutput(platform, topic, 'set', wire);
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
					if (holder.timer) { clearTimer(holder.timer); holder.timer = null; holder._pendingDepth = undefined; }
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
	return _resolveDerivedSources(fn.__streamScope, tenantId, factory(...args));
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
	_maybeLateActivate();

	const args = subscribeArgs;
	if (!args) return;

	const resolvedSources = preResolvedSources !== undefined
		? preResolvedSources
		: _resolveDerivedSources(streamScope, tenantId, entry.sourceFactory(...args));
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
		leaderOnly: Boolean(entry.leaderOnly),
		timeoutMs: entry.timeoutMs,
		timer: null,
		refCount: 1,
		active: true, generation: 0, running: null, abandoned: 0, pending: false,
		subscribers: new Map([[ctx.ws || null, { ctx: { ws: ctx.ws, user: ctx.ws ? undefined : ctx.user }, tenantId, count: 1 }]]),
		scope: _derivedScope(scopeCtx, args, /** @type {any} */ (fn).__derivedScopeKey, isShared),
		tenantId
	};

	entry.instances.set(resolvedTopic, instance);

	for (const src of resolvedSources) {
		let set = _derivedBySource.get(src);
		if (!set) { set = new Set(); _derivedBySource.set(src, set); }
		set.add(instance);
		_watchedTopics.add(src);
	}
}

/**
 * Remove a source from the publish fast-path index once its last watcher is gone.
 * @param {string} src
 */
export function _pruneWatchedTopic(src) {
	if (!_derivedBySource.has(src) && !_effectBySource.has(src) && !_webhookOutBySource.has(src) && !_aggregateBySource.has(src)) {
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

	for (const src of instance.resolvedSources) {
		const set = _derivedBySource.get(src);
		if (set) {
			set.delete(instance);
			if (set.size === 0) {
				_derivedBySource.delete(src);
				_pruneWatchedTopic(src);
			}
		}
	}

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
	// Wrap invocation in the async reactive-depth frame so async effect cycles
	// are bounded by _MAX_REACTIVE_DEPTH and deactivated on settlement.
	const lane = _createLane('effect', limits, (event, data, platform, depth) => {
		if (entry.leaderOnly && !_isReactiveLeader()) return;
		const frame = { depth: depth || 1, waveId: 0, active: true };
		return _reactiveDepth.run(frame, () => {
			try {
				const res = entry.fn(event, data, platform);
				if (res && typeof res.then === 'function') {
					return Promise.resolve(res).finally(() => { frame.active = false; });
				}
				frame.active = false;
				return res;
			} catch (err) {
				frame.active = false;
				throw err;
			}
		});
	}, {
		onError: err => _reportEffectFailure(err, id),
		onReject: _effectRejected,
		onOverflowEnded: _effectOverflowEnded,
		onTimeout: _effectTimedOut
	});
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
 */
function _submitEffect(entry, event, data, platform, depth = 1) {
	if (entry.leaderOnly && !_isReactiveLeader()) return;
	_laneSubmit(entry.lane || _effectLane(entry), event, data, platform, depth);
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
		attributes: { error: diagnosticErrorMessage(err) }
	});
}
