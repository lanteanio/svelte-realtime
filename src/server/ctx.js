// @ts-check
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { isProxy } from 'node:util/types';
import { now as runtimeNow, microtask, setImmediateTimer } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { LiveError } from './live-error.js';
import { CALL_BORN, _wrapperCount, CALL_HANDLER, CALL_ONE_WAY, CALL_PATH } from './registration.js';
import { _canRelayCoalesced, _getBus } from './bus.js';
import { _IS_DEV } from './env.js';
import { _ctxHelpersCache, _topicVolatile, _topicInvalidationWatch, _watchedTopics, _lazyWatchers, _topicCoalesce, _declaredCoalesce, _declaredCoalescePattern } from './state.js';
import { _maybeReplayPublish, _maybeReplayPublishPlain, _maybeReplayPublishScoped, _hasReplayRouting, _wouldReplayPublish, _warnUnstored } from './replay-routing.js';
import { _checkPublishHelperArgs, _throttlePublish, _debouncePublish, _skipGate, _platformPublish, _applyTransform, _transformRow, _redactOrDrop, REDACT_DROP, _hasTransforms, _resolveTransform, _resolveRedactor, _resolveCoalesce, UNSEQUENCED, _hasRedactors, _sendProjected, _sendProjectedBatch, _sendProjectedBatched, _projectEvent, _isPageEvent, _pageOf, _noteTopicPublish, _watchesSilence, _wait } from './publish-helpers.js';
import { heldPublishes } from './held-publishes.js';
import { _notifyLeft } from './reload-notices.js';
import { WRAPPED_FOR_REPLAY, _observeWrapperPublish } from './replay-outcome.js';
import { _assertPublishNames, _canDeferOptions, _publishRefusal, _reportDeferredPublish, _sendQueued, _sendRemaining } from './publish-guard.js';
import { _reactiveHops, _runAtHop, _wireCopy, mayBeWatched } from './reactive-hops.js';
import { _validUserIdReason } from './validate.js';
import { _shouldShed } from './admission.js';
import { NEVER_ABORTED, _RPC_DISCONNECTED, _RPC_DEADLINE, _openCallSignal } from './rpc-admission.js';
import { _lockSignalAccessor } from './lock-signal.js';
import { _REG_PRECHARGED } from './rate-limit.js';
import { _runtimeRandom, _localHlc } from './runtime-fallbacks.js';
import { _compensateUnavailable } from './history-compensation.js';
import { _activatePublishRateWarning } from './dev-warnings.js';
import { hasPlatformCapability, _notifyCoalesced } from './platform-contract.js';
import { _plainValue } from './plain-value.js';
import { _resolveTenant, _tenantTopic, _makeTenantScope, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _isTenancyEnabled, _validTenantId, _sharedTopic, _assertPublishSharedTopic, _assertNotSharedPrefix, _publishShared } from './tenant.js';
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { _report } from './reporter.js';

// No application value from a failed context is safe to put on the wire or
// in a diagnostic: tenant validation errors can contain the rejected id.
export function _contextFailure(path, requestId, err, options) {
	_report(options, 'onError', path, err, null);
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.rpc',
			event: 'rpc.context.failed', severity: 'error',
			message: 'An RPC context could not be created; the call received an internal error.',
			attributes: { path, requestId, help: 'https://svti.me/tenant' }
		});
	} catch {}
	return { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' };
}

/**
 * Reject a publish to a `__`-prefixed (framework-internal) topic. Shared by the
 * raw publish helper and the tenant-scoped wrapper so the reserved-channel guard
 * holds on the LOGICAL topic on both paths (the wrapper checks before prefixing,
 * so a tenant cannot reach a `__signal:*` / `__replay:*` channel either).
 * @param {any} topic
 */
function _assertNotReservedTopic(topic, surface = 'ctx.publish') {
	if (typeof topic === 'string' && topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) {
		throw new LiveError(
			'INVALID_TOPIC',
			surface + "() refuses '__'-prefixed topics; those are reserved for " +
			'framework-internal channels. Use platform.publish(...) directly if ' +
			'you genuinely need to broadcast on a system channel.'
		);
	}
}

/**
 * Tenant-scoped publish wrappers, memoized per (raw-publish, tenantId) so a
 * multi-tenant deploy allocates one wrapper per tenant, not one per RPC. The
 * wrapper guards the LOGICAL topic then prefixes once to the tenant's wire
 * namespace. The helper uses that logical name for replay eligibility and the
 * wire name for delivery and subscriber registries. Single-tenant ctx never touches this (ctx.publish stays the raw helper).
 * @type {WeakMap<Function, Map<string, Function>>}
 */
const _scopedPublishCache = new WeakMap();
/**
 * Tenants whose wrappers one helper bag keeps. The bag lives as long as the
 * worker and tenants come and go, so a full cache starts over. One tenant takes
 * about 1.2 KB. A cap below the tenants in use would rebuild them on every call.
 */
const _MAX_CACHED_TENANTS = 10_000;
function _getScopedPublish(rawPublish, tenantId) {
	let byTenant = _scopedPublishCache.get(rawPublish);
	if (!byTenant) { byTenant = new Map(); _scopedPublishCache.set(rawPublish, byTenant); }
	let scoped = byTenant.get(tenantId);
	if (!scoped) {
		scoped = function publish(topic, event, data, options, sender) {
			_assertNotReservedTopic(topic);
			if (typeof topic === 'string' && topic.charCodeAt(0) === 64 && topic.startsWith(_SHARED_TOPIC_NS)) {
				_assertNotSharedPrefix(topic, 'ctx.publish');
			}
			return rawPublish(typeof topic === 'string' ? _tenantTopic(tenantId, topic) : topic, event, data, options, topic, sender);
		};
		if (byTenant.size >= _MAX_CACHED_TENANTS) byTenant.clear();
		byTenant.set(tenantId, scoped);
	}
	return scoped;
}

/**
 * Unscoped (null-tenant) publish wrapper, memoized per raw-publish. The null
 * tenant's namespace is "every topic NOT starting with @t/" (_topicInTenant):
 * its ctx.publish receives no prefix, so without this guard a handler that
 * publishes to a client-influenced topic writes straight into another
 * tenant's wire channel. Framework code that already holds a wire topic uses
 * `ctx._publishWire` (the raw helper) and is unaffected. Memoized so the
 * single-tenant path allocates one wrapper per platform, not one per RPC.
 * @type {WeakMap<Function, Function>}
 */
const _unscopedPublishCache = new WeakMap();
function _getUnscopedPublish(rawPublish) {
	let scoped = _unscopedPublishCache.get(rawPublish);
	if (!scoped) {
		scoped = function publish(topic, event, data, options, sender) {
			return rawPublish(_ctxTopic(null, topic, 'ctx.publish'), event, data, options, sender);
		};
		_unscopedPublishCache.set(rawPublish, scoped);
	}
	return scoped;
}

/**
 * Map a handler-supplied LOGICAL topic into the connection's tenant namespace.
 * One rule for every publish surface: a scoped connection is prefixed into its
 * own namespace, an unscoped (null-tenant) one is refused the `@t/` prefix
 * entirely. Without this, a handler that reaches a deferred or batched publish
 * with a client-influenced topic escapes the isolation `ctx.publish` enforces.
 * @param {string | null} tenantId
 * @param {any} topic
 * @param {string} surface - helper name, for the error message
 */
function _ctxTopic(tenantId, topic, surface) {
	// A non-string passes through UNTOUCHED so the helper's own argument
	// validation still sees the caller's real value. Mapping it first would
	// launder `null` into the string '@t/<id>/null' on a tenant connection, so
	// the bad-args dev warning would never fire and garbage would be published.
	if (typeof topic !== 'string') return topic;
	// Reserved-prefix guard on BOTH branches. The scoped branch always had it;
	// leaving it off the unscoped one would make these surfaces the way to
	// forge a framework-internal channel (e.g. '__signal:<victim>') that
	// `ctx.publish` refuses. `@s/` is refused unconditionally on all logical
	// surfaces so app code cannot bypass `ctx.shared` or smuggle `@s/` inside
	// `@t/<id>/`.
	_assertNotReservedTopic(topic, surface);
	if (topic.charCodeAt(0) === 64 && topic.startsWith(_SHARED_TOPIC_NS)) {
		_assertNotSharedPrefix(topic, surface);
	}
	if (tenantId !== null) return _tenantTopic(tenantId, topic);
	// Unconditional, NOT gated on a resolver being configured, so it matches the
	// subscribe boundary (`_executeStreamRpc` refuses a resolved `@t/` topic
	// whenever `ctx.tenantId` is null, tenancy configured or not). Keeping the two
	// aligned is what makes turning tenancy ON later a non-breaking change: an app
	// can never accumulate `@t/`-named topics while single-tenant and then have
	// them re-interpreted as tenant channels. Not a blanket reservation, though:
	// `ctx.publish` on the no-tenancy fast path (see `_buildCtx`, where it stays
	// the bare helper and so never reaches here) and the top-level `publish()`
	// export both still accept such a topic.
	if (topic.startsWith(_TENANT_TOPIC_NS)) {
		throw new LiveError(
			'INVALID_TOPIC',
			surface + "() refuses '" + _TENANT_TOPIC_NS + "'-prefixed topics on an unscoped (null-tenant) " +
			'connection; those are reserved for tenant-scoped wire channels. Use ctx.tenant(id).publish(...) ' +
			'for an explicit cross-tenant publish.'
		);
	}
	return topic;
}

/**
 * Validate and materialize a batch message list. Refuses non-iterable values
 * (including array-like objects `{ length, 0 }`, strings, null, undefined)
 * BEFORE anything is published so an array-like cannot bypass tenant topic
 * mapping and reach a native adapter loop untouched. Arrays are returned
 * directly for single-pass snapshotting; other iterables materialize once.
 * @param {any} messages
 * @param {string} surface
 * @returns {any[]}
 */
function _requireBatchArray(messages, surface) {
	if (Array.isArray(messages)) return messages;
	if (messages !== null && messages !== undefined && typeof messages !== 'string' && typeof messages[Symbol.iterator] === 'function') {
		return Array.from(messages);
	}
	throw new LiveError('VALIDATION', surface + '() expects an array or iterable of message objects');
}

/**
 * Snapshot a batch's entries into plain objects for deferred collection inside
 * `ctx.batch(fn)`, reading every array slot and entry property once so caller
 * mutations or stateful getters cannot alter entries across awaits.
 * @param {any} messages
 * @param {string} surface
 * @returns {any[]}
 */
export function _snapshotCollectorEntries(messages, surface) {
	const raw = _requireBatchArray(messages, surface);
	const len = raw.length;
	const snap = [];
	for (let i = 0; i < len; i++) {
		const m = raw[i];
		if (m === null || typeof m !== 'object') {
			throw new LiveError('VALIDATION', surface + '() expects every batch entry to be an object');
		}
		const topic = m.topic;
		if (typeof topic !== 'string') {
			throw new LiveError('VALIDATION', surface + '() expects every batch entry to have a string topic');
		}
		const event = m.event;
		const data = m.data;
		const rawOpts = m.options;
		const opts = rawOpts !== null && typeof rawOpts === 'object' ? { ...rawOpts } : rawOpts;
		const coalesceKey = m.coalesceKey;
		snap.push(coalesceKey !== undefined
			? (opts !== undefined ? { topic, event, data, coalesceKey, options: opts } : { topic, event, data, coalesceKey })
			: (opts !== undefined ? { topic, event, data, options: opts } : { topic, event, data }));
	}
	return snap;
}

/**
 * Unwrap a pure per-connection platform clone (carrying only connection-scoped
 * identity/trace metadata) to its shared base platform so helper bags and
 * operation-platform hidden classes are shared across all connections on one
 * worker. Proxies, transformed platforms, and user-mutated clones stay intact.
 * @param {any} platform
 * @returns {any}
 */
function _resolveBasePlatform(platform) {
	if (!platform || typeof platform !== 'object' || isProxy(platform)) return platform;
	let proto;
	try { proto = Object.getPrototypeOf(platform); } catch { return platform; }
	if (!proto || proto === Object.prototype || typeof proto.publish !== 'function') return platform;
	if (proto.constructor && proto.constructor.prototype === proto) return platform;
	// The dearest step of a call, and a connection's platform can change between
	// two calls. So it runs once for each call, and its answer is not kept.
	const keys = Reflect.ownKeys(platform);
	if (keys.length > 3) return platform;
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		if (k === 'connectionTraceContext') {
			const desc = Object.getOwnPropertyDescriptor(platform, k);
			if (desc && (desc.get || desc.set)) return platform;
		} else if (k !== 'requestId' && k !== 'connectionId') return platform;
	}
	return proto;
}

/** @type {WeakMap<object, new (requestId: any, connectionId: any) => any>} */
const _opPlatformCtors = new WeakMap();

/**
 * Return a cached per-base-platform constructor for operation-scoped platform
 * views so all RPC contexts across connections share one V8 hidden class.
 * @param {object} base
 */
function _getOperationPlatformCtor(base) {
	let Ctor = _opPlatformCtors.get(base);
	if (Ctor === undefined) {
		// Class fields define own properties even if the platform gains a setter
		// or is frozen between calls. Keep the platform as the direct prototype.
		class PlatformView {
			constructor() { return Object.create(base); }
		}
		Ctor = class OperationPlatform extends PlatformView {
			requestId;
			connectionId;

			/** @param {any} requestId @param {any} connectionId */
			constructor(requestId, connectionId) {
				super();
				this.requestId = requestId;
				this.connectionId = connectionId;
			}
		};
		_opPlatformCtors.set(base, Ctor);
	}
	return Ctor;
}

const _scopedHelperCache = new WeakMap();
const _sharedHelperCache = new WeakMap();
const _sharedHelpers = new WeakSet();
/** Sentinel passed to `_dispatchBatch` for `ctx.shared.batch` / `ctx.shared.publishBatched`. */
const _SHARED_BATCH = Symbol('shared-batch');

/**
 * Cached explicit shared-surface publisher (`ctx.shared`), one frozen object
 * per platform helper bag. Every method validates a logical topic (refusing
 * `__`, `@t/`, and `@s/`) and routes into the `@s/` wire namespace while
 * keeping replay, redaction, transform, coalescing, stale-watch, and
 * invalidation keyed on `@s/<logical>`.
 * @param {any} helpers
 */
function _getSharedHelpers(helpers) {
	let shared = _sharedHelperCache.get(helpers);
	if (!shared) {
		const publishWire = helpers.publishScoped || helpers.publish;
		const wrapSharedTopic = (fn, surface) => (...args) => {
			_assertPublishSharedTopic(args[0], surface);
			args[0] = _sharedTopic(args[0]);
			return fn(...args);
		};
		shared = Object.freeze({
			publish: (topic, event, data, options) => _publishShared(publishWire, topic, event, data, options, 'ctx.shared.publish'),
			batch: (messages) => helpers._batchShared(messages, 'ctx.shared.batch'),
			publishBatched: (messages, options) => helpers._publishBatchedShared(messages, options, 'ctx.shared.publishBatched'),
			publishThrottled: wrapSharedTopic(helpers.publishThrottled, 'ctx.shared.publishThrottled'),
			publishDebounced: wrapSharedTopic(helpers.publishDebounced, 'ctx.shared.publishDebounced')
		});
		_sharedHelperCache.set(helpers, shared);
		_sharedHelpers.add(shared);
	}
	return shared;
}

function _getScopedHelpers(helpers, tenantId) {
	if (tenantId === null && helpers.unscoped) return helpers.unscoped;
	let byTenant = _scopedHelperCache.get(helpers);
	if (!byTenant) { byTenant = new Map(); _scopedHelperCache.set(helpers, byTenant); }
	const key = tenantId === null ? '\0none' : tenantId;
	let wrapped = byTenant.get(key);
	if (!wrapped) {
		const skipPrefix = tenantId === null ? '\0\0' : '\0' + tenantId + '\0';
		const wrapTopic = (fn, surface) => (...args) => {
			args[0] = _ctxTopic(tenantId, args[0], surface);
			return fn(...args);
		};
		wrapped = {
			publishThrottled: wrapTopic(helpers.publishThrottled, 'ctx.publishThrottled'),
			publishDebounced: wrapTopic(helpers.publishDebounced, 'ctx.publishDebounced'),
			throttle: wrapTopic(helpers.throttle, 'ctx.throttle'),
			debounce: wrapTopic(helpers.debounce, 'ctx.debounce'),
			batch: (messages) => helpers._batchScoped(messages, tenantId, 'ctx.batch'),
			publishBatched: (messages, options) => helpers._publishBatchedScoped(messages, options, tenantId, 'ctx.publishBatched'),
			// The skip gate map is process-wide, so a key one tenant chose must not
			// gate another tenant's call. Tenant ids never contain NUL and the
			// unscoped prefix differs from every tenant prefix, so no caller key
			// reaches another scope's gate.
			skip: (key, ms) => helpers.skip(typeof key === 'string' ? skipPrefix + key : key, ms)
		};
		if (byTenant.size >= _MAX_CACHED_TENANTS) byTenant.clear();
		byTenant.set(key, wrapped);
		if (tenantId === null) helpers.unscoped = wrapped;
	}
	return wrapped;
}

// Seam callbacks injected by server.js at init. The stale-watch + invalidation
// subsystems live in server.js (wired to the subscribe / unsubscribe / close
// paths), so the ctx publish helper reaches them through this seam. The
// silent-topic + publish-rate-warning helpers come directly from dev-warnings.js.
let _invalidationReload;
export function installCtx(seams) {
	_invalidationReload = seams.invalidationReload;
}

/**
 * Trigger registered invalidation watchers for `topic`.
 * @param {string} topic Resolved wire topic, including its tenant namespace.
 */
export function _fireInvalidation(topic) {
	// Overlapping patterns on one watcher are still one publication. Only
	// multi-pattern watchers need tracking, scoped to this publish call.
	let seen;
	for (const entry of _topicInvalidationWatch.values()) {
		if (entry.prefix && !topic.startsWith(entry.prefix)) continue;
		if (entry.prefixOnly) {
			if (topic.length <= entry.prefix.length) continue;
		} else if (!entry.match(topic)) continue;
		for (const watcher of entry.watchers) {
			if (watcher.fn.__streamInvalidateOn.length > 1) {
				seen ??= new Set();
				if (seen.has(watcher)) continue;
				seen.add(watcher);
			}
			_invalidationReload(watcher);
		}
		if (entry.left.size > 0) for (const left of entry.left) _notifyLeft(left);
	}
}

/**
 * Notify local stream loaders after an application publication was accepted.
 * The adapter can return false when the source has no subscribers; a different
 * stream can still watch that topic. A reload's own broadcast cannot trigger it.
 * @param {string} topic Resolved wire topic, including its tenant namespace.
 * @param {string} event
 * @param {any} result Original publication return value.
 */
function _afterPublish(topic, event, result) {
	if (_topicInvalidationWatch.size > 0 && event !== 'refreshed') _fireInvalidation(topic);
	return result;
}

/** A list caller has already returned, so a later bus failure needs a reporter. */
function _observeListPublishResult(result, topic) {
	if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
		Promise.resolve(result).catch(error => _reportDeferredPublish('batch', topic, error, 1, false));
	}
}

/**
 * Deliver an application publication after any projection and redaction.
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 * @param {string} [logical] Known logical topic for a tenant-scoped publication.
 */
export function _publishApplicationEvent(platform, topic, event, data, options, logical) {
	_assertPublishNames(topic, event);
	const replayed = !(options && options.jitterMs > 0) && (logical === undefined
		? _maybeReplayPublish(platform, topic, event, data, options)
		: _maybeReplayPublishScoped(platform, topic, event, data, logical, options));
	if (options?.jitterMs > 0 && _wouldReplayPublish(platform, topic, logical)) {
		options = { ...options, seq: false };
		if (_IS_DEV) _warnUnstored(topic, 'jitterMs');
	}
	return _afterPublish(topic, event, replayed || _platformPublish(platform, topic, event, data, options));
}

/**
 * Apply the same stream projection, redaction, replay and invalidation to
 * top-level publications and verified webhook events.
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
export function _publishTransformedAndRedacted(platform, topic, event, data, options) {
	if (heldPublishes !== null) {
		_assertPublishNames(topic, event);
		return _wait(topic, _publishTransformedAndRedacted, [platform, topic, event, data, options], 3);
	}
	if (options === undefined && !_hasReplayRouting() && !_hasTransforms() && !_hasRedactors() && event !== 'refreshed') {
		if (data === REDACT_DROP) return false;
		return _afterPublish(topic, event, _platformPublish(platform, topic, event, data));
	}
	const wire = _projectEvent(topic, event, data, false);
	if (wire === REDACT_DROP) return false;
	return _publishApplicationEvent(platform, topic, event, wire, options);
}

/**
 * A commit hook of a deferred publish runs after its event was sent. Its error
 * must not pass for a refused publish, which would send the event again.
 * @param {Function} hook
 * @param {string} topic
 */
function _containCommit(hook, topic) {
	return (/** @type {any} */ commit) => {
		try {
			const res = hook(commit);
			if (res && typeof res.then === 'function') {
				Promise.resolve(res).catch((err) => _reportDeferredPublish('onCommit', topic, err));
			}
			return res;
		} catch (err) {
			_reportDeferredPublish('onCommit', topic, err);
		}
	};
}

function _validatePublishJitter(options) {
	if (options && options.jitterMs !== undefined) {
		const _j = options.jitterMs;
		if (typeof _j !== 'number' || !Number.isFinite(_j) || _j < 0 || _j > 60000) {
			throw new LiveError('VALIDATION', '[svelte-realtime] ctx.publish jitterMs must be a finite number of milliseconds in [0, 60000]');
		}
	}
}

function _snapshotCollectedOptions(options) {
	if (options === undefined || options === null) return options;
	if (typeof options !== 'object') {
		throw new LiveError('VALIDATION', '[svelte-realtime] ctx.publish options must be an object');
	}
	const opts = { ...options };
	_validatePublishJitter(opts);
	const validSeq = opts.seq === undefined || typeof opts.seq === 'boolean' || opts.seq === null
		|| (typeof opts.seq === 'number' && Number.isSafeInteger(opts.seq) && opts.seq >= 1)
		|| (typeof opts.seq === 'bigint' && opts.seq >= 1n);
	const validEpoch = opts.epoch === undefined || opts.epoch === null
		|| (Number.isInteger(opts.epoch) && opts.epoch >= 0 && opts.epoch <= 0xffffffff);
	const validCommit = opts.onCommit === undefined || typeof opts.onCommit === 'function';
	if (!validSeq || !validEpoch || !validCommit) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ctx.publish options contain an invalid seq, epoch or onCommit value');
	}
	return opts;
}

function _snapshotBatchLevelOptions(options) {
	if (options === undefined || options === null) return options;
	if (typeof options !== 'object') {
		throw new LiveError('VALIDATION', '[svelte-realtime] batch options must be an object');
	}
	const opts = { ...options };
	if (opts.onCommit !== undefined && typeof opts.onCommit !== 'function') {
		throw new LiveError('VALIDATION', '[svelte-realtime] batch options.onCommit must be a function');
	}
	return opts;
}

/**
 * Consecutive publishes of one sender, sent as one adapter batch. The adapter
 * admits or refuses a batch as a whole and runs its commit hooks and watchers
 * inside the call, so a run holds the events of one sender only. `scope` is the
 * async context of its publish, null while nobody could tell the difference.
 * `hops` counts the reactive rounds that led to the publish: a synchronous
 * effect or a reducer is over by the time its events leave.
 * @typedef {{ sender: any, hops: number, batch: any[], scope: AsyncResource | null, next: PublishRun | null }} PublishRun
 */
const PUBLISH_SCOPE = 'SvelteRealtimePublish';

/**
 * Sends the events that `ctx.publish` calls of this turn hold back. Only one
 * platform holds any at a time: another one that starts to makes it send.
 * @type {(() => void) | null}
 */
let _sendWaiting = null;

/** Call this before an event that goes to the platform at once. */
export const _flushWaiting = () => { if (_sendWaiting !== null) _sendWaiting(); };

/** Dev-warn dedup: one-time "ctx.throttle is deprecated" warning. */
let _throttleDeprecatedWarned = false;
/** Dev-warn dedup: one-time "ctx.debounce is deprecated" warning. */
let _debounceDeprecatedWarned = false;

/**
 * Get cached ctx helper methods for a platform.
 * Avoids creating new closures on every RPC call.
 * @param {import('svelte-adapter-uws').Platform} platform
 * @returns {{ shared: any, publishWire: Function, publish: Function, publishScoped: Function, publishThrottled: Function, publishDebounced: Function, throttle: Function, debounce: Function, signal: Function, batch: Function, publishBatched: Function, _batchScoped: Function, _publishBatchedScoped: Function, shed: Function, skip: Function }}
 */
export function _getCtxHelpers(platform) {
	return _helpersOf(_resolveBasePlatform(platform));
}

/** @param {any} platform The platform itself, never the one of a connection. */
function _helpersOf(platform) {
	let helpers = _ctxHelpersCache.get(platform);
	if (!helpers) {
		if (_IS_DEV) _activatePublishRateWarning(platform);
		// Publishes that wait for their microtask, in call order across every
		// socket that shares this platform.
		/** @type {PublishRun | null} */
		let pending = null;
		/** @type {PublishRun | null} */
		let newest = null;
		// A wrapper that stores replay events does it in its own publish. The
		// batch methods it hands on would pass that by.
		const _ownsReplay = !!(/** @type {any} */ (platform)?.[WRAPPED_FOR_REPLAY]);
		const _hasBatched = !_ownsReplay && hasPlatformCapability(platform, 'publishBatched');
		const _hasBatch = !_ownsReplay && hasPlatformCapability(platform, 'batch');
		// Like the framework's own store: a handler that returns ctx.publish()
		// answers with true, not with the buffer's receipt.
		const _handedOver = (/** @type {any} */ result) => {
			if (result === null || typeof result !== 'object') return result;
			_observeWrapperPublish(platform, result);
			return true;
		};
		const _hasSendCoalesced = hasPlatformCapability(platform, 'sendCoalesced');
		const _hasNativeRelay = hasPlatformCapability(platform, 'relayCoalesced');
		const _sendBatched = (entries) => { _sendProjectedBatched(platform, entries); };
		// The calls that queued these events have returned, so nothing may
		// throw out of here.
		const _sendQueuedBatch = (/** @type {any[]} */ batch) => { _sendQueued(_sendBatched, batch); };
		const _sendPlain = (batch) => {
			try { _sendQueuedBatch(batch); } catch (err) { _sendRemaining(batch, err, _sendQueuedBatch); }
		};
		/** @param {PublishRun} run */
		const _sendRun = (run) => {
			if (_reactiveHops() === run.hops) _sendPlain(run.batch);
			else _runAtHop(run.hops, _sendPlain, run.batch);
		};
		const _drainRun = (run) => {
			// An immediate send took this run along.
			if (run !== pending) return;
			// A commit hook that sends at once takes along what it queued itself,
			// not the later runs: this one may still have events to send.
			const rest = run.next;
			const last = newest;
			pending = newest = null;
			_sendRun(run);
			if (rest === null) return;
			/** @type {PublishRun} */ (last).next = pending;
			if (pending === null) newest = last;
			pending = rest;
		};
		// An immediate send keeps its place: everything queued before it goes first.
		const _flushBatch = () => {
			let run = pending;
			pending = newest = null;
			for (; run !== null; run = run.next) {
				if (run.scope === null) _sendRun(run);
				else run.scope.runInAsyncScope(_sendRun, undefined, run);
			}
		};
		const _sendPending = () => { if (pending !== null) _flushBatch(); };
		const _deliverPlain = (sender, topic, event, data, finalOptions, jittered, logical) => {
			if (jittered && _wouldReplayPublish(platform, topic, logical)) {
				finalOptions = { ...finalOptions, seq: false };
				if (_IS_DEV) _warnUnstored(topic, 'jitterMs');
			}
			if (jittered || !_hasBatched) {
				if (pending !== null) _flushBatch();
				let result;
				try { result = _sendProjected(platform, topic, event, data, finalOptions); }
				catch (err) { throw _publishRefusal(err, topic, event, data); }
				return _ownsReplay ? _handedOver(result) : result;
			}
			const opts = finalOptions != null && typeof finalOptions === 'object' ? { ...finalOptions } : finalOptions;
			// Only the adapter can judge an option it may refuse. Keep its
			// decision inside the caller's error boundary, including through a
			// bus wrapper.
			if (opts != null && !_canDeferOptions(opts)) {
				if (pending !== null) _flushBatch();
				try { _sendBatched([{ topic, event, data, options: opts }]); }
				catch (err) { throw _publishRefusal(err, topic, event, data); }
				return true;
			}
			if (opts && opts.onCommit) opts.onCommit = _containCommit(opts.onCommit, topic);
			// Only a bus, a commit hook or a watcher sees the async context an
			// event leaves in. Capturing it costs as much as the whole publish.
			let run = newest;
			while (run === null && _sendWaiting !== _sendPending) {
				// Commit hooks of what another platform sends here can publish on
				// this one, or on a third that waits then.
				const send = _sendWaiting;
				_sendWaiting = _sendPending;
				send?.();
				run = newest;
			}
			const hops = _reactiveHops();
			if (run === null || run.sender !== sender || run.hops !== hops) {
				/** @type {PublishRun} */
				const next = { sender, hops, batch: [], scope: _getBus() ? new AsyncResource(PUBLISH_SCOPE) : null, next: null };
				if (run === null) pending = next; else run.next = next;
				run = newest = next;
				microtask(() => _drainRun(next));
			}
			if (run.scope === null && ((opts && opts.onCommit) || _lazyWatchers.size > 0 || (_watchedTopics.size > 0 && _watchedTopics.has(topic)))) {
				run.scope = new AsyncResource(PUBLISH_SCOPE);
			}
			run.batch.push({ topic, event, data, options: opts });
			return true;
		};
		const _plainPublish = (sender, topic, event, data, finalOptions, firstChar) => {
			// A jittered publish carries a de-herd window `j` only on the single
			// `platform.publish` envelope - not the replay buffer or the batch
			// frame - so it takes the direct path. That is the right shape: jitter
			// is a rare control event (degraded notice, flag flip, reroute), never
			// a hot, replayed, or coalesced stream.
			const _jittered = !!(finalOptions && finalOptions.jitterMs > 0);
			// Replay-eligible topics route through `platform.replay.publish`
			// so the bounded buffer captures the event for gap-fill on
			// resume. The replay extension calls `platform.publish`
			// internally, so the local broadcast still happens. Cannot
			// batch through publishBatched in this case -- the extension's
			// per-call write is what stamps the seq envelope.
			if (!_jittered && (firstChar !== 64
				? _maybeReplayPublishPlain(platform, topic, event, data, finalOptions)
				: _maybeReplayPublish(platform, topic, event, data, finalOptions))) return true;
			return _deliverPlain(sender, topic, event, data, finalOptions, _jittered);
		};
		const _plainPublishScoped = (sender, topic, event, data, finalOptions, logical) => {
			const _jittered = !!(finalOptions && finalOptions.jitterMs > 0);
			if (!_jittered && _maybeReplayPublishScoped(platform, topic, event, data, logical, finalOptions)) return true;
			return _deliverPlain(sender, topic, event, data, finalOptions, _jittered, logical);
		};
		const _publishComplex = (sender, topic, event, data, finalOptions, c, logical, t, r) => {
			// coalesceBy reads the ORIGINAL data (before transform) so the key
			// extractor sees the un-projected fields it was written against.
			let coalesceKey;
			if (c) {
				try {
					coalesceKey = c.coalesceBy(data);
					if (typeof coalesceKey === 'object') _plainValue(coalesceKey, 'live.stream: coalesceBy');
				} catch (err) {
					if (c.onError) {
						_report(c, 'onError', err, null, topic);
						return false;
					}
					throw err;
				}
			}
			// Transform produces the wire data once - applied here, before
			// fan-out, so every subscriber sees the same projected shape.
			// Arrays are projected item by item and null/undefined pass through,
			// matching the initial-load transform contract.
			const page = _isPageEvent(event, data) ? data : null;
			if (page !== null) data = page.data;
			let wireData;
			if (t) {
				try {
					wireData = data == null ? data : (Array.isArray(data) ? _applyTransform(t.transform, data) : _transformRow(t.transform, data));
				} catch (err) {
					if (t.onError) {
						_report(t, 'onError', err, null, topic);
						return false;
					}
					throw err;
				}
			} else {
				wireData = data;
			}
			// PII redaction runs immediately after transform and before BOTH
			// the replay buffer and the fan-out, so raw PII never rests in
			// the replay store. Fail-closed on throw; null/undefined pass through
			// unless a policy conflict must fail closed.
			if (r && (wireData != null || r.conflict)) {
				try {
					wireData = r.redact(wireData);
				} catch (err) {
					if (r.onError) {
						_report(r, 'onError', err, null, topic);
						return false;
					} else {
						throw err;
					}
				}
			}
			if (page !== null) wireData = t || r ? _pageOf(page, wireData) : page;
			if (!c) {
				const _jittered = !!(finalOptions && finalOptions.jitterMs > 0);
				if (!_jittered && (logical !== undefined
					? _maybeReplayPublishScoped(platform, topic, event, wireData, logical, finalOptions)
					: _maybeReplayPublish(platform, topic, event, wireData, finalOptions))) return _afterPublish(topic, event, true);
				return _afterPublish(topic, event, _deliverPlain(sender, topic, event, wireData, finalOptions, _jittered, logical));
			}
			// coalesceBy topic: per-ws sendCoalesced replacement.
			if (pending !== null) _flushBatch();
			const shouldRelay = finalOptions?.relay !== false;
			const canRelay = shouldRelay && _canRelayCoalesced(platform, _hasNativeRelay);
			const hasLocal = (c.ws.size ?? c.ws.length) > 0;
			// Send through ordinary fan-out once. A custom bus may wrap
			// publish without wrapping publishBatched.
			if ((shouldRelay && !canRelay) || (hasLocal && !_hasSendCoalesced)) {
				return _publishApplicationEvent(platform, topic, event, wireData, finalOptions, logical);
			}
			const frameData = mayBeWatched(topic) ? _wireCopy(wireData) : wireData;
			if (!hasLocal) {
				if (canRelay && platform.relayCoalesced(topic, event, frameData, coalesceKey) !== false) {
					_notifyCoalesced(platform, topic, event, wireData, true);
					return _afterPublish(topic, event, true);
				}
				const res = logical !== undefined
					? _plainPublishScoped(sender, topic, event, wireData, finalOptions, logical)
					: _plainPublish(sender, topic, event, wireData, finalOptions, typeof topic === 'string' ? topic.charCodeAt(0) : -1);
				return _afterPublish(topic, event, res);
			}
			const fullKey = topic + '\0' + (coalesceKey == null ? '' : coalesceKey);
			let last = true;
			for (const ws of c.ws) {
				const res = platform.sendCoalesced(ws, { key: fullKey, topic, event, data: frameData });
				if (res !== undefined) last = res;
			}
			if (canRelay) platform.relayCoalesced(topic, event, frameData, coalesceKey);
			_notifyCoalesced(platform, topic, event, wireData, true);
			return _afterPublish(topic, event, last);
		};
		const publish = function publish(topic, event, data, options, sender) {
			const first = typeof topic === 'string' ? topic.charCodeAt(0) : -1;
			if (first === 95 && topic.charCodeAt(1) === 95) _assertNotReservedTopic(topic);
			if (first === 64 && topic.startsWith(_SHARED_TOPIC_NS)) _assertNotSharedPrefix(topic, 'ctx.publish');
			_assertPublishNames(topic, event);
			_validatePublishJitter(options);
			let finalOptions = options;
			if ((options && options.volatile) || (_topicVolatile.size > 0 && _topicVolatile.has(topic))) {
				finalOptions = { ...(options || {}), seq: false };
			}
			_noteTopicPublish(topic);
			let c;
			const noCoalesce = (_topicCoalesce.size === 0 && _declaredCoalesce.size === 0 && _declaredCoalescePattern.size === 0) || !(c = _topicCoalesce.get(topic) || (_hasNativeRelay || _getBus() ? _resolveCoalesce(topic) : null));
			const transforms = _hasTransforms();
			if (transforms && heldPublishes !== null) return _wait(topic, publish, [topic, event, data, options, sender], 2);
			const t = transforms ? _resolveTransform(topic) : null;
			const r = t?.redact ? t : _hasRedactors() ? _resolveRedactor(topic) : null;
			if (noCoalesce && !t && !r) {
				const res = _plainPublish(sender, topic, event, data, finalOptions, first);
				if (_topicInvalidationWatch.size > 0 && event !== 'refreshed') _fireInvalidation(topic);
				return res;
			}
			return _publishComplex(sender, topic, event, data, finalOptions, c, undefined, t, r);
		};
		// Framework-internal tenant-scoped variant: carries the already-known
		// logical topic so replay routing avoids re-stripping `@t/<id>/`.
		const publishScoped = function publishScoped(topic, event, data, options, logical, sender) {
			_assertNotReservedTopic(topic);
			_assertPublishNames(topic, event);
			_validatePublishJitter(options);
			let finalOptions = options;
			if ((options && options.volatile) || (_topicVolatile.size > 0 && _topicVolatile.has(topic))) {
				finalOptions = { ...(options || {}), seq: false };
			}
			_noteTopicPublish(topic);
			let c;
			const noCoalesce = (_topicCoalesce.size === 0 && _declaredCoalesce.size === 0 && _declaredCoalescePattern.size === 0) || !(c = _topicCoalesce.get(topic) || (_hasNativeRelay || _getBus() ? _resolveCoalesce(topic) : null));
			const transforms = _hasTransforms();
			if (transforms && heldPublishes !== null) return _wait(topic, publishScoped, [topic, event, data, options, logical, sender], 2);
			const t = transforms ? _resolveTransform(topic, logical) : null;
			const r = t?.redact ? t : _hasRedactors() ? _resolveRedactor(topic) : null;
			if (noCoalesce && !t && !r) {
				const res = _plainPublishScoped(sender, topic, event, data, finalOptions, logical);
				if (_topicInvalidationWatch.size > 0 && event !== 'refreshed') _fireInvalidation(topic);
				return res;
			}
			return _publishComplex(sender, topic, event, data, finalOptions, c, logical, t, r);
		};
		const _callNativeBatch = (list) => _sendProjectedBatch(platform, list);
		const _sendNativeBatch = (list, useWireBatch, batchOptions) => {
			const wire = useWireBatch && _hasBatched;
			try {
				return wire ? _sendProjectedBatched(platform, list, batchOptions) : _callNativeBatch(list);
			} catch (err) {
				if (err instanceof LiveError) throw err;
				for (const e of list) {
					const refusal = _publishRefusal(null, e.topic, e.event, e.data);
					if (refusal) throw refusal;
				}
				throw err;
			}
		};
		const _dispatchBatch = (messages, tenantId, surface, useWireBatch, batchOptions) => {
			const raw = _requireBatchArray(messages, surface);
			const len = raw.length;
			if (len === 0) {
				if (pending !== null) _flushBatch();
				if (useWireBatch && _hasBatched) return _sendProjectedBatched(platform, [], batchOptions);
				if (_hasBatch) return _callNativeBatch([]);
				return;
			}
			const hasFeatures = _hasReplayRouting()
				|| _hasTransforms()
				|| _topicVolatile.size > 0
				|| _topicInvalidationWatch.size > 0
				|| _topicCoalesce.size > 0
				|| _declaredCoalesce.size > 0
				|| _declaredCoalescePattern.size > 0
				|| _hasRedactors()
				|| _watchesSilence();
			// Single-pass atomic snapshot & validation: read raw[i] and every entry
			// field ONCE into fresh plain objects before anything publishes or
			// flushes pending publishes. Defeats getter/Proxy/array-mutation TOCTOU and
			// rejects non-object entries, non-string topics, forbidden prefixes,
			// and out-of-range jitterMs atomically.
			const entries = new Array(len);
			const isSharedBatch = tenantId === _SHARED_BATCH;
			const logicals = hasFeatures && (isSharedBatch || tenantId !== null) ? new Array(len) : null;
			let needsSlow = false;
			for (let i = 0; i < len; i++) {
				const m = raw[i];
				if (m === null || typeof m !== 'object') {
					throw new LiveError('VALIDATION', surface + '() expects every batch entry to be an object');
				}
				const rawTopic = m.topic;
				if (typeof rawTopic !== 'string') {
					throw new LiveError('VALIDATION', surface + '() expects every batch entry to have a string topic');
				}
				let wireTopic;
				if (isSharedBatch) {
					_assertPublishSharedTopic(rawTopic, surface);
					wireTopic = _sharedTopic(rawTopic);
					if (logicals !== null) logicals[i] = wireTopic;
				} else if (tenantId === null) {
					const c0 = rawTopic.charCodeAt(0);
					if (c0 === 95 && rawTopic.charCodeAt(1) === 95) _assertNotReservedTopic(rawTopic, surface);
					else if (c0 === 64) {
						if (rawTopic.startsWith(_SHARED_TOPIC_NS)) _assertNotSharedPrefix(rawTopic, surface);
						else if (rawTopic.startsWith(_TENANT_TOPIC_NS)) _ctxTopic(null, rawTopic, surface);
					}
					wireTopic = rawTopic;
				} else {
					const c0 = rawTopic.charCodeAt(0);
					if (c0 === 95 && rawTopic.charCodeAt(1) === 95) _assertNotReservedTopic(rawTopic, surface);
					else if (c0 === 64 && rawTopic.startsWith(_SHARED_TOPIC_NS)) _assertNotSharedPrefix(rawTopic, surface);
					wireTopic = _tenantTopic(tenantId, rawTopic);
					if (logicals !== null) logicals[i] = rawTopic;
				}
				const event = m.event;
				_assertPublishNames(wireTopic, event);
				const data = m.data;
				const rawOpts = m.options;
				let opts = rawOpts;
				if (rawOpts != null && typeof rawOpts === 'object') {
					opts = { ...rawOpts };
					const j = opts.jitterMs;
					if (j !== undefined) {
						if (typeof j !== 'number' || !Number.isFinite(j) || j < 0 || j > 60000) {
							throw new LiveError('VALIDATION', `[svelte-realtime] ${surface} jitterMs must be a finite number of milliseconds in [0, 60000]`);
						}
						if (j > 0) needsSlow = true;
					}
					if (opts.volatile) needsSlow = true;
				}
				const coalesceKey = m.coalesceKey;
				entries[i] = coalesceKey !== undefined
					? (opts !== undefined ? { topic: wireTopic, event, data, coalesceKey, options: opts } : { topic: wireTopic, event, data, coalesceKey })
					: (opts !== undefined ? { topic: wireTopic, event, data, options: opts } : { topic: wireTopic, event, data });
			}
			if (hasFeatures && heldPublishes !== null) {
				return void _wait(entries[0].topic, _dispatchBatch, [raw, tenantId, surface, useWireBatch, batchOptions], 0);
			}
			// Flush any prior microtask-queued ctx.publish calls only after the
			// entire batch passes validation so a rejected batch has zero side effects.
			if (pending !== null) _flushBatch();
			if (!hasFeatures && !needsSlow) {
				if ((useWireBatch && _hasBatched) || _hasBatch) return _sendNativeBatch(entries, useWireBatch, batchOptions);
				for (let i = 0; i < len; i++) {
					const e = entries[i];
					_observeListPublishResult(_deliverPlain(entries, e.topic, e.event, e.data, e.options, false), e.topic);
				}
				return;
			}
			const hasNativeWire = useWireBatch && _hasBatched;
			const hasNativeList = !hasNativeWire && _hasBatch;
			const hasNative = hasNativeWire || hasNativeList;
			const isWatched = _watchesSilence();
			const hasInval = _topicInvalidationWatch.size > 0;
			const hasVol = _topicVolatile.size > 0;
			const hasCoalesce = _topicCoalesce.size > 0 || _declaredCoalesce.size > 0 || _declaredCoalescePattern.size > 0;
			const hasTransform = _hasTransforms();
			const hasRedact = _hasRedactors();
			const hasReplay = _hasReplayRouting();
			/** @type {any[] | null} */
			let plainRun = null;
			const flushPlain = () => {
				if (pending !== null) _flushBatch();
				if (!plainRun || plainRun.length === 0) return undefined;
				const run = plainRun;
				plainRun = null;
				const result = _sendNativeBatch(run, useWireBatch, batchOptions);
				if (hasInval) for (const { topic, event } of run) _afterPublish(topic, event, undefined);
				return result;
			};
			for (let i = 0; i < len; i++) {
				const e = entries[i];
				const wireTopic = e.topic;
				const event = e.event;
				const rawData = e.data;
				let entryOptions = e.options;
				if ((entryOptions && entryOptions.volatile) || (hasVol && _topicVolatile.has(wireTopic))) {
					entryOptions = { ...(entryOptions || {}), seq: false };
				}
				const c = hasCoalesce ? (_topicCoalesce.get(wireTopic) || (_hasNativeRelay || _getBus() ? _resolveCoalesce(wireTopic) : null)) : null;
				let coalesceKey;
				if (c) {
					try {
						coalesceKey = c.coalesceBy(rawData);
						if (typeof coalesceKey === 'object') _plainValue(coalesceKey, 'live.stream: coalesceBy');
					} catch (err) {
						if (c.onError) {
							_report(c, 'onError', err, null, wireTopic);
							continue;
						}
						throw err;
					}
				}
				const t = hasTransform ? _resolveTransform(wireTopic, logicals !== null ? logicals[i] : undefined) : null;
				const page = (t || hasRedact) && _isPageEvent(event, rawData) && (t || _resolveRedactor(wireTopic)) ? rawData : null;
				let wireData = page === null ? rawData : page.data;
				if (t) {
					try {
						wireData = wireData == null ? wireData : (Array.isArray(wireData) ? _applyTransform(t.transform, wireData) : _transformRow(t.transform, wireData));
					} catch (err) {
						if (t.onError) {
							_report(t, 'onError', err, null, wireTopic);
							continue;
						}
						throw err;
					}
				}
				if (hasRedact || t?.redact) {
					const redacted = _redactOrDrop(wireTopic, wireData, t);
					if (redacted === REDACT_DROP) continue;
					wireData = redacted;
				}
				if (page !== null) wireData = _pageOf(page, wireData);
				if (isWatched) _noteTopicPublish(wireTopic);
				const jittered = !!(entryOptions && entryOptions.jitterMs > 0);
				if (c) {
					flushPlain();
					const shouldRelay = entryOptions?.relay !== false;
					const canRelay = shouldRelay && _canRelayCoalesced(platform, _hasNativeRelay);
					const hasLocal = (c.ws.size ?? c.ws.length) > 0;
					if ((shouldRelay && !canRelay) || (hasLocal && !_hasSendCoalesced)) {
						const sent = _publishApplicationEvent(platform, wireTopic, event, wireData, entryOptions, logicals?.[i]);
						if (!platform[WRAPPED_FOR_REPLAY]) _observeListPublishResult(sent, wireTopic);
						continue;
					}
					const frameData = mayBeWatched(wireTopic) ? _wireCopy(wireData) : wireData;
					if (!hasLocal) {
						if (canRelay && platform.relayCoalesced(wireTopic, event, frameData, coalesceKey) !== false) {
							_notifyCoalesced(platform, wireTopic, event, wireData, true);
							if (hasInval) _afterPublish(wireTopic, event, undefined);
							continue;
						}
					} else {
						const fullKey = wireTopic + '\0' + (coalesceKey == null ? '' : coalesceKey);
						for (const ws of c.ws) {
							platform.sendCoalesced(ws, { key: fullKey, topic: wireTopic, event, data: frameData });
						}
						if (canRelay) platform.relayCoalesced(wireTopic, event, frameData, coalesceKey);
						_notifyCoalesced(platform, wireTopic, event, wireData, true);
						if (hasInval) _afterPublish(wireTopic, event, undefined);
						continue;
					}
				}
				if (jittered) {
					flushPlain();
					_observeListPublishResult(_deliverPlain(entries, wireTopic, event, wireData, entryOptions, true, logicals !== null ? logicals[i] : undefined), wireTopic);
					if (hasInval) _afterPublish(wireTopic, event, undefined);
					continue;
				}
				if (hasReplay) {
					const logical = logicals !== null ? logicals[i] : undefined;
					let routed = false;
					const hasPending = (plainRun !== null && plainRun.length > 0) || pending !== null;
					if (hasPending) {
						if (_wouldReplayPublish(platform, wireTopic, logical)) {
							flushPlain();
							routed = logical !== undefined
								? _maybeReplayPublishScoped(platform, wireTopic, event, wireData, logical, entryOptions)
								: (wireTopic.charCodeAt(0) !== 64
									? _maybeReplayPublishPlain(platform, wireTopic, event, wireData, entryOptions)
									: _maybeReplayPublish(platform, wireTopic, event, wireData, entryOptions));
						} else if (_IS_DEV && !(platform && /** @type {any} */ (platform).replay)) {
							if (logical !== undefined) _maybeReplayPublishScoped(platform, wireTopic, event, wireData, logical, entryOptions);
							else if (wireTopic.charCodeAt(0) !== 64) _maybeReplayPublishPlain(platform, wireTopic, event, wireData, entryOptions);
							else _maybeReplayPublish(platform, wireTopic, event, wireData, entryOptions);
						}
					} else {
						routed = logical !== undefined
							? _maybeReplayPublishScoped(platform, wireTopic, event, wireData, logical, entryOptions)
							: (wireTopic.charCodeAt(0) !== 64
								? _maybeReplayPublishPlain(platform, wireTopic, event, wireData, entryOptions)
								: _maybeReplayPublish(platform, wireTopic, event, wireData, entryOptions));
					}
					if (routed) {
						if (hasInval) _afterPublish(wireTopic, event, undefined);
						continue;
					}
				}
				if (hasNative) {
					if (!plainRun) plainRun = [];
					if (wireData !== rawData) e.data = wireData;
					if (entryOptions !== e.options) e.options = entryOptions;
					plainRun.push(e);
				} else {
					_observeListPublishResult(_deliverPlain(entries, wireTopic, event, wireData, entryOptions, false), wireTopic);
					if (hasInval) _afterPublish(wireTopic, event, undefined);
				}
			}
			return flushPlain();
		};
		// Name the sender on the entry points that queue. A detached method must
		// still name it, including after an await or inside a batch.
		const bindSender = (ctx, sender, group) => {
			const scoped = ctx.publish;
			const shared = ctx.shared;
			const bound = group?.bound;
			// The publisher of the tenant is the same object for the same tenant.
			if (bound && bound.scoped === scoped) {
				ctx.publish = bound.publish;
				ctx._publishWire = bound.publishWire;
				ctx.tenant = bound.tenant;
				ctx.shared = bound.shared;
				return;
			}
			const wire = (topic, event, data, options, logical) => publishScoped(topic, event, data, options, logical, sender);
			// V8 allocates a function in the old generation when it is written directly
			// behind `ctx.publish =`. What it refers to, the whole call, would then
			// outlive every young collection.
			const publish = (topic, event, data, options) => scoped(topic, event, data, options, sender);
			const publishWire = (topic, event, data, options) => helpers.publishWire(topic, event, data, options, sender);
			const tenant = id => _makeTenantScope(wire, id);
			ctx.publish = publish;
			ctx._publishWire = publishWire;
			ctx.tenant = tenant;
			ctx.shared = Object.freeze({
				publish: (topic, event, data, options) => _publishShared(wire, topic, event, data, options, 'ctx.shared.publish'),
				batch: shared.batch,
				publishBatched: shared.publishBatched,
				publishThrottled: shared.publishThrottled,
				publishDebounced: shared.publishDebounced
			});
			if (group) group.bound = { scoped, publish, publishWire, tenant, shared: ctx.shared };
		};
		helpers = {
			bindSender: _hasBatched ? bindSender : null,
			publish,
			publishScoped,
			publishWire: (topic, event, data, options, sender) => typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)
				? publishScoped(topic, event, data, options, topic, sender)
				: publish(topic, event, data, options, sender),
			publishThrottled: (...args) => {
				_checkPublishHelperArgs('publishThrottled', args);
				if (_IS_DEV && _wouldReplayPublish(platform, args[0], undefined)) _warnUnstored(args[0], 'ctx.publishThrottled');
				return _throttlePublish(platform, /** @type {string} */ (args[0]), /** @type {string} */ (args[1]), args[2], /** @type {number} */ (args[3]), _flushWaiting);
			},
			publishDebounced: (...args) => {
				_checkPublishHelperArgs('publishDebounced', args);
				if (_IS_DEV && _wouldReplayPublish(platform, args[0], undefined)) _warnUnstored(args[0], 'ctx.publishDebounced');
				return _debouncePublish(platform, /** @type {string} */ (args[0]), /** @type {string} */ (args[1]), args[2], /** @type {number} */ (args[3]), _flushWaiting);
			},
			throttle: (...args) => {
				if (_IS_DEV && !_throttleDeprecatedWarned) {
					_throttleDeprecatedWarned = true;
					console.warn(
						'[svelte-realtime] ctx.throttle is deprecated -- rename to ctx.publishThrottled. ' +
						'The old name reads like a handler gate, but it is a 4-arg publish helper. ' +
						'For per-key handler gating use ctx.skip(key, ms); the publish-helper behaviour ' +
						'is unchanged. This warning fires once per process.\n' +
						'  See: https://svti.me/publish-throttled'
					);
				}
				_checkPublishHelperArgs('throttle', args);
				if (_IS_DEV && _wouldReplayPublish(platform, args[0], undefined)) _warnUnstored(args[0], 'ctx.publishThrottled');
				return _throttlePublish(platform, /** @type {string} */ (args[0]), /** @type {string} */ (args[1]), args[2], /** @type {number} */ (args[3]), _flushWaiting);
			},
			debounce: (...args) => {
				if (_IS_DEV && !_debounceDeprecatedWarned) {
					_debounceDeprecatedWarned = true;
					console.warn(
						'[svelte-realtime] ctx.debounce is deprecated -- rename to ctx.publishDebounced. ' +
						'The old name reads like a handler gate, but it is a 4-arg publish helper. ' +
						'For per-key handler gating use ctx.skip(key, ms); the publish-helper behaviour ' +
						'is unchanged. This warning fires once per process.\n' +
						'  See: https://svti.me/publish-debounced'
					);
				}
				_checkPublishHelperArgs('debounce', args);
				if (_IS_DEV && _wouldReplayPublish(platform, args[0], undefined)) _warnUnstored(args[0], 'ctx.publishDebounced');
				return _debouncePublish(platform, /** @type {string} */ (args[0]), /** @type {string} */ (args[1]), args[2], /** @type {number} */ (args[3]), _flushWaiting);
			},
			signal: (userId, event, data) => {
				const reason = _validUserIdReason(userId);
				if (reason !== null) {
					throw new LiveError(
						realtimeErrorCode(REALTIME_ERROR_IDS.INVALID_USER_ID),
						realtimeErrorMessage(REALTIME_ERROR_IDS.INVALID_USER_ID, ' ' + reason)
					);
				}
				const topic = '__signal:' + userId;
				_assertPublishNames(topic, event);
				let result;
				try { result = _sendProjected(platform, topic, event, data, UNSEQUENCED); }
				catch (err) { throw _publishRefusal(err, topic, event, data); }
				return _ownsReplay ? _handedOver(result) : result;
			},
			batch: (messages) => _dispatchBatch(messages, null, 'ctx.batch', false, undefined),
			publishBatched: (messages, options) => _dispatchBatch(messages, null, 'ctx.publishBatched', true, options),
			_batchScoped: (messages, tenantId, surface) => _dispatchBatch(messages, tenantId, surface, false, undefined),
			_publishBatchedScoped: (messages, options, tenantId, surface) => _dispatchBatch(messages, tenantId, surface, true, options),
			_batchShared: (messages, surface) => _dispatchBatch(messages, _SHARED_BATCH, surface, false, undefined),
			_publishBatchedShared: (messages, options, surface) => _dispatchBatch(messages, _SHARED_BATCH, surface, true, options),
			shed: (className) => _shouldShed(platform, className),
			skip: (key, ms) => _skipGate(key, ms),
			tenant: (id) => _makeTenantScope(publishScoped || publish, id),
			// Made once for each platform, and every call needs them.
			unscoped: null,
			base: platform,
			view: _getOperationPlatformCtor(platform)
		};
		helpers.shared = _getSharedHelpers(helpers);
		_ctxHelpersCache.set(platform, helpers);
	}
	return helpers;
}

/**
 * Build a ctx object with a stable V8 hidden class.
 * All call sites must use this factory to ensure monomorphic property access.
 * Same property count, same order, same types at each slot -> single hidden class.
 * @param {any} user
 * @param {any} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ publish: Function, publishScoped?: Function, publishThrottled: Function, publishDebounced: Function, throttle: Function, debounce: Function, signal: Function, batch: Function, publishBatched: Function, shed: Function, skip: Function }} helpers
 * @param {any} cursor
 * @param {string | null} [idempotencyKey] Envelope-supplied idempotency key, or null. Internal use only.
 * @returns {any}
 */
/**
 * Default `ctx.setAlarm` / `ctx.deleteAlarm` outside an alarm-enabled stream: a
 * clear error. A stream/room declared with `{ alarm: { onAlarm } }` shadows these
 * with live closures (via `alarm.js#_bindAlarmCtx`) the same way a `history` room
 * shadows `ctx.compensate`. Declared here (not imported from alarm.js) so the ctx
 * module has no dependency on the alarm module - alarm.js depends on ctx, not the
 * reverse.
 */
export function _alarmUnavailable() {
	throw new LiveError('VALIDATION', '[svelte-realtime] ctx.setAlarm / ctx.getAlarm / ctx.deleteAlarm require a live.stream (or live.room) declared with an { alarm: { onAlarm } } config.');
}

/** Default `ctx.getAlarm` outside an alarm-enabled stream: null (no alarm to read), not a throw. */
export function _alarmGetUnavailable() {
	return null;
}

/**
 * @typedef {{shared?: any, tenantId?: string | null, publish: (topic: string, event: string, data: any, options?: any) => boolean, batch: (arg: any) => any, publishBatched: (messages: any, options?: any) => any}} CollectorMethods
 * @typedef {{base: CollectorMethods, collect: Omit<CollectorMethods, 'batch'>, active: number}} CollectorState
 * @typedef {{kind: 0 | 1 | 2 | 3 | 4 | 5, a: any, b: any, c: any, d: any}} CollectorEntry
 * @typedef {{owner: CollectorState | null, parent?: CollectorFrame, buffer: CollectorEntry[]}} CollectorFrame
 */

// One linked stack per async branch. Different contexts may nest, so a
// publish looks up its own nearest active frame without copying a Map.
/** @type {AsyncLocalStorage<CollectorFrame>} */
const _collectorScope = new AsyncLocalStorage();
const _batchOwner = Symbol('collectorOwner');
let _activeBatches = 0;
let _disablePending = false;

// Node 22 enables process-wide promise hooks on the first run. Release
// those hooks when idle, once per turn even for a burst of sync batches.
function disableIdleCollector() {
	_disablePending = false;
	if (_activeBatches === 0) _collectorScope.disable();
}

/** @param {CollectorState} owner @param {CollectorFrame | undefined} frame */
function findCollector(owner, frame) {
	while (frame && frame.owner !== owner) frame = frame.parent;
	return frame;
}

/**
 * Keep the collector on the context's own batch closure. List-only callers
 * never need to allocate collector state or consult async storage.
 * @param {CollectorMethods} ctx
 * @param {(messages: any) => any} list
 */
export function _makeBatch(ctx, list) {
	/** @type {CollectorState | undefined} */
	let owner;
	return function batch(/** @type {any} */ arg) {
		if (typeof arg !== 'function') {
			const frame = owner?.active && findCollector(owner, _collectorScope.getStore());
			if (!frame) return list(arg);
			const snap = _snapshotCollectorEntries(arg, 'ctx.batch');
			for (const item of snap) {
				validateCollectedTopic(ctx, item.topic, item.event, 'ctx.batch');
				if (item.options !== undefined) item.options = _snapshotCollectedOptions(item.options);
			}
			frame.buffer.push({ kind: 1, a: snap, b: undefined, c: undefined, d: undefined });
			return;
		}
		// Middleware and test helpers can replace a method between batches.
		if (!owner || (!owner.active && (owner.base.publish !== ctx.publish || owner.base.publishBatched !== ctx.publishBatched))) {
			owner = makeCollector(ctx, list);
		}
		return _collectBatch(ctx, arg, owner);
	};
}

function validateCollectedTopic(ctx, topic, event, surface) {
	if (typeof topic === 'string') {
		if (topic.startsWith(_SHARED_TOPIC_NS)) _assertNotSharedPrefix(topic, surface);
		_assertNotReservedTopic(topic, surface);
		if (ctx.tenantId === null && _isTenancyEnabled() && topic.startsWith(_TENANT_TOPIC_NS)) _ctxTopic(null, topic, surface);
	}
	_assertPublishNames(topic, event);
}

/**
 * Collect a `ctx.shared.batch` or `ctx.shared.publishBatched` call when an
 * atomic collector is active on `owner`, or forward to `base.shared`.
 * @param {CollectorState} owner
 * @param {any} baseShared
 * @param {'batch' | 'publishBatched'} method
 * @param {4 | 5} kind
 * @param {any} messages
 * @param {any} options
 */
function _collectSharedList(owner, baseShared, method, kind, messages, options) {
	const frame = findCollector(owner, _collectorScope.getStore());
	if (!frame) return baseShared[method](messages, options);
	const surface = 'ctx.shared.' + method;
	const snap = _snapshotCollectorEntries(messages, surface);
	for (const item of snap) {
		_assertPublishSharedTopic(item.topic, surface);
		_assertPublishNames(item.topic, item.event);
		if (item.options !== undefined) item.options = _snapshotCollectedOptions(item.options);
	}
	const opts = _snapshotBatchLevelOptions(options);
	frame.buffer.push({ kind, a: snap, b: opts, c: undefined, d: undefined });
}

/**
 * Return the unshadowed `publish` function behind an active `ctx.batch(fn)`
 * collector so pass-through publishers such as `ctx.tenant(id).publish()` stay
 * outside the batch buffer while still observing test overrides of `ctx.publish`.
 * @param {any} fn
 */
export function _unwrapBatchPublish(fn) {
	return typeof fn === 'function' && fn[_batchOwner] ? fn[_batchOwner].base.publish : fn;
}

/** @param {CollectorMethods} ctx @param {(messages: any) => any} list */
function makeCollector(ctx, list) {
	const base = { shared: ctx.shared, publish: ctx.publish, batch: list, publishBatched: ctx.publishBatched };
	/** @type {CollectorState} */
	const owner = {
		base,
		active: 0,
		collect: {
			publish(topic, event, data, options) {
				const frame = findCollector(owner, _collectorScope.getStore());
				if (!frame) return base.publish(topic, event, data, options);
				validateCollectedTopic(ctx, topic, event, 'ctx.publish');
				const opts = _snapshotCollectedOptions(options);
				frame.buffer.push({ kind: 0, a: topic, b: event, c: data, d: opts });
				return true;
			},
			publishBatched(messages, options) {
				const frame = findCollector(owner, _collectorScope.getStore());
				if (!frame) return base.publishBatched(messages, options);
				const snap = _snapshotCollectorEntries(messages, 'ctx.publishBatched');
				for (const item of snap) {
					validateCollectedTopic(ctx, item.topic, item.event, 'ctx.publishBatched');
					if (item.options !== undefined) item.options = _snapshotCollectedOptions(item.options);
				}
				const opts = _snapshotBatchLevelOptions(options);
				frame.buffer.push({ kind: 2, a: snap, b: opts, c: undefined, d: undefined });
			}
		}
	};
	if (base.shared) {
		const baseShared = base.shared;
		const publish = (topic, event, data, options) => {
			const frame = findCollector(owner, _collectorScope.getStore());
			if (!frame) return baseShared.publish(topic, event, data, options);
			_assertPublishSharedTopic(topic, 'ctx.shared.publish');
			_assertPublishNames(topic, event);
			const opts = _snapshotCollectedOptions(options);
			frame.buffer.push({ kind: 3, a: topic, b: event, c: data, d: opts });
			return true;
		};
		const batch = (messages, options) => _collectSharedList(owner, baseShared, 'batch', 4, messages, options);
		const publishBatched = (messages, options) => _collectSharedList(owner, baseShared, 'publishBatched', 5, messages, options);
		// Copy only the two untouched methods of the frozen platform helper.
		// An application-supplied replacement can have additional fields.
		owner.collect.shared = _sharedHelpers.has(baseShared)
			? { publish, batch, publishBatched, publishThrottled: baseShared.publishThrottled, publishDebounced: baseShared.publishDebounced }
			: { ...baseShared, publish, batch, publishBatched };
	}
	/** @type {any} */ (owner.collect.publish)[_batchOwner] = owner;
	return owner;
}

/**
 * Commit or roll back a completed collector frame without allocating a per-call
 * `finish` closure on synchronous batches.
 * @param {any} ctx
 * @param {CollectorState} owner
 * @param {CollectorFrame} frame
 * @param {boolean} commit
 * @param {boolean} isAsync
 */
function _finishCollectBatch(ctx, owner, frame, commit, isAsync) {
	const { base } = owner;
	// Release the request and its data even if the callback started
	// background work that retains this branch's async context.
	frame.owner = null;
	if (--owner.active === 0) {
		ctx.publish = base.publish;
		if (base.shared) ctx.shared = base.shared;
		ctx.publishBatched = base.publishBatched;
	}
	if (--_activeBatches === 0 && !_disablePending) {
		_disablePending = true;
		setImmediateTimer(disableIdleCollector)?.unref?.();
	}
	const buffer = frame.buffer;
	try {
		if (!commit) return;
		const ancestor = findCollector(owner, frame.parent);
		if (ancestor) {
			for (const entry of buffer) ancestor.buffer.push(entry);
			return;
		}
		let failed = 0;
		let failure, topic;
		for (let i = 0; i < buffer.length; i++) {
			const entry = buffer[i];
			const kind = entry.kind;
			try {
				if (kind === 0) base.publish(entry.a, entry.b, entry.c, entry.d);
				else if (kind === 1) base.batch(entry.a);
				else if (kind === 2) base.publishBatched(entry.a, entry.b);
				else if (kind === 3) base.shared.publish(entry.a, entry.b, entry.c, entry.d);
				else if (kind === 4) base.shared.batch(entry.a);
				else base.shared.publishBatched(entry.a, entry.b);
			} catch (err) {
				if (failed++ === 0) { failure = err; topic = typeof entry.a === 'string' ? entry.a : entry.a[0]?.topic; }
			}
		}
		if (failed > 0) {
			if (isAsync) _reportDeferredPublish('batch', topic, failure, failed);
			throw failure;
		}
	} finally {
		buffer.length = 0;
	}
}

/**
 * The `ctx.batch(fn)` atomic collector: run `fn`, buffer every `ctx.publish`
 * it makes - across awaits - then publish them all when `fn` returns (or its
 * promise resolves), and drop them ALL when it throws (or rejects). A rejected
 * handler never leaves a partial publish trail.
 *
 * Two deliberate contrasts to document at the call site:
 * - Bare `ctx.publish` outside a collector flushes at each microtask boundary,
 *   so an `await` splits publishes into separate wire batches and a pre-await
 *   publish is already gone when a later throw happens. Inside `ctx.batch(fn)`
 *   the publishes are HELD across awaits precisely so a post-await throw can
 *   retract them - atomicity is the entire point of the collector form.
 * - The client-side `batch(fn)` shares the name and callback shape but has the
 *   opposite failure contract (each collected RPC settles independently).
 *
 * `ctx.publish`, `ctx.batch(list)`, and `ctx.publishBatched(list, options)` are
 * all collected in exact call order (list and wire-batch inputs are validated
 * and snapshotted eagerly at call time). `publishThrottled` / `publishDebounced`
 * (timer-deferred), `signal` (point-to-point), `ctx.tenant(id).publish` (an
 * explicit cross-tenant escape), and the framework-internal `_publishWire`
 * all pass through immediately - they are not broadcast side-effects of the
 * handler's own resolution.
 *
 * Buffered messages flush through the REAL publish/batch closures, so tenant
 * scoping, redaction, transform, replay routing, coalescing, invalidation, and
 * wire batching all still apply - the collector only defers, it never bypasses.
 * A nested collector commits into its nearest active ancestor on this ctx.
 * Siblings run independently, even when both close over the same ctx.
 *
 * Residual edge (accepted): a throw DURING flush (e.g. a transform throwing at
 * commit time) can leave earlier buffered messages already published - the
 * drop-before-flush guarantee covers `fn`'s own failure, which is the
 * atomicity the feature promises.
 *
 * @param {any} ctx
 * @param {(ctx: any) => any} fn
 * @param {CollectorState} owner
 */
function _collectBatch(ctx, fn, owner) {
	const { base } = owner;
	/** @type {CollectorFrame} */
	const frame = { owner, parent: _collectorScope.getStore(), buffer: [] };
	if (owner.active++ === 0) {
		ctx.publish = owner.collect.publish;
		if (base.shared) ctx.shared = owner.collect.shared;
		ctx.publishBatched = owner.collect.publishBatched;
	}
	_activeBatches++;
	let result;
	try {
		result = _collectorScope.run(frame, fn, ctx);
		if (result && typeof result.then === 'function') {
			const done = Promise.resolve(result).then(
				(value) => {
					try { _finishCollectBatch(ctx, owner, frame, true, true); } catch (err) {
						// Already reported, so a batch nobody awaits must not raise it again.
						done.catch(() => {});
						throw err;
					}
					return value;
				},
				(err) => { _finishCollectBatch(ctx, owner, frame, false, true); throw err; }
			);
			return done;
		}
	} catch (err) {
		_finishCollectBatch(ctx, owner, frame, false, false);
		throw err;
	}
	_finishCollectBatch(ctx, owner, frame, true, false);
	return result;
}

/**
 * Copy a subscriber's ctx for a background loader re-run, marked with `kind`.
 * The copy keeps what the guard and middleware attached to the original, and
 * its `batch(fn)` collects into the copy's own `publish`, so a re-run never
 * shadows the original ctx or races another re-run of the same subscriber.
 * @param {any} ctx
 * @param {'invalidateOn' | 'staleAfterMs'} kind
 */
export function _rerunCtx(ctx, kind) {
	// A re-run outlives the call that subscribed, so the call's deadline does
	// not bound it.
	const out = { ...ctx, rerun: kind, abortSignal: NEVER_ABORTED };
	// A reload spawned by a collector must publish through the underlying
	// helpers, even when it runs on that collector's async branch.
	const owner = ctx.publish?.[_batchOwner];
	if (owner?.active) {
		out.publish = owner.base.publish;
		if (owner.base.shared) out.shared = owner.base.shared;
		out.publishBatched = owner.base.publishBatched;
	}
	const listBatch = ctx.batch;
	out.batch = _makeBatch(out, arg => {
		const active = ctx.publish?.[_batchOwner];
		return active ? active.base.batch(arg) : listBatch(arg);
	});
	return out;
}

/**
 * Which server-scheduled work a context runs: 'cron' or 'alarm'. An own
 * enumerable property under a module-private symbol, so a handler's
 * `{ ...ctx, extra }` copy keeps it and nothing outside this module can set it.
 */
const _WORK_ORIGIN = Symbol('svelte-realtime.workOrigin');

/**
 * Mark a context as work the server scheduled itself.
 * @template T
 * @param {T} ctx
 * @param {'cron' | 'alarm'} origin
 * @returns {T}
 */
export function _markWorkOrigin(ctx, origin) {
	/** @type {any} */ (ctx)[_WORK_ORIGIN] = origin;
	return ctx;
}

/**
 * @param {any} ctx
 * @returns {'cron' | 'alarm' | undefined}
 */
export function _workOrigin(ctx) {
	return ctx !== null && typeof ctx === 'object' ? ctx[_WORK_ORIGIN] : undefined;
}

/**
 * Bind a wire call's admission record and deadline tick to its context.
 * @type {(ctx: LiveCallContext, conn: any, deadline: number) => void}
 */
export let _startCall;
/**
 * The call settled: unbind it and return its signal registration, if any.
 * @type {(ctx: LiveCallContext) => import('./rpc-admission.js').RpcCallSignal | null}
 */
export let _endCall;

// Capabilities belong to the stable connection platform, not the per-RPC
// requestId view. Direct calls and application copies can pass a plain ctx.
/** @type {(ctx: any) => any} */
export let _platformSource;

/**
 * The context of one operation. A class rather than a literal so every ctx
 * shares one hidden class and `abortSignal` can be an accessor on the
 * prototype: a wire call creates its controller only when the handler reads
 * the signal. Field order is the hidden class; keep it fixed. The call's
 * admission state lives in private fields, so neither `{ ...ctx }` nor
 * `Object.keys(ctx)` sees it and a copy does not keep the connection alive.
 */
export class LiveCallContext {
	#platformSource;
	/** The call's admission record while it runs, else null. */
	#conn = null;
	/** The call's deadline tick, -1 for none. */
	#deadline = -1;
	/** Shared by nested breaker attempts without retaining this context. */
	#deadlineWatch = null;
	/** The signal once read or set, else null. */
	#signal = null;
	/** @type {import('./rpc-admission.js').RpcCallSignal | null} */
	#callSignal = null;

	static {
		Object.defineProperty(this.prototype, 'lockSignal', _lockSignalAccessor);
		_platformSource = ctx => #platformSource in ctx ? ctx.#platformSource : ctx.platform;
		_startCall = (ctx, conn, deadline) => {
			ctx.#conn = conn;
			ctx.#deadline = deadline;
		};
		_endCall = (ctx) => {
			ctx.#conn = null;
			const call = ctx.#callSignal;
			ctx.#callSignal = null;
			return call;
		};
	}

	constructor(user, ws, contextPlatform, publish, cursor, scopedHelpers, sharedHelpers, helpers, skip, connectionId, requestId, platform, idempotencyKey, tenantId) {
		this.user = user;
		this.ws = ws;
		this.platform = contextPlatform;
		this.#platformSource = platform;
		this.publish = publish;
		this.cursor = cursor;
		// Same tenant namespace as ctx.publish: the deferred helpers and the
		// batch list form take a handler-supplied topic too, so they cannot be
		// the raw helper or they become the escape hatch the guard just closed.
		this.publishThrottled = scopedHelpers.publishThrottled;
		this.publishDebounced = scopedHelpers.publishDebounced;
		this.throttle = scopedHelpers.throttle;
		this.debounce = scopedHelpers.debounce;
		this.signal = helpers.signal;
		this.batch = scopedHelpers.batch;
		this.publishBatched = scopedHelpers.publishBatched;
		this.shed = helpers.shed;
		this.skip = skip;
		this.connectionId = connectionId;
		this.requestId = requestId;
		// W3C operation context and vendor-neutral span boundary projected by
		// the adapter. The context is captured for this handler while the trace
		// helper remains the shared immutable surface.
		this.traceContext = contextPlatform?.traceContext ?? null;
		this.trace = contextPlatform?.trace ?? null;
		// Clock and RNG come from the adapter platform's injectable runtime when
		// present, so a loader/handler reads the same swappable source a seeded
		// harness controls (ctx.now(), ctx.random.uuid(), etc.). Older adapters
		// and mock platforms without them fall back to the framework's own
		// runtime helpers, so the surface is always populated.
		this.now = (platform && platform.now) || runtimeNow;
		this.random = (platform && platform.random) || _runtimeRandom;
		// Hybrid logical clock for events that must order consistently across
		// workers (or across a coarse / briefly-backward wall clock). Comes
		// from the adapter platform when it projects one, so a loader/handler
		// reads the same swappable source a seeded harness controls; older
		// adapters and mock platforms fall back to the framework's own
		// runtime-backed stamp of the same {wall, logical, nodeId} shape.
		this.hlc = (platform && platform.hlc) || _localHlc;
		// Lag-compensated evaluation. The default throws with guidance; room
		// actions on a room with a `history` config shadow it with the live
		// implementation (the same shadow-and-restore pattern as ctx.publish).
		// Declared here so every ctx shares one hidden class - the shadow
		// swaps the value, never the shape.
		this.compensate = _compensateUnavailable;
		this._compensateDepth = 0;
		// Per-room alarm. Defaults throw / return-null outside an
		// alarm-enabled stream; an alarm-enabled stream/room shadows them with live
		// closures bound to the room topic (same value-swap-not-shape-change rule as
		// compensate, to keep one hidden class).
		this.setAlarm = _alarmUnavailable;
		this.getAlarm = _alarmGetUnavailable;
		this.deleteAlarm = _alarmUnavailable;
		// Set only on cron and alarm contexts (see _markWorkOrigin).
		this[_WORK_ORIGIN] = undefined;
		/** @type {string | undefined} */
		this[CALL_PATH] = undefined;
		/** @type {Function | undefined} */
		this[CALL_HANDLER] = undefined;
		this[CALL_ONE_WAY] = false;
		this[CALL_BORN] = _wrapperCount();
		this._idempotencyKey = idempotencyKey;
		// What the client says about repeats of this call, see live.idempotent.
		/** @type {{ keep?: unknown, since?: unknown, age?: unknown } | undefined} */
		this._retry = undefined;
		// Multi-tenancy. `tenantId` is the connection's server-trusted tenant (or
		// null). `_publishWire` is the raw, non-prefixing publish for framework
		// code that already holds a wire topic (presence/cursor/room-action), so it
		// never double-prefixes. `tenant(id)` returns a publisher scoped to ANOTHER
		// tenant - the explicit cross-tenant escape hatch. All three are present on
		// every ctx (value swap, not shape change) to keep one hidden class.
		this.tenantId = tenantId;
		this._publishWire = helpers.publishWire ?? helpers.publish;
		this.tenant = helpers.tenant ?? ((id) => _makeTenantScope(helpers.publishScoped || helpers.publish, id));
		this.shared = sharedHelpers;
		this[_REG_PRECHARGED] = undefined;
		// Null on a client call. A loader the framework re-runs later on a
		// subscriber's behalf carries 'invalidateOn', 'staleAfterMs' or 'derived'
		// here, so middleware can tell it apart from the call it serves.
		this.rerun = null;
	}

	get [_RPC_DISCONNECTED]() {
		// An outer wrapper may already have retired the call.
		return this.#conn?.closed ?? (this.#deadlineWatch !== null && this.#deadlineWatch.close.tick !== Infinity);
	}

	get [_RPC_DEADLINE]() {
		if (this.#conn === null || this.#deadline < 0) return null;
		return this.#deadlineWatch ??= {
			tick: this.#deadline,
			signalRead: this.#callSignal !== null,
			close: this.#conn.close ??= { tick: Infinity }
		};
	}

	/**
	 * Fires at a wire call's deadline or when its connection closes. Work
	 * outside a wire call, and a call that already settled, get a signal that
	 * never fires.
	 */
	get abortSignal() {
		if (this.#signal !== null) return this.#signal;
		if (this.#conn === null) return NEVER_ABORTED;
		this.#callSignal ??= _openCallSignal(this.#conn, this.#deadline);
		if (this.#deadlineWatch) this.#deadlineWatch.signalRead = true;
		return (this.#signal = this.#callSignal.ctrl.signal);
	}

	set abortSignal(value) {
		this.#signal = value;
	}
}

/** Build background work without resolving a missing user's tenant. */
export function _buildPersistedCtx(platform, helpers, tenantId) {
	return _markWorkOrigin(_buildCtx(null, null, platform, helpers, null, undefined, undefined, tenantId === null ? null : _validTenantId(tenantId)), 'alarm');
}

export function _buildCtx(user, ws, platform, helpers, cursor, idempotencyKey, operationRequestId, persistedTenantId) {
	return _contextOn(ws ? _resolveBasePlatform(platform) : platform, user, ws, platform, helpers, cursor, idempotencyKey, operationRequestId, persistedTenantId);
}

/**
 * What the contexts of calls share that start in the same moment on one
 * connection, such as those of a frame. Filled by the first of them.
 * @typedef {{ helpers: any, bound: any, settled: (index: number, result: any) => void }} CallGroup
 */

/**
 * The context of a call that came in on a connection. Looks at the platform
 * once, where `_getCtxHelpers` and `_buildCtx` do it twice.
 * @param {any} user @param {any} ws @param {any} platform @param {any} cursor
 * @param {string | null} [idempotencyKey] @param {string} [operationRequestId]
 * @param {CallGroup} [group]
 */
export function _callCtx(user, ws, platform, cursor, idempotencyKey, operationRequestId, group) {
	let helpers = group?.helpers;
	if (!helpers) {
		helpers = _helpersOf(_resolveBasePlatform(platform));
		if (group) group.helpers = helpers;
	}
	return _contextOn(helpers.base, user, ws, platform, helpers, cursor, idempotencyKey, operationRequestId, undefined, group);
}

/**
 * @param {any} base What `_resolveBasePlatform` says about the platform of a connection
 * @param {CallGroup} [group]
 */
function _contextOn(base, user, ws, platform, helpers, cursor, idempotencyKey, operationRequestId, persistedTenantId, group) {
	const tenancyEnabled = _isTenancyEnabled();
	let tenancy = tenancyEnabled;
	let tenantId;
	if (persistedTenantId === undefined) tenantId = tenancy ? _resolveTenant(user) : null;
	else { tenancy = true; tenantId = persistedTenantId; }
	const scopedHelpers = _getScopedHelpers(helpers, tenantId);
	const sharedHelpers = helpers.shared ?? _getSharedHelpers(helpers);
	const connectionId = ws && platform ? (platform.connectionId ?? platform.requestId) : undefined;
	const requestId = operationRequestId ?? platform?.requestId;
	// A WebSocket Platform is connection-scoped at the adapter boundary. Give
	// each handler a lightweight view whose requestId follows this operation,
	// while retaining the stable socket id for diagnostics that need both.
	// Inheritance preserves the full platform API without copying mutable state.
	let contextPlatform = platform;
	if (ws && platform) {
		const Ctor = helpers.base === base ? helpers.view : _getOperationPlatformCtor(base);
		contextPlatform = new Ctor(requestId, connectionId);
		if (base !== platform) {
			const traceCtx = platform.connectionTraceContext ?? null;
			// Untraced sockets carry null. Defining it again would double the cost of a call.
			if (traceCtx !== (base.connectionTraceContext ?? null)) {
				Object.defineProperty(contextPlatform, 'connectionTraceContext', {
					value: traceCtx,
					writable: false,
					enumerable: false,
					configurable: true
				});
			}
		}
	}
	const ctx = new LiveCallContext(
		user,
		ws,
		contextPlatform,
		// Guard `@s/` even without tenancy so app code routes shared publishes
		// explicitly through `ctx.shared.publish(...)`; `ctx._publishWire` stays
		// the raw helper for framework-internal wire topics.
		!tenancy ? helpers.publish : (tenantId ? _getScopedPublish(helpers.publishScoped || helpers.publish, tenantId) : _getUnscopedPublish(helpers.publish)),
		cursor,
		scopedHelpers,
		sharedHelpers,
		helpers,
		// Background work forces tenancy on for publish scoping, but an app without
		// a resolver keeps bare skip keys so alarms and RPC handlers share one gate.
		tenantId === null && !tenancyEnabled ? helpers.skip : scopedHelpers.skip,
		connectionId,
		requestId,
		platform,
		idempotencyKey || null,
		tenantId
	);
	// `ctx.batch(fn)` atomic-collector overload beside the list form. Assigned
	// after construction so the closure can capture the ctx instance (the
	// collector shadows THIS invocation's ctx.publish - per-call by
	// construction, so concurrent handlers never interfere); a value swap on
	// an existing slot, so the hidden class is unchanged.
	if (helpers.bindSender) helpers.bindSender(ctx, ws ?? ctx, group);
	ctx.batch = _makeBatch(ctx, ctx.batch);
	return ctx;
}
