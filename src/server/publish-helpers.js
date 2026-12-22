// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimer, clearTimer } from '../shared/runtime.js';
import { _MAX_TIMER_DELAY_MS } from '../shared/function-timeout.js';
import { LiveError } from './live-error.js';
import { _assertPublishNames, _publishRefusal, _reportDeferredPublish } from './publish-guard.js';
import { _reactiveHops, _runAtHop } from './reactive-hops.js';
import { _IS_DEV } from './env.js';
import { registry, _topicRedact, _declaredRedact, _declaredRedactPattern, _declaredStreamTopic, _silentTopicWatch, _declaredCoalesce, _declaredCoalescePattern, _topicTransform, _declaredTransform, _declaredTransformPatterns, _otherTransformOwners, _transformMatches } from './state.js';
import { _stripAnyTenantTopic, _isSharedTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { _observeSilentTopicPublish } from './dev-warnings.js';
import { createTopicReservations, topicFamily } from './topic-reservations.js';

/** Framework frames do not use an adapter worker's local sequence counter. */
export const UNSEQUENCED = Object.freeze({ seq: false });

/**
 * Mark a topic as live for the silent-topic dev watchdog. The watchdog asks
 * "does this topic receive events", not "did a user handler call
 * ctx.publish", so every framework publish path that bypasses the ctx helper
 * (an aggregate window output, a derived recompute, a stale or invalidation
 * reload, a throttle trailing edge, an out-of-band publish(), a replay-routed
 * write) reports here. One Map.size check; free while nothing is armed, and
 * the registry is only ever armed in dev.
 * @param {string} topic
 */
export function _noteTopicPublish(topic) {
	if (_silentTopicWatch.size > 0) _observeSilentTopicPublish(topic);
}

/**
 * The framework-internal publish choke point. Every bare `platform.publish`
 * outside the ctx publish helper (which observes at its own entry) routes
 * through here so the dev watchdog sees the traffic; scripts/check-publish-routing.js
 * pins that no other call site exists.
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 * @returns {any}
 */
export function _platformPublish(platform, topic, event, data, options) {
	_assertPublishNames(topic, event);
	_noteTopicPublish(topic);
	try { return platform.publish(topic, event, data, options); }
	catch (err) { throw _publishRefusal(err, topic, event, data); }
}

/**
 * Sentinel returned by `_redactOrDrop` when a topic's piiRedact redactor threw.
 * Fail-closed: the caller MUST NOT publish on this value.
 */
export const REDACT_DROP = Symbol('svti.redact.drop');

const _redactReservations = createTopicReservations();
const _REDACT_PATTERN_CACHE_LIMIT = 1000;
/** @type {Map<string, { redact: Function, onError: Function | null }>} */
const _redactPatternCache = new Map();

/**
 * Replace a declaration and discard derived matches. Active and exact
 * redactors have their own lifetime and take precedence over this cache.
 * @param {string} pattern
 * @param {{ regex: RegExp, prefix: string, redact: Function, onError: Function | null, shared?: boolean }} entry
 */
export function _declareRedactPattern(pattern, entry) {
	_declaredRedactPattern.set(pattern, entry);
	_redactPatternCache.clear();
}

/**
 * Reserve exact coverage only when the declaration-time fallback would not
 * apply the same policy after the last local subscriber leaves.
 * @param {string} topic
 * @param {Function} redact
 * @param {Function | null} onError
 * @param {import('./topic-reservations.js').TopicCaller} caller
 */
export function _reserveRedactTopic(topic, redact, onError, caller) {
	if (_declaredRedactPattern.size !== 0) {
		const isShared = _isSharedTopic(topic);
		const logical = isShared ? topic : _stripAnyTenantTopic(topic);
		const strippedValid = logical !== topic && !logical.startsWith(_SHARED_TOPIC_NS) && !logical.startsWith(_TENANT_TOPIC_NS);
		if (!_declaredRedact.has(topic) && (!strippedValid || !_declaredRedact.has(logical))) {
			const pattern = _matchRedactPattern(logical, isShared);
			if (pattern?.redact === redact && pattern.onError === onError) return null;
		}
	}
	const settle = _redactReservations.reserve(topic, caller);
	if (settle === false) return false;
	return (/** @type {boolean} */ admitted) => {
		settle(admitted);
		if (admitted) _declaredRedact.set(topic, { redact, onError });
	};
}

/** Reset admitted exact-topic reservations. Tests only. @internal */
/** @param {Map<string, import('./topic-reservations.js').TopicFamily>} families */
export function _installRedactFamilies(families) {
	for (const { prefix, piiRedact, onError } of families.values()) {
		if (piiRedact) _declareRedactPattern('\0' + prefix, {
			prefix, regex: new RegExp('^' + prefix), redact: piiRedact, onError: onError ?? null
		});
	}
	_redactReservations.promoteIdle((name, family) => {
		const old = _declaredRedact.get(name);
		return !!old && old.redact === family.piiRedact && old.onError === (family.onError ?? null) && _declaredRedact.delete(name);
	});
}

export function _resetRedactReservations() {
	_redactReservations.clear();
	_redactPatternCache.clear();
}

/** Resolve declared coalescing even when the publishing replica has no members. */
export function _resolveCoalesce(topic) {
	if (typeof topic !== 'string') return null;
	const isShared = _isSharedTopic(topic);
	const logical = !isShared && topic.charCodeAt(0) === 64 ? _stripAnyTenantTopic(topic) : topic;
	if (!isShared && (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS))) return null;
	const exact = _declaredCoalesce.get(logical);
	if (exact) return exact;
	if (_declaredCoalescePattern.size === 0 || _declaredStreamTopic.has(logical)) return null;
	for (const entry of _declaredCoalescePattern.values()) {
		if (logical.startsWith(entry.prefix) && entry.verify(logical)) return entry;
	}
	return null;
}

// A writer that already passed the RPC reload barrier can finish while the
// registry is empty. Do not let its old projected topics escape unprotected.
let heldTransforms = null;
let hasProjectionDeclarations = false;

// Recompute on declaration changes so ordinary publishing needs only the
// active map and this flag, including while a dev reload is pending.
export function _refreshProjectionCache() {
	_transformMatches.clear();
	hasProjectionDeclarations = !!(_declaredTransform.size || _declaredTransformPatterns.size || heldTransforms);
}

export function _holdTransforms(snapshot) {
	if (!snapshot || !heldTransforms) heldTransforms = snapshot;
	_refreshProjectionCache();
}

export function _hasTransforms() {
	return hasProjectionDeclarations || _topicTransform.size !== 0;
}

function _checkHeldTransform(topic, logical) {
	const snap = heldTransforms;
	if (_topicTransform.has(topic) || snap.declaredTransform.has(logical) ||
		(!snap.declaredStreamTopic.has(logical) && _matchTransform(logical, snap))) {
		throw new LiveError('UNAVAILABLE', 'Stream projection is reloading');
	}
}

/**
 * The wire name identifies an active subscription. Declarations and application
 * selectors use the logical name, which scoped callers already have.
 * @param {string} topic
 * @param {string} [logical]
 * @param {boolean} [ownedOutput]
 */
export function _resolveTransform(topic, logical, ownedOutput = false) {
	if (typeof topic !== 'string') return null;
	if (logical === undefined) logical = topic.charCodeAt(0) === 64 ? _stripAnyTenantTopic(topic) : topic;
	if (heldTransforms) _checkHeldTransform(topic, logical);
	const entry = _lookupTransform(topic, logical, ownedOutput);
	if (entry) {
		const family = topicFamily(logical);
		if (family && (!!entry.projectionReplay !== family.replay || (entry.redact ?? undefined) !== family.piiRedact ||
			(family.piiRedact && (entry.onError ?? undefined) !== family.onError))) {
			throw new LiveError('VALIDATION', 'Projection conflicts with its topicMetadata family');
		}
	}
	return entry;
}

/** @param {string} topic @param {string} logical @param {boolean} ownedOutput */
function _lookupTransform(topic, logical, ownedOutput) {
	const exact = _declaredTransform.size && _declaredTransform.get(logical);
	if (exact) return exact;
	if (_declaredTransformPatterns.size && !ownedOutput && !_declaredStreamTopic.has(logical)) {
		const cached = _transformMatches.get(logical);
		const match = cached === undefined ? _matchTransform(logical) : cached;
		if (match) return match;
	}
	const active = _topicTransform.size ? _topicTransform.get(topic) : null;
	if (!active?.route) return active;
	const registered = registry.get(active.route);
	const entry = (registered?.__lazy ? registered.__loaded : registered)?.__streamProjection;
	return entry?.transform && typeof entry.topic === 'function' && !entry.explicit ? entry : null;
}

/** @param {string} logical @param {any} [snapshot] */
function _matchTransform(logical, snapshot) {
	let match = null;
	let checked = false;
	for (const entry of snapshot?.declaredTransformPatterns ?? _declaredTransformPatterns) {
		if (!logical.startsWith(entry.prefix)) continue;
		checked = true;
		const accepted = entry.verify(logical);
		if (typeof accepted !== 'boolean') {
			if (accepted?.then) Promise.resolve(accepted).catch(() => {});
			throw new TypeError('[svelte-realtime] transformTopic must return a boolean synchronously');
		}
		if (!accepted) continue;
		if (match && match !== entry) throw new Error('[svelte-realtime] Ambiguous stream transform topic. Give each stream a distinct transformTopic.');
		match = entry;
	}
	if (!match) return checked && !snapshot ? _cacheTransform(logical, null) : null;
	// A broad pattern such as room-{id} must not project a neighbouring
	// room-{id}-typing channel. Only probe other owners for a positive match.
	for (const owner of snapshot?.otherTransformOwners ?? _otherTransformOwners) {
		const other = owner.pattern === undefined ? (owner.pattern = owner.resolve()) : owner.pattern;
		if (other && logical.startsWith(other.prefix) && other.verify(logical)) {
			if (match.explicit || match.pattern === other.pattern) throw new Error('[svelte-realtime] transformTopic overlaps another stream or channel');
			return null;
		}
	}
	return snapshot ? match : _cacheTransform(logical, match);
}

// Cache pure selector misses too. Replay can ask about the same logical
// name immediately after a projection decision.
function _cacheTransform(logical, match) {
	if (_transformMatches.size === 1000) _transformMatches.delete(_transformMatches.keys().next().value);
	_transformMatches.set(logical, match);
	return match;
}

/**
 * A selector that misses a real subscription would let a remote publisher
 * send raw data. Check it before joining the underlying transport.
 * @param {any} entry
 * @param {string} logical
 */
export function _checkProjectionOwner(entry, logical) {
	if (!entry?.transform || typeof entry.topic !== 'function') return;
	const match = _resolveTransform(logical, logical);
	if (match === entry) return;
	if (entry.explicit || (match && match.transform !== entry.transform) || _declaredStreamTopic.has(logical) || (entry.verify && entry.verify(logical))) {
		throw new Error('[svelte-realtime] transformTopic does not own the resolved stream topic');
	}
	if (entry.verify && !entry.warned) {
		entry.warned = true;
		console.warn('[svelte-realtime] A resolved stream topic falls outside its inferred transform family. Supply transformTopic for publishers without a local subscription, including other workers.');
	}
}

/** @type {((topic: string, logical?: string) => ({ redact: Function, onError: Function | null } | undefined)) | null} */
let _replayRedactorLookup = null;
/** @type {() => boolean} */
let _hasReplayRedactorsFn = () => false;

/**
 * Connect replay-pattern redactor lookup without creating a circular module
 * import between publish-helpers and replay-routing.
 * @param {(topic: string, logical?: string) => ({ redact: Function, onError: Function | null } | undefined)} lookup
 * @param {() => boolean} hasAny
 */
export function _setReplayRedactorLookup(lookup, hasAny) {
	_replayRedactorLookup = lookup;
	_hasReplayRedactorsFn = hasAny;
}

const _isArray = Array.isArray;

/**
 * Apply a stream's transform function consistently across initial loads,
 * automatic reloads, and live publications: `null` and `undefined` pass
 * through untouched, arrays are projected item by item, and non-array values
 * are projected as a whole.
 * @param {Function} transform
 * @param {any} data
 * @returns {any}
 */
export function _applyTransform(transform, data) {
	if (data == null) return data;
	if (_isArray(data)) {
		const out = new Array(data.length);
		for (let i = 0; i < data.length; i++) out[i] = transform(data[i]);
		return out;
	}
	return transform(data);
}

/** A field redactor would turn a Promise into an empty row. */
function _isAsyncRow(/** @type {any} */ row) {
	if (typeof row?.then !== 'function') return false;
	Promise.resolve(row).catch(() => {});
	return true;
}

/**
 * Project once at the producer, before redaction, replay and relay. Deferred
 * publications have no application caller to catch errors, so drop on error.
 * A dynamic derived output owns its name for this publish. Skip neighbouring
 * factory patterns without permanently registering each user's output topic.
 */
export function _projectAndRedactOrDrop(topic, data, deferred = true, ownedOutput = false) {
	let entry;
	if (_hasTransforms()) {
		try {
			entry = _resolveTransform(topic, undefined, ownedOutput);
			if (entry && data != null) {
				const list = _isArray(data);
				data = list ? _applyTransform(entry.transform, data) : entry.transform(data);
				let late = !list && _isAsyncRow(data);
				if (list) for (let i = 0; i < data.length; i++) if (_isAsyncRow(data[i])) late = true;
				if (late) throw new LiveError('VALIDATION', 'Stream transforms must be synchronous');
			}
		} catch (error) {
			if (entry?.onError) { try { Promise.resolve(entry.onError(error, null, topic)).catch(() => {}); } catch {} }
			else if (!deferred) throw error;
			return REDACT_DROP;
		}
	}
	return entry?.redact || _topicRedact.size || _declaredRedact.size || _declaredRedactPattern.size || _hasReplayRedactorsFn() ? _redactOrDrop(topic, data, entry, ownedOutput) : data;
}

const _conflictingRedactor = {
	conflict: true,
	redact() { throw new LiveError('VALIDATION', 'Redactor conflicts with its topicMetadata family'); },
	onError: null
};

/**
 * Resolve a topic's piiRedact redactor entry (or null) for a WIRE topic at a
 * publish chokepoint. Checks the subscribe-time `_topicRedact` then the
 * permanent `_declaredRedact`; on a miss, strips the tenant prefix and retries,
 * so a tenant-scoped publish to a static piiRedact topic resolves the logical
 * redactor even with no current subscriber (the subscribe-time entry is
 * refcount-evicted; the declaration-time entry is keyed by the logical topic).
 *
 * Last, on a miss against both exact maps, scans the declaration-time DYNAMIC
 * pattern registry so a publish to a resolved factory topic this instance never
 * subscribed to still redacts (the cluster-transient case). The exact maps win
 * so a subscribed or static topic never pays the scan; the scan itself is over
 * the number of declared piiRedact factory streams (a handful), each gated by a
 * literal-prefix `startsWith` before the regex. Pattern matches enforce the
 * same fail-closed policy as exact topic matches.
 *
 * @param {string} topic
 * @returns {{ redact: Function, onError: Function | null } | null}
 */
export function _resolveRedactor(topic, ownedOutput = false) {
	if (typeof topic !== 'string') return null;
	let e = _topicRedact.get(topic) || _declaredRedact.get(topic);
	if (e) return e;
	const isShared = _isSharedTopic(topic);
	const logical = isShared ? topic : _stripAnyTenantTopic(topic);
	if (logical !== topic) {
		if (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS)) return null;
		e = _topicRedact.get(logical) || _declaredRedact.get(logical);
		if (e) return e;
	}
	if (_declaredRedactPattern.size > 0) {
		const family = topicFamily(logical);
		if (family?.piiRedact) return _declaredRedactPattern.get('\0' + family.prefix);
		if (ownedOutput) return null;
		const match = _matchRedactPattern(logical, isShared);
		if (family && match) return _conflictingRedactor;
		if (match) return match;
	}
	if (!ownedOutput && _replayRedactorLookup && _hasReplayRedactorsFn()) {
		const match = _replayRedactorLookup(topic, logical);
		if (match) {
			const family = topicFamily(logical);
			if (family && !family.piiRedact) return _conflictingRedactor;
			return match;
		}
	}
	return null;
}

/**
 * Scan the dynamic-topic redactor patterns for the first whose compiled matcher
 * accepts `logical`. Each entry is scoped by `shared` and short-circuited by
 * its literal prefix before the regex runs. Returns the matching entry or null.
 *
 * OWNERSHIP guard: a topic another stream/channel declared explicitly (present
 * in `_declaredStreamTopic`) is never pattern-matched. A factory pattern
 * (`chat/{arg0}` -> `^chat/[^/:]+$`) would otherwise claim a co-located static
 * `chat/typing` and apply the wrong stream's redactor to it - stripping its
 * fields or, with a throwing redactor, dropping its publishes. The explicit
 * declaration wins: that topic keeps its own redaction contract (or none).
 *
 * @param {string} logical
 * @param {boolean} isShared
 * @returns {{ redact: Function, onError: Function | null } | null}
 */
function _matchRedactPattern(logical, isShared) {
	if (!isShared && (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS))) return null;
	if (_declaredStreamTopic.has(logical)) return null;
	const cached = _redactPatternCache.get(logical);
	if (cached) return cached;
	for (const entry of _declaredRedactPattern.values()) {
		if (Boolean(entry.shared) !== isShared) continue;
		if (entry.prefix && !logical.startsWith(entry.prefix)) continue;
		if (entry.regex.test(logical)) {
			if (_redactPatternCache.size === _REDACT_PATTERN_CACHE_LIMIT) {
				const oldest = _redactPatternCache.keys().next().value;
				if (oldest !== undefined) _redactPatternCache.delete(oldest);
			}
			_redactPatternCache.set(logical, entry);
			return entry;
		}
	}
	return null;
}

/**
 * Apply a topic's piiRedact redactor for a fire-and-forget egress path
 * (publishThrottled / publishDebounced / batch). Unlike the main `ctx.publish`
 * closure - which throws if a throwing redactor has no `onError` observer -
 * these deferred / trailing-edge paths cannot surface a throw to a caller, so a
 * redactor throw fail-closes by DROPPING the publish (routed to `onError` if
 * set). Returns the redacted data, the original data (no redactor registered),
 * or `REDACT_DROP`.
 *
 * @param {string} topic
 * @param {any} data
 * @param {any} [projection]
 * @param {boolean} [ownedOutput]
 * @returns {any}
 */
export function _redactOrDrop(topic, data, projection, ownedOutput = false) {
	const e = projection?.redact ? projection : _resolveRedactor(topic, ownedOutput);
	if (!e) return data;
	if (data == null && !e.conflict) return data;
	try {
		return e.redact(data);
	} catch (err) {
		if (e.onError) { try { Promise.resolve(e.onError(err, null, topic)).catch(() => {}); } catch {} }
		return REDACT_DROP;
	}
}

// Dev-warn dedup flags for the publish helpers below (one-shot per category).
/** Dev-warn dedup: per-helper bad-args warning. Keys: 'publishThrottled', 'publishDebounced', 'throttle', 'debounce'. */
/** @type {Record<string, boolean>} */
const _publishHelperBadArgsWarned = Object.create(null);
/** Dev-warn dedup: one-time "ctx.skip gate map at capacity" warning. */
let _skipGateCapWarned = false;

// - Throttle / Debounce infrastructure ----------------------------------------

/** Hard cap on throttle/debounce entries to prevent memory exhaustion */
const _THROTTLE_DEBOUNCE_MAX = 5000;

/**
 * A value that waits for its timer. A throttle entry also stays, with nothing
 * held, for the interval after each send. `runInCaller` runs a function in the
 * async context of the first call of the interval, for a trace that is active there.
 * @typedef {{ key: string, timer: any, ms: number, held: boolean, runInCaller?: any, platform: any, topic: string, event: string, data: any }} Deferred
 */
/** @type {Map<string, Deferred>} */
export const _throttles = new Map();

/** @type {Map<string, Deferred>} */
export const _debounces = new Map();

/** @param {string} topic @param {string} event @param {any} data */
function _deferredKey(topic, event, data) {
	return topic + '\0' + event + (data && typeof data === 'object' && data.key !== undefined ? '\0' + data.key : '');
}

/**
 * A longer delay overflows the timer, which then fires after 1 ms.
 * @param {string} helper @param {unknown} ms
 */
function _assertDelay(helper, ms) {
	if (typeof ms !== 'number' || !(ms >= 0 && ms <= _MAX_TIMER_DELAY_MS)) {
		throw new LiveError('INVALID_ARG', 'ctx.' + helper + ': ms must be a number from 0 to ' + _MAX_TIMER_DELAY_MS + ' (got ' + (typeof ms === 'number' ? ms : typeof ms) + ')');
	}
}

/**
 * Send a held value outside the call that published it. It starts a reactive
 * chain of its own, whoever set the timer.
 * @param {'throttle' | 'debounce'} lane @param {Deferred} entry
 */
function _sendDeferred(lane, entry) {
	const { platform, topic, event, data } = entry;
	entry.held = false;
	entry.data = undefined;
	const send = () => {
		try { _platformPublish(platform, topic, event, data, UNSEQUENCED); }
		catch (err) { _reportDeferredPublish(lane, topic, err); }
	};
	if (_reactiveHops() === 0) send();
	else _runAtHop(0, send, undefined);
}

/**
 * Throttle a publish to a topic. Sends at most once per `ms` milliseconds.
 * The first value goes out at once and the last value always arrives: a value
 * from inside the interval waits for its end, and the send at that end opens
 * the next interval.
 *
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {number} ms - Throttle interval in milliseconds
 */
export function _throttlePublish(platform, topic, event, data, ms) {
	_assertPublishNames(topic, event);
	_assertDelay('publishThrottled', ms);
	const key = _deferredKey(topic, event, data);
	// Uniform PII redaction: redact ONCE here (after the dedup key is taken from
	// the original data) so every egress below - immediate, trailing-edge, and
	// the at-capacity path - and the held value all carry redacted data.
	// Fail-closed: a throwing redactor drops this publish entirely.
	{
		const d = _projectAndRedactOrDrop(topic, data);
		if (d === REDACT_DROP) return;
		data = d;
	}
	const existing = _throttles.get(key);

	if (!existing) {
		if (_throttles.size >= _THROTTLE_DEBOUNCE_MAX) {
			// At capacity - publish immediately without a trailing-edge timer
			// so data is never silently dropped
			_platformPublish(platform, topic, event, data, UNSEQUENCED);
			return;
		}
		_platformPublish(platform, topic, event, data, UNSEQUENCED);
		/** @type {Deferred} */
		const entry = { key, timer: null, ms, held: false, platform, topic, event, data: undefined };
		entry.timer = setTimer(_endThrottleInterval, ms, entry);
		_throttles.set(key, entry);
		return;
	}

	// Subsequent calls within the interval - hold for its end
	if (!existing.held) existing.runInCaller = AsyncLocalStorage.snapshot();
	existing.held = true;
	existing.data = data;
	existing.platform = platform;
	existing.ms = ms;
}

/** @param {Deferred} entry */
function _endThrottleInterval(entry) {
	if (_throttles.get(entry.key) !== entry) return;
	if (!entry.held) {
		_throttles.delete(entry.key);
		return;
	}
	const runInCaller = entry.runInCaller;
	entry.runInCaller = undefined;
	runInCaller(_sendAndWait, entry);
}

/** @param {Deferred} entry */
function _sendAndWait(entry) {
	_sendDeferred('throttle', entry);
	if (_throttles.get(entry.key) === entry) entry.timer = setTimer(_endThrottleInterval, entry.ms, entry);
}

/**
 * Debounce a publish to a topic. Only sends after `ms` milliseconds of silence.
 *
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {number} ms - Debounce interval in milliseconds
 */
export function _debouncePublish(platform, topic, event, data, ms) {
	_assertPublishNames(topic, event);
	_assertDelay('publishDebounced', ms);
	const key = _deferredKey(topic, event, data);
	// Uniform PII redaction (see _throttlePublish): redact once, fail-closed.
	{
		const d = _projectAndRedactOrDrop(topic, data);
		if (d === REDACT_DROP) return;
		data = d;
	}
	const existing = _debounces.get(key);
	if (existing) {
		clearTimer(existing.timer);
		existing.platform = platform;
		existing.data = data;
		existing.timer = setTimer(_endDebounce, ms, existing);
		return;
	}

	if (_debounces.size >= _THROTTLE_DEBOUNCE_MAX) {
		// At capacity - publish immediately instead of evicting an active timer
		_platformPublish(platform, topic, event, data, UNSEQUENCED);
		return;
	}

	/** @type {Deferred} */
	const entry = { key, timer: null, ms, held: true, platform, topic, event, data };
	entry.timer = setTimer(_endDebounce, ms, entry);
	_debounces.set(key, entry);
}

/** @param {Deferred} entry */
function _endDebounce(entry) {
	if (_debounces.get(entry.key) !== entry) return;
	_debounces.delete(entry.key);
	_sendDeferred('debounce', entry);
}

/**
 * Per-key gate state. Each entry is a setTimeout handle that self-deletes
 * the key when its cooldown window elapses. It shares the cap of `_throttles`
 * and `_debounces`.
 *
 * @type {Map<string, ReturnType<typeof setTimeout>>}
 */
const _skipGates = new Map();

/**
 * Per-key rate gate. Returns `true` to skip the call (key is within its
 * cooldown window), `false` to run it (no entry, or window elapsed). The
 * caller pairs this with an early `return` inside an RPC handler:
 *
 *     export const nudge = live(async (ctx, targetUserId) => {
 *       if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Sign in first');
 *       // A second click within a second sends nothing new.
 *       if (ctx.skip(`nudge:${ctx.user.id}:${targetUserId}`, 1000)) return;
 *       ctx.signal(targetUserId, 'nudge', { from: ctx.user.name });
 *     });
 *
 * A skipped call is dropped and never runs later. A last value (the end of a
 * drag) has to come in a call without the gate; `ctx.publishThrottled` delivers
 * the latest pending value of a series.
 *
 * Pairs with `ctx.shed` semantically (both return `true` to early-return),
 * so call sites read uniformly. Different from `ctx.publishThrottled` /
 * `ctx.publishDebounced` which schedule outbound publishes - `ctx.skip`
 * gates the inbound handler body.
 *
 * **Memory:** capped at `_THROTTLE_DEBOUNCE_MAX` (5000) entries. When the
 * cap is hit, the gate fails open (returns `false`, does NOT stamp a new
 * entry) so a runaway dynamic-key generator (e.g. spraying unique keys to
 * exhaust the map) cannot silently start blocking legitimate calls. The
 * first cap-hit fires a one-shot dev warning so operators see the issue.
 *
 * **Cluster:** state is per-replica. Each replica that received an RPC
 * call evaluates `ctx.skip` against its local map; the gate is a CPU/DB
 * shed, not a cluster-wide ratelimit. For cross-replica gating use
 * `svelte-adapter-uws-extensions/redis/ratelimit`.
 *
 * @param {string} key
 * @param {number} ms
 * @returns {boolean} `true` to skip the call; `false` to run it
 */
export function _skipGate(key, ms) {
	if (typeof key !== 'string') {
		throw new LiveError('INVALID_ARG', 'ctx.skip: key must be a string (got ' + (typeof key) + ')');
	}
	if (typeof ms !== 'number' || !(ms > 0 && ms <= _MAX_TIMER_DELAY_MS)) {
		throw new LiveError('INVALID_ARG', 'ctx.skip: ms must be a positive number up to ' + _MAX_TIMER_DELAY_MS + ' (got ' + String(ms) + ')');
	}
	if (_skipGates.has(key)) return true;
	if (_skipGates.size >= _THROTTLE_DEBOUNCE_MAX) {
		if (_IS_DEV && !_skipGateCapWarned) {
			_skipGateCapWarned = true;
			console.warn(
				'[svelte-realtime] ctx.skip: gate map at capacity (' + _THROTTLE_DEBOUNCE_MAX + ' entries). ' +
				'Falling open - calls are no longer being gated. Check for runaway dynamic-key generation ' +
				'(e.g. unique-per-request keys).\n' +
				'  See: https://svti.me/skip-gate'
			);
		}
		return false;
	}
	_skipGates.set(key, setTimer(() => { _skipGates.delete(key); }, ms));
	return false;
}

/**
 * Dev-only sanity check for `ctx.publishThrottled` / `ctx.publishDebounced`
 * (and the deprecated `ctx.throttle` / `ctx.debounce` aliases). Logs a
 * one-time warning per helper name when args don't match the publish-
 * helper shape `(topic: string, event: string, data: any, ms: number >= 0)`.
 *
 * The misuse pattern is calling `ctx.throttle('move:id', 50)` thinking it
 * gates a handler - it doesn't, it's a 4-arg publish helper. The warning
 * points at `ctx.skip(key, ms)` as the actual gate primitive.
 *
 * Non-string topic or event names are also refused by `_assertPublishNames`
 * with `INVALID_TOPIC` or `INVALID_EVENT`; the dev warning surfaces bad
 * argument shapes (such as a missing interval) at code-change time.
 *
 * @param {string} name - bare helper name (e.g. `'publishThrottled'`)
 * @param {ReadonlyArray<unknown>} args - the call's argument list
 */
export function _checkPublishHelperArgs(name, args) {
	if (!_IS_DEV) return;
	if (_publishHelperBadArgsWarned[name]) return;
	const ok = args.length >= 4
		&& typeof args[0] === 'string'
		&& typeof args[1] === 'string'
		&& typeof args[3] === 'number'
		&& /** @type {number} */ (args[3]) >= 0
		&& Number.isFinite(/** @type {number} */ (args[3]));
	if (ok) return;
	_publishHelperBadArgsWarned[name] = true;
	console.warn(
		'[svelte-realtime] ctx.' + name + ' called with bad args -- expected ' +
		'(topic: string, event: string, data: any, ms: number >= 0). Got ' +
		'argc=' + args.length + ', topic=' + (typeof args[0]) +
		', event=' + (typeof args[1]) +
		', ms=' + (typeof args[3] === 'number' ? String(args[3]) : typeof args[3]) + '. ' +
		'ctx.' + name + ' is a publish helper, not a handler gate. ' +
		'For per-key handler gating use ctx.skip(key, ms); for handler-wide rate ' +
		'limiting use live.rateLimit().\n' +
		'  See: https://svti.me/publish-helper-args'
	);
}
