// @ts-check
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { monotonicNow, setTimer } from '../shared/runtime.js';
import { _IS_DEV } from './env.js';
import { UNSEQUENCED, _isBusWrapper, _noteTopicPublish, _platformPublish, _replayTarget, _resolveCoalesce, _resolveRedactor, _resolveTransform } from './publish-helpers.js';
import { _multiWorker, _reportUnrelayedSequence } from './worker-sequence.js';
import { _getBus } from './bus.js';
import { _declaredStreamTopic, registry } from './state.js';
import { _isSharedTopic, _isTenancyEnabled, _stripAnyTenantTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { LiveError } from './live-error.js';
import { reportDeploymentFault } from './deployment-error.js';
import { _ownerReplays, _takeUnknownOwners } from './topic-owners.js';
import { createTopicReservations, hasReplayFamilies, topicFamily } from './topic-reservations.js';
import { _reactiveDepth, _replayFrame } from './reactive-hops.js';
import { _beginWrite, _endWrite } from './work-lane.js';
import { sourceGap } from './source-gap.js';
import { WRAPPED_FOR_REPLAY, _incompleteOutcomes, _reportReplayFailure } from './replay-outcome.js';
export { WRAPPED_FOR_REPLAY };

/**
 * Topics declared with `live.stream(..., { replay: true })`. Populated at
 * declaration time for static topics and at first-subscribe time for
 * dynamic-topic factories (when the topic resolves). When a publish to one
 * of these topics happens (from `ctx.publish`, cron auto-publish, derived /
 * aggregate, anywhere), the framework auto-routes through
 * `platform.replay.publish(...)` so the buffer captures it for gap-fill on
 * resume -- regardless of which seam (RPC / cron / etc.) the publisher
 * sits on. A tenant-scoped wire topic (`@t/<id>/<topic>`) is eligible when
 * its logical topic is.
 *
 * @type {Set<string>}
 */
const _replayEligibleTopics = new Set();
// Bounded wire registrations for resolved dynamic topics that nothing else tells.
const _replayWireTopics = new Set();
const _replayReservations = createTopicReservations();
const _DEV_UNBUFFERED_TOPIC_LIMIT = 10_000;
// Dev-only logical topic tracker for missing-extension warnings when subscribed without platform.replay.
const _replayUnbufferedTopics = new Set();
/** Fast-path flag: false while nothing declares or subscribes to replay. */
let _hasAnyReplay = false;
/** True when non-`@` publishes may match a topic function, family, dynamic wire topic, or dev unbuffered warning. */
let _hasPlainSlow = false;
/** Whether a stream with a topic function or a family declares replay. */
let _hasNameRules = false;
/** Whether such a stream also has a projection, which then decides about its names. */
let _hasProjectedReplay = false;

/**
 * Dev-warn dedup for "stream declared replay: true but the adapter does
 * not expose `platform.replay`" misconfigurations. Per-topic so each
 * misconfigured topic surfaces once; the warning includes the install
 * pointer for the replay extension. Cleared by `_resetReplayRouting()`
 * for tests.
 *
 * @type {Set<string>}
 */
const _replayMissingWarned = new Set();

/**
 * Topics whose replay eligibility is an IMPLICIT framework default rather than
 * a user opt-in -- currently a `live.flag`'s default single-entry buffer. The
 * topic still routes to `platform.replay` when the extension is installed, but
 * the missing-extension dev warn is suppressed for these: the user never asked
 * for replay, so a single-process flag app (which loses nothing) should not be
 * told to install an extension. A flag declared with an EXPLICIT `replay` is a
 * real opt-in and is NOT marked implicit, so it still warns. Mirrors the
 * dynamic room-owner `__implicitReplay` gate in `dispatch.js`. Cleared by
 * `_resetReplayRouting()`.
 *
 * @type {Set<string>}
 */
const _implicitReplayTopics = new Set();

/**
 * Register a static logical topic exactly as the application declared it.
 *
 * @param {string} topic
 * @param {boolean} [implicit] - true when the topic's replay is a framework
 *   default (e.g. a flag's single-entry buffer) rather than a user opt-in;
 *   suppresses the missing-extension dev warn while still routing to the buffer.
 */
export function _declareReplayTopic(topic, implicit) {
	if (typeof topic !== 'string' || topic.length === 0) return;
	_replayEligibleTopics.add(topic);
	if (implicit) _implicitReplayTopics.add(topic);
	_hasAnyReplay = true;
}

/**
 * Reserve a resolved wire topic when its declaration does not already cover it. Pass `hasReplay = false` when no replay extension
 * is installed on the subscribing platform so lazy factories are never probed
 * without a buffer while dev mode still tracks logical topics for the one-shot
 * missing-extension warning.
 *
 * @param {string} topic
 * @param {boolean} [hasReplay=true]
 * @param {import('./topic-reservations.js').TopicCaller} [caller]
 * @param {any} [stream] - the stream whose topic function produced it
 */
export function _reserveReplayTopic(topic, hasReplay = true, caller, stream = undefined) {
	if (typeof topic !== 'string' || topic.length === 0) return null;
	const logical = _stripAnyTenantTopic(topic);
	if (_replayEligibleTopics.has(logical)) return null;
	if (!hasReplay) {
		if (!_IS_DEV) return null;
		return (/** @type {boolean} */ admitted) => {
			if (!admitted || _replayUnbufferedTopics.size >= _DEV_UNBUFFERED_TOPIC_LIMIT) return;
			_replayUnbufferedTopics.add(logical);
			if (logical.charCodeAt(0) !== 64) _hasPlainSlow = true;
			_hasAnyReplay = true;
		};
	}
	if (_replayReservations.retained(topic) || _isReplayName(logical)) return null;
	if (stream && !_notedStreams.has(stream)) {
		_notedStreams.add(stream);
		_noteUnresolved(stream.__streamTopic);
	}
	const settle = _replayReservations.reserve(topic, caller);
	if (settle === false) return false;
	return (/** @type {boolean} */ admitted) => {
		settle(admitted);
		if (admitted) _addReplayWireTopic(topic);
	};
}

/** @param {string} topic */
function _addReplayWireTopic(topic) {
	_replayWireTopics.add(topic);
	if (topic.charCodeAt(0) !== 64) _hasPlainSlow = true;
	_hasAnyReplay = true;
}

/** Register a resolved replay topic directly. Tests only. @internal */
export function _registerReplayTopic(topic) {
	const settle = _reserveReplayTopic(topic);
	if (settle) settle(true);
}

/**
 * Publish a framework-owned event whose topic already has a replay contract.
 * The callback publishes synchronously through the usual publish pipeline.
 * Internal publications do not reserve names for future subscriptions.
 * @template T
 * @param {string} topic
 * @param {() => T} publish
 * @returns {T}
 */
export function _withReplayTopic(topic, publish) {
	const outer = _ownedTopic;
	_ownedTopic = topic;
	const known = _replayWireTopics.has(topic);
	if (!known) _addReplayWireTopic(topic);
	try { return publish(); }
	finally {
		_ownedTopic = outer;
		if (!known && !_replayReservations.retained(topic)) _replayWireTopics.delete(topic);
	}
}

/**
 * The topic `_withReplayTopic` publishes to, a room's owner. A replay store erases these events by itself.
 * @type {string | null}
 */
let _ownedTopic = null;

/**
 * Two tenants can have a user with the same id, and a shared topic names no
 * tenant. A store that erases by plain id would then keep the events of one
 * user and delete those of another.
 * @param {any} replay
 */
function _mixesTenants(replay) {
	return typeof replay?.purgeUser === 'function' && replay.sharedParticipantKeys !== true && _isTenancyEnabled();
}

function _refuseSharedReplay() {
	return reportDeploymentFault('shared-replay-store', new LiveError('VALIDATION', 'Shared streams with replay need a replay store that erases by tenant. Set forgetUserId and forgetTenantId on the replay store, or turn replay off.'));
}

/**
 * Shared streams declared with replay. A build registers only loaders, so the
 * registry does not show the streams of modules that are loaded.
 * @type {Set<any>}
 */
const _sharedReplayStreams = new Set();

/** @param {any} fn a declared stream, with its scope */
export function _noteReplayStream(fn) {
	if (fn.__replay && fn.__streamScope === 'shared') _sharedReplayStreams.add(fn);
}

/** Whether an event of this topic would go to a buffer that mixes tenants. @param {string} topic @param {any} replay */
const _isMixed = (topic, replay) => topic.charCodeAt(0) === 64 && _mixesTenants(replay) && _isSharedTopic(topic);

/** Whether a stream shares a buffer between tenants because the app asked for replay. @param {any} fn */
const _sharesReplay = (fn) => fn?.__streamScope === 'shared' && fn.__replay && !fn.__implicitReplay;

/** The refusal of a shared stream with replay whose store cannot erase its users, or null. @param {any} fn @param {any} platform */
export function _sharedReplayRefusal(fn, platform) {
	return _sharesReplay(fn) && _mixesTenants(platform?.replay) ? _refuseSharedReplay() : null;
}

const _AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// Set by the first shared/asynchronous buffer: it lives outside this
// process, so other processes read and write it too.
let _sharedBuffer = false;
/** The last store that was looked at and is not shared. @type {any} */
let _localBuffer = null;

/**
 * Mark a shared/external replay backend proactively so unresolved factories
 * emit `replay.factory.unresolved` even on workers with zero local readers
 * and zero matched topics. Synchronous in-memory buffers stay quiet.
 * @param {any} replay
 */
function _observeReplayBuffer(replay) {
	if (_sharedBuffer || replay === _localBuffer || !replay || typeof replay !== 'object') return;
	const deliver = typeof replay.publishOutcome === 'function' ? replay.publishOutcome : replay.publish;
	if (
		replay.shared === true
		|| deliver instanceof _AsyncFunction
		|| replay.read instanceof _AsyncFunction
	) {
		_sharedBuffer = true;
		_reportUnresolved();
	} else _localBuffer = replay;
}

/**
 * Tell at startup which replay streams can miss events in a process without a
 * subscriber, instead of at the first publish. A store that cannot erase the
 * users of shared streams stops the start.
 * @param {any} platform
 */
export function _inspectReplayOwners(platform) {
	const replay = platform?.replay;
	if (_mixesTenants(replay)) {
		for (const streams of [_sharedReplayStreams, registry.values()]) for (const fn of streams) if (_sharesReplay(fn)) throw _refuseSharedReplay();
	}
	if (typeof replay?.publish === 'function' && !_countsEvents(platform)) _reportUnrelayedSequence();
	if (!_hasNameRules || typeof replay?.publish !== 'function' || platform[WRAPPED_FOR_REPLAY]) return;
	_observeReplayBuffer(replay);
	_noteUnknownOwners();
}

function _noteUnknownOwners() {
	const factories = _takeUnknownOwners();
	// A namespace declared for every publisher answers for its topics.
	// The next subscriber outside of one reports the factory instead.
	if (factories === null || hasReplayFamilies()) return;
	for (const factory of factories) _noteUnresolved(factory);
}


/** Whether other processes write to this buffer too. @param {any} replay */
export function _isSharedReplay(replay) {
	_observeReplayBuffer(replay);
	return _sharedBuffer;
}

/**
 * Whether a page gets every event with the number the store gave it. Among
 * several workers that takes a store they share and a bus. Without both a
 * cursor would skip what another worker published, so nobody may get one.
 * @param {any} platform
 */
export function _countsEvents(platform) {
	return !_multiWorker || ((!!_getBus() || _isBusWrapper(platform)) && _isSharedReplay(platform.replay));
}

/** @type {Set<Function>} */
const _unresolvedFactories = new Set();
/** @type {Set<string>} */
const _unresolvedReported = new Set();
/** @type {WeakSet<object>} */
let _notedStreams = new WeakSet();

/**
 * A factory whose topics need a local subscriber before they are stored. One
 * process keeps every name it served, so this only loses events when another
 * process can publish.
 * @param {Function} factory
 */
function _noteUnresolved(factory) {
	_unresolvedFactories.add(factory);
	if (_sharedBuffer || _multiWorker || _getBus()) _reportUnresolved();
}

function _reportUnresolved() {
	if (_unresolvedFactories.size === 0) return;
	const matched = new Set();
	for (const [path, entry] of registry) {
		const fn = /** @type {any} */ (entry)?.__lazy ? /** @type {any} */ (entry).__loaded : entry;
		if (!fn?.__replay || fn.__implicitReplay || !_unresolvedFactories.has(fn.__streamTopic)) continue;
		matched.add(fn.__streamTopic);
		if (_unresolvedReported.has(path)) continue;
		_unresolvedReported.add(path);
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.replay', event: 'replay.factory.unresolved',
			severity: 'warn', dataClass: 'operational',
			message: 'The topic function of this stream does not show all its topics, so a process without a subscriber of a topic can miss events to store for replay. Start the name with literal text in the function and keep : and / out of its values, or declare a topicMetadata family.',
			attributes: { stream: path }
		});
	}
	for (const factory of matched) _unresolvedFactories.delete(factory);
}

/** Route by name from now on: a stream with a topic function or a family declares replay. @param {boolean} [projected] */
export function _enableOwnerReplay(projected = false) {
	if (projected) _hasProjectedReplay = true;
	_hasNameRules = true;
	_hasPlainSlow = true;
	_hasAnyReplay = true;
}

/** @param {Map<string, import('./topic-reservations.js').TopicFamily>} families */
export function _checkReplayFamilies(families) {
	for (const name of _replayEligibleTopics) {
		if (topicFamily(name, families)) throw new TypeError('A topicMetadata family overlaps an existing static replay topic');
	}
	for (const name of _replayWireTopics) {
		const family = topicFamily(_stripAnyTenantTopic(name), families);
		if (family && (!family.replay || family.piiRedact !== _resolveRedactor(name)?.redact)) {
			throw new TypeError('A topicMetadata family conflicts with existing replay coverage');
		}
	}
}

/** @param {Map<string, import('./topic-reservations.js').TopicFamily>} families */
export function _installReplayFamilies(families) {
	for (const { replay } of families.values()) if (replay) _enableOwnerReplay();
	_replayReservations.promoteIdle((name, family) => !!family.replay && _replayWireTopics.delete(name));
}

/** @internal Fast-path check for whether any replay topic or pattern exists. */
export function _hasReplayRouting() {
	return _hasAnyReplay;
}

/**
 * Pure read-only check for whether a publish would route through
 * `platform.replay.publish`, without emitting warnings or publishing. Used by
 * batch dispatch to flush preceding plain entries only when a subsequent entry
 * actually diverts to the replay buffer, preserving order without splitting
 * non-replay batches.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {string | undefined} [logical]
 * @returns {boolean}
 */
export function _wouldReplayPublish(platform, topic, logical) {
	if (!_hasAnyReplay) return false;
	const replay = platform && /** @type {any} */ (platform).replay;
	if (!replay || typeof replay.publish !== 'function') return false;
	// A wrapped platform stores by itself, but the refusal of a mixed buffer is ours.
	if (/** @type {any} */ (platform)[WRAPPED_FOR_REPLAY] && !_isMixed(topic, replay)) return false;
	if (logical !== undefined) {
		return _replayEligibleTopics.has(logical) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic)) || _isReplayName(logical);
	}
	if (_replayEligibleTopics.has(topic) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) return true;
	const resolved = _logicalForWire(topic);
	if (resolved !== topic && _replayEligibleTopics.has(resolved)) return true;
	return _isReplayName(resolved);
}

const _unstoredWarned = new Set();

/** Development only: say once per topic that an event goes past the replay buffer. A coalesced topic never resumes from it. */
export function _warnUnstored(topic, way) {
	if (_unstoredWarned.has(topic) || _unstoredWarned.size >= 256 || _resolveCoalesce(topic)) return;
	_unstoredWarned.add(topic);
	console.warn(
		"[svelte-realtime] '" + topic + "' belongs to a replay: true stream, but an event was published with " + way + ', which is not stored for replay. ' +
		'A page that is offline at that moment never gets it, and is told that it missed nothing. ' +
		'Use ctx.publish without jitterMs, or leave replay: true off the stream. Warned once per topic.'
	);
}

/** @internal Number of retained replay topic entries. */
export function _registeredReplayTopicCount() {
	return _replayEligibleTopics.size + _replayWireTopics.size;
}

/**
 * Whether a family, a projecting stream or a topic function stores this name.
 * A topic declared as a string answers for itself.
 * @param {string} logical
 */
function _isReplayName(logical) {
	if (!_hasNameRules || typeof logical !== 'string') return false;
	const family = topicFamily(logical);
	if (family) return !!family.replay;
	if (_declaredStreamTopic.has(logical)) return false;
	if (_hasProjectedReplay && _resolveTransform(logical, logical)?.projectionReplay === true) return true;
	const shared = logical.charCodeAt(0) === 64 && logical.startsWith(_SHARED_TOPIC_NS);
	return _ownerReplays(shared ? logical.slice(_SHARED_TOPIC_NS.length) : logical, shared);
}

/** @param {string} topic */
function _logicalForWire(topic) {
	return typeof topic === 'string' && topic.charCodeAt(0) === 64
		? _stripAnyTenantTopic(topic) : topic;
}

/**
 * Hot-path replay check for a topic already known NOT to start with `'@'`
 * (ordinary unscoped / single-tenant `ctx.publish`). Cannot match `@t/` wire
 * entries or tenant-stripped logical topics, so when no factory patterns exist
 * it pays at most one Set lookup - identical to the pre-tenancy fast path -
 * and zero Set lookups when no replay topics are declared.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {{seq?: number | bigint | false}} [options]
 * @returns {boolean}
 */
export function _maybeReplayPublishPlain(platform, topic, event, data, options) {
	if (!_hasPlainSlow) {
		if (_replayEligibleTopics.size === 0 || !_replayEligibleTopics.has(topic)) return false;
		return _publishReplayCandidate(platform, topic, event, data, topic, true, options);
	}
	return _maybeReplayPlainSlow(platform, topic, event, data, options);
}

function _maybeReplayPlainSlow(platform, topic, event, data, options) {
	if (_replayEligibleTopics.has(topic) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) {
		return _publishReplayCandidate(platform, topic, event, data, topic, true, options);
	}
	const replay = platform && /** @type {any} */ (platform).replay;
	if (!replay || typeof replay.publish !== 'function') {
		if (_IS_DEV && _replayUnbufferedTopics.size !== 0 && _replayUnbufferedTopics.has(topic) && !_implicitReplayTopics.has(topic)) {
			_warnMissingReplay(topic, topic);
		}
		return false;
	}
	const stored = _isReplayName(topic);
	_observeReplayBuffer(replay);
	_noteUnknownOwners();
	if (!stored || /** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
	return _dispatchReplay(platform, replay, topic, event, data, options);
}

/**
 * Replay-route an unscoped or raw publish through `platform.replay.publish(...)`
 * when the topic is replay-eligible AND the platform exposes `platform.replay`.
 * Handles both ordinary logical topics and raw `'@t/<id>/<logical>'` wire
 * topics.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {{seq?: number | bigint | false}} [options]
 * @returns {boolean} true if routed through replay, false if caller should fall back
 */
export function _maybeReplayPublish(platform, topic, event, data, options) {
	if (!_hasAnyReplay) return false;
	if (!_hasPlainSlow && !_replayEligibleTopics.has(topic) && (typeof topic !== 'string' || topic.charCodeAt(0) !== 64)) {
		return false;
	}
	return _maybeReplaySlow(platform, topic, event, data, options);
}

function _maybeReplaySlow(platform, topic, event, data, options) {
	if (_replayEligibleTopics.has(topic) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) {
		return _publishReplayCandidate(platform, topic, event, data, _logicalForWire(topic), true, options);
	}
	if (typeof topic === 'string' && topic.charCodeAt(0) === 64) {
		const logical = _stripAnyTenantTopic(topic);
		const isTenantStripped = logical !== topic;
		if (isTenantStripped && (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS))) return false;
		const registered = logical !== topic && _replayEligibleTopics.has(logical);
		if (!registered && !_hasNameRules && _replayUnbufferedTopics.size === 0) return false;
		return _publishReplayCandidate(platform, topic, event, data, logical, registered, options);
	}
	return _publishReplayCandidate(platform, topic, event, data, topic, false, options);
}

/**
 * Replay-route a tenant-scoped publish whose logical topic is already known,
 * avoiding a tenant-prefix strip on the scoped publish path.
 *
 * @param {any} platform
 * @param {string} topic - tenant-prefixed wire topic
 * @param {string} event
 * @param {any} data
 * @param {string} logical - unprefixed logical topic
 * @param {{seq?: number | bigint | false}} [options]
 * @returns {boolean}
 */
export function _maybeReplayPublishScoped(platform, topic, event, data, logical, options) {
	if (!_hasAnyReplay) return false;
	const registered = _replayEligibleTopics.has(logical)
		|| (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic));
	if (!registered && !_hasNameRules && _replayUnbufferedTopics.size === 0) return false;
	return _publishReplayCandidate(platform, topic, event, data, logical, registered, options);
}

function _warnMissingReplay(topic, logical) {
	if (_replayMissingWarned.size < _DEV_UNBUFFERED_TOPIC_LIMIT && !_replayMissingWarned.has(logical)) {
		_replayMissingWarned.add(logical);
		console.warn(
			"[svelte-realtime] live.stream('" + topic + "', ..., { replay: true }) is declared but " +
			"the adapter exposes no `platform.replay` -- the bounded replay buffer is not engaged " +
			"and clients will not receive missed events on resume. Install the replay extension " +
			"(svelte-adapter-uws-extensions/redis/replay or postgres/replay) and wire it via " +
			"`platform.replay = createReplay(redisClient)` so `platform.replay` is exposed. " +
			"Warned once per topic per session."
		);
	}
}

// Keep extension handling and diagnostics off the common unregistered publish path.
function _publishReplayCandidate(platform, topic, event, data, logical, registered, options) {
	const replay = platform && /** @type {any} */ (platform).replay;
	if (!replay || typeof replay.publish !== 'function') {
		// Without a buffer only the missing-extension warning needs an answer.
		// Internal streams declare topic functions with an implicit buffer, and a
		// user's stream warns once a subscribe resolves its topic, so no topic
		// function is asked here.
		if (!_IS_DEV || _implicitReplayTopics.has(logical)) return false;
		if (!registered && (_replayUnbufferedTopics.size === 0 || !_replayUnbufferedTopics.has(logical))) return false;
		_warnMissingReplay(topic, logical);
		return false;
	}
	const stored = registered || _isReplayName(logical);
	_observeReplayBuffer(replay);
	_noteUnknownOwners();
	if (!stored) return false;
	if (_isMixed(topic, replay) && topic !== _ownedTopic && !_implicitReplayTopics.has(logical)) throw _refuseSharedReplay();
	if (/** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
	return _dispatchReplay(platform, replay, topic, event, data, options);
}

function _observeReplayOutcome(result) {
	const outcome = result?.outcome;
	if (outcome === 'committed' && result.persisted === true && typeof result.broadcasted === 'boolean') return result;
	_reportReplayFailure(outcome);
	// A missing or malformed receipt cannot confirm an erasure. Delivery may
	// already have occurred, so it must not trigger an automatic local publish.
	return _incompleteOutcomes.has(outcome) ? result : {
		outcome: 'indeterminate', persisted: result?.persisted === true ? true : null, broadcasted: null
	};
}

// A reload after every refused event would meet a store that is still away, so
// it waits until none was refused for a moment, though not for ever.
const RELOAD_QUIET_MS = 2_000;
const RELOAD_MAX_MS = 30_000;
const RELOAD_JITTER_MS = 5_000;
const RELOAD_ASK_MAX_MS = 10_000;
const RELOAD_ANSWER_MS = 30_000;
/** @type {{ topics: Map<string, any>, since: number, at: number } | null} */
let _owedReloads = null;
/** When pages were last told, on the monotonic clock. A store that answers but refuses writes would otherwise have them load all the time. */
let _lastReload = -Infinity;

/**
 * Have every page of the topic load its stream again, once the buffer answers.
 * Loaders usually read the same store, and one that is still away would leave
 * the pages with an error after which nothing asks again. One question stands
 * for all topics, with a growing pause between two of them. Two rounds of
 * notices of one worker are at least RELOAD_MAX_MS apart.
 * @param {any} platform @param {string} topic
 */
function _oweReload(platform, topic) {
	const at = monotonicNow();
	if (_owedReloads !== null) {
		_owedReloads.at = at;
		_owedReloads.topics.set(topic, platform);
		return;
	}
	let pause = RELOAD_QUIET_MS;
	const owed = _owedReloads = { topics: new Map([[topic, platform]]), since: at, at };
	const send = () => {
		if (_owedReloads !== owed) return;
		const due = Math.max(Math.min(owed.at + RELOAD_QUIET_MS, owed.since + RELOAD_MAX_MS), _lastReload + RELOAD_MAX_MS) - monotonicNow();
		if (due > 0) { arm(due); return; }
		const [[name, target]] = owed.topics;
		if (typeof target.replay?.seq !== 'function') { deliver(); return; }
		new Promise((resolve, reject) => {
			setTimer(reject, RELOAD_ANSWER_MS)?.unref?.();
			Promise.resolve(target.replay.seq(name)).then(resolve, reject);
		}).then(deliver, () => {
			// The next question goes to another topic, whose part of the store may be there.
			const latest = owed.topics.get(name);
			owed.topics.delete(name);
			owed.topics.set(name, latest);
			pause = Math.min(pause * 2, RELOAD_ASK_MAX_MS);
			arm(pause);
		});
	};
	const deliver = () => {
		if (_owedReloads !== owed) return;
		_owedReloads = null;
		_lastReload = monotonicNow();
		for (const [name, target] of owed.topics) {
			try { sourceGap(target, name, { source: 'replay', reason: 'publish-incomplete', jitterMs: RELOAD_JITTER_MS }); }
			catch { /* The failed write itself was reported. */ }
		}
	};
	const arm = (/** @type {number} */ ms) => { setTimer(send, ms)?.unref?.(); };
	arm(RELOAD_QUIET_MS);
}

/**
 * An event that the buffer did not send must not be missing on the pages in
 * silence. One that it surely did not store goes out live without a number.
 * Any other may be stored or have reached some pages, so they only load again.
 */
function _recoverUnsent(result, platform, topic, event, data) {
	const receipt = _observeReplayOutcome(result);
	// An older buffer that answers with a boolean did its part as far as anyone knows.
	if (receipt !== result) return receipt;
	const { outcome } = receipt;
	if (outcome !== 'storage-rejected' && outcome !== 'indeterminate' && outcome !== 'fanout-failed') return receipt;
	_oweReload(platform, topic);
	if (outcome !== 'storage-rejected' || receipt.persisted !== false || receipt.broadcasted !== false) return receipt;
	return { ...receipt, broadcasted: _platformPublish(platform, topic, event, data, UNSEQUENCED) };
}

function _unconfirmedReplay() {
	_reportReplayFailure();
	throw new Error('Replay publication was not confirmed');
}

// A sequence refusal guarantees the buffer neither stored nor sent the event,
// so it can still go out live. Unknown failures never get a second delivery.
const REFUSALS = new Set(['REPLAY_SEQ_MODE', 'REPLAY_SEQ_NOT_INCREASING']);
const REFUSAL_STREAK_MS = 60_000;
/** @type {WeakMap<object, Map<string, number>>} */
let refusals = new WeakMap();

/**
 * Concurrent writers alternate between refused and stored numbers, so a
 * streak ends only once a buffer refused nothing for a while.
 * @param {object} replay @param {string} code
 */
function _reportRefusal(replay, code) {
	let last = refusals.get(replay);
	if (last === undefined) refusals.set(replay, last = new Map());
	const at = monotonicNow();
	const before = last.get(code);
	last.set(code, at);
	if (before !== undefined && at - before < REFUSAL_STREAK_MS) return;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.replay', event: 'replay.publish.incomplete',
		severity: 'warn', dataClass: 'operational',
		message: 'The buffer refused the number of an event. It was delivered live and not stored.',
		attributes: { outcome: 'storage-rejected', reason: code }
	});
}

function _deliverRefused(error, platform, replay, topic, event, data, seq) {
	if (!REFUSALS.has(error?.code)) {
		_oweReload(platform, topic);
		return _unconfirmedReplay();
	}
	_reportRefusal(replay, error.code);
	const send = epoch => {
		const options = seq === undefined ? UNSEQUENCED : Number.isSafeInteger(epoch) && epoch > 0 ? { seq, epoch } : { seq };
		return { outcome: 'storage-rejected', persisted: false, broadcasted: _platformPublish(platform, topic, event, data, options) };
	};
	if (seq === undefined) return send();
	let epoch;
	try {
		epoch = replay.cachedEpoch?.(topic) || replay.currentEpoch?.(topic);
	} catch { return send(); }
	return epoch && typeof epoch.then === 'function' ? Promise.resolve(epoch).then(send, () => send()) : send(epoch);
}

/**
 * The application's own number, if the options carry one the buffer can store.
 * The adapter's other spellings (`true`, `false`, `null`) leave the numbering
 * to the buffer.
 * @param {any} seq
 */
function _callerSeq(seq) {
	if (typeof seq === 'bigint') return seq >= 1n && seq <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(seq) : undefined;
	if (Number.isSafeInteger(seq) && seq >= 1) return seq;
}

/** `settle` reads the receipt, as `_recoverUnsent` or for a caller that repeats a failed write itself. */
function _writeReplay(platform, replay, topic, event, data, options, settle = _recoverUnsent) {
	// The extension broadcasts through platform.publish internally, so this
	// is the only place the framework can observe the event for the dev watchdog.
	_noteTopicPublish(topic);
	const seq = options === undefined ? undefined : _callerSeq(options?.seq);
	const target = _replayTarget(platform);
	let result;
	try {
		// Replay accepts only its own sequence option. Compression, relay and
		// jitter settings belong to the adapter's direct publish surface.
		// Some adapters expose the receipt separately from boolean publish.
		// Choose once before delivery. A second attempt could duplicate it.
		const deliver = typeof replay.publishOutcome === 'function' ? replay.publishOutcome : replay.publish;
		result = seq === undefined
			? deliver.call(replay, target, topic, event, data)
			: deliver.call(replay, target, topic, event, data, { seq });
		if (result && typeof result.then === 'function') {
			if (!_sharedBuffer) { _sharedBuffer = true; _reportUnresolved(); }
			return Promise.resolve(result).then(receipt => settle(receipt, platform, topic, event, data), err => _deliverRefused(err, platform, replay, topic, event, data, seq));
		}
	} catch (err) {
		return _deliverRefused(err, platform, replay, topic, event, data, seq);
	}
	return settle(result, platform, topic, event, data);
}

/** @type {{ topic: string, seen: (write: Promise<any>) => void } | null} */
let _writeWatch = null;

/**
 * Publish and hand over the write to a shared buffer that this starts, if any.
 * @template T
 * @param {string} topic wire topic @param {() => T} publish @param {(write: Promise<any>) => void} seen
 * @returns {T}
 */
export function _captureReplayWrite(topic, publish, seen) {
	const outer = _writeWatch;
	_writeWatch = { topic, seen };
	try { return publish(); } finally { _writeWatch = outer; }
}

function _dispatchReplay(platform, replay, topic, event, data, options) {
	const frame = _replayFrame(topic);
	let result;
	try {
		result = frame === null
			? _writeReplay(platform, replay, topic, event, data, options)
			: _reactiveDepth.run(frame, _writeReplay, platform, replay, topic, event, data, options);
	} catch (error) {
		if (frame !== null) frame.end();
		throw error;
	}
	// The ordinary API acknowledges synchronous routing. Async failures have
	// already been reported to the operational sink by the replay observer.
	if (result instanceof Promise) {
		if (_writeWatch !== null && _writeWatch.topic === topic) _writeWatch.seen(result);
		if (frame !== null) frame.detach();
		const write = _beginWrite();
		const settled = () => {
			_endWrite(write);
			if (frame !== null) frame.end();
		};
		result.then(settled, settled);
	} else if (frame !== null) frame.end();
	return true;
}

/**
 * Erasure must observe replay acknowledgement instead of the normal best-effort
 * publication path. Keep confirmation work off ordinary publication calls.
 * @internal
 */
export function _confirmedReplayPublish(platform, topic, event, data) {
	if (!_hasAnyReplay) return false;
	const replay = platform && platform.replay;
	if (!replay || typeof replay.publish !== 'function' || platform[WRAPPED_FOR_REPLAY]) return false;
	const logical = _logicalForWire(topic);
	const registered = _replayEligibleTopics.has(logical)
		|| (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic));
	const matched = registered || _isReplayName(logical);
	_observeReplayBuffer(replay);
	_noteUnknownOwners();
	if (!matched) return false;
	return Promise.resolve(_writeReplay(platform, replay, topic, event, data, undefined, _observeReplayOutcome));
}

/**
 * Reset replay-routing state. Tests only.
 * @internal
 */
export function _resetReplayRouting() {
	_replayEligibleTopics.clear();
	refusals = new WeakMap();
	_owedReloads = null;
	_lastReload = -Infinity;
	_replayWireTopics.clear();
	_replayReservations.clear();
	_replayUnbufferedTopics.clear();
	_hasNameRules = _hasProjectedReplay = false;
	_sharedBuffer = false;
	_localBuffer = null;
	_forgetUnresolvedReplay();
	_replayMissingWarned.clear();
	_implicitReplayTopics.clear();
	_hasPlainSlow = false;
	_hasAnyReplay = false;
}

/** Report again after a development reload. */
export function _forgetUnresolvedReplay() {
	_unresolvedFactories.clear();
	_unresolvedReported.clear();
	_notedStreams = new WeakSet();
	_sharedReplayStreams.clear();
}
