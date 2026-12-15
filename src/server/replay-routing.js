// @ts-check
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { monotonicNow } from '../shared/runtime.js';
import { _IS_DEV } from './env.js';
import { UNSEQUENCED, _noteTopicPublish, _platformPublish, _resolveRedactor, _setReplayRedactorLookup } from './publish-helpers.js';
import { workerData } from 'node:worker_threads';
import { _getBus } from './bus.js';
import { _declaredStreamTopic, registry } from './state.js';
import { _stripAnyTenantTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { createTopicReservations, hasReplayFamilies, topicFamily } from './topic-reservations.js';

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
// Bounded wire registrations for resolved dynamic topics without a static or pattern match.
const _replayWireTopics = new Set();
const _replayReservations = createTopicReservations();
const _DEV_UNBUFFERED_TOPIC_LIMIT = 10_000;
// Dev-only logical topic tracker for missing-extension warnings when subscribed without platform.replay.
const _replayUnbufferedTopics = new Set();
/** Fast-path flag: false while no static topic, wire topic, or pattern is registered. */
let _hasAnyReplay = false;
/** True when non-`@` publishes may match a replay pattern, dynamic wire topic, or dev unbuffered warning. */
let _hasPlainSlow = false;
/** True when any pending or resolved replay pattern carries a cold-worker piiRedact redactor. */
let _hasReplayRedactorPattern = false;

/**
 * @typedef {object} TopicPattern
 * @property {string | symbol} pattern
 * @property {string} prefix
 * @property {(topic: string) => boolean} verify
 * @property {(topic: string) => number} [literal] - characters of a matching name the factory supplies itself
 * @property {boolean} [inferred] - recognized from the name alone, see topic-inference.js
 * @property {boolean} [ownerVerified]
 * @property {boolean} [family]
 * @property {{ redact: Function, onError: Function | null } | undefined} [redactor]
 */
/** @typedef {TopicPattern | TopicPattern[] | null} Resolved */

/**
 * Replay streams whose topic is a factory. Pending resolvers are keyed by
 * factory function reference (deduplicating repeated registrations of the same
 * function while keeping distinct helper-built closures separate), flushed
 * lazily on first use with a replay buffer, and deduplicated by resolved
 * pattern string so HMR reloads stay idempotent.
 *
 * @type {Map<Function | string | symbol, () => Resolved>}
 */
const _pendingReplayPatterns = new Map();
/** @type {Map<string | symbol, TopicPattern>} */
const _resolvedReplayPatterns = new Map();
/** Flat array mirror of `_resolvedReplayPatterns` values so pattern scans allocate zero Map iterators. */
/** @type {TopicPattern[]} */
let _replayPatternList = [];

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
 * Public well-known marker: a user-managed platform proxy that already
 * routes replay-eligible publishes through `platform.replay.publish(...)`
 * itself can opt out of the framework's auto-routing by setting this
 * symbol-keyed property to `true`. Without the marker, the framework's
 * `_publish` would call `platform.replay.publish(platform, ...)`, which
 * internally calls `platform.publish(topic, event, data)` -- the user
 * proxy's intercept would then call `replay.publish(target, ...)` again,
 * doubling the Redis write. The marker lets the framework defer to the
 * user proxy in that case.
 *
 * Most users should drop their bespoke `wrapWithReplay` proxy and let the
 * framework own routing; the marker is a back-compat escape hatch.
 */
export const WRAPPED_FOR_REPLAY = Symbol.for('svelte-realtime.wrapped-for-replay');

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
 * Reserve a resolved wire topic when neither a static topic nor a replay
 * pattern already covers it. Pass `hasReplay = false` when no replay extension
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
	if (_replayReservations.retained(topic) || _matchesReplayPattern(logical)) return null;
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
	if (_replayWireTopics.has(topic)) return publish();
	_addReplayWireTopic(topic);
	try { return publish(); }
	finally {
		if (!_replayReservations.retained(topic)) _replayWireTopics.delete(topic);
	}
}

const _multiWorker = Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1;
const _AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// Set by the first shared/asynchronous buffer: it lives outside this
// process, so other processes read and write it too.
let _sharedBuffer = false;

/**
 * Mark a shared/external replay backend proactively so unresolved factories
 * emit `replay.factory.unresolved` even on workers with zero local readers
 * and zero matched topics. Synchronous in-memory buffers stay quiet.
 * @param {any} replay
 */
function _observeReplayBuffer(replay) {
	if (_sharedBuffer || !replay || typeof replay !== 'object') return;
	const deliver = typeof replay.publishOutcome === 'function' ? replay.publishOutcome : replay.publish;
	if (
		replay.shared === true
		|| deliver instanceof _AsyncFunction
		|| replay.read instanceof _AsyncFunction
	) {
		_sharedBuffer = true;
		_reportUnresolved();
	}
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
			message: 'Only a process that served a subscriber of a topic stores its events for replay. Declare a topicMetadata family for the topics of this stream.',
			attributes: { stream: path }
		});
	}
	for (const factory of matched) _unresolvedFactories.delete(factory);
}

/**
 * Register the topic pattern of a replay stream whose topic is a factory.
 * The pattern is resolved on first use with a replay buffer, so a factory is
 * never probed in an app without a buffer. Keyed by factory function reference
 * before flush and deduplicated by resolved pattern after flush, so distinct
 * helper-built factories coexist while repeated registrations and HMR reloads
 * stay idempotent.
 *
 * @param {Function | string | symbol} key
 * @param {(onContext?: () => void) => Resolved} resolve
 * @param {Function} [factory]
 * @param {TopicPattern['redactor']} [redactor]
 */
export function _registerReplayPattern(key, resolve, factory, redactor) {
	const resolver = factory === undefined ? resolve : () => {
		const patterns = /** @type {TopicPattern[]} */ (resolve(() => {
			// A namespace declared for every publisher answers for its topics.
			// The next subscriber outside of one reports the factory instead.
			if (!hasReplayFamilies()) _noteUnresolved(factory);
		}));
		for (const pattern of patterns) if (!pattern.ownerVerified) pattern.redactor = redactor;
		return patterns;
	};
	if (redactor !== undefined) {
		/** @type {any} */ (resolver).__hasRedactor = true;
		_hasReplayRedactorPattern = true;
	}
	_pendingReplayPatterns.set(key, resolver);
	_hasPlainSlow = true;
	_hasAnyReplay = true;
}

/**
 * Factory streams and channels without replay. A replay pattern does not
 * claim a topic one of them also produces under a different pattern:
 * `'room-' + id` would otherwise take `'room-' + id + '-typing'`.
 * @type {Map<Function | string | symbol, () => Resolved>}
 */
const _pendingOtherPatterns = new Map();
/** @type {Map<string | symbol, TopicPattern>} */
const _resolvedOtherPatterns = new Map();
/** @type {TopicPattern[]} */
let _otherFactoryList = [];

/**
 * Register a factory stream or channel without replay; resolved lazily like
 * `_registerReplayPattern`.
 * @param {Function | string | symbol} key
 * @param {() => Resolved} resolve
 */
export function _registerFactoryOwner(key, resolve) {
	_pendingOtherPatterns.set(key, resolve);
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
	for (const { prefix, replay } of families.values()) {
		if (!replay) continue;
		const pattern = '\0' + prefix;
		_resolvedReplayPatterns.set(pattern, { pattern, prefix, ownerVerified: true, family: true, verify: () => true });
	}
	_replayPatternList = Array.from(_resolvedReplayPatterns.values());
	_replayReservations.promoteIdle((name, family) => !!family.replay && _replayWireTopics.delete(name));
	_recomputeReplayFlags();
}

/**
 * Resolve the registrations made since the last look.
 * @param {Map<Function | string | symbol, () => Resolved>} waiting
 * @param {Map<string | symbol, TopicPattern>} resolved
 */
function _flushPatterns(waiting, resolved) {
	const pending = Array.from(waiting.values());
	waiting.clear();
	for (const resolve of pending) {
		let patterns = null;
		try { patterns = resolve(); } catch {}
		if (patterns === null) continue;
		for (const pattern of Array.isArray(patterns) ? patterns : [patterns]) resolved.set(pattern.pattern, pattern);
	}
	return Array.from(resolved.values());
}

/**
 * Whether a factory without replay, of another pattern, also produces `logical`.
 * @param {string} logical
 * @param {TopicPattern} own
 */
function _producedByOtherFactory(logical, own) {
	if (_pendingOtherPatterns.size !== 0) _otherFactoryList = _flushPatterns(_pendingOtherPatterns, _resolvedOtherPatterns);
	const len = _otherFactoryList.length;
	for (let i = 0; i < len; i++) {
		const other = _otherFactoryList[i];
		if (other.pattern === own.pattern || !logical.startsWith(other.prefix) || !other.verify(logical)) continue;
		if (!own.inferred && !other.inferred) return true;
		// An inferred shape can be as loose as its check. The factory that
		// supplies more of the name itself is the one meant.
		if (/** @type {Function} */ (other.literal)(logical) > /** @type {Function} */ (own.literal)(logical)) return true;
	}
	return false;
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
	if (!replay || typeof replay.publish !== 'function' || /** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
	if (logical !== undefined) {
		if (_replayEligibleTopics.has(logical) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) return true;
		return (_replayPatternList.length !== 0 || _pendingReplayPatterns.size !== 0) && _matchesReplayPattern(logical);
	}
	if (_replayEligibleTopics.has(topic) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) return true;
	const resolved = _logicalForWire(topic);
	if (resolved !== topic && _replayEligibleTopics.has(resolved)) return true;
	return (_replayPatternList.length !== 0 || _pendingReplayPatterns.size !== 0) && _matchesReplayPattern(resolved);
}

/** @internal Number of retained replay topic entries. */
export function _registeredReplayTopicCount() {
	return _replayEligibleTopics.size + _replayWireTopics.size;
}

/** @param {string} logical */
function _matchesReplayPattern(logical) {
	return _replayPatternFor(logical) !== null;
}

// Answers for a namespace another policy already decides.
const _FAMILY = Object.freeze({ pattern: '', prefix: '', verify: () => true });

/** @param {string} logical @param {boolean} [forRedactor=false] @returns {TopicPattern | null} */
function _replayPatternFor(logical, forRedactor = false) {
	if (_pendingReplayPatterns.size !== 0) _replayPatternList = _flushPatterns(_pendingReplayPatterns, _resolvedReplayPatterns);
	const len = _replayPatternList.length;
	if (len === 0 || typeof logical !== 'string') return null;
	if (!forRedactor) {
		const family = topicFamily(logical);
		if (family) return family.replay ? _FAMILY : null;
	}
	/** @type {TopicPattern | null} */
	let inferred = null;
	for (let i = 0; i < len; i++) {
		const own = _replayPatternList[i];
		if (forRedactor && own.family) continue;
		if (!logical.startsWith(own.prefix) || !own.verify(logical)) continue;
		// Projection selectors check all current owners themselves. A stale
		// pre-reload non-replay pattern cannot veto that current decision.
		if (own.ownerVerified) return _declaredStreamTopic.has(logical) ? null : own;
		if (!own.inferred) return _declaredStreamTopic.has(logical) || _producedByOtherFactory(logical, own) ? null : own;
		if (inferred === null || /** @type {Function} */ (own.literal)(logical) > /** @type {Function} */ (inferred.literal)(logical)) inferred = own;
	}
	return inferred === null || _declaredStreamTopic.has(logical) || _producedByOtherFactory(logical, inferred) ? null : inferred;
}

/** @internal Fast-path check for whether any replay pattern carries a redactor. */
export function _hasReplayRedactors() {
	return _hasReplayRedactorPattern;
}

/**
 * Redactor attached to a replay pattern matching `topic`, for cold-worker
 * publish paths where no eager regex redactor matched `topic`.
 *
 * @param {string} topic
 * @param {string} [logical]
 */
export function _replayRedactorFor(topic, logical) {
	if (!_hasReplayRedactorPattern) return undefined;
	let resolved = logical;
	if (resolved === undefined) {
		if (typeof topic !== 'string') return undefined;
		resolved = _logicalForWire(topic);
		if (resolved !== topic && (resolved.startsWith(_SHARED_TOPIC_NS) || resolved.startsWith(_TENANT_TOPIC_NS))) return undefined;
	}
	if (_replayEligibleTopics.has(resolved) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic))) return undefined;
	return _replayPatternFor(resolved, true)?.redactor;
}

_setReplayRedactorLookup(_replayRedactorFor, _hasReplayRedactors);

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
	const pattern = _replayPatternFor(topic);
	_observeReplayBuffer(replay);
	if (pattern === null || /** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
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
		if (!registered && _replayPatternList.length === 0 && _pendingReplayPatterns.size === 0 && _replayUnbufferedTopics.size === 0) return false;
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
	if (!registered && _replayPatternList.length === 0 && _pendingReplayPatterns.size === 0 && _replayUnbufferedTopics.size === 0) return false;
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
		// Without a buffer only the missing-extension warning needs an answer,
		// and a pattern match never warns: internal streams declare factory
		// topics with an implicit buffer, and a user's factory stream warns once
		// a subscribe resolves its topic. So no pattern is evaluated here.
		if (!_IS_DEV || _implicitReplayTopics.has(logical)) return false;
		if (!registered && (_replayUnbufferedTopics.size === 0 || !_replayUnbufferedTopics.has(logical))) return false;
		_warnMissingReplay(topic, logical);
		return false;
	}
	const pattern = registered ? undefined : _replayPatternFor(logical);
	_observeReplayBuffer(replay);
	if (pattern === null || /** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
	return _dispatchReplay(platform, replay, topic, event, data, options);
}

const _incompleteOutcomes = new Set(['storage-rejected', 'degraded', 'retention-failed', 'fanout-failed', 'indeterminate']);

/** @param {string} [outcome] */
function _reportReplayFailure(outcome) {
	// Backend errors and wire topics can both contain tenant or application data.
	const known = outcome && _incompleteOutcomes.has(outcome) ? outcome : 'indeterminate';
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.replay', event: 'replay.publish.incomplete',
		severity: known === 'degraded' ? 'warn' : 'error', dataClass: 'operational',
		message: 'A replay publish reported incomplete storage, maintenance or live delivery.',
		attributes: { outcome: known }
	});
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
	if (!REFUSALS.has(error?.code)) return _unconfirmedReplay();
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

function _writeReplay(platform, replay, topic, event, data, options) {
	// The extension broadcasts through platform.publish internally, so this
	// is the only place the framework can observe the event for the dev watchdog.
	_noteTopicPublish(topic);
	const seq = options === undefined ? undefined : _callerSeq(options?.seq);
	let result;
	try {
		// Replay accepts only its own sequence option. Compression, relay and
		// jitter settings belong to the adapter's direct publish surface.
		// Some adapters expose the receipt separately from boolean publish.
		// Choose once before delivery. A second attempt could duplicate it.
		const deliver = typeof replay.publishOutcome === 'function' ? replay.publishOutcome : replay.publish;
		result = seq === undefined
			? deliver.call(replay, platform, topic, event, data)
			: deliver.call(replay, platform, topic, event, data, { seq });
		if (result && typeof result.then === 'function') {
			if (!_sharedBuffer) { _sharedBuffer = true; _reportUnresolved(); }
			return Promise.resolve(result).then(_observeReplayOutcome, err => _deliverRefused(err, platform, replay, topic, event, data, seq));
		}
	} catch (err) {
		return _deliverRefused(err, platform, replay, topic, event, data, seq);
	}
	return _observeReplayOutcome(result);
}

function _dispatchReplay(platform, replay, topic, event, data, options) {
	const result = _writeReplay(platform, replay, topic, event, data, options);
	// The ordinary API acknowledges synchronous routing. Async failures have
	// already been reported to the operational sink by the replay observer.
	if (result instanceof Promise) result.catch(() => {});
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
	const matched = registered || _matchesReplayPattern(logical);
	_observeReplayBuffer(replay);
	if (!matched) return false;
	return Promise.resolve(_writeReplay(platform, replay, topic, event, data, undefined));
}

/**
 * Reset replay-routing state. Tests only.
 * @internal
 */
export function _resetReplayRouting() {
	_replayEligibleTopics.clear();
	refusals = new WeakMap();
	_replayWireTopics.clear();
	_replayReservations.clear();
	_replayUnbufferedTopics.clear();
	_pendingReplayPatterns.clear();
	_resolvedReplayPatterns.clear();
	_replayPatternList = [];
	_pendingOtherPatterns.clear();
	_resolvedOtherPatterns.clear();
	_otherFactoryList = [];
	_sharedBuffer = false;
	_unresolvedFactories.clear();
	_unresolvedReported.clear();
	_notedStreams = new WeakSet();
	_replayMissingWarned.clear();
	_implicitReplayTopics.clear();
	_hasPlainSlow = false;
	_hasAnyReplay = false;
	_hasReplayRedactorPattern = false;
}

/** @internal Clear replay-pattern redactors without resetting replay routing. Tests only. */
export function _clearReplayRedactors() {
	for (const pattern of _resolvedReplayPatterns.values()) {
		if (pattern.redactor !== undefined) pattern.redactor = undefined;
	}
	for (const [k, resolver] of _pendingReplayPatterns) {
		if (/** @type {any} */ (resolver).__hasRedactor) _pendingReplayPatterns.delete(k);
	}
	_recomputeReplayFlags();
}

function _recomputeReplayFlags() {
	let hasPlainWire = false;
	for (const topic of _replayWireTopics) {
		if (topic.charCodeAt(0) !== 64) { hasPlainWire = true; break; }
	}
	let hasPlainUnbuffered = false;
	for (const topic of _replayUnbufferedTopics) {
		if (topic.charCodeAt(0) !== 64) { hasPlainUnbuffered = true; break; }
	}
	let hasRedactor = false;
	for (const pattern of _replayPatternList) {
		if (pattern.redactor !== undefined) { hasRedactor = true; break; }
	}
	if (!hasRedactor) {
		for (const resolver of _pendingReplayPatterns.values()) {
			if (/** @type {any} */ (resolver).__hasRedactor) { hasRedactor = true; break; }
		}
	}
	_hasReplayRedactorPattern = hasRedactor;
	_hasPlainSlow = _replayPatternList.length > 0 || _pendingReplayPatterns.size > 0 || hasPlainWire || hasPlainUnbuffered;
	_hasAnyReplay = _replayEligibleTopics.size > 0 || _replayWireTopics.size > 0 || _replayPatternList.length > 0 || _pendingReplayPatterns.size > 0 || _replayUnbufferedTopics.size > 0;
}

/** @internal Capture pending and resolved module pattern state before a dev HMR reload. */
export function _snapshotPendingReplayPatterns() {
	/** @type {Map<string | symbol, TopicPattern>} */
	const resolvedReplay = new Map();
	for (const [k, v] of _resolvedReplayPatterns) {
		if (!v.family) resolvedReplay.set(k, v);
	}
	return {
		replay: new Map(_pendingReplayPatterns),
		other: new Map(_pendingOtherPatterns),
		resolvedReplay,
		resolvedOther: new Map(_resolvedOtherPatterns),
		unresolvedFactories: new Set(_unresolvedFactories),
		unresolvedReported: new Set(_unresolvedReported)
	};
}

/** @internal Drop module-registered pattern resolvers and resolved patterns during dev HMR teardown. */
export function _clearPendingReplayPatterns() {
	_pendingReplayPatterns.clear();
	_pendingOtherPatterns.clear();
	for (const [k, v] of _resolvedReplayPatterns) {
		if (!v.family) _resolvedReplayPatterns.delete(k);
	}
	_replayPatternList = Array.from(_resolvedReplayPatterns.values());
	_resolvedOtherPatterns.clear();
	_otherFactoryList = [];
	_unresolvedFactories.clear();
	_unresolvedReported.clear();
	_notedStreams = new WeakSet();
	_recomputeReplayFlags();
}

/** @internal Restore module pattern state after a failed dev HMR reload. */
export function _restorePendingReplayPatterns(saved) {
	_pendingReplayPatterns.clear();
	if (saved?.replay) {
		for (const [k, v] of saved.replay) _pendingReplayPatterns.set(k, v);
	}
	_pendingOtherPatterns.clear();
	if (saved?.other) {
		for (const [k, v] of saved.other) _pendingOtherPatterns.set(k, v);
	}
	for (const [k, v] of _resolvedReplayPatterns) {
		if (!v.family) _resolvedReplayPatterns.delete(k);
	}
	if (saved?.resolvedReplay) {
		for (const [k, v] of saved.resolvedReplay) _resolvedReplayPatterns.set(k, v);
	}
	_replayPatternList = Array.from(_resolvedReplayPatterns.values());
	_resolvedOtherPatterns.clear();
	if (saved?.resolvedOther) {
		for (const [k, v] of saved.resolvedOther) _resolvedOtherPatterns.set(k, v);
	}
	_otherFactoryList = Array.from(_resolvedOtherPatterns.values());
	_unresolvedFactories.clear();
	if (saved?.unresolvedFactories) {
		for (const factory of saved.unresolvedFactories) _unresolvedFactories.add(factory);
	}
	_unresolvedReported.clear();
	if (saved?.unresolvedReported) {
		for (const path of saved.unresolvedReported) _unresolvedReported.add(path);
	}
	_notedStreams = new WeakSet();
	_recomputeReplayFlags();
}

/** @internal Count of pending (unflushed) pattern resolvers. Tests only. */
export function _pendingReplayPatternCount() {
	return _pendingReplayPatterns.size + _pendingOtherPatterns.size;
}
