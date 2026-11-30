// @ts-check
import { _IS_DEV } from './env.js';
import { _noteTopicPublish } from './publish-helpers.js';
import { _declaredStreamTopic } from './state.js';
import { _stripAnyTenantTopic } from './tenant.js';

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
// Exact wire registrations, including a declaration that itself looks like a scoped wire name.
const _replayWireTopics = new Set();

/**
 * Replay streams whose topic is a factory, keyed by the topic pattern derived
 * at declaration. A resolved topic is eligible when it starts with the
 * pattern's literal prefix and the factory reproduces it, so a process that
 * publishes to a topic it has no local subscriber for still writes the buffer.
 * A factory that reads `ctx` or starts with a variable has no pattern; its
 * resolved topics become eligible when a local subscribe resolves them.
 *
 * @type {Map<string, LazyPattern>}
 */
const _replayEligiblePatterns = new Map();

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
	if (_stripAnyTenantTopic(topic) !== topic) _replayWireTopics.add(topic);
	if (implicit) _implicitReplayTopics.add(topic);
}

/** Register a resolved wire topic when its logical name does not already route replay. @param {string} topic */
export function _registerReplayTopic(topic) {
	if (typeof topic === 'string' && topic.length > 0) {
		const logical = _stripAnyTenantTopic(topic);
		if (logical === topic) _replayEligibleTopics.add(topic);
		else if (!_replayEligibleTopics.has(logical)) _replayWireTopics.add(topic);
	}
}

/**
 * @typedef {{ pattern: string, prefix: string, verify: (topic: string) => boolean }} TopicPattern
 * @typedef {{ resolve: () => TopicPattern | null, value: TopicPattern | null | undefined }} LazyPattern
 */

/**
 * Register the topic pattern of a replay stream whose topic is a factory.
 * Called from `live.stream` declaration with the factory's source as `key`, so
 * an HMR reload replaces its entry. The pattern is resolved on first use,
 * which only a platform with `platform.replay` reaches, so a factory is never
 * probed in an app without a buffer.
 *
 * @param {string} key
 * @param {() => TopicPattern | null} resolve
 */
export function _registerReplayPattern(key, resolve) {
	_replayEligiblePatterns.set(key, { resolve, value: undefined });
}

/**
 * Factory streams and channels without replay. A replay pattern does not
 * claim a topic one of them also produces under a different pattern:
 * `'room-' + id` would otherwise take `'room-' + id + '-typing'`.
 * @type {Map<string, LazyPattern>}
 */
const _otherFactoryPatterns = new Map();

/**
 * Register a factory stream or channel without replay; resolved like
 * `_registerReplayPattern`.
 * @param {string} key
 * @param {() => TopicPattern | null} resolve
 */
export function _registerFactoryOwner(key, resolve) {
	_otherFactoryPatterns.set(key, { resolve, value: undefined });
}

/** @param {LazyPattern} entry @returns {TopicPattern | null} */
function _patternOf(entry) {
	if (entry.value === undefined) {
		try { entry.value = entry.resolve(); } catch { entry.value = null; }
	}
	return /** @type {TopicPattern | null} */ (entry.value);
}

/**
 * Whether a factory without replay, of another pattern, also produces `logical`.
 * @param {string} logical
 * @param {string} replayPattern
 */
function _producedByOtherFactory(logical, replayPattern) {
	for (const entry of _otherFactoryPatterns.values()) {
		const other = _patternOf(entry);
		if (other !== null && other.pattern !== replayPattern && logical.startsWith(other.prefix) && other.verify(logical)) return true;
	}
	return false;
}

/** @internal Number of retained replay topic entries. */
export function _registeredReplayTopicCount() {
	return _replayEligibleTopics.size + _replayWireTopics.size;
}

/** @param {string} topic @param {string} logical */
function _isRegisteredReplayTopic(topic, logical) {
	return _replayEligibleTopics.has(logical) || (_replayWireTopics.size !== 0 && _replayWireTopics.has(topic));
}

/** @param {string} logical */
function _matchesReplayPattern(logical) {
	if (_replayEligiblePatterns.size === 0 || typeof logical !== 'string') return false;
	if (_declaredStreamTopic.has(logical)) return false;
	for (const entry of _replayEligiblePatterns.values()) {
		const own = _patternOf(entry);
		if (own && logical.startsWith(own.prefix) && own.verify(logical)) {
			return !_producedByOtherFactory(logical, own.pattern);
		}
	}
	return false;
}

/** @param {string} topic */
function _isImplicitReplayTopic(topic) {
	return _implicitReplayTopics.has(topic) || (topic.charCodeAt(0) === 64 && _implicitReplayTopics.has(_stripAnyTenantTopic(topic)));
}

/**
 * Replay-route a publish through `platform.replay.publish(...)` when the
 * topic is in the replay-eligible registry AND the platform exposes a
 * `replay` surface. Returns `true` when the publish was routed (caller
 * should NOT fall back to `platform.publish` -- replay.publish handles the
 * local broadcast internally) and `false` when it was not (caller should
 * call its own publish path: bare `platform.publish`, batched, or
 * coalesced).
 *
 * Skips routing when:
 * - The topic is not registered as replay-eligible.
 * - The adapter exposes no `platform.replay` (replay extension not
 *   installed). A one-time dev warn fires per topic so the misconfig is
 *   visible during development.
 * - The platform is marked `[WRAPPED_FOR_REPLAY] = true` (a user-managed
 *   proxy is already routing replay; framework defers).
 *
 * Failures inside `replay.publish` are logged in dev and otherwise
 * swallowed -- the local broadcast still happens via the extension's own
 * fallback, and we don't want a Redis hiccup to crash the publisher.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {string} [logical] - known logical name from a scoped publisher
 * @returns {boolean} true if routed through replay, false if caller should fall back
 */
export function _maybeReplayPublish(platform, topic, event, data, logical) {
	if (_replayEligibleTopics.size === 0 && _replayWireTopics.size === 0 && _replayEligiblePatterns.size === 0) return false;
	if (typeof logical !== 'string') logical = typeof topic === 'string' && topic.charCodeAt(0) === 64 ? _stripAnyTenantTopic(topic) : topic;
	const registered = _isRegisteredReplayTopic(topic, logical);
	if (!registered && _replayEligiblePatterns.size === 0) return false;
	return _publishReplayCandidate(platform, topic, event, data, logical, registered);
}

// Keep extension handling and diagnostics off the common unregistered publish path.
function _publishReplayCandidate(platform, topic, event, data, logical, registered) {
	const replay = platform && /** @type {any} */ (platform).replay;
	if (!replay || typeof replay.publish !== 'function') {
		// Without a buffer only the missing-extension warning needs an answer,
		// and a pattern match never warns: internal streams declare factory
		// topics with an implicit buffer, and a user's factory stream warns once
		// a subscribe resolves its topic. So no pattern is evaluated here.
		if (!_IS_DEV || !registered || _isImplicitReplayTopic(topic)) return false;
		const warnKey = logical;
		if (!_replayMissingWarned.has(warnKey)) {
			_replayMissingWarned.add(warnKey);
			console.warn(
				"[svelte-realtime] live.stream('" + topic + "', ..., { replay: true }) is declared but " +
				"the adapter exposes no `platform.replay` -- the bounded replay buffer is not engaged " +
				"and clients will not receive missed events on resume. Install the replay extension " +
				"(svelte-adapter-uws-extensions/redis/replay or postgres/replay) and wire it via " +
				"`platform.replay = createReplay(redisClient)` so `platform.replay` is exposed. " +
				"Warned once per topic per session."
			);
		}
		return false;
	}
	if (!registered && !_matchesReplayPattern(logical)) return false;
	if (/** @type {any} */ (platform)[WRAPPED_FOR_REPLAY]) return false;
	// The extension broadcasts through platform.publish internally, so this
	// is the only place the framework can observe the event for the dev watchdog.
	_noteTopicPublish(topic);
	try {
		const ret = replay.publish(platform, topic, event, data);
		if (ret && typeof ret.then === 'function') {
			ret.catch((err) => {
				if (_IS_DEV) {
					console.warn(
						"[svelte-realtime] replay.publish('" + topic + "') failed:",
						err
					);
				}
			});
		}
	} catch (err) {
		if (_IS_DEV) {
			console.warn(
				"[svelte-realtime] replay.publish('" + topic + "') threw synchronously:",
				err
			);
		}
		// On sync throw the local broadcast didn't happen; fall back to
		// platform.publish so subscribers still receive the event live.
		return false;
	}
	return true;
}

/**
 * Erasure must observe replay acknowledgement instead of the normal best-effort
 * publication path. Keep confirmation work off ordinary publication calls.
 * @internal
 */
export function _confirmedReplayPublish(platform, topic, event, data) {
	const replay = platform && platform.replay;
	const logical = _stripAnyTenantTopic(topic);
	if ((!_isRegisteredReplayTopic(topic, logical) && !_matchesReplayPattern(logical)) || !replay || typeof replay.publish !== 'function'
		|| platform[WRAPPED_FOR_REPLAY]) return false;
	_noteTopicPublish(topic);
	return Promise.resolve(replay.publish(platform, topic, event, data)).then(() => true);
}

/**
 * Reset replay-routing state. Tests only.
 * @internal
 */
export function _resetReplayRouting() {
	_replayEligibleTopics.clear();
	_replayWireTopics.clear();
	_replayEligiblePatterns.clear();
	_otherFactoryPatterns.clear();
	_replayMissingWarned.clear();
	_implicitReplayTopics.clear();
}
