// @ts-check
import { fatal, wireAssertionMetrics } from './shared/assert.js';
import { isPage } from './shared/merge.js';
import { ReloadEvents, _publishRows } from './server/reload-events.js';
import { _noteMissed, _numberBefore, _numbersReload, _rememberLeft, _resetLeft, _resumesFromBuffer, _storeNotice, _storedBetween, _takeLeft } from './server/reload-notices.js';
import { restartSnapshots, startSnapshots } from './server/aggregate-snapshot.js';
import {
	monotonicNow,
	wallEpoch,
	randomFloat,
	randomUuid,
	randomBytes,
	setTimer,
	setIntervalTimer,
	setImmediateTimer,
	clearTimer,
	clearIntervalTimer,
	microtask,
	effectiveTimeZone
} from './shared/runtime.js';
import { createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { taggedContextField, topicInput } from './server/topic-input.js';
import { LiveError } from './server/live-error.js';
import { _assertCheck, _assertPlainOption, _isPromised, _passed, _plainValue } from './server/plain-value.js';
import { LIVE_ERROR_BRAND, hasErrorBrand } from './shared/error-brand.js';
import { reportDeploymentFault } from './server/deployment-error.js';
import { emitOperationalEvent, formatDiagnostic } from './shared/diagnostic.js';
import { emitRuntimeFailure, reportObserverFailure } from './server/runtime-failure.js';
import { _subscribeTracked } from './server/membership.js';
import { _outsideLocks } from './server/lock-signal.js';
import { releaseSubscription } from 'svelte-adapter-uws/subscriptions';
import { _runtimeRandom, _localHlc } from './server/runtime-fallbacks.js';
import { _validPathRe, _validSegmentRe, _validUserIdReason, _MAX_USER_ID_LENGTH, _DEFAULT_MAX_ENVELOPE_DEPTH, exceedsEnvelopeDepth } from './server/validate.js';
import { resolvePlatformContract } from './server/platform-contract.js';
import { createPiiRedactor } from './server/pii-redact.js';
import {
	state,
	registry,
	registryModulePaths,
	guards,
	_topicWsCounts,
	_pendingSubscribeHooks,
	_closedWs,
	_topicStaleWatch,
	_silentTopicWatch,
	_topicCoalesce,
	_declaredCoalesce,
	_declaredCoalescePattern,
	_topicTransform,
	_declaredTransform,
	_declaredTransformPatterns,
	_otherTransformOwners,
	_topicRedact,
	_declaredRedact,
	_declaredStreamTopic,
	_topicVolatile,
	_topicInvalidationWatch,
	_ctxHelpersCache,
	_rateLimits,
	cronRegistry,
	derivedRegistry,
	effectRegistry,
	webhookOutRegistry,
	aggregateRegistry,
	_lazyQueue,
	_presenceRef,
	_derivedBySource,
	_effectBySource,
	_webhookOutBySource,
	_webhookOutById,
	_aggregateBySource,
	_aggregateByTopic,
	_watchedTopics,
	_dynamicDerivedByFn,
	_openDerived
} from './server/state.js';
import { _IS_DEV } from './server/env.js';
import { _checkOptionNames, _limitOption } from './server/option-names.js';
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from './error-registry.js';
import { _installTenantSubscribeGate, _createSubscribeHooks, _forgetGuardedTopic } from './server/subscribe-gate.js';
import { _presenceRefForTest, _clusterPresenceAcquire, _clusterPresenceRelease, _clusterPresenceList, _setMemberFields, _closeCursorPublishers, _releaseCursorPublisherTopic } from './server/presence.js';
import { _setTenantResolver, _resolveTenant, _validTenantId, _validateTenantConfig, _tenantConfigRegistry, _makeTenantScope, _tenantTopic, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _isTenancyEnabled, _validateScope, _isSharedTopic, _sharedTopic, _assertLogicalSharedTopic, _assertPublishSharedTopic, _assertNotSharedPrefix, _publishShared } from './server/tenant.js';
import { _parseCron, _cronDateParts, _cronFieldMatch } from './server/cron.js';
import { _throttles, _debounces, _throttlePublish, _debouncePublish, _skipGate, _checkPublishHelperArgs, _applyTransform, _redactOrDrop, REDACT_DROP, _resolveTransform, _holdTransforms, _resetExpected, _refreshProjectionCache, _resolveRedactor, _installRedactFamilies, _resetRedactReservations, _platformPublish, UNSEQUENCED, _flushDeferredPublishes } from './server/publish-helpers.js';
import { _resetNoiseBlockCache } from './server/differential-privacy.js';
import { _invalidateAggregateGeneration, _configureAggregateGeneration, _bootstrapAggregateGeneration, _assertAggregateGenerationConfiguration, _captureAggregateCoordinator, _recheckAggregateGenerationOnRestore, _dropGenerationWait, _dropGenerationWaits } from './server/aggregate-generation.js';
import { _resolveHistoryConfig, _createHistoryStore, _freezeSnapshot, _compensateUnavailable } from './server/history-compensation.js';
import { createTopicInference } from './server/topic-inference.js';
import { ORDERED, _reportUnorderedStream } from './server/worker-sequence.js';
import { WRAPPED_FOR_REPLAY, _resetReplayRouting, _declareReplayTopic, _enableOwnerReplay, _inspectReplayOwners, _noteReplayStream, _checkReplayFamilies, _installReplayFamilies, _forgetUnresolvedReplay } from './server/replay-routing.js';
import { _configureTopicMetadata, topicFamily } from './server/topic-reservations.js';
import { _createTopicOwner, _addTopicOwner, _removeTopicOwner, _clearTopicOwners, _retireTopicOwners, _finishTopicOwners, _restoreTopicOwners, _ownerCoverage } from './server/topic-owners.js';
import { _recordRpcMetrics, _rpcClosedSockets, installMetrics } from './server/metrics.js';
import { _shouldShed, _resetAdmission, installAdmission } from './server/admission.js';
export { PRESSURE_REASONS } from './server/admission.js';
export { BACKGROUND_METRICS } from './server/background-metrics.js';
import { _getAuthenticatedId, _isIdentityValue, _resetUnusableIdWarning, _scalarId } from './server/identity.js';
export { getIdentityKey, _getIdentityKey } from './server/identity.js';
import { installRevoke, configureRevocation, REVOCATION_CLOSE_CODE, REVOCATION_REASONS,
	_resumeRevocationChannels, _deregisterRevocationConnection, _resetRevocationRegistry } from './server/revoke.js';
export { configureRevocation, REVOCATION_CLOSE_CODE, REVOCATION_REASONS, _resetRevocationRegistry };
import { _recordStreamAdmission, _takeStreamAdmission } from './server/stream-admission.js';
import { _resetIdempotencyStore, _resetLock, installIdempotency, workerIdempotencyStore } from './server/idempotency.js';
import { installPush, pushHooks, _openPushConnection, _resetPushRegistry, _stopRegistryCheck } from './server/push.js';
import { installRateLimit, _consumeRateLimitBucket, _resolveRegistryRateLimit, _rateLimitConfig, _closeRateLimitGuest } from './server/rate-limit.js';
import { _assertMergeStrategy, _assertRpcWrapperTarget, _assertStreamLoaderTransport, _copyUploadMeta, _exportOf, _handlerOf, _hasNestedStream, _isOwnLayer, _made, _markLayer, _nthName, _routeLimit, _routeWrapperOf, _setExport, _setRouteWrapper, _shownRouteWrapper, HANDLER, ROUTE_WRAPPER } from './server/stream-declaration.js';
import { CALL_PATH, ON_CALL_REFUSED } from './server/registration.js';
export { _resetRateLimits } from './server/rate-limit.js';
import { _setBus, _getBus, _startSignalRouting, _stopSignalRouting, _followSignal, _closeSignals } from './server/bus.js';
import { _createFlagCell, _storeFlag } from './server/flag-value.js';
import { startWatcherSources, stopWatcherSources, refreshWatcherSources, releaseWatcherSource } from './server/watcher-sources.js';
import { _publishTransformedAndRedacted, _getCtxHelpers, _flushWaiting, _buildCtx, _rerunCtx, installCtx } from './server/ctx.js';
import { _releaseEnumVisibility, _closeEnumVisibility } from './server/rooms-gate.js';
import { _pruneWatchedTopic, _unwatchDerived, _reopenDerived, _stopDerivedEntry, _stopEffectEntry, _ensureWrap, _noteInitWireArmed, _maybeLateActivate, _computeAggregateState, _createAggregateState, _copyAggregateState, _computeWindowState, _publishWindow, _warnAggregateWindowFailure, _rollTumblingWindow, _TUMBLE_LEAD_MS, _deliverEarly, _deliverRestored, installReactive, _dropHeld, _forgetWatchedTopic } from './server/reactive.js';
import { _validateLaneTimeout } from './server/work-lane.js';
import { _crdtLoadError, _setCrdtRuntime, _resetCrdt, _crdtRegister, _drainCrdtOnClose, _crdtCurrentConfigs, _saveDocsOnShutdown, installCrdt } from './server/crdt.js';
import { _smoothLoadError, _setSmoothRuntime, _resetSmooth, _setSmoothSpecifierForTest, _smoothRegister, _drainSmoothOnClose, _smoothTopics, _smoothDropForReload, _smoothRestoreForReload, _smoothLiteralTopics, installSmooth } from './server/smooth.js';
import { _reportEarlyLost } from './server/early-events.js';
import { _queueLazy, _queuePolicy, _startPolicies, _startReloadedPolicies, _untilInitEnds, _whenPoliciesLoaded, _snapshotPolicies, _resetPolicies, _loadPolicies, _resolveAllLazy, _isLazyResolved, _resetLazy, _snapshotLazyQueue, installLazy, _setAfterLazyResolve, _beginHmrReload as _beginReload, _isHmrReloading, _loadForEvents, _waitForHmrReload, __holdForInit, __holdForServerInit, __expectServerInit } from './server/lazy.js';
export { __holdForInit, __holdForServerInit, __expectServerInit };
export { __importLive } from './server/lazy.js';
export { _isHmrReloading };
export function _beginHmrReload(timeoutMs) {
	const finish = _beginReload(timeoutMs);
	return () => {
		finish();
		if (_isHmrReloading()) return;
		_holdTransforms(null);
		_finishTopicOwners();
		refreshWatcherSources();
		// The load for open views gives up when a reload takes too long.
		if (_openDerived.size > 0) _loadForEvents();
	};
}
import { _MAX_TIMER_DELAY_MS, validateFunctionTimeout } from './shared/function-timeout.js';
import { __registerCron, setCronPlatform, _captureCronPlatform, configureCron, _clearCron, _tickCron, onCronError, _ensureCronInterval, _getCronLeader, _cronTimerActive, _stopCronScheduler, _resumeCronScheduler, _restoreCronEntry, _removeCronRegistration } from './server/cron-engine.js';
import { _startTopicBroadcast } from './server/topic-broadcast.js';
export { __registerCron, setCronPlatform, configureCron, _clearCron, _tickCron, onCronError };
export { setOperationalEventSink, emitOperationalEvent } from './shared/diagnostic.js';
export { sourceGap } from './server/source-gap.js';
import { configureAlarm, _resetAlarms, _resumeAlarms, _stopAlarmPoll, installAlarms } from './server/alarm.js';
export { configureAlarm, _resetAlarms };
import { normalizeProtocolPolicy } from './server/protocol-policy.js';
import { configureForget, _resetForget, installForget, listForgetJobs, resumeForgetJobs, abandonForgetJob, _stopForgetTimers, _restartForgetTimers } from './server/forget.js';
export { startForgetCluster } from './server/forget.js';
export { createRedisDocAdmissionStore } from './server/doc-store-redis.js';
export { createRedisForgetClusterStore } from './server/forget-cluster-redis.js';
import { createForgetJobStore } from './server/forget-jobs.js';
export { configureForget, _resetForget, listForgetJobs, resumeForgetJobs, abandonForgetJob, createForgetJobStore };
import { configureRpc, _validateRouteConcurrent, _openRpcConnection, _closeRpcConnection, _rpcRoute, RPC_ROUTE } from './server/rpc-admission.js';
export { configureRpc };
import { onShutdown, _onPlatformShutdown, _runShutdown, _runDispose, _installLifecycle, _resetLifecycle, _isShuttingDown, _activateLifecyclePlatform, _isRetiredLifecycleInit, _beginLifecycleGeneration } from './server/lifecycle.js';
import { _shutdownRoomInstances } from './server/room-instances.js';
import { _finishWork } from './server/stop-work.js';
export { onShutdown, _resetLifecycle };
import { introspect } from './server/introspect.js';
export { introspect };
import { _createAdminHandler } from './server/admin.js';
// Bind framework-internal background teardown (cron scheduler + stale-reload
// watchdogs) into the graceful-shutdown drain. One-way: lifecycle never imports
// cron-engine / server.js, so this avoids an import cycle.
_installLifecycle(_stopBackgroundWork, platform => {
	_resumeCronScheduler(platform);
	_restartForgetTimers();
	_resumeAlarms();
	for (const [topic, entry] of _topicStaleWatch) _armStaleWatch(topic, entry, entry.staleAfterMs);
	for (const entry of aggregateRegistry.values()) restartSnapshots(entry);
}, _invalidateRpcLanes, _shutdownRoomInstances, () => { _reportEarlyLost(); _dropGenerationWaits(); _stopRegistryCheck(); }, _saveDocsOnShutdown, _finishWork, _flushDeferredPublishes);
export { _smoothLoadError, _setSmoothRuntime, _resetSmooth, _setSmoothSpecifierForTest };
import { _armSilentTopicWatch, _disarmSilentTopicWatch, _resetSilentTopicWarning, _activatePublishRateWarning, _resetPublishRateWarning, installDevWarnings } from './server/dev-warnings.js';
import { _drainUploadsOnClose, _drainUploadsForTest, _resetUploadAutoDiscovery, installUpload } from './server/upload.js';
import { _breakerRegister, _cancelRetry, _retriesFailure, _runTracked, _scheduleRetry, _trackFallback, installBreaker } from './server/breaker.js';
import { _checkSharedDeadLetters, _webhookRegister, _webhooksOutboundRegister, configureWebhooks, getDeadLetter, replayDeadLetter } from './server/webhooks.js';
import { createDeadLetterStore } from './server/dead-letter.js';
export { configureWebhooks, getDeadLetter, replayDeadLetter, createDeadLetterStore };
import { _multiplayerRegister, installMultiplayer } from './server/multiplayer.js';
import { _roomRegister, installRoom } from './server/room.js';
import { _flagRegister, _derivedRegister, _configureDynamicDerived, _effectRegister, _aggregateRegister, installReactiveFamilies } from './server/reactive-families.js';
import { handleRpc, _runGuard, _unknownPathReply, guard, __directCall, message, createMessage, installDispatch, _clearLoadFailureReports, _invalidateRpcLanes, _bindIngressRpcPolicy, _registerFixedMessageAlias, _registerPayloadHandler, _resolveWhenLoaded, _whenAllLoaded, _dropLoadingCalls } from './server/dispatch.js';
export { handleRpc, guard, __directCall, message, createMessage };
installDispatch({ isLazyResolved: _isLazyResolved, isHmrReloading: _isHmrReloading, trackStreamSub: _trackStreamSub, rollbackStreamSubscribe: _rollbackStreamSubscribe, abandonStreamAdmission: _abandonStreamAdmission, streamReleaseGeneration: _streamReleaseGeneration, registerStaleWatch: _registerStaleWatch, registerInvalidationWatch: _registerInvalidationWatch, watchLoad: _watchLoad, resolveRegistryEntry: _resolveRegistryEntry, resolveGuard: _resolveGuard, hasModuleGuard: (/** @type {string} */ path) => guards.has(path) && guards.get(path) !== _noModuleGuard, resolveAllLazy: _resolveAllLazy, runWithMiddleware: _runWithMiddleware, hasMiddleware: () => _globalMiddleware.length > 0, validate: _validate, callTopicFn: _callTopicFn, applyInitTransform: _applyTransform });
installAlarms({ resolveRegistryEntry: _resolveRegistryEntry });
export { _resetUploadAutoDiscovery };
export { _armSilentTopicWatch, _resetSilentTopicWarning, _activatePublishRateWarning, _resetPublishRateWarning };
export { _crdtLoadError, _setCrdtRuntime, _resetCrdt };
export { pushHooks, _resetPushRegistry };
export { _resetIdempotencyStore, _resetLock, workerIdempotencyStore };
export { _getAuthenticatedId, _resetUnusableIdWarning };
export { _resetAdmission };
export { WRAPPED_FOR_REPLAY, _resetReplayRouting };
export { assert, fatal, setFatalSink, resetFatalSink, getAssertionCounters, _resetAssertCounters } from './shared/assert.js';
export { colorForKey, hueForKey } from './shared/color.js';
import { createShortCode } from './shared/short-code.js';
import { _report } from './server/reporter.js';
import { configureDeliveryAuthorization, ensureDeliveryAuthorization, guardDeliveryAuthorization, abandonDeliveryAuthorization, forgetDeliverySubscription } from './server/delivery-authorization.js';
export { LiveError };
export { _presenceRefForTest, _clusterPresenceAcquire, _clusterPresenceList, _setMemberFields, _closeCursorPublishers };

// The deterministic shared RNG the smooth simulation seeds per command, re-exported
// so app/game code can draw the same reproducible randomness outside `apply` (world
// generation, spawns, deterministic tests) without importing the adapter subpath.
export { createSharedRandom } from 'svelte-adapter-uws/plugins/smooth/random';

/**
 * Serve the history of a topic from a store of your own. `authorizeReplay` of
 * the adapter, whose replay plugin loads with the first call.
 * @param {any} ws @param {string} topic @param {any} platform @param {any} reqIdOrCallback @param {any} [maybeCallback]
 * @returns {Promise<any>}
 */
export async function authorizeReplay(ws, topic, platform, reqIdOrCallback, maybeCallback) {
	// The name is written out, so that a build that bundles the adapter takes the
	// plugin along. An alias leads to another adapter.
	const replay = await import('svelte-adapter-uws/plugins/replay');
	return replay.authorizeReplay(ws, topic, platform, reqIdOrCallback, maybeCallback);
}

/** One-time dev warning when shortCodes() runs without a configured secret. */
let _shortCodesSecretWarned = false;

/**
 * Mint unguessable, sequential-free short codes from a monotonic counter - the
 * companion to room enumeration for join-by-code and share-link rooms. An app
 * that keys rooms by a sequential id hands out `codes.encode(id)` as the public
 * code and recovers the id with `codes.decode(code)`, so a scanner cannot walk
 * the id space (`?room=1`, `?room=2`, ...) to find or address rooms it was not
 * given a code for. Bijective (collision-free, no lookup table), reversible with
 * your secret, and deterministic across replicas.
 *
 * Pair it with a room `guard`: a code is a hard-to-guess handle, not proof of
 * authorization - `decode` is total over the code space, so validate the
 * decoded id against your store exactly as you would any client-supplied id.
 *
 * @param {{ secret?: string, length?: number, rounds?: number }} [config]
 *   - `secret`: the operator key. STRONGLY recommended: it makes codes stable
 *     across restarts and identical across cluster instances, and it is what
 *     makes the codes unguessable. Without it a per-process random key is used
 *     (fine for a single dev instance; codes then change on restart and differ
 *     per instance) and a one-time dev warning fires.
 *   - `length`: code length in Base62 chars (fixed, zero-padded). Default 6
 *     (~56.8 billion codes); max 8.
 *   - `rounds`: Feistel rounds. Default and MINIMUM 4 - each round mixes one
 *     32-bit round key, so fewer rounds cap the effective key space at about
 *     2^32 per round regardless of how strong `secret` is.
 * @returns {{ encode: (n: number) => string, decode: (code: string) => number | null, length: number, space: number }}
 */
export function shortCodes(config) {
	const cfg = config || {};
	/** @type {Uint8Array} */
	let seed;
	if (typeof cfg.secret === 'string' && cfg.secret.length > 0) {
		// 256 bits of key material: HMAC-SHA256 of the operator secret. Squashing
		// the secret to a 32-bit seed (the old fnv1a32 derivation) lets one known
		// (id, code) pair recover the key by offline brute force in seconds.
		seed = createHmac('sha256', cfg.secret).update('svelte-realtime short-code').digest();
	} else {
		if (cfg.secret !== undefined && cfg.secret !== null) {
			throw new Error('[svelte-realtime] shortCodes({ secret }): must be a non-empty string');
		}
		seed = randomBytes(32); // determinism-allow: per-process CSPRNG key for the no-secret default (codes are documented to change on restart); never used when an operator secret is set
		if (_IS_DEV && !_shortCodesSecretWarned) {
			_shortCodesSecretWarned = true;
			console.warn(
				'[svelte-realtime] shortCodes() called without a secret: using a per-process random key.\n' +
				'  Codes will change on restart and differ across cluster instances until you set one.\n' +
				'  Pass a stable operator secret:  shortCodes({ secret: process.env.CODE_SECRET })\n' +
				'  See: https://svti.me/short-codes'
			);
		}
	}
	return createShortCode({ length: cfg.length, seed, rounds: cfg.rounds });
}

const textDecoder = new TextDecoder();

// - Bounded-by-default capacity caps (server side) -------------------------
// Every per-process Map / Set with caller-driven growth is bounded. Numbers
// are deliberately generous - far above any healthy single-instance workload
// - so they catch obvious bugs (subscribe-leak, register-without-deregister)
// without biting real apps. Saturation behavior is one of:
//
//   REJECT      caller gets an explicit error or a silent skip
//   WARN-ONLY   logs once per category; map keeps growing because eviction
//               would corrupt routing
//   FIFO-EVICT  drops oldest insertion-order entries; safe for dedup state
//               where re-warn or duplicate is acceptable
//
// Existing caps not re-declared here (already enforced at their sites):
//   _RATE_LIMIT_MAX        5000    REJECT after stale-sweep (per-identity)
//   _THROTTLE_DEBOUNCE_MAX 5000    fall-back to direct publish (per-key)
//   idempotency maxEntries 10000   FIFO 10% (in-process result store)
//
// See docs/capacity.md for the full taxonomy.

/** Max tracked connections in the per-process revocation and push registry. Warns once and closes further identified connections with code `1013` (`revocation_registry_full`) until existing connections close. Matches the cluster-scale convention from svelte-adapter-uws-extensions (`MAX_REGISTRY_SESSIONS_PER_INSTANCE`). */
export const MAX_PUSH_REGISTRY = 10_000_000;

/** Threshold for the per-process topic-subscribers index. WARN-ONLY: the map keeps growing because eviction would corrupt subscribe / unsubscribe routing. Surfaces a structured warning the first time the threshold is crossed. Matches svelte-adapter-uws `TOPIC_SEQS_WARN_THRESHOLD`. */
export const TOPIC_WS_COUNTS_WARN_THRESHOLD = 1_000_000;

/** Max distinct topics in the dev-mode silent-topic warning dedup. FIFO-evict on cap: dropping the oldest entry just lets that topic re-warn on its next over-threshold subscribe. Matches svelte-adapter-uws `PUBLISH_WARN_DEDUP_MAX`. */
export const SILENT_TOPIC_WARN_DEDUP_MAX = 1_000_000;

/** Max distinct topics in the dev-mode publish-rate warning dedup. FIFO-evict on cap: dropping the oldest entry just lets that topic re-warn on its next sample tick. Matches svelte-adapter-uws `PUBLISH_WARN_DEDUP_MAX`. */
export const PUBLISH_RATE_WARN_DEDUP_MAX = 1_000_000;

/** Max distinct (user, room) pairs the in-memory presence-ref map holds. FIFO-evict graces first, then WARN-then-skip on cap: new joiners don't get registered, so they're invisible in any subscriber's roster until existing entries clear. Matches the per-process safety-net convention used by the other caps in this section. `platform.redis` shares the roster across instances; each worker still tracks its own members here. */
export const MAX_PRESENCE_REF = 1_000_000;

// Seed the mutable cap shadows on the shared state holder from the public
// `export const` caps above (the canonical defaults). Tests lower them via
// `_setCapsForTest` for fast saturation; production never touches them.
state.maxPushRegistry = MAX_PUSH_REGISTRY;
state.topicWsCountsWarnThreshold = TOPIC_WS_COUNTS_WARN_THRESHOLD;
state.silentTopicWarnDedupMax = SILENT_TOPIC_WARN_DEDUP_MAX;
state.publishRateWarnDedupMax = PUBLISH_RATE_WARN_DEDUP_MAX;
state.maxPresenceRef = MAX_PRESENCE_REF;

/**
 * Override capacity caps for testing. Pass any subset of the cap names
 * (omit `MAX_` / `_THRESHOLD` / `_MAX` suffix; use `pushRegistry`,
 * `topicWsCountsWarn`, `silentTopicWarnDedup`, `publishRateWarnDedup`,
 * `presenceRef`). Pair with `_resetCapsForTest()` in afterEach.
 * @internal
 * @param {{ pushRegistry?: number, topicWsCountsWarn?: number, silentTopicWarnDedup?: number, publishRateWarnDedup?: number, presenceRef?: number }} overrides
 */
export function _setCapsForTest(overrides) {
	if (overrides.pushRegistry !== undefined) state.maxPushRegistry = overrides.pushRegistry;
	if (overrides.topicWsCountsWarn !== undefined) state.topicWsCountsWarnThreshold = overrides.topicWsCountsWarn;
	if (overrides.silentTopicWarnDedup !== undefined) state.silentTopicWarnDedupMax = overrides.silentTopicWarnDedup;
	if (overrides.publishRateWarnDedup !== undefined) state.publishRateWarnDedupMax = overrides.publishRateWarnDedup;
	if (overrides.presenceRef !== undefined) state.maxPresenceRef = overrides.presenceRef;
	if (overrides.uploadPendingMaxAggregate !== undefined) state.UPLOAD_PENDING_MAX_AGGREGATE = overrides.uploadPendingMaxAggregate;
}

/**
 * Restore capacity caps to their default values.
 * @internal
 */
export function _resetCapsForTest() {
	state.maxPushRegistry = MAX_PUSH_REGISTRY;
	state.topicWsCountsWarnThreshold = TOPIC_WS_COUNTS_WARN_THRESHOLD;
	state.silentTopicWarnDedupMax = SILENT_TOPIC_WARN_DEDUP_MAX;
	state.publishRateWarnDedupMax = PUBLISH_RATE_WARN_DEDUP_MAX;
	state.maxPresenceRef = MAX_PRESENCE_REF;
	state.presenceRefWarnFired = false;
	state.UPLOAD_PENDING_MAX_AGGREGATE = 64 * 1024 * 1024;
	state.pendingUploadBytes = 0;
}

/** @type {Set<Function>} Streams with onUnsubscribe hooks (for iterating static matches in close) */
const _streamsWithUnsubscribe = new Set();

/** Topic factories that have already reported REALTIME-ERR-TOPIC-FACTORY-CTX. */
const _topicFactoryFaultReported = new WeakSet();
/** Cached parameter-list metadata for topic factories (populated only on error paths). */
const _topicFactoryArity = new WeakMap();
/** Depth counter suppressing fault reports during best-effort probes (e.g. `.load()`). */
let _suppressTopicFactoryReport = 0;

const _UNDEFINED_SEGMENT_RE = /(^|[^\w$])undefined([^\w$]|$)/;
const _NAN_SEGMENT_RE = /(^|[^\w$])NaN([^\w$]|$)/;

const _topicNames = new WeakMap();
const _topicProbeValues = new WeakMap();
const _topicToken = Object.freeze({
	get text() {
		const name = _topicNames.get(this);
		if (typeof name !== 'string') throw new TypeError('Invalid live.topic substitution');
		return name;
	}
});

/**
 * Skip a JS string, template literal, or comment starting at `i` in `src`.
 * Returns the index of the closing character, or `-1` if `src[i]` is code.
 * @param {string} src
 * @param {number} i
 * @returns {number}
 */
function _skipJsNonCode(src, i) {
	const ch = src[i];
	if (ch === "'" || ch === '"' || ch === '`') {
		for (let j = i + 1; j < src.length; j++) {
			if (src[j] === '\\') { j++; continue; }
			if (ch === '`' && src[j] === '$' && src[j + 1] === '{') {
				let depth = 1;
				j += 2;
				while (j < src.length && depth > 0) {
					const inner = _skipJsNonCode(src, j);
					if (inner >= 0) { j = inner + 1; continue; }
					if (src[j] === '{') depth++;
					else if (src[j] === '}') depth--;
					j++;
				}
				j--;
				continue;
			}
			if (src[j] === ch) return j;
		}
		return src.length - 1;
	}
	if (ch === '/' && src[i + 1] === '/') {
		const nl = src.indexOf('\n', i + 2);
		return nl < 0 ? src.length - 1 : nl;
	}
	if (ch === '/' && src[i + 1] === '*') {
		const end = src.indexOf('*/', i + 2);
		return end < 0 ? src.length - 1 : end + 1;
	}
	return -1;
}

/**
 * Inspect a topic factory's declared parameters lazily on the error path so
 * rest and default parameters (which JS `fn.length` omits) are attributed
 * accurately between client arguments and server factory bugs. Zero cost on
 * the happy path.
 * @param {Function} fn
 * @returns {{ takesClientArgs: boolean, requiredClientArgs: number, hasRest: boolean }}
 */
function _inspectTopicFactory(fn) {
	const cached = _topicFactoryArity.get(fn);
	if (cached) return cached;
	let info;
	try {
		const src = Function.prototype.toString.call(fn).trim();
		if (src.includes('[native code]')) {
			info = { takesClientArgs: fn.length >= 2, requiredClientArgs: Math.max(0, fn.length - 1), hasRest: false };
		} else {
			// Check for an unparenthesized single-identifier arrow: `x => ...` or `async x => ...`.
			const bareArrow = /^(?:async\s+)?[\w$]+\s*=>/.test(src);
			if (bareArrow) {
				info = { takesClientArgs: false, requiredClientArgs: 0, hasRest: false };
			} else {
				const open = src.indexOf('(');
				if (open < 0) {
					info = { takesClientArgs: fn.length >= 2, requiredClientArgs: Math.max(0, fn.length - 1), hasRest: false };
				} else {
					let depth = 1;
					let close = -1;
					for (let i = open + 1; i < src.length; i++) {
						const skip = _skipJsNonCode(src, i);
						if (skip >= 0) { i = skip; continue; }
						const ch = src[i];
						if (ch === '(') depth++;
						else if (ch === ')') {
							depth--;
							if (depth === 0) { close = i; break; }
						}
					}
					if (close < 0) {
						info = { takesClientArgs: fn.length >= 2, requiredClientArgs: Math.max(0, fn.length - 1), hasRest: false };
					} else {
						const paramsStr = src.slice(open + 1, close);
						const params = [];
						let pDepth = 0;
						let segStart = 0;
						for (let i = 0; i < paramsStr.length; i++) {
							const skip = _skipJsNonCode(paramsStr, i);
							if (skip >= 0) { i = skip; continue; }
							const ch = paramsStr[i];
							if (ch === '(' || ch === '{' || ch === '[') pDepth++;
							else if (ch === ')' || ch === '}' || ch === ']') pDepth--;
							else if (ch === ',' && pDepth === 0) {
								const part = paramsStr.slice(segStart, i).trim();
								if (part) params.push(part);
								segStart = i + 1;
							}
						}
						const tail = paramsStr.slice(segStart).trim();
						if (tail) params.push(tail);
						let hasRest = false;
						let requiredClientArgs = 0;
						for (let idx = 0; idx < params.length; idx++) {
							const p = params[idx];
							if (p.startsWith('...')) { hasRest = true; continue; }
							if (idx === 0) continue;
							// A client param is required when it has no top-level `=` default initializer.
							let hasDefault = false;
							let d = 0;
							for (let j = 0; j < p.length; j++) {
								const skip = _skipJsNonCode(p, j);
								if (skip >= 0) { j = skip; continue; }
								const ch = p[j];
								if (ch === '(' || ch === '{' || ch === '[') d++;
								else if (ch === ')' || ch === '}' || ch === ']') d--;
								else if (ch === '=' && d === 0 && p[j + 1] !== '>') { hasDefault = true; break; }
							}
							if (!hasDefault) requiredClientArgs++;
						}
						info = {
							takesClientArgs: params.length >= 2 || hasRest,
							requiredClientArgs,
							hasRest
						};
					}
				}
			}
		}
	} catch {
		info = { takesClientArgs: fn.length >= 2, requiredClientArgs: Math.max(0, fn.length - 1), hasRest: false };
	}
	_topicFactoryArity.set(fn, info);
	return info;
}

/**
 * Refuse a server-blamed topic-factory fault with `INTERNAL_ERROR`, reporting
 * `REALTIME-ERR-TOPIC-FACTORY-CTX` through `rpc.execution.non-live-error` at
 * most once per factory declaration so steady traffic cannot flood server logs.
 *
 * @param {Function} fn
 * @param {string} detail
 * @param {boolean} report
 * @returns {never}
 */
function _throwTopicFactoryFault(fn, detail, report) {
	if (report && _suppressTopicFactoryReport === 0 && !_topicFactoryFaultReported.has(fn)) {
		_topicFactoryFaultReported.add(fn);
		throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.TOPIC_FACTORY_CTX, detail));
	}
	throw new LiveError('INTERNAL_ERROR', 'Internal server error');
}

/**
 * Call a topic factory (`live.stream`, `live.channel`, `live.room`,
 * `live.multiplayer`, `live.doc`/`live.map`/`live.array`, `live.smooth`). A
 * factory is always called as `fn(ctx, ...args)`: nothing in the client's
 * frame (how many arguments, of what kind) and nothing about the factory (what
 * its first parameter is called, which a minified build renames) changes what
 * sits in the ctx slot. Arguments beyond the factory's parameters are ignored,
 * as JavaScript does, so a loader may take more stream arguments than its
 * topic factory.
 *
 * Returning `ctx` directly or resolving a topic with `"[object Object]"`, a
 * standalone unverified `"undefined"`, `"null"` or `"NaN"` segment is refused
 * in both development and production. When the bad segment comes from client
 * input (missing required argument, object/bad-value argument), the client
 * receives `INVALID_REQUEST` with no server fault report; otherwise the fault
 * belongs to the factory declaration and answers `INTERNAL_ERROR`, reporting
 * `REALTIME-ERR-TOPIC-FACTORY-CTX` once per declaration.
 *
 * @param {Function} fn
 * @param {any} ctx
 * @param {any[]} args
 * @param {boolean} [report]
 * @returns {any}
 */
function _callTopicFn(fn, ctx, args, report = true) {
	let result;
	if (!report) _suppressTopicFactoryReport++;
	try {
		switch (args.length) {
			case 0: result = fn(ctx); break;
			case 1: result = fn(ctx, args[0]); break;
			case 2: result = fn(ctx, args[0], args[1]); break;
			default: result = fn(ctx, ...args);
		}
	} finally {
		if (!report) _suppressTopicFactoryReport--;
	}
	// Most topics need no provenance inspection. Scan for the two possible
	// uppercase markers and the two lowercase coercions before resolving them.
	if (typeof result === 'string' && !result.includes('N') && !result.includes('[') &&
		!/undefined|null/.test(result)) return result;
	return _checkTopicResult(fn, ctx, args, result, report);
}

/** @param {Function} fn @param {any} ctx @param {any[]} args @param {any} result @param {boolean} report */
function _checkTopicResult(fn, ctx, args, result, report) {
	if (typeof result === 'object' && result !== null && _topicNames.has(result)) {
		const name = _topicNames.get(result);
		if (typeof name === 'string') return name;
		if (!taggedContextField(fn, name) && _inspectTopicFactory(fn).takesClientArgs) throw new LiveError('INVALID_REQUEST', 'A topic argument must resolve to a string, a finite number or a boolean');
		_throwTopicFactoryFault(fn, '; a topic template substitution must be a string, a finite number or a boolean', report);
	}
	if (result === ctx && ctx !== null && typeof ctx === 'object') {
		_throwTopicFactoryFault(fn, '; the factory returned ctx instead of a string; write it as (ctx, ...args) => topic', report);
	}
	if (typeof result !== 'string') {
		throw new LiveError('INVALID_REQUEST',
			'Topic function must return a string, got ' + (_isPromised(result) ? 'Promise (topic functions must not be async)' : typeof result)
		);
	}
	const objectMarker = result.includes('[object Object]');
	const missing = result.includes('undefined') && _UNDEFINED_SEGMENT_RE.test(result);
	const nan = result.includes('NaN') && _NAN_SEGMENT_RE.test(result);
	if (!objectMarker && !missing && !nan && !result.includes('null')) return result;
	const input = topicInput(fn, ctx, args, result);
	if (input === 'valid') return result;
	if (input === 'client') throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
	if (input !== 'unknown') {
		const problem = input === 'object' ? '"[object Object]"' : input === 'undefined' ? 'an "undefined" segment' : input === 'NaN' ? 'a "NaN" segment' : 'a null field';
		_throwTopicFactoryFault(fn, '; resolved topic contains ' + problem + '; check the context field used to build the topic', report);
	}
	if (objectMarker) {
		const info = _inspectTopicFactory(fn);
		if (info.takesClientArgs) {
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if ((arg !== null && (typeof arg === 'object' || typeof arg === 'function')) ||
					(typeof arg === 'string' && arg.includes('[object Object]'))) {
					throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
				}
			}
		}
		_throwTopicFactoryFault(fn, '; resolved topic contains "[object Object]"; write it as (ctx, ...args) => topic', report);
	}
	if (missing) {
		const info = _inspectTopicFactory(fn);
		if (info.takesClientArgs) {
			if (args.length < info.requiredClientArgs || (info.hasRest && args.length === 0)) {
				throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
			}
			for (const arg of args) {
				if (arg == null || typeof arg === 'object' || (typeof arg === 'string' && arg.includes('undefined'))) {
					throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
				}
			}
		}
		_throwTopicFactoryFault(fn, '; resolved topic contains an "undefined" segment; check the context field or client argument used to build the topic', report);
	}
	if (nan) {
		const info = _inspectTopicFactory(fn);
		if (info.takesClientArgs) {
			if (args.length < info.requiredClientArgs || (info.hasRest && args.length === 0)) {
				throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
			}
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if ((typeof arg === 'number' && Number.isNaN(arg)) ||
					(typeof arg === 'string' && (arg.trim() === '' || arg.includes('NaN') || Number.isNaN(Number(arg)))) ||
					arg === null ||
					arg === undefined ||
					typeof arg === 'boolean' ||
					typeof arg === 'object' ||
					typeof arg === 'function') {
					throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
				}
			}
		}
		_throwTopicFactoryFault(fn, '; resolved topic contains a "NaN" segment; check the input to the numeric conversion used to build the topic', report);
	}
	if (/(^|[^\w$])null(?=[^\w$]|$)/.test(result)) {
		if (_inspectTopicFactory(fn).takesClientArgs && args.includes(null)) {
			throw new LiveError('INVALID_REQUEST', 'Topic arguments resolved to an invalid topic');
		}
		_throwTopicFactoryFault(fn, '; resolved topic contains an unverified null segment; check the input before converting it to text', report);
	}
	return result;
}

/**
 * Per-socket stream ownership. Maps ws -> topic -> [{fn, count}].
 * Each entry tracks a logical stream subscription with its hook function and refcount.
 * Used for gauge tracking, onUnsubscribe dispatch, and rollback.
 * @type {WeakMap<object, Map<string, Array<{fn: Function, count: number, tenantId: string | null, user: any}>>>}
 */
const _wsStreamOwners = new WeakMap();

/** One-shot flag for the TOPIC_WS_COUNTS_WARN_THRESHOLD warning. Reset by `_resetTopicWsCounts`. */
let _topicWsCountsWarnFired = false;

/** @type {Array<(ctx: any, next: () => Promise<any>) => Promise<any>>} */
const _globalMiddleware = [];

/** Stands first in the chain after a live module with middleware failed to load. */
const _refuseEveryCall = async () => {
	throw new LiveError('UNAVAILABLE', 'The server could not load a check that runs before every call');
};

function _refuseCalls() {
	if (_globalMiddleware[0] !== _refuseEveryCall) _globalMiddleware.unshift(_refuseEveryCall);
}

/** How many live modules are loading because of a call into them. */
let _routesLoading = 0;
let _lateMiddlewareReported = false;

/**
 * Copy stream metadata from a source function to a wrapper.
 * Only source for all metadata properties - add new fields here.
 * @param {any} target
 * @param {any} source
 */
function _copyStreamMeta(target, source) {
	target.__isStream = source.__isStream;
	target.__isLive = source.__isLive;
	if (source.__deprecated) target.__deprecated = source.__deprecated;
	target.__streamTopic = source.__streamTopic;
	target.__streamOptions = source.__streamOptions;
	if (source.__streamScope) target.__streamScope = source.__streamScope;
	if (source.__roomSelf) target.__roomSelf = source.__roomSelf;
	if (source.__replay) target.__replay = source.__replay;
	if (source.__delta) target.__delta = source.__delta;
	if (source.__isPiped) target.__isPiped = true;
	if (source.__onSubscribe) target.__onSubscribe = source.__onSubscribe;
	if (source.__onSubscribeSuccess) target.__onSubscribeSuccess = source.__onSubscribeSuccess;
	if (source.__onUnsubscribe) target.__onUnsubscribe = source.__onUnsubscribe;
	if (source.__onUnsubscribePublic) target.__onUnsubscribePublic = source.__onUnsubscribePublic;
	if (source.__streamFilter) target.__streamFilter = source.__streamFilter;
	if (source.__streamArgs) target.__streamArgs = source.__streamArgs;
	if (source.__streamTransform) target.__streamTransform = source.__streamTransform;
	if (source.__streamProjection) target.__streamProjection = source.__streamProjection;
	if (source.__coalesceBy) target.__coalesceBy = source.__coalesceBy;
	if (source.__classOfService) target.__classOfService = source.__classOfService;
	if (source.__streamInvalidateOn) target.__streamInvalidateOn = source.__streamInvalidateOn;
	if (source.__streamPiiRedact) target.__streamPiiRedact = source.__streamPiiRedact;
	if (source.__streamVolatile) target.__streamVolatile = source.__streamVolatile;
	if (source.__streamVersion !== undefined) target.__streamVersion = source.__streamVersion;
	if (source.__streamMigrate) target.__streamMigrate = source.__streamMigrate;
	if (source.__streamStaleAfterMs !== undefined) target.__streamStaleAfterMs = source.__streamStaleAfterMs;
	if (source.__streamOnError) target.__streamOnError = source.__streamOnError;
	if (source.__isChannel) target.__isChannel = source.__isChannel;
	if (source.__isFlag) {
		target.__isFlag = source.__isFlag;
		if (source.__seedCurrent) target.__seedCurrent = source.__seedCurrent;
		if (typeof source.get === 'function') target.get = source.get;
		if (typeof source.set === 'function') target.set = source.set;
		if (typeof source.getLatest === 'function') target.getLatest = source.getLatest;
	}
	if (source.__implicitReplay) target.__implicitReplay = source.__implicitReplay;
	if (source.__hasOwner) target.__hasOwner = source.__hasOwner;
	if (source.__hasPresence) target.__hasPresence = source.__hasPresence;
	if (source.__isDerived) target.__isDerived = source.__isDerived;
	if (source.__derivedDebounce !== undefined) target.__derivedDebounce = source.__derivedDebounce;
	if (source.__derivedTimeoutMs !== undefined) target.__derivedTimeoutMs = source.__derivedTimeoutMs;
	if (source.__derivedLeaderOnly !== undefined) target.__derivedLeaderOnly = source.__derivedLeaderOnly;
	if (source.__derivedDynamic) {
		target.__derivedDynamic = source.__derivedDynamic;
		target.__derivedSourceFactory = source.__derivedSourceFactory;
		target.__derivedScopeKey = source.__derivedScopeKey;
	}
	if (source.__derivedSources) target.__derivedSources = source.__derivedSources;
	if (source.__isGated) {
		target.__isGated = true;
		target.__gatePredicate = source.__gatePredicate;
	}
	if (source.__isAggregate) {
		target.__isAggregate = true;
		if (source.__aggregateSource !== undefined) target.__aggregateSource = source.__aggregateSource;
		if (source.__aggregateReducers !== undefined) target.__aggregateReducers = source.__aggregateReducers;
		if (source.__aggregateForget !== undefined) target.__aggregateForget = source.__aggregateForget;
		if (source.__aggregateBaseTopic !== undefined) target.__aggregateBaseTopic = source.__aggregateBaseTopic;
		if (source.__aggregateSnapshot !== undefined) target.__aggregateSnapshot = source.__aggregateSnapshot;
		if (source.__aggregateSnapshots !== undefined) target.__aggregateSnapshots = source.__aggregateSnapshots;
		if (source.__aggregateDebounce !== undefined) target.__aggregateDebounce = source.__aggregateDebounce;
		if (source.__aggregateWindows !== undefined) target.__aggregateWindows = source.__aggregateWindows;
		if (source.__aggregateWindowKeys !== undefined) target.__aggregateWindowKeys = source.__aggregateWindowKeys;
		if (source.__aggregatePrivacy !== undefined) target.__aggregatePrivacy = source.__aggregatePrivacy;
		if (source.__aggregateRelayOutput !== undefined) target.__aggregateRelayOutput = source.__aggregateRelayOutput;
		if (source.__aggregateLeaderOnly !== undefined) target.__aggregateLeaderOnly = source.__aggregateLeaderOnly;
	}
	if (source.__isAggregateWindow) {
		target.__isAggregateWindow = true;
		target.__aggregateRoot = source.__aggregateRoot;
		target.__aggregateWindowName = source.__aggregateWindowName;
	}
}

/** @internal Exported only so tests can drive the coalesce registry without a full subscribe round-trip. */
export function _registerCoalesce(ws, topic, coalesceBy, onError) {
	let entry = _topicCoalesce.get(topic);
	if (!entry) {
		entry = { coalesceBy, onError: onError || null, ws: new Set() };
		_topicCoalesce.set(topic, entry);
	}
	entry.ws.add(ws);
}

function _unregisterCoalesce(ws, topic) {
	const entry = _topicCoalesce.get(topic);
	if (!entry) return;
	entry.ws.delete(ws);
	if (entry.ws.size === 0) _topicCoalesce.delete(topic);
}

/** Per-ws set of topics where this ws has contributed a transform refcount.
 *  Lets the unregister side be idempotent and ws-aware. */
const _wsTransformContrib = new WeakMap();

function _registerTransform(ws, topic, route) {
	let contrib = _wsTransformContrib.get(ws);
	if (contrib?.has(topic)) return;
	if (!contrib) { contrib = new Set(); _wsTransformContrib.set(ws, contrib); }
	contrib.add(topic);
	// The membership survives dev reloads just like _wsStreamOwners. Keep
	// the route, not a closure from a possibly superseded module instance.
	let entry = _topicTransform.get(topic);
	if (!entry) {
		entry = { route, refcount: 0 };
		_topicTransform.set(topic, entry);
	}
	entry.refcount++;
}

function _unregisterTransform(ws, topic) {
	const contrib = _wsTransformContrib.get(ws);
	if (!contrib || !contrib.has(topic)) return;
	contrib.delete(topic);
	const entry = _topicTransform.get(topic);
	if (!entry) return;
	entry.refcount--;
	if (entry.refcount <= 0) _topicTransform.delete(topic);
}

/**
 * Reset the per-topic transform registry. Tests only.
 * @internal
 */
export function _resetTransformRegistry() {
	_topicTransform.clear();
	_declaredTransform.clear();
	_declaredTransformPatterns.clear();
	_otherTransformOwners.clear();
	state.hasPolicy = false;
	_resetExpected();
	_refreshProjectionCache();
}

/** Per-ws set of topics where this ws has contributed a redact refcount.
 *  Mirrors _wsTransformContrib so the unregister side is idempotent + ws-aware. */
const _wsRedactContrib = new WeakMap();

function _registerRedact(ws, topic, redact, onError, note) {
	let contrib = _wsRedactContrib.get(ws);
	if (contrib?.has(topic)) return;
	let entry = _topicRedact.get(topic);
	if (!entry) {
		entry = { redact, onError: onError || null, note, refcount: 0 };
		_topicRedact.set(topic, entry);
	}
	entry.refcount++;
	if (!contrib) { contrib = new Set(); _wsRedactContrib.set(ws, contrib); }
	contrib.add(topic);
}

function _unregisterRedact(ws, topic) {
	const contrib = _wsRedactContrib.get(ws);
	if (!contrib || !contrib.has(topic)) return;
	contrib.delete(topic);
	const entry = _topicRedact.get(topic);
	if (!entry) return;
	entry.refcount--;
	if (entry.refcount <= 0) _topicRedact.delete(topic);
}

/**
 * Reset the per-topic redact registry. Tests only.
 * @internal
 */
export function _resetRedactRegistry() {
	_topicRedact.clear();
	_declaredRedact.clear();
	_resetRedactReservations();
	_clearTopicOwners();
	_declaredStreamTopic.clear();
	_redactPatternWarned.clear();
	_redactUncompilableWarned.clear();
	_redactSkeletons.clear();
}

/** One-shot dedup for the same-pattern differing-redactor collision warning (keyed by pattern). */
const _redactPatternWarned = new Set();

/** Redactor last declared per topic skeleton, for that warning. @type {Map<string, Function>} */
const _redactSkeletons = new Map();

/** One-shot dedup for the "piiRedact factory has no cluster-transient coverage" warning (keyed by factory source). */
const _redactUncompilableWarned = new Set();

/** One-shot dedup for the "delta hook may not be scoped to its topic" warning (keyed by topic source and hook). */
const _deltaScopeWarned = new Set();

/** Per-ws set of topics where this ws has contributed a volatile refcount. */
const _wsVolatileContrib = new WeakMap();

/** @internal Exported only so tests can drive the volatile registry without a full subscribe round-trip. */
export function _registerVolatile(ws, topic) {
	let entry = _topicVolatile.get(topic);
	if (!entry) {
		entry = { refcount: 0 };
		_topicVolatile.set(topic, entry);
	}
	entry.refcount++;
	let contrib = _wsVolatileContrib.get(ws);
	if (!contrib) { contrib = new Set(); _wsVolatileContrib.set(ws, contrib); }
	contrib.add(topic);
}

function _unregisterVolatile(ws, topic) {
	const contrib = _wsVolatileContrib.get(ws);
	if (!contrib || !contrib.has(topic)) return;
	contrib.delete(topic);
	const entry = _topicVolatile.get(topic);
	if (!entry) return;
	entry.refcount--;
	if (entry.refcount <= 0) _topicVolatile.delete(topic);
}

/** Reset the per-topic volatile registry. Tests only. @internal */
export function _resetVolatileRegistry() {
	_topicVolatile.clear();
}

/**
 * Convert an `invalidateOn` pattern into a linear-time matcher. `*` matches any
 * sequence of one or more non-newline characters (including colons and slashes).
 * Uses segment `indexOf` scanning instead of a backtracking RegExp, guaranteeing
 * O(N + M) evaluation even on adversarial patterns or topics.
 *
 * Returns `{ match, prefix, prefixOnly }` so the publish hot path can
 * short-circuit for the common `prefix*` shape.
 *
 * @param {string} pattern
 * @param {'none' | 'shared' | 'both'} [exclude] Exclude reserved wire namespaces from an unscoped watcher.
 * @returns {{ match: (topic: string) => boolean, prefix: string, prefixOnly: boolean }}
 */
function _compileInvalidatePattern(pattern, exclude = 'none') {
	const parts = pattern.split('*');
	const firstStar = pattern.indexOf('*');
	const prefix = firstStar === -1 ? pattern : pattern.slice(0, firstStar);
	const lastStar = pattern.lastIndexOf('*');
	const overlapsExcluded = (exclude === 'both' && (prefix.startsWith(_TENANT_TOPIC_NS) || _TENANT_TOPIC_NS.startsWith(prefix)))
		|| (exclude !== 'none' && (prefix.startsWith(_SHARED_TOPIC_NS) || _SHARED_TOPIC_NS.startsWith(prefix)));
	const prefixOnly = firstStar !== -1 && lastStar === pattern.length - 1 && firstStar === lastStar && !overlapsExcluded;

	/** @param {string} topic */
	const match = (topic) => {
		if (exclude === 'both' && (topic.startsWith(_TENANT_TOPIC_NS) || topic.startsWith(_SHARED_TOPIC_NS))) return false;
		if (exclude === 'shared' && topic.startsWith(_SHARED_TOPIC_NS)) return false;
		if (topic.includes('\n') || topic.includes('\r')) return false;
		if (parts.length === 1) return topic === parts[0];
		const first = parts[0];
		if (first.length > 0 && !topic.startsWith(first)) return false;
		const last = parts[parts.length - 1];
		const endLimit = topic.length - last.length;
		let pos = first.length;
		if (endLimit < pos) return false;
		if (last.length > 0 && !topic.endsWith(last)) return false;
		for (let i = 1; i < parts.length - 1; i++) {
			pos += 1;
			const seg = parts[i];
			if (seg.length === 0) continue;
			const idx = topic.indexOf(seg, pos);
			if (idx === -1 || idx + seg.length > endLimit) return false;
			pos = idx + seg.length;
		}
		return endLimit - pos >= 1;
	};

	return { match, prefix, prefixOnly };
}

/**
 * Record a subscriber as a context a background reload can run under.
 * Every successful subscribe records one (a loader run, a replay resume, a
 * delta), in subscribe order, so a reload has a current subscriber for as
 * long as the topic has one. Keyed by socket, then by stream function: two
 * streams can share a topic, and one socket can hold both, so each binding
 * carries its own stream. A re-subscribe of the same stream on the same
 * socket keeps its first binding.
 *
 * @param {Map<any, Map<any, { ctx: any, args: any[], platform: any, fn: any }>>} bindings
 * @param {any} ctx
 * @param {any[]} args
 * @param {any} platform
 * @param {any} fn
 */
function _addReloadBinding(bindings, ctx, args, platform, fn) {
	const key = ctx.ws || ctx;
	let byFn = bindings.get(key);
	if (!byFn) { byFn = new Map(); bindings.set(key, byFn); }
	if (!byFn.has(fn)) byFn.set(fn, { ctx, args, platform, fn });
}

/**
 * Forget a socket's bindings: all of them, or only those of `fns` when the
 * socket keeps the topic through another stream.
 *
 * @param {Map<any, Map<any, any>>} bindings
 * @param {any} ws
 * @param {Array<{ fn: any }> | null} fns
 */
function _dropReloadBinding(bindings, ws, fns) {
	if (!fns) { bindings.delete(ws); return; }
	const byFn = bindings.get(ws);
	if (!byFn) return;
	for (const { fn } of fns) byFn.delete(fn);
	if (byFn.size === 0) bindings.delete(ws);
}

/**
 * Drop a socket's reload bindings for `topic`: every binding when the socket
 * left the topic (`partial` false), or only those of `owners` when it gave
 * up those streams and keeps the topic through another. A watcher or
 * watchdog left without bindings has nobody to reload for and is removed.
 *
 * @param {string} topic
 * @param {any} ws
 * @param {Array<{ fn: any }>} owners
 * @param {boolean} [partial]
 */
function _releaseReloadBindings(topic, ws, owners, partial = false) {
	const stale = _topicStaleWatch.get(topic);
	if (stale) {
		_dropReloadBinding(stale.bindings, ws, partial ? owners : null);
		if (stale.bindings.size === 0) _unregisterStaleWatch(topic);
	}
	if (_topicInvalidationWatch.size === 0) return;
	for (const owner of owners) {
		const patterns = owner.fn.__streamInvalidateOn;
		if (!patterns || patterns.length === 0) continue;
		const scope = _invalidationScope(topic);
		const entry = _topicInvalidationWatch.get(_invalidationKey(scope, patterns[0]));
		const watcher = entry?.watchers.find(w => w.topic === topic && w.fn === owner.fn);
		if (!watcher) continue;
		_dropReloadBinding(watcher.bindings, ws, partial ? [owner] : null);
		if (watcher.bindings.size === 0 && watcher.loads === 0) _removeInvalidationWatcher(watcher);
	}
}

/**
 * Registry key of one invalidation pattern within a tenant scope.
 * @param {string} scope
 * @param {string} pattern
 */
function _invalidationKey(scope, pattern) {
	return scope + '\0' + pattern;
}

/** @param {string} topic */
function _invalidationScope(topic) {
	if (_isSharedTopic(topic)) return _SHARED_TOPIC_NS;
	return _isTenancyEnabled() && topic.startsWith(_TENANT_TOPIC_NS) ? topic.slice(0, topic.indexOf('/', _TENANT_TOPIC_NS.length) + 1) : '';
}

/**
 * Re-run a stream loader for a background reload under one current
 * subscriber. Bindings are tried in subscribe order; a socket that has left
 * the topic is forgotten. The run goes through the middleware chain with a
 * copy of that subscriber's ctx marked `rerun: kind`. Middleware that throws
 * before calling `next`, or a loader refusal (`UNAUTHENTICATED` or `FORBIDDEN`
 * LiveError such as a `live.scoped` predicate that no longer passes), skips
 * that subscriber and tries the next binding; middleware that returns without
 * calling `next` skips the reload; any other loader throw ends the attempt.
 * Resolves `null` when nothing should be published. `fallback` tells that an
 * open breaker answered instead of the loader.
 *
 * @param {string} topic
 * @param {Map<any, Map<any, { ctx: any, args: any[], platform: any, fn: any }>>} bindings
 * @param {'invalidateOn' | 'staleAfterMs'} kind
 * @returns {Promise<{ result: any, fallback: boolean, ctx: any, platform: any, fn: any } | null>}
 */
async function _rerunStreamLoader(topic, bindings, kind) {
	/** @type {{ err: any, ctx: any, fn: any } | null} */
	let refused = null;
	/** @type {Array<[any, any]>} */
	const demoted = [];
	try {
		for (const [key, byFn] of bindings) {
			// One run per subscriber: its first stream on this topic.
			const binding = byFn.values().next().value;
			const ws = binding.ctx.ws;
			if (ws && !_topicWsCounts.get(topic)?.has(ws)) {
				bindings.delete(key);
				continue;
			}
			// A shared refresh is broadcast to every tenant. Never select one
			// subscriber's identity or scoped publisher to compute that snapshot.
			const shared = _isSharedTopic(topic);
			const ctx = shared
				? _rerunCtx(_buildCtx(null, null, binding.platform, _getCtxHelpers(binding.platform), null, undefined, undefined, null), kind)
				: _rerunCtx(binding.ctx, kind);
			if (shared) ctx[CALL_PATH] = binding.ctx[CALL_PATH];
			let entered = false;
			const tracked = _trackFallback(binding.fn);
			try {
				const result = await _runTracked(tracked, _runWithMiddleware, ctx, () => {
					entered = true;
					return binding.fn(ctx, ...binding.args);
				});
				if (tracked?.failure) throw tracked.failure.err;
				if (!entered) return null;
				return { result, fallback: tracked !== null && tracked.fallback, ctx, platform: binding.platform, fn: binding.fn };
			} catch (err) {
				const isAuthRefusal = (err instanceof LiveError || hasErrorBrand(err, LIVE_ERROR_BRAND))
					&& (/** @type {any} */ (err).code === 'UNAUTHENTICATED' || /** @type {any} */ (err).code === 'FORBIDDEN');
				if (entered && !isAuthRefusal) throw new _RerunFailure(err, ctx, binding.fn);
				demoted.push([key, byFn]);
				refused = { err, ctx, fn: binding.fn };
			}
		}
		if (refused) throw new _RerunFailure(refused.err, refused.ctx, refused.fn);
		return null;
	} finally {
		for (const [key, byFn] of demoted) {
			if (bindings.get(key) === byFn) {
				bindings.delete(key);
				bindings.set(key, byFn);
			}
		}
	}
}

/**
 * Load the rows of a reload and broadcast them. What goes out on the topic
 * while the loader runs can be missing from what it read, and `refreshed`
 * replaces the whole list. So the loader then runs once more, and never more
 * often than that: events of the second run are put on top of its rows. When
 * that run fails or is held back, they go on top of the first result.
 *
 * On a topic with a replay buffer the result of `invalidateOn` takes a number
 * of the buffer, so that a page that is away knows that it missed something.
 *
 * @param {string} topic
 * @param {Map<any, Map<any, any>>} bindings
 * @param {'invalidateOn' | 'staleAfterMs'} kind
 * @param {() => boolean} [isFollowed] Whether another reload is due after this one
 */
async function _reloadStream(topic, bindings, kind, isFollowed) {
	const first = kind === 'invalidateOn' ? bindings.values().next().value?.values().next().value : undefined;
	const isNumbered = first !== undefined && _numbersReload(first.platform, topic, first.fn);
	/** @type {import('./server/reload-notices.js').Head | null} */
	let head = isNumbered ? await _numberBefore(first.platform, topic) : null;
	const events = new ReloadEvents(topic);
	// A list that something else has replaced meanwhile is not stale any more.
	// The last subscriber may leave and a new watcher may load newer rows.
	const isDone = () => kind === 'staleAfterMs' ? events.replaced : bindings.size === 0;
	try {
		let run = await _rerunStreamLoader(topic, bindings, kind);
		if (!run || run.fallback) return run;
		if (events.hasChanges(run.fn.__streamOptions.merge) && !isDone() && !isFollowed?.() && !_isShuttingDown()) {
			const next = head && await _numberBefore(run.platform, topic);
			const putBack = events.restart();
			let again = null;
			try {
				again = await _rerunStreamLoader(topic, bindings, kind);
			} catch (failure) {
				await _reportReloadFailure(failure, null, topic);
			}
			if (again && !again.fallback) { run = again; head = next; }
			else putBack();
		}
		if (!isDone()) {
			try { await _publishReload(run.fn, topic, run.platform, run.result, events, isNumbered, head, isDone); }
			catch (error) { throw new _RerunFailure(error, run.ctx, run.fn, true); }
		}
		return run;
	} finally {
		events.end(_forgetWatchedTopic);
	}
}

/** Carries a re-run's error together with the ctx and stream it ran under. */
class _RerunFailure {
	/** @param {any} err @param {any} ctx @param {any} fn @param {boolean} [isLoaded] The loader answered, its rows could not be sent */
	constructor(err, ctx, fn, isLoaded = false) {
		this.isLoaded = isLoaded;
		this.err = err;
		this.ctx = ctx;
		this.fn = fn;
	}
}

/**
 * Route a reload failure to the onError of the stream it ran under.
 * @param {any} failure
 * @param {any} run The completed run, when the failure came after it
 * @param {string} topic
 */
function _reportReloadFailure(failure, run, topic) {
	return failure instanceof _RerunFailure
		? _report(failure.fn, '__streamOnError', failure.err, failure.ctx, topic)
		: _report(run?.fn, '__streamOnError', failure, run?.ctx ?? null, topic);
}

/**
 * Broadcast a reload result as `refreshed` on the stream's own topic,
 * applying the running stream's init transform and redactor, then the
 * topic's redactor through the same lookup `ctx.publish` uses (skipped when
 * it is the stream's own). A reload on a topic shared by two streams is
 * therefore never redacted less than a live publish, and can be redacted more.
 *
 * @param {any} fn
 * @param {string} topic
 * @param {any} platform
 * @param {any} result
 * @param {ReloadEvents} events Published since the loader started, already projected and redacted
 * @param {boolean} isNumbered Whether the replay buffer gets a notice
 * @param {import('./server/reload-notices.js').Head | null} head The last number before the loader started
 * @param {() => boolean} isDone Whether this reload has been superseded
 */
async function _publishReload(fn, topic, platform, result, events, isNumbered, head, isDone) {
	const paginated = isPage(result);
	let finalData = paginated ? result.data : result;
	const initTransform = /** @type {any} */ (fn).__streamTransform;
	if (initTransform) finalData = _applyTransform(initTransform, finalData);
	const redactor = /** @type {any} */ (fn).__streamPiiRedact;
	if (redactor && finalData != null) {
		// A throwing redactor fails the reload, so nothing un-redacted goes out.
		finalData = redactor(finalData);
	}
	const topicRedactor = _resolveRedactor(topic);
	if (topicRedactor && topicRedactor.redact !== redactor) {
		finalData = _redactOrDrop(topic, finalData);
		if (finalData === REDACT_DROP) return;
	}
	// Copy only the page controls. A loader's toJSON could restore raw rows.
	if (paginated) finalData = { data: finalData, hasMore: result.hasMore, cursor: result.cursor };
	/** @type {any} */
	let options = UNSEQUENCED;
	let stored;
	if (isNumbered) {
		// Stored first: a page that comes back in between is here for the rows.
		options = _storeNotice(platform, topic);
		if (options instanceof Promise) options = await options;
		// The clients put numbered events in order, so one that has not come by here yet would be lost below these rows.
		if (head !== null && options.seq !== false && events.misses(head.seq, options.seq)) stored = await _storedBetween(platform, topic, head, options.seq);
		if (isDone()) return;
	}
	finalData = events.putOn(finalData, fn.__streamOptions, options.seq === false ? undefined : options.seq, stored);
	try { _publishRows(() => _platformPublish(platform, topic, 'refreshed', finalData, options)); } catch {}
}

/**
 * The invalidation watcher of a stream on a topic. One watcher per stream and
 * resolved topic is shared by all its patterns. This gives overlapping matches
 * the same in-flight reload and each subscriber one binding.
 *
 * @param {string} topic
 * @param {any} fn A stream with `invalidateOn`
 * @param {any} ctx
 * @returns {import('./server/state.js').InvalidationWatcher}
 */
function _invalidationWatcher(topic, fn, ctx) {
	const patterns = fn.__streamInvalidateOn;
	// Compile the trusted scope once; publishing keeps its existing matcher path.
	const scope = fn.__streamScope === 'shared' ? _SHARED_TOPIC_NS : _tenantTopic(ctx.tenantId, '');
	const exclude = scope ? 'none' : (_isTenancyEnabled() ? 'both' : 'shared');
	let watcher;
	for (const p of patterns) {
		const key = _invalidationKey(scope, p);
		let entry = _topicInvalidationWatch.get(key);
		if (!entry) {
			const { match, prefix, prefixOnly } = _compileInvalidatePattern(scope + p, exclude);
			entry = { match, prefix, prefixOnly, key, watchers: [], left: new Set() };
			_topicInvalidationWatch.set(key, entry);
		}
		if (!watcher) {
			watcher = entry.watchers.find(w => w.topic === topic && w.fn === fn)
				|| { topic, fn, bindings: new Map(), token: Symbol(), reloading: false, pending: null, retryTimer: null, retries: 0, loads: 0, platform: null, isGone: false };
		}
		if (!entry.watchers.includes(watcher)) entry.watchers.push(watcher);
	}
	return watcher;
}

/**
 * Record a stream subscriber that has its rows. No-op when
 * `fn.__streamInvalidateOn` is unset. The first one of a topic takes over a
 * trigger that came while it was loading.
 *
 * @param {string} topic
 * @param {any} fn
 * @param {any} ctx
 * @param {any[]} args
 * @param {any} platform
 */
function _registerInvalidationWatch(topic, fn, ctx, args, platform) {
	if (!fn.__streamInvalidateOn?.length) return;
	const watcher = _invalidationWatcher(topic, fn, ctx);
	_addReloadBinding(watcher.bindings, ctx, args, platform, fn);
	watcher.platform = platform;
	const { pending } = watcher;
	if (pending === null || watcher.reloading) return;
	watcher.pending = null;
	_invalidationReload(watcher, pending);
}

/**
 * Watch the sources of a stream from before its first read on, because what a
 * trigger tells about may be too late for that read.
 *
 * @param {string} topic
 * @param {any} fn A stream with `invalidateOn`
 * @param {any} ctx
 * @param {any} platform
 * @returns {{ run: <T>(load: () => T) => T, end: () => void }}
 */
function _watchLoad(topic, fn, ctx, platform) {
	const watcher = _invalidationWatcher(topic, fn, ctx);
	watcher.loads++;
	// Pages were here before and can come back with a cursor.
	if (watcher.platform === null && _takeLeft(topic, fn.__streamInvalidateOn)) watcher.platform = platform;
	/** @type {{ path: symbol[] | null, loading?: any }} */
	const frame = { path: _invalidationOrigin.getStore()?.path ?? null, loading: watcher };
	return {
		run: load => _invalidationOrigin.run(frame, load),
		end() {
			frame.loading = null;
			frame.path = null;
			watcher.loads--;
			if (watcher.loads === 0 && watcher.bindings.size === 0) _removeInvalidationWatcher(watcher);
		}
	};
}

/**
 * Drop a stream's invalidation watcher when its last subscriber leaves.
 *
 * @param {string} topic
 * @param {any} fn
 */
function _unregisterInvalidationWatch(topic, fn) {
	const patterns = fn.__streamInvalidateOn;
	if (!patterns || patterns.length === 0) return;
	const entry = _topicInvalidationWatch.get(_invalidationKey(_invalidationScope(topic), patterns[0]));
	const watcher = entry?.watchers.find(w => w.topic === topic && w.fn === fn);
	if (watcher) _removeInvalidationWatcher(watcher);
}

/**
 * Remove one invalidation watcher, if it is still registered. Removes empty
 * pattern entries so the size-zero fast path in the publish helper
 * short-circuits cleanly. Pages that had rows from a replay stream can come
 * back with a cursor, so its topic is remembered.
 * @param {import('./server/state.js').InvalidationWatcher} watcher
 */
function _removeInvalidationWatcher(watcher) {
	if (watcher.isGone) return;
	// A running reload still holds this object after the last socket
	// leaves. A later subscribe gets a fresh watcher and bindings.
	watcher.isGone = true;
	watcher.bindings.clear();
	const isOwed = watcher.reloading || watcher.pending !== null || watcher.retryTimer !== null;
	watcher.pending = null;
	_cancelRetry(watcher);
	const { topic, fn, platform } = watcher;
	const patterns = fn.__streamInvalidateOn;
	const keepsTopic = platform !== null && _resumesFromBuffer(platform, topic, fn);
	const scope = _invalidationScope(topic);
	const entries = [];
	for (const p of patterns) {
		const key = _invalidationKey(scope, p);
		const entry = _topicInvalidationWatch.get(key);
		if (!entry) continue;
		const idx = entry.watchers.indexOf(watcher);
		if (idx >= 0) entry.watchers.splice(idx, 1);
		if (keepsTopic && !isOwed) entries.push(entry);
		else if (entry.watchers.length === 0 && entry.left.size === 0) _topicInvalidationWatch.delete(key);
	}
	if (!keepsTopic) return;
	if (isOwed) _noteMissed(platform, topic);
	else _rememberLeft(topic, patterns, platform, entries);
}

/** Reset the per-topic invalidation registry. Tests only. @internal */
export function _resetInvalidationWatch() {
	_topicInvalidationWatch.clear();
	_resetLeft();
}

// Opaque watcher identities keep sockets, arguments and payloads out of the
// async context. Each nested reload copies its path, so A -> B -> A stops
// even if A finishes before B publishes back.
/** @type {AsyncLocalStorage<{ path: symbol[] | null, loading?: any }>} */
const _invalidationOrigin = new AsyncLocalStorage();
/** @type {symbol[]} */
const _independentPublish = [];

/**
 * Re-run a stream's loader because an invalidation pattern matched, under
 * one current subscriber (see `_rerunStreamLoader`), and broadcast the
 * result as a `refreshed` event on the stream's own topic. Matches during
 * one reload request a single follow-up read, even if the reload fails.
 * Remember only one origin, never a queue of publications. An independent
 * match takes precedence over a nested one, so it can refresh all dependents.
 * A reload that an open breaker held back publishes nothing and runs again
 * later, while somebody has the topic open.
 *
 * @param {import('./server/state.js').InvalidationWatcher} watcher
 * @param {symbol[]} [pendingOrigin]
 */
function _invalidationReload(watcher, pendingOrigin) {
	if (watcher.pending === _independentPublish) return;
	// Graceful shutdown: skip the publish-triggered reload during a drain
	// (an uncounted background loader run; the socket is about to close). Its
	// page comes back to another server with the cursor it has now, so one
	// notice in the buffer has to tell it.
	if (_isShuttingDown()) {
		const { platform } = watcher;
		watcher.platform = null;
		if (_resumesFromBuffer(platform, watcher.topic, watcher.fn)) _storeNotice(platform, watcher.topic);
		return;
	}
	const frame = _invalidationOrigin.getStore();
	const origin = pendingOrigin ?? frame?.path ?? _independentPublish;
	if (origin.includes(watcher.token)) return;
	if (watcher.reloading || watcher.bindings.size === 0) {
		// What a loader publishes does not make its own first page load again.
		if (watcher.loads === 1 && watcher.bindings.size === 0 && frame?.loading === watcher) return;
		if (!watcher.pending || origin === _independentPublish) watcher.pending = origin;
		return;
	}
	_cancelRetry(watcher);
	watcher.reloading = true;
	/** @type {{ path: symbol[] | null }} */
	const own = { path: [...origin, watcher.token] };
	_outsideLocks(() => _invalidationOrigin.run(own, async () => {
		/** @type {any} */
		let run = null;
		let heldBack = false;
		let isSent = false;
		try {
			// What was published up to here leaves in a microtask. It is out before
			// the loader starts, so it does not count as an event of this reload.
			await null;
			run = await _reloadStream(watcher.topic, watcher.bindings, 'invalidateOn', () => watcher.pending !== null);
			heldBack = run?.fallback === true;
			isSent = run !== null && !heldBack;
		} catch (failure) {
			heldBack = failure instanceof _RerunFailure && !failure.isLoaded && _retriesFailure(failure.fn, failure.err);
			// What the reporter publishes belongs to this reload until the reporter
			// has settled, which may be long after the reload, and until the effects
			// of those publishes had a turn.
			/** @type {{ path: symbol[] | null }} */
			const reporter = { path: own.path };
			const settled = _invalidationOrigin.run(reporter, () => _reportReloadFailure(failure, run, watcher.topic));
			const release = () => setImmediateTimer(() => { reporter.path = null; });
			if (settled) settled.then(release);
			else release();
		} finally {
			// A timer or listener created inside the loader can publish
			// independently after the run that created it finishes.
			own.path = null;
			watcher.reloading = false;
			// Leave may already have replaced this watcher.
			if (watcher.bindings.size === 0) {
				// The next page that has its rows takes it over, or the ones that come back.
				if (!isSent && !watcher.isGone) watcher.pending ??= origin;
				if (watcher.loads === 0) _removeInvalidationWatcher(watcher);
			} else {
				const pending = watcher.pending;
				watcher.pending = null;
				if (heldBack) _scheduleRetry(watcher, () => _invalidationReload(watcher, origin));
				else watcher.retries = 0;
				if (pending) _invalidationReload(watcher, pending);
			}
		}
	}));
}

/**
 * Arm the per-topic stale watchdog if `fn` declares `__streamStaleAfterMs`.
 * One watchdog per topic; each further subscriber only adds a reload
 * binding.
 *
 * @param {string} topic
 * @param {any} fn The stream's init function (with __streamStaleAfterMs / __streamOnError stashed)
 * @param {any} ctx
 * @param {any[]} args
 * @param {any} platform
 */
function _registerStaleWatch(topic, fn, ctx, args, platform) {
	const staleMs = fn.__streamStaleAfterMs;
	if (!staleMs) return;
	let entry = _topicStaleWatch.get(topic);
	if (!entry) {
		entry = {
			staleAfterMs: staleMs,
			bindings: new Map(),
			reloading: false,
			lastEventAt: wallEpoch(),
			timerId: null
		};
		_topicStaleWatch.set(topic, entry);
		_armStaleWatch(topic, entry, staleMs);
	}
	_addReloadBinding(entry.bindings, ctx, args, platform, fn);
}

/**
 * Clear the per-topic stale watchdog. Called when the last subscriber for
 * the topic leaves. No-op when no watchdog exists.
 * @param {string} topic
 */
function _unregisterStaleWatch(topic) {
	const entry = _topicStaleWatch.get(topic);
	if (!entry) return;
	clearTimer(entry.timerId);
	_topicStaleWatch.delete(topic);
}

/**
 * Set the one timer of a watchdog. An event only notes its time, and the timer
 * runs on for the rest of the window when it fires (see `_staleReload`).
 * @param {string} topic @param {any} entry @param {number} ms
 */
function _armStaleWatch(topic, entry, ms) {
	clearTimer(entry.timerId);
	entry.timerId = setTimer(() => _staleReload(topic), ms);
}

/**
 * Run the stale-reload for a topic: re-invoke the stream's loader under one
 * current subscriber (see `_rerunStreamLoader`), broadcast the new data as a
 * `refreshed` event, and re-arm the timer. Failures are routed to the
 * stream's onError if configured; the timer always re-arms so transient
 * failures do not leave the topic in a permanently-stale state.
 *
 * @param {string} topic
 */
async function _staleReload(topic) {
	// Graceful shutdown: do not run the loader or re-arm the timer during a
	// drain. The reload is an uncounted background refresh to about-to-close
	// subscribers, and re-arming would schedule work past the gate.
	if (_isShuttingDown()) return;
	const entry = _topicStaleWatch.get(topic);
	if (!entry) return;
	// The wall clock, because the fake timers of a test move it too. When it was
	// set back or forward by more than the window, the wait ends.
	const leftMs = entry.staleAfterMs - Math.abs(wallEpoch() - entry.lastEventAt);
	if (leftMs > 0) return _armStaleWatch(topic, entry, leftMs);
	entry.reloading = true;
	/** @type {any} */
	let run = null;
	try {
		run = await _reloadStream(topic, entry.bindings, 'staleAfterMs');
	} catch (failure) {
		_reportReloadFailure(failure, run, topic);
	} finally {
		entry.reloading = false;
		// Re-arm only if this entry is still registered. The last
		// subscriber may have left during the async loader call, in
		// which case _unregisterStaleWatch has already cleared the
		// timer slot.
		// A watchdog with no subscriber left to reload for is dropped instead
		// of re-armed, so it cannot keep firing for a topic nobody holds.
		const stillThere = _topicStaleWatch.get(topic);
		if (stillThere === entry) {
			if (entry.bindings.size === 0) _unregisterStaleWatch(topic);
			else _armStaleWatch(topic, entry, entry.staleAfterMs);
		}
	}
}

/** Reset the per-topic stale-watch registry. Tests only. @internal */
export function _resetStaleWatch() {
	for (const entry of _topicStaleWatch.values()) clearTimer(entry.timerId);
	_topicStaleWatch.clear();
}

/**
 * Stop framework-internal background timers for graceful shutdown: the cron
 * scheduler and the per-topic stale-reload watchdogs. New cron ticks, stale
 * reloads, and invalidation reloads also short-circuit via `_isShuttingDown()`;
 * clearing the stale timers here stops a pending one-shot from firing during
 * the drain window. Wired into the shutdown drain via `_installLifecycle`.
 */
function _stopBackgroundWork() {
	_stopCronScheduler();
	_stopForgetTimers();
	_stopAlarmPoll();
	for (const entry of _topicStaleWatch.values()) clearTimer(entry.timerId);
}

installCtx({
	invalidationReload: _invalidationReload
});

/**
 * Register a stream subscription in the per-socket ownership map.
 * @param {any} ws
 * @param {string} topic
 * @param {Function} fn
 * @param {any} ctx
 * @param {string} route
 */
function _trackStreamSub(ws, topic, fn, ctx, route) {
	let topicMap = _wsStreamOwners.get(ws);
	if (!topicMap) { topicMap = new Map(); _wsStreamOwners.set(ws, topicMap); }
	let owners = topicMap.get(topic);
	const isFirstSubForTopic = !owners;
	let owner = owners?.find(o => o.fn === fn);
	if (owner) owner.count++;
	else {
		owner = { fn, count: 1, tenantId: ctx.tenantId, user: ctx.user };
		// A push() into an empty array would make room for 17.
		if (owners) owners.push(owner);
		else topicMap.set(topic, owners = [owner]);
	}
	if (isFirstSubForTopic) {
		// An explicit unsubscribe records the topic so close() does not drain
		// its hooks a second time. A fresh subscribe makes the topic live again
		// on this socket, so the record has to go: otherwise close() skips the
		// drain for the new subscription and a room keeps a ghost member (and a
		// locked owner) behind a join -> leave -> rejoin -> close sequence.
		const fired = _firedUnsubscribes.get(ws);
		if (fired) fired.delete(topic);
		let wsSet = _topicWsCounts.get(topic);
		if (!wsSet) {
			if (_topicWsCounts.size >= state.topicWsCountsWarnThreshold && !_topicWsCountsWarnFired) {
				_topicWsCountsWarnFired = true;
				console.warn(
					"[svelte-realtime] topic-subscribers index reached TOPIC_WS_COUNTS_WARN_THRESHOLD=" + state.topicWsCountsWarnThreshold + " distinct topics.\n" +
					"  Eviction would corrupt subscribe/unsubscribe routing, so the index keeps growing.\n" +
					"  Check for runaway dynamic-topic generation (e.g. per-request topic strings) and prefer aggregating into stable topics.\n" +
					"  See: https://svti.me/topic-cardinality"
				);
			}
			wsSet = new Set();
			_topicWsCounts.set(topic, wsSet);
		}
		wsSet.add(ws);
	}
	if (isFirstSubForTopic && /** @type {any} */ (fn).__coalesceBy) {
		_registerCoalesce(
			ws,
			topic,
			/** @type {any} */ (fn).__coalesceBy,
			/** @type {any} */ (fn).__streamOnError || null
		);
	}
	if (/** @type {any} */ (fn).__streamTransform) _registerTransform(ws, topic, route);
	if (/** @type {any} */ (fn).__streamPiiRedact) {
		_registerRedact(
			ws,
			topic,
			/** @type {any} */ (fn).__streamPiiRedact,
			/** @type {any} */ (fn).__streamOnError || null,
			/** @type {any} */ (fn).__directNote
		);
	}
	if (isFirstSubForTopic && /** @type {any} */ (fn).__streamVolatile) {
		_registerVolatile(ws, topic);
	}
	if (isFirstSubForTopic) _armSilentTopicWatch(topic);
	if (state.metricsInstruments) state.metricsInstruments.streamGauge.inc();
	// A later subscription for the same fn/topic gets a different owner after
	// revocation. Pending replies and rollbacks must refer to their own lifetime.
	const active = () => topicMap.get(topic) === owners && owners.includes(owner) && owner.count > 0;
	active.owner = owner;
	return active;
}

/**
 * (socket, topic) pairs whose failed stream subscribe is being rolled back
 * (the room's unsubscribe hook skips the leave grace for them). Keyed by
 * topic as well as socket: a socket may hold several rooms, and another
 * room's ordinary unsubscribe on the same socket must not be mistaken for a
 * rollback while this one is in flight.
 * @type {WeakMap<object, Set<string>>}
 */
const _rollingBack = new WeakMap();
/** @param {object} ws @param {string} topic */
function _isRollingBack(ws, topic) {
	const topics = _rollingBack.get(ws);
	return topics !== undefined && topics.has(topic);
}

/**
 * One socket giving up one topic. `stays` when it keeps the topic through
 * another stream. `hooks` counts its hooks that run in the next turn.
 * @typedef {{ ws: any, topic: string, stays: boolean, hooks: number }} Leave
 */
/** Leaves whose hooks run in the next turn. @type {Map<string, Set<Leave>>} */
const _leaving = new Map();

/** @param {any} ws @param {string} topic @param {boolean} [stays] @returns {Leave} */
const _leaveOf = (ws, topic, stays = false) => ({ ws, topic, stays, hooks: 0 });

/**
 * Run an unsubscribe hook of a leave, after the subscribe hooks it belongs to.
 * The hook gets the number of sockets that still have the topic when it runs:
 * another socket can join between the leave and the hook. Of several sockets that
 * leave in one turn only the last sees zero, so the others count too. A leave
 * that waits for a subscribe hook does not: that hook may never end.
 * @param {Leave} leave @param {(remaining: number) => any} hook
 */
function _runLeaveHook(leave, hook) {
	const { ws, topic, stays } = leave;
	const drain = () => {
		const sockets = _topicWsCounts.get(topic), leaves = _leaving.get(topic);
		const others = leaves ? leaves.size - (leaves.has(leave) ? 1 : 0) : 0;
		return hook((sockets ? sockets.size : 0) + others - (stays && sockets?.has(ws) ? 1 : 0));
	};
	// Capture only hooks already running for this lifetime. A later rejoin
	// must not delay or become part of an earlier subscription's drain.
	let pending;
	for (let hook = _pendingSubscribeHooks.get(ws); hook; hook = hook.next) {
		if (hook.topic !== topic) continue;
		const record = hook;
		(pending ||= []).push(record.promise ||= new Promise(resolve => { record.complete = resolve; }));
	}
	if (pending) return Promise.all(pending).then(drain);
	if (stays) return Promise.resolve().then(drain);
	let leaves = _leaving.get(topic);
	if (!leaves) _leaving.set(topic, leaves = new Set());
	leaves.add(leave);
	leave.hooks++;
	return Promise.resolve().then(() => {
		try { return drain(); }
		finally {
			if (--leave.hooks === 0) leaves.delete(leave);
			if (leaves.size === 0 && _leaving.get(topic) === leaves) _leaving.delete(topic);
		}
	});
}

/**
 * Count of failed-admission releases per socket. A stream subscribe whose
 * adapter admission resolved can still be waiting to resume when another
 * stream's rollback on the same socket releases the shared membership; it
 * compares this count across its await and re-admits when it moved.
 * @type {WeakMap<object, number>}
 */
const _streamReleases = new WeakMap();
/** @param {object} ws */
function _streamReleaseGeneration(ws) {
	return _streamReleases.get(ws) || 0;
}

/**
 * Give up the socket's membership in `topic` after a failed stream admission.
 * The adapter release removes native and logical membership, derived taps and
 * the publish grant, so a later raw subscribe is judged afresh; it leaves an
 * independently pending admission free to finish its own authorization. A
 * platform without the subscription registry (a legacy adapter, a bare
 * socket) only has native membership to drop.
 * @param {any} ws
 * @param {string} topic
 */
function _releaseStreamMembership(ws, topic) {
	_streamReleases.set(ws, _streamReleaseGeneration(ws) + 1);
	_forgetGuardedTopic(ws, topic);
	let released = false;
	try { released = releaseSubscription(ws, topic); } catch {}
	if (!released) {
		try { ws.unsubscribe(topic); } catch {}
	}
}

/**
 * Give up an admission before any stream was recorded for it, so that no leave
 * hook runs for a subscriber that never joined. Another stream of the socket
 * keeps the topic.
 * @param {any} ws @param {string} topic
 */
function _abandonStreamAdmission(ws, topic) {
	if (_wsStreamOwners.get(ws)?.has(topic)) return;
	forgetDeliverySubscription(ws, topic);
	_releaseStreamMembership(ws, topic);
}

/** @param {Leave} leave @param {any} entry @param {any} ctx */
function _releasePublicObserver(leave, entry, ctx) {
	if (!(entry?.publicAttached > 0) || !entry.fn.__onUnsubscribePublic) return;
	entry.publicAttached--;
	_runLeaveHook(leave, (remaining) => entry.fn.__onUnsubscribePublic(ctx, leave.topic, remaining))
		.catch(error => reportObserverFailure('onUnsubscribe', leave.topic, error));
}

function _rollbackStreamSubscribe(ws, topic, fn, ctx, isActive) {
	if (isActive && !isActive()) return;
	const topicMap = _wsStreamOwners.get(ws);
	// A scope revoke can drain this pending subscription while its loader is
	// awaiting. Its eventual failure must not unsubscribe or decrement twice.
	if (!topicMap?.get(topic)?.some((owner) => owner.fn === fn && owner.count > 0)) return;
	if (state.metricsInstruments) state.metricsInstruments.streamGauge.dec();
	let removedFromTopic = false;
	if (topicMap) {
		const owners = topicMap.get(topic);
		if (owners) {
			const idx = owners.findIndex(o => o.fn === fn);
			if (idx >= 0) {
				owners[idx].count--;
				if (owners[idx].count <= 0) {
					owners.splice(idx, 1);
					// The socket keeps the topic through another stream: forget only
					// this stream's reload binding (the full leave below forgets all).
					if (owners.length > 0) _releaseReloadBindings(topic, ws, [{ fn }], true);
				}
				if (owners.length === 0) {
					topicMap.delete(topic);
					_unregisterCoalesce(ws, topic);
					_unregisterTransform(ws, topic);
					_unregisterRedact(ws, topic);
					_unregisterVolatile(ws, topic);
					removedFromTopic = true;
				}
			}
		}
	}
	if (removedFromTopic) {
		forgetDeliverySubscription(ws, topic);
		const wsSet = _topicWsCounts.get(topic);
		if (wsSet) {
			// subscription.bookkeeping invariant: if owners.length hit 0 for
			// this ws+topic, the wsSet must have tracked this ws. Every path that
			// mutates this index pair (subscribe, rollback, unsubscribe, close)
			// updates the forward owner map and the reverse ws-set together and
			// synchronously, so a mismatch here is not a transient race but a
			// genuine divergence (a missed update or memory corruption) after which
			// delivery on this worker can no longer be trusted. Fail closed:
			// terminate so the supervisor restarts from a clean index instead of
			// silently mis-routing publishes.
			fatal(wsSet.has(ws), 'realtime/subscription.bookkeeping.ws-was-tracked', { topic, wsSetSize: wsSet.size });
			wsSet.delete(ws);
			if (wsSet.size === 0) {
				_topicWsCounts.delete(topic);
				releaseWatcherSource(topic);
				_unregisterStaleWatch(topic);
				_unregisterInvalidationWatch(topic, fn);
				_disarmSilentTopicWatch(topic);
			} else {
				_releaseReloadBindings(topic, ws, [{ fn }]);
			}
		}
	}
	// Membership on the socket is shared by every stream owning this topic, so
	// only the last owner's failure gives it up. A surviving owner keeps it.
	if (removedFromTopic) _releaseStreamMembership(ws, topic);
	const leave = _leaveOf(ws, topic, !removedFromTopic);
	if (/** @type {any} */ (fn).__onUnsubscribe && ctx) {
		_runLeaveHook(leave, (remaining) => {
			let topics = _rollingBack.get(ws);
			if (!topics) { topics = new Set(); _rollingBack.set(ws, topics); }
			topics.add(topic);
			return Promise.resolve()
				.then(() => /** @type {any} */ (fn).__onUnsubscribe(ctx, topic, remaining))
				.finally(() => {
					const set = _rollingBack.get(ws);
					if (set) { set.delete(topic); if (set.size === 0) _rollingBack.delete(ws); }
				});
		}).catch(() => {});
	}
	if (isActive?.publicAttached && ctx) _releasePublicObserver(leave, isActive.owner, ctx);
}

/**
 * Walk a wrapper chain (max depth 10) and stamp the registered RPC path
 * on every rate-limit or idempotency frame. The path stamps let those
 * wrappers namespace their state by RPC path so user-supplied keys
 * cannot collide across different RPCs. Also record on `fn` whether the
 * chain has an inner rate-limit frame so `_checkRegistryRateLimit` can
 * pre-charge calls rejected by an outer wrapper and refund once the inner
 * limiter runs. A wrapper that its module has named keeps that name.
 * @param {any} fn
 * @param {string} path
 */
function _propagateWrapperPath(fn, path) {
	fn.__routePath = path;
	let limited = false, limits = 0;
	let cur = fn;
	for (let depth = 0; cur && depth < 10; depth++) {
		const named = _made.named.has(cur[ROUTE_WRAPPER]);
		if (cur.__isRateLimited) {
			if (_routeLimit(cur)) limits++;
			if (!named) cur.__rateLimitPath = _nthName(path, limits);
			limited = true;
		}
		if (cur.__isIdempotent && !named) cur.__idempotencyPath = path;
		cur = cur.__wrappedFn || null;
	}
	fn.__rateLimitedChain = limited;
}

/**
 * Name the exports of a live module when it has run, not when a route of it is
 * first called: a handler elsewhere can import one and call it before that.
 * Only wrappers made since `begun` belong to the module. One it imported can
 * serve other modules too, which may load in any order. An export that is a
 * wrapper itself gets its own name, a wrapper that several exports share the
 * name of the last. A test environment does not say when the module began: that
 * is known if the plugin loaded it, otherwise every wrapper counts as its own.
 * @param {string} modulePath @param {Record<string, any>} exports @param {number} [begun]
 */
export function _nameRoutes(modulePath, exports, begun) {
	const handlers = Object.entries(exports)
		.flatMap(([name, value]) => (value?.__isRoom ? _roomRoutes(name, value) : [[name, value]]))
		.filter(([, fn]) => typeof fn === 'function' && Object.isExtensible(fn));
	if (begun === undefined) begun = Math.max(...handlers.map(([, fn]) => _made.begun.get(fn) ?? -1));
	else for (const [, fn] of handlers) if (!_made.begun.has(fn)) _made.begun.set(fn, begun);
	/** @type {Set<any>} */
	const own = new Set();
	for (let [, fn] of handlers) {
		for (let depth = 0; fn && depth < 10; fn = fn.__wrappedFn, depth++) {
			const wrapper = fn[ROUTE_WRAPPER];
			if (/** @type {number} */ (_made.at.get(wrapper)) > begun) own.add(wrapper);
		}
	}
	for (const wrapper of own) _made.named.delete(wrapper);
	for (const [name, fn] of handlers) {
		if (!own.has(fn)) continue;
		fn[fn.__isRateLimited ? '__rateLimitPath' : '__idempotencyPath'] = modulePath + '/' + name;
		_made.named.add(fn);
	}
	for (const [name, fn] of handlers) _propagateWrapperPath(fn, modulePath + '/' + name);
	for (const wrapper of own) _made.named.add(wrapper);
}
/** The routes of a room that run functions of the application. @param {string} name @param {any} room @returns {[string, any][]} */
const _roomRoutes = (name, room) => [[name + '/__data', room.__dataStream], .../** @type {[string, any][]} */ (Object.entries(room.__actions ?? {}).map(([key, fn]) => [name + '/__action/' + key, fn]))];

/** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.name-routes')] = { begin: () => _made.count, name: _nameRoutes };

/** The route name for what runs when a subscriber leaves. @param {any} fn */
const _leavePath = (fn) => (fn.__routePath === undefined ? undefined : fn.__routePath + '//unsubscribe');

/** Paths already named by the warning below. @type {Set<string>} */
const _jobRouteWarned = new Set();

/**
 * A cron job or an effect runs on its schedule or on a publish, never as a
 * call. `live.deprecate()` and `live.public()` return the job itself, so an
 * export such as `live.deprecate(importedJob)` reaches the registry as if it
 * were a route. Only an explicit RPC declaration makes its own copy callable.
 * @param {string} path
 * @param {any} fn
 * @returns {boolean}
 */
function _isJobNotRoute(path, fn) {
	if ((fn.__isCron !== true && fn.__isEffect !== true) || fn.__isLive === true) return false;
	if (_IS_DEV && !_jobRouteWarned.has(path) && _jobRouteWarned.size < 64) {
		_jobRouteWarned.add(path);
		console.warn('[svelte-realtime] "' + path + '" exports ' + (fn.__isCron ? 'a cron job' : 'an effect') +
			' through live.deprecate() or live.public(). Such an export cannot be called from a page. ' +
			'To make the job callable on purpose, export live(job).\n  See: https://svti.me/cron');
	}
	return true;
}

/**
 * Register a live function in the registry.
 * Called by the Vite-generated registry module.
 * Accepts either a live function directly or a lazy loader (tagged with __lazy).
 * @param {string} path
 * @param {Function} fn
 * @param {string} [modulePath] - Explicit module path for guard resolution (used by room sub-handlers)
 */
export function __register(path, fn, modulePath) {
	if (!/** @type {any} */ (fn).__lazy) {
		_assertGateRoute(fn);
		if (_isJobNotRoute(path, fn)) return;
	}
	state.registrationRevision++;
	if (/** @type {any} */ (fn).__lazy) _keepLoaded(registry.get(path), fn);
	else _replaceStreamProjection(path, registry.get(path), fn);
	registry.set(path, fn);
	registryModulePaths.set(path, modulePath || path.substring(0, path.lastIndexOf('/')));
	if (/** @type {any} */ (fn).__lazy) return;
	_propagateWrapperPath(fn, path);
	_rpcRoute(path, fn);
	_registerPayloadHandler(fn);
	_registerStreamProjection(fn);
	if (/** @type {any} */ (fn).__isStream && /** @type {any} */ (fn).__onUnsubscribe) {
		_streamsWithUnsubscribe.add(fn);
	}
}

/**
 * A registry loaded again while a live module does not compile (a development
 * reload of the WebSocket hooks, for example) replaces a loaded entry with a
 * loader for the broken module. The loader keeps the loaded entry, so the
 * entry keeps serving until the module loads again.
 * @param {any} existing
 * @param {any} loader
 */
function _keepLoaded(existing, loader) {
	const loaded = existing?.__lazy ? existing.__loaded : existing;
	if (loaded) loader.__loaded = loaded;
}

/**
 * Run a lazy loader, falling back to the entry it replaced when the module
 * fails to load. Without a loaded entry the failure propagates. `fallback`
 * tells the caller to keep the loader, so the next call loads again.
 * @param {any} entry
 * @returns {Promise<{ fn: any, fallback: boolean }>}
 */
async function _loadLazy(entry) {
	_routesLoading++;
	try {
		return { fn: await entry(), fallback: false };
	} catch (error) {
		if (entry.__loaded) return { fn: entry.__loaded, fallback: true };
		throw error;
	} finally {
		_routesLoading--;
	}
}

/**
 * Resolve a lazy registry entry. If the entry is a lazy loader (__lazy),
 * dynamically import the module, cache the resolved function, and return it.
 * @param {string} path
 * @param {boolean} [bypassHmrBarrier=false] - internal callers already inside the HMR reload barrier
 * @returns {Promise<Function | null>}
 */
async function _resolveRegistryEntry(path, bypassHmrBarrier = false) {
	if (!bypassHmrBarrier && _isHmrReloading()) {
		await _waitForHmrReload();
		if (_isHmrReloading()) return null;
	}
	const entry = registry.get(path);
	if (!entry) return null;
	if (!/** @type {any} */ (entry).__lazy) return entry;
	const modulePath = registryModulePaths.get(path) ?? path.substring(0, path.lastIndexOf('/'));
	const { fn, fallback } = await _loadLazy(entry);
	if (registry.get(path) !== entry) return _resolveRegistryEntry(path, bypassHmrBarrier);
	// The module still fails to load: serve the loaded entry, keep the loader.
	if (fallback) { _registerStreamProjection(fn); return fn; }
	if (!fn || _isJobNotRoute(path, fn)) {
		registry.delete(path);
		registryModulePaths.delete(path);
		return null;
	}
	_assertGateRoute(fn);
	_replaceStreamProjection(path, entry.__loaded, fn);
	registry.set(path, fn);
	registryModulePaths.set(path, modulePath);
	_propagateWrapperPath(fn, path);
	_rpcRoute(path, fn);
	_registerPayloadHandler(fn);
	_registerStreamProjection(fn);
	if (/** @type {any} */ (fn).__isStream && /** @type {any} */ (fn).__onUnsubscribe) {
		_streamsWithUnsubscribe.add(fn);
	}
	return fn;
}

/**
 * Register a guard for a module.
 * Called by the Vite-generated registry module.
 * Accepts either the module's `_guard` or a lazy loader (tagged with __lazy)
 * that gives it, or undefined when the module exports none.
 * @param {string} modulePath
 * @param {any} fn
 */
export function __registerGuard(modulePath, fn) {
	if (typeof fn !== 'function') fn = _unusableGuard(modulePath);
	state.registrationRevision++;
	if (/** @type {any} */ (fn).__lazy) _keepLoaded(guards.get(modulePath), fn);
	guards.set(modulePath, fn);
}

// Resolved guard absence is part of a loaded module's binding. Retain it so
// a later failed development import can fall back with that module's handler.
// Callers still receive null and run no extra guard on the loaded path.
const _noModuleGuard = () => {};

/**
 * A module that exports a `_guard` nobody can call asked for protection and
 * would have none, so its stand-in refuses every caller.
 * @param {string} modulePath
 * @returns {Function}
 */
function _unusableGuard(modulePath) {
	console.error(formatDiagnostic({
		source: 'svelte-realtime',
		component: 'server.rpc',
		event: 'rpc.guard.not-a-function',
		severity: 'error',
		message: 'A live module exports a _guard that is not a function. Every call to the module is refused until it exports a function, for example guard((ctx) => { ... }).',
		attributes: { module: modulePath, help: 'https://svti.me/guard' }
	}));
	return () => { throw new Error('The _guard of ' + modulePath + ' is not a function'); };
}

/**
 * Resolve a lazy guard entry.
 * @param {string} modulePath
 * @returns {Promise<Function | null>}
 */
async function _resolveGuard(modulePath) {
	const entry = guards.get(modulePath);
	if (!entry || entry === _noModuleGuard) return null;
	if (!/** @type {any} */ (entry).__lazy) return entry;
	const registrationRevision = state.registrationRevision;
	const { fn, fallback } = await _loadLazy(entry);
	const current = guards.get(modulePath);
	if (current !== entry) {
		// Another call can resolve this same lazy guard while we await it. Only
		// a changed registration invalidates the binding held by this call.
		if (state.registrationRevision !== registrationRevision) throw new LiveError('UNAVAILABLE', 'Live handlers changed; retry the request');
		return current === _noModuleGuard ? null : /** @type {Function} */ (current);
	}
	if (fallback) return fn === _noModuleGuard ? null : fn;
	const guard = fn === undefined ? _noModuleGuard : typeof fn === 'function' ? fn : _unusableGuard(modulePath);
	guards.set(modulePath, guard);
	return guard === _noModuleGuard ? null : guard;
}

// A scoped loader consumes admission under its own function identity.
const _scopedExportOwners = new WeakMap();
// The latest export declared from each handler.
const _latestExport = new WeakMap();
// One prototype per prototype of a handler, such as that of async functions.
const _exportPrototypes = new WeakMap();
const _UNSHARED_HANDLER_KEYS = new Set([
	'prototype', 'caller', 'arguments', RPC_ROUTE, HANDLER, ROUTE_WRAPPER,
	'__routePath', '__rateLimitPath', '__idempotencyPath',
	'__isCron', '__cronSchedule', '__cronScope', '__cronTopic', '__cronParsed',
	'__isEffect', '__effectSources', '__effectScope', '__effectDebounce', '__effectLimits', '__effectLeaderOnly'
]);
const _INTERNAL_HANDLER_SYMBOLS = new Set([ROUTE_WRAPPER, ON_CALL_REFUSED, RPC_ROUTE, HANDLER]);

/** @param {string | symbol} key */
const _isHandlerMark = key => typeof key === 'string' ? key.startsWith('__') && !(key in Object.prototype) : _INTERNAL_HANDLER_SYMBOLS.has(key);

/**
 * Show a property of the handler as an own property of its export.
 * @param {any} handler
 * @param {any} fn
 * @param {string | symbol} key
 * @param {boolean | undefined} enumerable
 */
function _shareProperty(handler, fn, key, enumerable) {
	Object.defineProperty(handler, key, {
		get: () => fn[key],
		set(value) {
			// A function that inherits from the export keeps its own properties.
			if (Object.hasOwn(this, HANDLER)) fn[key] = value;
			else Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
		},
		enumerable,
		configurable: true
	});
}

/**
 * The prototype of every export whose handler has the prototype `parent`.
 * It finds what the application adds to the handler after the declaration,
 * and writes it back. Marks stay with the function they were set on, so a
 * later declaration cannot change an earlier one. Exports share the object
 * because V8 gives functions with different prototypes different shapes,
 * which would slow down the reads in dispatch.
 * @param {any} parent
 */
function _exportPrototype(parent) {
	let view = parent === null ? undefined : _exportPrototypes.get(parent);
	if (view) return view;
	view = Object.create(new Proxy(Object.create(parent), {
		get(target, key, receiver) {
			if (_isHandlerMark(key)) return undefined;
			const entry = _exportOf(receiver[HANDLER]);
			return entry ? entry.source[key] : Reflect.get(target, key, receiver);
		},
		set(_, key, value, receiver) {
			// A function that inherits from an export or copies it keeps its own properties.
			const fn = !_isHandlerMark(key) && Object.isExtensible(receiver) ? _exportOf(receiver)?.source : null;
			if (!fn || (!Object.isExtensible(fn) && !Object.hasOwn(fn, key))) return Reflect.defineProperty(receiver, key, { value, writable: true, enumerable: true, configurable: true });
			if (!Reflect.set(fn, key, value)) return false;
			// Own from now on, so `in`, Object.keys() and a spread of the export show it.
			_shareProperty(receiver, fn, key, Object.getOwnPropertyDescriptor(fn, key)?.enumerable);
			return true;
		}
	}));
	// Dispatch reads these on every call, and `await` reads `then` of an export
	// that an async function returns. Answer them before the proxy.
	for (const key of ['then', '__lazy', '__isStream', '__deprecated', '__maxBinarySize', '__isRateLimited']) {
		Object.defineProperty(view, key, { value: undefined, writable: true });
	}
	if (parent !== null) _exportPrototypes.set(parent, view);
	// An export of an export has this view as its parent already.
	_exportPrototypes.set(view, view);
	return view;
}

/**
 * A function that calls `fn`, made with its name and length. Setting those
 * on a finished function turns it into a slow dictionary object in V8, and
 * dispatch reads several marks of the export on every call.
 * @param {any} fn
 * @returns {any}
 */
function _forwarder(fn) {
	const name = Object.getOwnPropertyDescriptor(fn, 'name')?.value;
	const key = typeof name === 'string' ? name : '';
	switch (Object.getOwnPropertyDescriptor(fn, 'length')?.value) {
		case 0: return { [key]: function () { return Reflect.apply(fn, this, arguments); } }[key];
		case 1: return { [key]: function (/** @type {any} */ _a) { return Reflect.apply(fn, this, arguments); } }[key];
		case 2: return { [key]: function (/** @type {any} */ _a, /** @type {any} */ _b) { return Reflect.apply(fn, this, arguments); } }[key];
		case 3: return { [key]: function (/** @type {any} */ _a, /** @type {any} */ _b, /** @type {any} */ _c) { return Reflect.apply(fn, this, arguments); } }[key];
		default: return { [key]: function (/** @type {any} */ _a, /** @type {any} */ _b, /** @type {any} */ _c, /** @type {any} */ _d) { return Reflect.apply(fn, this, arguments); } }[key];
	}
}

/**
 * Give each declaration a callable of its own. Preserve the handler's
 * signature and metadata without running getters or inheriting a registered
 * route's admission record. Properties the application assigned stay shared
 * with the handler, whenever they are added, so a counter or cache kept on it
 * reads the same on both.
 * @template {Function} T
 * @param {T} fn
 * @param {boolean} [recordLatest]
 * @returns {T}
 */
function _handlerExport(fn, recordLatest = true) {
	if (typeof fn !== 'function') throw new TypeError('[svelte-realtime] Expected a handler function');
	const wrapper = _routeWrapperOf(fn);
	const source = wrapper ? wrapper.inner : fn;
	const inner = wrapper && _routeWrapperOf(source) ? _handlerExport(source, recordLatest) : source;
	/** @type {any} */
	const handler = wrapper ? wrapper.bind(inner) : _forwarder(fn);
	for (const key of Reflect.ownKeys(fn)) {
		if (_UNSHARED_HANDLER_KEYS.has(key)) continue;
		const property = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(fn, key));
		if ((key === 'name' || key === 'length') && property.configurable && !property.writable && property.value === handler[key]) continue;
		if ((property.writable || property.get || property.set) && !_isHandlerMark(key)) _shareProperty(handler, fn, key, property.enumerable);
		else Object.defineProperty(handler, key, property);
	}
	if (handler.__isScoped) _scopedExportOwners.set(handler, _scopedExportOwners.get(fn) || fn);
	// The route is stamped along this chain. It has to reach the wrapper behind
	// an application's own function, or its routes would share budgets and keys.
	// A proxy that hides the wrapper's entry still passes the stamp on.
	if (wrapper) {
		if (handler.__wrappedFn === source) handler.__wrappedFn = inner;
		_setRouteWrapper(handler, wrapper.bind, inner);
	} else {
		const shown = _shownRouteWrapper(fn);
		if (shown || !handler.__wrappedFn || handler.__isRateLimited || handler.__isIdempotent) handler.__wrappedFn = shown ?? fn;
	}
	_setExport(handler, wrapper ? handler : _handlerOf(fn), fn);
	Object.setPrototypeOf(handler, _exportPrototype(Object.getPrototypeOf(fn)));
	if (recordLatest) _latestExport.set(fn, handler);
	return handler;
}

/**
 * A handler declared for its side effect, `live(save)`, and then registered
 * under its own name resolves to the export that declaration made.
 * @param {any} fn
 * @returns {any}
 */
export function _declaredExport(fn) {
	if (typeof fn !== 'function' || fn.__isLive || fn.__isCron || fn.__isEffect) return fn;
	return _latestExport.get(fn) ?? fn;
}

/**
 * Mark a function as RPC-callable.
 *
 * `timeout` is the call's budget on both ends: the client rejects with
 * `TIMEOUT` after it, and the server fires `ctx.abortSignal` at it.
 * `perRouteConcurrent` bounds how many calls of this function run at once
 * in a worker (0 for no bound); it replaces `realtime({ rpc })`'s default
 * for this route.
 * @template {Function} T
 * @param {T} fn
 * @param {{ timeout?: number, perRouteConcurrent?: number }} [options]
 * @returns {T}
 */
export function live(fn, options) {
	_checkOptionNames('live', options);
	// Streams, rooms and documents hold their state under their own identity.
	const primitive = _hasNestedStream(fn);
	if (typeof fn !== 'function' && !primitive) throw new TypeError('[svelte-realtime] live(fn) expects a handler function');
	validateFunctionTimeout(options?.timeout);
	if (!primitive) fn = _handlerExport(fn);
	_markRoute(fn, options, 'live');
	/** @type {any} */ (fn).__isLive = true;
	return fn;
}

// A tagged topic preserves the actual substitutions of arbitrary application
// expressions until the factory returns. Tokens are local and unforgeable.
live.topic = function topic(parts, ...values) {
	if (!Array.isArray(parts) || !Array.isArray(parts.raw) || parts.length !== values.length + 1) {
		throw new TypeError('live.topic must be used as a tagged template');
	}
	let name = parts[0];
	if (parts.some(part => typeof part !== 'string')) throw new TypeError('Invalid live.topic template escape');
	for (let i = 0; i < values.length; i++) {
		const v = _topicProbeValues.get(values[i]) ?? values[i];
		if (typeof v !== 'string' && typeof v !== 'boolean' && !Number.isFinite(v)) { name = i; break; }
		name += v + parts[i + 1];
	}
	const token = Object.create(_topicToken);
	_topicNames.set(token, name);
	return token;
};

/**
 * Record a route's own admission options on its function.
 * @param {any} fn
 * @param {{ timeout?: number, perRouteConcurrent?: number } | undefined} options
 * @param {string} where
 */
function _markRoute(fn, options, where) {
	const limit = _validateRouteConcurrent(options?.perRouteConcurrent, where);
	if (limit !== undefined) fn.__perRouteConcurrent = limit;
	if (options?.timeout !== undefined) fn.__rpcTimeout = options.timeout;
}

/**
 * Disallowed entry names on a `defineTopics` map - these are reserved
 * for tooling metadata. Names are checked at registration time.
 */
const _RESERVED_TOPIC_NAMES = new Set(['__patterns', '__definedTopics']);

/** The name in what a topic function returned for sample arguments. @param {any} raw @returns {any} */
function _sampleName(raw) {
	if (typeof raw === 'string') return raw;
	// Not a name, and nobody else handles its failure on a sample.
	if (raw instanceof Promise) raw.catch(() => {});
	return _topicNames.get(raw);
}

/**
 * Derive a documentable pattern string from a topic entry. Strings are
 * returned unchanged. Functions are called with sentinel placeholders
 * matching their declared arity (`{arg0}`, `{arg1}`, ...) so the
 * resulting string reads like a template the user could grep against
 * (`'audit:{arg0}'`). Functions that destructure args or read fields
 * may throw with the sentinels; in that case the pattern falls back
 * to `'<dynamic>'` rather than failing registration.
 *
 * @param {string | ((...args: any[]) => string)} value
 */
function _deriveTopicPattern(value) {
	if (typeof value === 'string') return value;
	const arity = value.length;
	const args = new Array(arity);
	for (let i = 0; i < arity; i++) args[i] = '{arg' + i + '}';
	try {
		const result = value(...args);
		const pattern = _sampleName(result);
		return typeof pattern === 'string' ? pattern : '<dynamic>';
	} catch {
		return '<dynamic>';
	}
}

// Runtime routing requires a stricter probe than descriptive topic metadata.
// Reading a fake context or argument field must not invent a fallback topic.
function _deriveCoalesceTopicPattern(factory, providedArgs) {
	let inspected = false;
	const deny = () => { inspected = true; throw new Error('Topic probe inspected runtime data'); };
	const traps = { get: deny, set: deny, has: deny, ownKeys: deny, getOwnPropertyDescriptor: deny, getPrototypeOf: deny, setPrototypeOf: deny, defineProperty: deny, deleteProperty: deny, isExtensible: deny, preventExtensions: deny };
	const args = providedArgs || new Array(Math.max(2, factory.length));
	args[0] = new Proxy({}, traps);
	for (let index = 1; !providedArgs && index < args.length; index++) {
		const marker = '{arg' + index + '}';
		args[index] = new Proxy({}, { ...traps, get: (_target, key) => key === Symbol.toPrimitive ? (hint) => hint === 'number' ? deny() : marker : deny() });
		_topicProbeValues.set(args[index], marker);
	}
	try {
		const raw = factory(...args);
		const result = _sampleName(raw);
		if (inspected || typeof result !== 'string') return '<dynamic>';
		if (!providedArgs && factory.length > 1 && !/\{arg\d+\}/.test(result)) return '<dynamic>';
		return result;
	} catch { return '<dynamic>'; }
}

/**
 * A topic factory's pattern with its literal prefix and a verifier, or null
 * for a factory that reads its context, starts with an argument or returns a
 * constant: those yield no safe pattern.
 * @param {Function} factory
 * @returns {{ pattern: string, prefix: string, verify: (topic: string) => boolean } | null}
 */
function _topicPatternOf(factory) {
	const pattern = _deriveCoalesceTopicPattern(factory);
	const compiled = _compileTopicPattern(pattern);
	return compiled && { pattern, prefix: compiled.prefix, verify: _coalesceTopicVerifier(factory, pattern) };
}

/**
 * Call a topic factory with ordinary values and a ctx that reports being read.
 * @param {Function} factory
 * @param {() => void} onContext
 */
function _topicCaller(factory, onContext) {
	let read = false;
	const deny = () => { read = true; throw new Error('A topic function read its context'); };
	const ctx = new Proxy({}, { get: deny, set: deny, has: deny, ownKeys: deny, getOwnPropertyDescriptor: deny, getPrototypeOf: deny, setPrototypeOf: deny, defineProperty: deny, deleteProperty: deny, isExtensible: deny, preventExtensions: deny });
	return (/** @type {any[]} */ args) => {
		read = false;
		try {
			const raw = factory(ctx, ...args);
			const name = _sampleName(raw);
			if (!read) return typeof name === 'string' ? name : undefined;
		} catch {}
		if (read) onContext();
	};
}

/**
 * Everything a process can tell about a factory's topics without a
 * subscriber. A plain template keeps its pattern. A factory that checks,
 * converts or branches on its arguments is recognized from the names of
 * published topics instead.
 * @param {Function} factory
 * @returns {import('./server/topic-owners.js').TopicPattern[]} of names without tenant or shared prefix
 */
function _topicPatternsOf(factory) {
	const arity = Math.max(0, factory.length - 1);
	let contextual = false;
	const call = _topicCaller(factory, () => { contextual = true; });
	const patterns = [];
	const plain = _topicPatternOf(factory);
	if (plain) {
		const fixed = plain.pattern.replace(/\{arg\d+\}/g, '').length;
		patterns.push({ ...plain, literal: () => fixed });
		// Every declared parameter must appear in the template, and extra or
		// varied arguments must not steer the function onto another branch.
		let usesAll = true;
		for (let i = 1; i <= arity; i++) {
			if (!plain.pattern.includes('{arg' + i + '}')) { usesAll = false; break; }
		}
		const agrees = usesAll && [i => String(7 + i), i => 7 + i, i => 'k' + i + 'x'].every(sample => {
			const args = Array.from({ length: arity }, (_, i) => sample(i + 1));
			const expected = plain.pattern.replace(/\{arg(\d+)\}/g, (_, i) => String(args[i - 1]));
			return call(args) === expected && call([...args, 'k9x']) === expected && call([...args, true]) === expected;
		}) && Array.from({ length: arity }, (_, count) => count).every(count => {
			// Without its last arguments it may make a shorter name.
			const args = Array.from({ length: count }, (_, i) => String(7 + i)), name = call(args);
			return name === undefined || /undefined|null|NaN/.test(name) || name === plain.pattern.replace(/\{arg(\d+)\}/g, (_, i) => args[i - 1] ?? '');
		});
		if (agrees) {
			patterns[0].always = true;
			return patterns;
		}
	} else {
		const name = call(Array.from({ length: arity }, (_, i) => '{arg' + (i + 1) + '}'));
		// Without a namespace of its own it could claim any topic.
		if (contextual || name?.startsWith('{arg')) return patterns;
	}
	const infer = createTopicInference(call, arity);
	let apart = false;
	// Deterministic self-check: verify whether `createTopicInference` can recover
	// arguments from outputs produced by representative primitive probes. Factories
	// that transform inputs into rejected forms (e.g. lowercase-only -> uppercase)
	// or expect structured object arguments cannot be inferred from topic strings
	// and must report unresolved rather than silently dropping publishes.
	if (arity > 0) {
		/** @type {[any, any][]} */
		const pairs = [['rome', 'oslo'], ['7', '8'], [7, 8], [true, false]];
		let anyVaried = false;
		for (const [a, b] of pairs) {
			const outA = call(Array.from({ length: arity }, () => a));
			if (contextual) return patterns;
			if (typeof outA === 'string' && outA.length > 0) {
				// A helper that takes a value out of an object finds none in a string.
				if (/\bundefined\b|\[object /.test(outA)) apart = true;
				// Or takes a default instead, and then another string changes nothing.
				for (let i = 0; i < arity && !apart; i++) apart = call(Array.from({ length: arity }, (_, k) => k === i ? b : a)) === outA;
				if (infer(outA) < 0) return patterns;
				const outB = call(Array.from({ length: arity }, () => b));
				if (contextual) return patterns;
				if (typeof outB === 'string' && outB.length > 0) {
					if (infer(outB) < 0) return patterns;
					if (outA !== outB) anyVaried = true;
				}
			}
		}
		if (!anyVaried) {
			let readObjectProp = false;
			const isUserProp = (/** @type {PropertyKey} */ prop) => prop !== Symbol.toPrimitive && prop !== 'toString' && prop !== 'valueOf';
			const objArgs = Array.from({ length: arity }, () => new Proxy({}, {
				get(_target, prop) {
					if (isUserProp(prop)) readObjectProp = true;
					return 'rome';
				},
				has(_target, prop) {
					if (isUserProp(prop)) readObjectProp = true;
					return true;
				},
				ownKeys() {
					readObjectProp = true;
					return ['id'];
				},
				getOwnPropertyDescriptor(_target, prop) {
					if (isUserProp(prop)) readObjectProp = true;
					return { configurable: true, enumerable: true, value: 'rome' };
				}
			}));
			call(objArgs);
			if (contextual || readObjectProp) return patterns;
		}
	}
	let size = -1;
	patterns.push({
		pattern: '', prefix: '', inferred: true, apart,
		verify: topic => (size = infer(topic)) >= 0,
		// Asked right after verify.
		literal: topic => topic.length - size
	});
	return patterns;
}

function _coalesceTopicVerifier(factory, pattern, wholeArgument = false) {
	const parts = pattern.split(/(\{arg\d+\})/);
	const positions = [];
	/** @type {string[]} */
	const literals = [];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const token = /^\{arg(\d+)\}$/.exec(part);
		if (token) {
			positions.push(Number(token[1]));
		} else {
			literals.push(part);
		}
	}
	// Pure factories have stable results; bound retained resolved topic strings.
	const verdicts = new Map();
	function remember(topic, valid) {
		if (verdicts.size === 1000) verdicts.delete(verdicts.keys().next().value);
		verdicts.set(topic, valid);
		return valid;
	}
	/**
	 * Extract placeholder arguments without catastrophic regex backtracking:
	 * - Single-placeholder whole-argument patterns slice by literal prefix/suffix in O(1).
	 * - Multi-placeholder patterns require disjoint delimiters (`/` or `:`) between
	 *   adjacent placeholders for linear-time regex matching, or fall back to
	 *   non-backtracking earliest-delimiter scanning when delimiters lack `/` or `:`.
	 * @param {string} topic
	 * @returns {string[] | null}
	 */
	let extract;
	if (positions.length === 0) {
		extract = (topic) => (topic === pattern ? [] : null);
	} else if (wholeArgument && positions.length === 1) {
		const lead = literals[0] || '';
		const trail = literals[1] || '';
		extract = (topic) => {
			if (topic.length < lead.length + trail.length) return null;
			if (lead.length > 0 && !topic.startsWith(lead)) return null;
			if (trail.length > 0 && !topic.endsWith(trail)) return null;
			return [topic.slice(lead.length, topic.length - trail.length)];
		};
	} else {
		let hasAmbiguousBoundary = false;
		for (let i = 1; i < literals.length - 1; i++) {
			const sep = literals[i];
			if (!sep || (!sep.includes('/') && !sep.includes(':'))) {
				hasAmbiguousBoundary = true;
				break;
			}
		}
		if (!hasAmbiguousBoundary) {
			const source = parts.map(part => {
				if (/^\{arg(\d+)\}$/.test(part)) return '([^/:]+)';
				return part.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
			}).join('');
			const matcher = new RegExp('^' + source + '$');
			extract = (topic) => {
				const match = matcher.exec(topic);
				if (!match) return null;
				const values = new Array(positions.length);
				for (let i = 0; i < positions.length; i++) values[i] = match[i + 1];
				return values;
			};
		} else {
			// Ambiguous or adjacent placeholders inside a single segment: scan left to
			// right without backtracking. Each value but the last is as short as its
			// separator allows, or repeats the value its placeholder already has.
			const lead = literals[0] || '';
			const trail = literals[literals.length - 1] || '';
			extract = (topic) => {
				if (lead.length > 0 && !topic.startsWith(lead)) return null;
				const endLimit = topic.length - trail.length;
				if (endLimit <= lead.length) return null;
				if (trail.length > 0 && !topic.endsWith(trail)) return null;
				const values = new Array(positions.length);
				let pos = lead.length;
				for (let i = 0; i < positions.length - 1; i++) {
					const sep = literals[i + 1];
					const earlier = positions.indexOf(positions[i]);
					const idx = topic.indexOf(sep, pos + (earlier < i ? values[earlier].length : 1));
					if (idx === -1 || idx + sep.length >= endLimit) return null;
					const seg = topic.slice(pos, idx);
					if (!seg || seg.includes('/') || seg.includes(':')) return null;
					values[i] = seg;
					pos = idx + sep.length;
				}
				const lastVal = topic.slice(pos, endLimit);
				if (!lastVal || lastVal.includes('/') || lastVal.includes(':')) return null;
				values[positions.length - 1] = lastVal;
				return values;
			};
		}
	}
	return topic => {
		const cached = verdicts.get(topic);
		if (cached !== undefined) return cached;
		const extracted = extract(topic);
		if (!extracted) return remember(topic, false);
		const args = new Array(Math.max(2, factory.length));
		for (let index = 0; index < positions.length; index++) {
			const position = positions[index], value = extracted[index];
			if (args[position] !== undefined && args[position] !== value) return remember(topic, false);
			args[position] = value;
		}
		// Conditional prefixes and context-dependent branches must reproduce the
		// candidate topic before its payload can be transformed or coalesced.
		return remember(topic, _deriveCoalesceTopicPattern(factory, args) === topic);
	};
}

/** One topic segment for a pattern placeholder: any run that does not cross the `/` or `:` separators. */
const _TOPIC_SEGMENT = '[^/:]+';

/**
 * Compile a derived topic pattern (`chat/{arg0}`, produced by
 * `_deriveTopicPattern` from a factory topic) into a matcher that replay,
 * transforms and coalescing find published names with. Each run of `{argN}` placeholders becomes a
 * single segment matcher; the literal parts are escaped and the whole is anchored.
 *
 * Returns `null` when the matcher would be dangerously broad:
 * - `<dynamic>` - the factory threw on placeholder args (e.g. it reads a ctx
 *   property); it cannot be derived to a literal skeleton.
 * - no `{argN}` placeholder - a constant-returning factory, not a real pattern.
 * - NO leading literal prefix (the pattern starts with a placeholder, e.g.
 *   `{arg1}:{arg2}` from `(ctx, id, kind) => id + ':' + kind`). Its regex would
 *   be `^.+<sep>.+$`, which takes the topics of nearly every other stream.
 *   Idiomatic dynamic topics carry a namespace prefix (`chat:`, `room/`), which
 *   both anchors the matcher to the stream's own topic space and gives the
 *   publish hot path a `startsWith` short-circuit.
 *
 * Each placeholder matches ONE topic SEGMENT (`[^/:]+`, excluding the `/` and
 * `:` separators), not `.+`, so `chat/{room}` does not take a nested
 * `chat/typing/5`.
 *
 * Adjacent placeholders collapse to one segment so the regex never contains a
 * quadratic `[^/:]+[^/:]+` (a long non-matching topic would otherwise burn CPU
 * on the publish path).
 *
 * @param {string} pattern
 * @returns {{ regex: RegExp, prefix: string } | null}
 */
function _compileTopicPattern(pattern) {
	if (pattern === '<dynamic>') return null;
	const firstPlaceholder = pattern.search(/\{arg\d+\}/);
	if (firstPlaceholder === -1) return null;   // no placeholder -> not a dynamic pattern
	if (firstPlaceholder === 0) return null;    // no leading literal anchor -> would over-match app-wide
	const prefix = pattern.slice(0, firstPlaceholder);
	let body = '';
	for (const tok of pattern.split(/(\{arg\d+\})/)) {
		if (tok === '') continue;
		if (/^\{arg\d+\}$/.test(tok)) { if (!body.endsWith(_TOPIC_SEGMENT)) body += _TOPIC_SEGMENT; }
		else body += tok.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
	}
	return { regex: new RegExp('^' + body + '$'), prefix };
}

/**
 * Centralize topic patterns in one place so stream definitions and any
 * out-of-band consumers (SQL triggers, Postgres NOTIFY shapes, doc
 * generation, devtools panels) reference one source of truth. Each
 * entry is either a string (a static topic) or a function returning a
 * string or a live.topic token (a dynamic topic).
 *
 * Returned object exposes the same entries the input did, plus two
 * non-enumerable metadata properties:
 *   - `__definedTopics: true` - runtime marker for tooling.
 *   - `__patterns` - map of `name -> pattern string`, derived from
 *     each entry. Strings pass through; functions are called with
 *     sentinel placeholders matching their arity (`{arg0}`, `{arg1}`,
 *     ...). Useful for generating documentation comments alongside
 *     SQL triggers or for greppable cross-references.
 *
 * @example
 * ```js
 * // src/lib/topics.js
 * import { defineTopics } from 'svelte-realtime/server';
 *
 * export const TOPICS = defineTopics({
 *   audit:    (orgId)       => `audit:${orgId}`,
 *   security: (orgId)       => `security:${orgId}`,
 *   feed:     (orgId, kind) => `feed:${orgId}:${kind}`,
 *   systemNotices: 'system:notices'
 * });
 *
 * // Documentation / SQL comment generation:
 * TOPICS.__patterns;
 * // => { audit: 'audit:{arg0}', security: 'security:{arg0}',
 * //      feed: 'feed:{arg0}:{arg1}', systemNotices: 'system:notices' }
 * ```
 *
 * @example
 * ```js
 * // src/live/notices.js
 * import { live } from 'svelte-realtime/server';
 * import { TOPICS } from '#lib/topics.js';
 *
 * export const notices = live.public(live.stream(TOPICS.systemNotices, () => []));
 * ```
 *
 * @template {Record<string, string | ((...args: any[]) => string)>} M
 * @param {M} map
 * @returns {M & { readonly __patterns: Record<keyof M, string>, readonly __definedTopics: true }}
 */
export function defineTopics(map) {
	if (!map || typeof map !== 'object' || Array.isArray(map)) {
		throw new Error('[svelte-realtime] defineTopics: requires a non-array object map');
	}
	/** @type {Record<string, string>} */
	const patterns = {};
	for (const name of Object.keys(map)) {
		if (_RESERVED_TOPIC_NAMES.has(name)) {
			throw new Error(`[svelte-realtime] defineTopics: '${name}' is a reserved name`);
		}
		const value = /** @type {any} */ (map)[name];
		if (typeof value !== 'string' && typeof value !== 'function') {
			throw new Error(`[svelte-realtime] defineTopics: '${name}' must be a string or function (got ${typeof value})`);
		}
		if (typeof value === 'string' && value.length === 0) {
			throw new Error(`[svelte-realtime] defineTopics: '${name}' must be a non-empty string`);
		}
		patterns[name] = _deriveTopicPattern(value);
	}
	Object.defineProperty(map, '__patterns', { value: patterns, enumerable: false, writable: false, configurable: false });
	Object.defineProperty(map, '__definedTopics', { value: true, enumerable: false, writable: false, configurable: false });
	return /** @type {any} */ (map);
}

/** A second evaluation of a path can replace a loaded handler even without
 * a full reload. Retire only that handler's projection, preserving aliases. */
function _replaceStreamProjection(path, existing, fn) {
	const entry = (existing?.__lazy ? existing.__loaded : existing)?.__streamProjection;
	if (!entry || entry === fn.__streamProjection) return;
	for (const [key, other] of registry) {
		if (key !== path && (other.__lazy ? other.__loaded : other)?.__streamProjection === entry) return;
	}
	if (typeof entry.topic === 'string') {
		if (_declaredTransform.get(entry.topic) === entry) _declaredTransform.delete(entry.topic);
		_declaredStreamTopic.delete(entry.topic);
	} else {
		_declaredTransformPatterns.delete(entry);
		_otherTransformOwners.delete(entry);
	}
	if (entry.owner) _removeTopicOwner(entry.owner);
	_refreshProjectionCache();
}

/** Single interpolations have a unique middle between fixed literals. A
 * separator in that middle is part of the argument. Multiple interpolations
 * keep the existing one-segment rule. Verify by running the original factory. */
function _scopePattern(pattern, shared) {
	if (!pattern) return null;
	const { verify, segment } = pattern;
	if (!shared) {
		return { ...pattern, verify: value => !_isSharedTopic(value) && verify(value) };
	}
	return {
		...pattern,
		pattern: _SHARED_TOPIC_NS + pattern.pattern,
		prefix: _SHARED_TOPIC_NS + pattern.prefix,
		segment: segment && new RegExp('^@s/' + segment.source.slice(1)),
		verify: value => _isSharedTopic(value) && verify(value.slice(_SHARED_TOPIC_NS.length))
	};
}

function _projectionPattern(topic) {
	const shape = _deriveCoalesceTopicPattern(topic);
	const compiled = _compileTopicPattern(shape);
	if (compiled) {
		const single = shape.match(/\{arg\d+\}/g)?.length === 1;
		return { pattern: shape, prefix: compiled.prefix, verify: _coalesceTopicVerifier(topic, shape, single), segment: compiled.regex };
	}
	if (shape === '<dynamic>' || shape.includes('{arg')) return null;
	return { pattern: shape, prefix: shape, verify: value => value === shape };
}

/**
 * Reinstall the same descriptor when HMR reuses an evaluated module or a
 * lazy handler. Never key a factory by source text: separate closures with
 * identical text can own different topics.
 * @param {any} fn
 */
function _registerStreamProjection(fn) {
	const entry = fn.__streamProjection;
	if (!entry) return;
	if (topicFamily(entry.topic)) throw new TypeError('A static stream or channel overlaps a topicMetadata family');
	if (entry.coalescing) {
		const { key, policy } = entry.coalescing;
		(policy.verify ? _declaredCoalescePattern : _declaredCoalesce).set(key, policy);
	}
	if (typeof entry.topic === 'string') {
		_declaredStreamTopic.add(entry.topic);
		if (entry.transform) _declaredTransform.set(entry.topic, entry);
	} else if (entry.transform) {
		if (entry.verify) _declaredTransformPatterns.add(entry);
	} else {
		_otherTransformOwners.add(entry);
	}
	if (entry.owner) _addTopicOwner(entry.owner);
	_refreshProjectionCache();
}

/** @param {Function} factory @param {boolean} shared @param {{ redact: Function, onError: Function | null } | null} [redaction] @param {boolean} [replay] */
function _topicOwner(factory, shared, redaction, replay) {
	return _createTopicOwner(factory, shared, redaction, replay, () => _topicPatternsOf(factory));
}

/** @param {any} fn @param {any} [projection] @param {any} [pattern] @param {any} [coalescing] @param {any} [owner] */
function _installProjection(fn, projection, pattern, coalescing, owner) {
	const shared = fn.__streamScope === 'shared';
	const topic = shared && typeof fn.__streamTopic === 'string' ? _sharedTopic(fn.__streamTopic) : fn.__streamTopic;
	if (typeof topic === 'function' && projection && !pattern) {
		console.warn('[svelte-realtime] Cannot infer a topic family for live.stream transform. Supply transformTopic for publishers without a local subscription, including other workers.');
	}
	fn.__streamProjection = typeof topic === 'function' && !projection
		? { topic, resolve: () => _scopePattern(_projectionPattern(topic), shared) }
		: { topic, ...projection, ...pattern };
	if (coalescing) fn.__streamProjection.coalescing = coalescing;
	if (owner) fn.__streamProjection.owner = owner;
	_registerStreamProjection(fn);
}

/**
 * Mark a function as a stream provider.
 * Topic can be a static string or a function of (ctx, ...args) => string for dynamic topics.
 * @param {string | Function} topic
 * @param {Function} initFn
 * @param {{ timeout?: number, merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor', key?: string, rowVersion?: string, prepend?: boolean, max?: number, replay?: boolean | { size?: number }, coalesceBy?: (data: any) => string | number | null | undefined }} [options]
 * @returns {Function}
 */
live.stream = function stream(topic, initFn, options) {
	_checkOptionNames('live.stream', options);
	if (topicFamily(topic)) throw new TypeError('A static stream overlaps a topicMetadata family');
	if (typeof topic !== 'string' && typeof topic !== 'function') {
		throw new TypeError('[svelte-realtime] live.stream(topic, initFn) expects a string or a synchronous function as the topic');
	}
	validateFunctionTimeout(options?.timeout);
	if (typeof topic === 'string' && topic.startsWith('__')) {
		throw new Error(`[svelte-realtime] live.stream topic '${topic}' uses reserved prefix '__'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'string' && topic.startsWith('@t/')) {
		throw new Error(`[svelte-realtime] live.stream topic '${topic}' uses reserved tenant prefix '@t/'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new Error(`[svelte-realtime] live.stream topic '${topic}' uses reserved shared prefix '@s/'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'function') {
		if (topic.constructor?.name === 'AsyncFunction') {
			throw new Error(`[svelte-realtime] live.stream topic function must not be async - topic resolution is synchronous\n  See: https://svti.me/streams`);
		}
	}
	const { scope: scopeOpt, merge = 'crud', replay, onSubscribe, onUnsubscribe, filter, access, delta, version, migrate, coalesceBy, classOfService, args: argsSchema, transform, transformTopic, piiRedact, volatile: volatileOpt, staleAfterMs, onError: streamOnError, invalidateOn, perRouteConcurrent, [ORDERED]: ordered, ...rest } = options || {};
	if (migrate) {
		for (const [fromVersion, fn] of Object.entries(migrate)) {
			_assertPlainOption(fn, `live.stream: migrate[${fromVersion}]`, 'Transform rows synchronously before sending the answer.');
		}
	}
	_assertMergeStrategy(merge, 'live.stream');
	if (!ordered) _reportUnorderedStream(merge, rest);
	const scope = _validateScope(scopeOpt);
	const isShared = scope === 'shared';
	if (isShared && typeof topic !== 'function') _assertLogicalSharedTopic(topic);
	const metaTopic = typeof topic === 'string' ? (isShared ? _sharedTopic(topic) : topic) : null;
	const factoryKey = typeof topic === 'function' ? (isShared ? _SHARED_TOPIC_NS : '') + String(topic) : null;
	_validateRouteConcurrent(perRouteConcurrent, 'live.stream');
	if (coalesceBy !== undefined && typeof coalesceBy !== 'function') {
		throw new Error('[svelte-realtime] live.stream coalesceBy must be a function (data) => key');
	}
	_assertPlainOption(coalesceBy, 'live.stream: coalesceBy', 'Put the key on the event before you publish it.');
	if (classOfService !== undefined && typeof classOfService !== 'string') {
		throw new Error('[svelte-realtime] live.stream classOfService must be a string naming a class registered via live.admission()');
	}
	if (argsSchema !== undefined && (argsSchema === null || typeof argsSchema !== 'object')) {
		throw new Error('[svelte-realtime] live.stream args must be a Standard Schema or Zod-compatible schema');
	}
	if (transform !== undefined && typeof transform !== 'function') {
		throw new Error('[svelte-realtime] live.stream transform must be a function (data) => projection');
	}
	_assertPlainOption(transform, 'live.stream: transform', 'Look values up in the loader, or before you publish.');
	if (transformTopic !== undefined && (typeof transformTopic !== 'function' || transformTopic.constructor?.name === 'AsyncFunction' || !transform || typeof topic !== 'function')) {
		throw new TypeError('[svelte-realtime] live.stream transformTopic requires a synchronous selector, a topic factory and a transform');
	}
	// piiRedact builds its redactor at declaration time so a bad config throws
	// here, not on the first publish. createPiiRedactor validates the shape
	// (modes, hashSalt) and returns a pure non-mutating (data) => redacted.
	let _piiRedactor;
	if (piiRedact !== undefined) {
		_piiRedactor = createPiiRedactor(piiRedact);
	}
	if (volatileOpt !== undefined && typeof volatileOpt !== 'boolean') {
		throw new Error('[svelte-realtime] live.stream volatile must be a boolean');
	}
	if (volatileOpt && coalesceBy) {
		throw new Error('[svelte-realtime] live.stream cannot combine volatile: true with coalesceBy - volatile drops on backpressure, coalesceBy keeps the latest value queued. Pick one.');
	}
	if (volatileOpt && replay) {
		throw new Error('[svelte-realtime] live.stream cannot combine volatile: true with replay - volatile messages are intentionally not buffered for resume. Drop replay or drop volatile.');
	}
	if (_IS_DEV && coalesceBy && replay) {
		console.warn("[svelte-realtime] live.stream('" + (typeof topic === 'string' ? topic : '<topic function>') + "', ..., { coalesceBy, replay }): replay has no effect together with coalesceBy. A page that comes back loads the current values. Remove replay.");
	}
	if (staleAfterMs !== undefined) {
		if (typeof staleAfterMs !== 'number' || !Number.isFinite(staleAfterMs) || staleAfterMs <= 0 || staleAfterMs > _MAX_TIMER_DELAY_MS) {
			throw new Error(`[svelte-realtime] live.stream staleAfterMs must be a positive finite number <= ${_MAX_TIMER_DELAY_MS}`);
		}
	}
	if (streamOnError !== undefined && typeof streamOnError !== 'function') {
		throw new Error('[svelte-realtime] live.stream onError must be a function (err, ctx, topic) => void');
	}
	// Per-room alarm. `{ alarm: { onAlarm } }` flows into
	// __streamOptions via `...rest`; validate the shape here so a typo throws at
	// declaration time and the dispatch loader-bind can trust it.
	if (options && options.alarm !== undefined) {
		const _a = options.alarm;
		if (typeof _a !== 'object' || _a === null || typeof _a.onAlarm !== 'function') {
			throw new Error('[svelte-realtime] live.stream alarm must be an object { onAlarm: (ctx) => {...} } - the handler that runs when ctx.setAlarm fires.');
		}
		if (_a.misfireMs !== undefined && (typeof _a.misfireMs !== 'number' || !Number.isFinite(_a.misfireMs) || _a.misfireMs < 0)) {
			throw new Error('[svelte-realtime] live.stream alarm.misfireMs must be a non-negative finite number (ms of tolerated lateness before a fire is skipped).');
		}
		if (_a.id !== undefined && (typeof _a.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(_a.id))) {
			throw new Error('[svelte-realtime] live.stream alarm.id must be a stable 1-128 character identifier using letters, numbers, dot, underscore, colon, or hyphen.');
		}
	}
	let invalidatePatterns = null;
	if (invalidateOn !== undefined) {
		const list = Array.isArray(invalidateOn) ? invalidateOn : [invalidateOn];
		for (const p of list) {
			if (typeof p !== 'string' || p.length === 0) {
				throw new Error('[svelte-realtime] live.stream invalidateOn must be a non-empty string or array of non-empty strings');
			}
		}
		invalidatePatterns = list;
	}
	if (delta !== undefined) {
		if (typeof delta !== 'object' || delta === null) {
			throw new Error('[svelte-realtime] live.stream delta must be an object');
		}
		if (delta.version !== undefined && typeof delta.version !== 'function') {
			throw new Error('[svelte-realtime] live.stream delta.version must be a function');
		}
		if (delta.diff !== undefined && typeof delta.diff !== 'function') {
			throw new Error('[svelte-realtime] live.stream delta.diff must be a function');
		}
		if (delta.fromSeq !== undefined && typeof delta.fromSeq !== 'function') {
			throw new Error('[svelte-realtime] live.stream delta.fromSeq must be a function (sinceSeq) => events[]');
		}
		// A topic factory gives every subscriber its own topic, but a diff or
		// fromSeq hook that declares no parameter after its cursor cannot tell
		// those topics apart. fn.length undercounts rest and default parameters,
		// so this warns rather than refuses. Once per factory and hook.
		if (_IS_DEV && typeof topic === 'function') {
			for (const [_hook, _cursor] of [['diff', 'sinceVersion'], ['fromSeq', 'sinceSeq']]) {
				const _fn = delta[_hook];
				if (typeof _fn !== 'function' || _fn.length > 1) continue;
				const _key = _hook + '\0' + String(topic);
				if (_deltaScopeWarned.has(_key)) continue;
				_deltaScopeWarned.add(_key);
				const _label = String(topic).replace(/\s+/g, ' ').slice(0, 80);
				console.warn(
					'[svelte-realtime] live.stream with topic factory "' + _label + '"' +
					' declares delta.' + _hook + ' with at most one parameter, so it may not be scoped to its topic. ' +
					'delta.' + _hook + ' receives (' + _cursor + ', ctx, ...args), the ctx and arguments the loader receives; ' +
					'use them to read only the changes of the topic they name.'
				);
			}
		}
	}
	// `key` only applies to `crud`. `set` and `latest` ignore it; `presence`
	// and `cursor` use a fixed `'key'` field on the data shape. Stamping a
	// default key on those just leaks dead bytes onto every subscribe response.
	const merged = { merge, ...rest };
	if (merged.merge === 'crud' && merged.key === undefined) merged.key = 'id';
	if (merged.rowVersion !== undefined) {
		if (typeof merged.rowVersion !== 'string' || merged.rowVersion.length === 0) {
			throw new Error('[svelte-realtime] live.stream rowVersion must be the name of a row field (a non-empty string)');
		}
		if (merged.merge !== 'crud') {
			throw new Error("[svelte-realtime] live.stream rowVersion orders rows of a merge: 'crud' stream; '" + merged.merge + "' streams do not take it");
		}
	}
	// Tag a fresh function, never the caller's loader: the same loader may also
	// be exported as a plain `live()` RPC or back a second stream, and stream
	// metadata written onto it would leak into those entries.
	/** @type {Array<{ owner: Function, predicate: Function }>} */
	let scopedLoaderChecks = [];
	if (_hasNestedStream(initFn)) throw _nestedStreamError('live.stream()');
	_assertStreamLoaderTransport('live.stream() loader', initFn);
	if (typeof initFn !== 'function') {
		throw new TypeError('[svelte-realtime] live.stream(topic, initFn) expects a loader function as the second argument');
	}
	{
		const loader = initFn;
		scopedLoaderChecks = _leadingScopedLoaderChecks(loader, 'live.stream()');
		initFn = Object.assign(function streamLoader(/** @type {any} */ ctx, /** @type {any[]} */ ...args) {
			return loader(ctx, ...args);
		}, loader);
		// The wrapper is a frame of its own, not a rate-limit or idempotency
		// wrapper: registration stamps the path through `__wrappedFn` onto the
		// loader that actually reads it.
		const w = /** @type {any} */ (initFn);
		_copyLoaderGate(w, loader, 'live.stream()');
		delete w.__isRateLimited;
		delete w.__rateLimitPath;
		delete w.__isIdempotent;
		delete w.__idempotencyPath;
		delete w.__isScoped;
		delete w.__scopedPredicate;
		w.__wrappedFn = loader;
	}
	if (replay) {
		/** @type {any} */ (initFn).__replay = typeof replay === 'object' ? replay : {};
		// Auto-routing registry: static topics register at declaration time so
		// any publisher (RPC handler, cron tick, derived watcher, etc.) gets
		// auto-routed through `platform.replay.publish` on first publish.
		// A topic function gets its names stored through its owner entry, also in
		// a process with no local subscriber (topic-owners.js). One whose names
		// cannot be told registers each resolved topic at subscribe time inside
		// `_executeStreamRpc`.
		if (metaTopic !== null) _declareReplayTopic(metaTopic);
		else _enableOwnerReplay(!!transform);
	}
	if (delta) /** @type {any} */ (initFn).__delta = delta;
	if (classOfService) /** @type {any} */ (initFn).__classOfService = classOfService;
	// Admission covers the subscribe only: the permit goes back once the
	// loader answered, never for the life of the subscription.
	_markRoute(initFn, { timeout: options?.timeout, perRouteConcurrent }, 'live.stream');
	/** @type {any} */ (initFn).__isStream = true;
	/** @type {any} */ (initFn).__isLive = true;
	/** @type {any} */ (initFn).__streamScope = scope;
	_noteReplayStream(initFn);
	/** @type {any} */ (initFn).__streamTopic = topic;
	/** @type {any} */ (initFn).__streamOptions = merged;
	const note = transform || _piiRedactor
		? { key: merged.merge === 'crud' ? merged.key : merged.merge === 'presence' || merged.merge === 'cursor' ? 'key' : null, reported: false }
		: null;
	if (note) {
		/** @type {any} */ (initFn).__directNote = note;
		state.hasPolicy = true;
	}
	const projection = transform ? { transform, onError: streamOnError || null, projectionReplay: !!replay, redact: _piiRedactor, note } : null;
	let pattern = typeof topic === 'function' && (coalesceBy || (transform && !transformTopic)) ? _scopePattern(_projectionPattern(topic), isShared) : null;
	let coalescing;
	if (coalesceBy) {
		/** @type {any} */ (initFn).__coalesceBy = coalesceBy;
		const policy = { coalesceBy, onError: streamOnError || null, ws: [] };
		if (metaTopic !== null) coalescing = { key: metaTopic, policy };
		else if (pattern) {
			const { pattern: key, prefix, segment, verify } = pattern;
			coalescing = { key, policy: segment ? { ...policy, prefix, verify: value => segment.test(value) && verify(value) } : policy };
		}
	}
	if (argsSchema) /** @type {any} */ (initFn).__streamArgs = argsSchema;
	if (transform) /** @type {any} */ (initFn).__streamTransform = transform;
	if (transformTopic) {
		pattern = _scopePattern({ prefix: '', verify: transformTopic, explicit: true }, isShared);
	}
	// A transformTopic selector names its topics itself, redaction included, and
	// any projection decides about replay (replay-routing.js).
	const redaction = _piiRedactor ? { redact: _piiRedactor, onError: streamOnError || null, note } : null;
	const owner = typeof topic === 'function'
		? _topicOwner(topic, isShared, transformTopic && redaction ? undefined : redaction, transform && replay ? undefined : !!replay) : undefined;
	_installProjection(initFn, projection, pattern, coalescing, owner);
	if (_piiRedactor) {
		/** @type {any} */ (initFn).__streamPiiRedact = _piiRedactor;
		// Register the redactor at DECLARATION time for static topics so a
		// publish to a replay+piiRedact topic with no current subscriber (cron
		// tick, top-level publish(), reactive recompute, a write before anyone
		// joins) still redacts before the buffer write. The subscribe-time
		// `_topicRedact` registration covers dynamic topics (which only resolve a
		// concrete topic at subscribe, the same moment their replay buffer arms)
		// on THIS instance; the pattern registration below covers the resolved
		// topics this instance never subscribed to (the cluster-transient case).
		if (metaTopic !== null) {
			_declaredRedact.set(metaTopic, { redact: _piiRedactor, onError: streamOnError || null, note });
		} else if (_IS_DEV && owner?.redaction) {
			// The redactor of a topic function is found through its owner entry.
			// Two streams with the same names cannot both be served, so say it.
			const _rawPattern = _deriveTopicPattern(topic);
			const _pattern = isShared ? _SHARED_TOPIC_NS + _rawPattern : _rawPattern;
			if (/^[^]+\{arg\d+\}/.test(_rawPattern) && !_rawPattern.startsWith('{arg')) {
				const _prev = _redactSkeletons.get(_pattern);
				if (_prev && _prev !== _piiRedactor && !_redactPatternWarned.has(_pattern)) {
					_redactPatternWarned.add(_pattern);
					console.warn(
						'[svelte-realtime] piiRedact factory topic pattern "' + _pattern + '" was declared more than ' +
						'once with a different redactor. If these are two distinct streams sharing a topic space, the ' +
						'later declaration wins for redacting resolved topics no local subscriber has claimed - give ' +
						'them distinct topic shapes. (A dev HMR reload of one stream also triggers this and is harmless.)'
					);
				}
				_redactSkeletons.set(_pattern, _piiRedactor);
			}
			// Warn once per factory source, so an HMR reload does not repeat it.
			const _coverage = _ownerCoverage(owner), _key = factoryKey || String(topic);
			if (_coverage !== 'texts' && !_redactUncompilableWarned.has(_key)) {
				_redactUncompilableWarned.add(_key);
				if (_coverage === 'calls') {
					console.warn(
						'[svelte-realtime] The names of a piiRedact stream cannot be read from its topic function: ' + String(topic).replace(/\s+/g, ' ').slice(0, 80) +
						'. A name is redacted when the function makes it from its own parts. Any other name of this stream can be sent raw until a subscriber on the same ' +
						'worker resolves it. Write the text its names start with in the topic function itself, or declare a topicMetadata family.'
					);
				} else {
					const _firstPh = _rawPattern.search(/\{arg\d+\}/);
					const _why = _rawPattern === '<dynamic>'
						? 'its topic reads ctx or destructures its args, so it cannot be reduced to a literal skeleton'
						: _firstPh === -1
							? 'its topic resolves to a constant (declare it as a static string topic instead)'
							: _firstPh === 0
								? 'its topic starts with a variable, so it has no leading literal namespace to anchor the match'
								: 'its topic reads something that is not set at declaration';
					console.warn(
						'[svelte-realtime] without a matching topicMetadata family, a piiRedact factory topic has NO cluster-transient redaction coverage - ' + _why +
						' (derived skeleton: "' + _rawPattern + '"). In a cluster, an instance that publishes to a resolved ' +
						'topic it never subscribed to relays the RAW, un-redacted frame to the peer holding the subscriber, ' +
						'which never re-redacts. Give the topic a leading literal namespace and single-segment args - e.g. ' +
						"(ctx, roomId) => 'chat:' + roomId - not a ctx-derived or variable-first topic. Publishing before " +
						'a local subscription resolves the topic can send raw data, even on a single instance. ' +
						'Only topics already resolved by a local subscription have exact-topic coverage. An explicit topicMetadata family can cover this namespace on every publisher.'
					);
				}
			}
		}
	}
	if (volatileOpt) /** @type {any} */ (initFn).__streamVolatile = true;
	if (staleAfterMs) /** @type {any} */ (initFn).__streamStaleAfterMs = staleAfterMs;
	if (streamOnError) /** @type {any} */ (initFn).__streamOnError = streamOnError;
	if (invalidatePatterns) /** @type {any} */ (initFn).__streamInvalidateOn = invalidatePatterns;
	if (staleAfterMs || invalidatePatterns) {
		if (_hasPerSubscriberPipe(initFn)) {
			throw new LiveError(
				'VALIDATION',
				'[svelte-realtime] live.stream(): cannot combine staleAfterMs or invalidateOn with a per-subscriber pipe transform (such as pipe.filter); background reloads broadcast one refreshed event to every subscriber of the topic. Scope the topic per viewer and filter inside the loader, or use the stream transform option instead.'
			);
		}
		if (_IS_DEV) {
			const innerLoader = _innermostWrappedFn(initFn);
			if (_fnReadsViewerCtx(innerLoader) && (typeof topic === 'string' || !_fnReadsViewerCtx(topic))) {
				console.warn(
					'[svelte-realtime] live.stream() combines staleAfterMs or invalidateOn with a loader that reads ctx.user or ctx.ws on a shared topic. ' +
					'Background reloads run once under one subscriber and broadcast the refreshed payload to every subscriber of the topic. ' +
					"Scope the topic per viewer (for example `live.stream((ctx) => 'inbox:' + ctx.user.id, loader, { access: live.access.owner() })`) or keep viewer-specific data out of a shared reloadable topic.\n" +
					'  See: https://svti.me/streams'
				);
			}
		}
	}
	if (onSubscribe) /** @type {any} */ (initFn).__onSubscribe = onSubscribe;
	if (onUnsubscribe) /** @type {any} */ (initFn).__onUnsubscribe = onUnsubscribe;
	// Subscribe-time access predicate: (ctx) => boolean
	const filterFn = access || filter;
	_assertCheck(filterFn, access ? 'live.stream: access' : 'live.stream: filter');
	if (scopedLoaderChecks.length > 0) {
		// A loader wrapped in live.scoped: its predicates run at subscribe, after
		// `access`, like live.scoped around the stream. Inside the loader alone
		// they would miss every answer that does not call the loader.
		/** @type {any} */ (initFn).__streamFilter = _scopedStreamFilter(filterFn || null, scopedLoaderChecks);
	} else if (filterFn) /** @type {any} */ (initFn).__streamFilter = filterFn;
	// Schema versioning
	if (version !== undefined) /** @type {any} */ (initFn).__streamVersion = version;
	if (migrate) /** @type {any} */ (initFn).__streamMigrate = migrate;
	return initFn;
};

/**
 * Create an ephemeral pub/sub channel with no database initialization.
 * Channels have no initFn - clients subscribe to a topic and receive events immediately.
 *
 * @param {string | Function} topic - Static topic string or function (ctx, ...args) => string for dynamic channels
 * @param {{ merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor', key?: string, max?: number }} [options]
 * @returns {Function}
 */
live.channel = function channel(topic, options) {
	_checkOptionNames('live.channel', options);
	if (topicFamily(topic)) throw new TypeError('A static channel overlaps a topicMetadata family');
	if (typeof topic === 'string' && topic.startsWith('__')) {
		throw new Error(`[svelte-realtime] live.channel topic '${topic}' uses reserved prefix '__'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'string' && topic.startsWith('@t/')) {
		throw new Error(`[svelte-realtime] live.channel topic '${topic}' uses reserved tenant prefix '@t/'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new Error(`[svelte-realtime] live.channel topic '${topic}' uses reserved shared prefix '@s/'\n  See: https://svti.me/streams`);
	}
	if (typeof topic === 'function') {
		if (topic.constructor?.name === 'AsyncFunction') {
			throw new Error(`[svelte-realtime] live.channel topic function must not be async - topic resolution is synchronous\n  See: https://svti.me/streams`);
		}
	}
	const scope = _validateScope(options?.scope);
	const isShared = scope === 'shared';
	if (isShared && typeof topic !== 'function') _assertLogicalSharedTopic(topic);
	const { merge = 'set' } = options || {};
	_assertMergeStrategy(merge, 'live.channel');
	/** @type {any} */
	const merged = { merge };
	if (options?.key !== undefined) merged.key = options.key;
	else if (merge === 'crud') merged.key = 'id';
	if (options?.max !== undefined) merged.max = options.max;
	const emptyValue = (merged.merge === 'set') ? null : [];

	const initFn = async function channelInit() { return emptyValue; };
	/** @type {any} */ (initFn).__isStream = true;
	/** @type {any} */ (initFn).__isLive = true;
	/** @type {any} */ (initFn).__isChannel = true;
	/** @type {any} */ (initFn).__streamScope = scope;
	/** @type {any} */ (initFn).__streamTopic = topic;
	/** @type {any} */ (initFn).__streamOptions = merged;
	// Ownership index (see `_declaredStreamTopic`): a static channel topic is an
	// explicit declaration, so a neighbouring piiRedact factory pattern must not
	// claim it - the typing-indicator-beside-chat case is exactly this.
	_installProjection(initFn, undefined, undefined, undefined,
		typeof topic === 'function' ? _topicOwner(topic, isShared, null, false) : undefined);
	return initFn;
};

const _BYTES = 'a number of bytes above 0, such as 10 * 1024 * 1024,';

/**
 * Mark a function as a binary RPC handler.
 * The first argument after ctx is the raw ArrayBuffer.
 * Remaining arguments are JSON-encoded in a header.
 *
 * @param {Function} fn - Handler function (ctx, buffer, ...jsonArgs)
 * @returns {Function}
 */
live.binary = function binary(fn, options) {
	_checkOptionNames('live.binary', options);
	_assertRpcWrapperTarget('live.binary()', fn);
	if (/** @type {any} */ (fn)?.__isUpload === true) throw new LiveError('VALIDATION', '[svelte-realtime] live.binary() cannot wrap live.upload(); export the upload itself\n  See: https://svti.me/uploads');
	validateFunctionTimeout(options?.timeout);
	const maxSize = _limitOption('live.binary: maxSize', options?.maxSize, _BYTES);
	fn = _handlerExport(fn);
	_markRoute(fn, { timeout: options?.timeout, perRouteConcurrent: options?.perRouteConcurrent }, 'live.binary');
	/** @type {any} */ (fn).__isLive = true;
	/** @type {any} */ (fn).__isBinary = true;
	if (maxSize !== undefined) /** @type {any} */ (fn).__maxBinarySize = maxSize;
	return fn;
};

/**
 * Register a streaming upload handler. The handler consumes an async-iterable
 * of `Uint8Array` chunks and returns a JSON-serialisable result that's
 * delivered to the client when the stream ends.
 *
 * Handler signature: `async (ctx, ...args) => result`. The standard `ctx`
 * is augmented with:
 *   - `ctx.stream`  - AsyncIterable<Uint8Array> yielding chunks in arrival order
 *   - `ctx.signal`  - AbortSignal that fires on cancel / disconnect / cap exceeded
 *   - `ctx.upload`  - { id: string, total?: number, source: 'file'|'blob'|'buffer'|'stream' }
 *
 * Caps default to: 100MB per upload, 4 concurrent per session, 16 per user,
 * 100 per tenant and 1000 per process, 64 buffered chunks before flow-control
 * kicks in, and 256 MiB of unread chunks per tenant and 1 GiB per process.
 *
 * @param {(ctx: any, ...args: any[]) => Promise<any>} fn
 * @param {{ timeout?: number, chunkTimeoutMs?: number, maxSize?: number, maxConcurrentPerSession?: number, maxConcurrentPerUser?: number, maxConcurrentPerTenant?: number, maxConcurrentTotal?: number, maxBufferedChunks?: number, maxBufferedBytesPerTenant?: number, maxBufferedBytesTotal?: number, reauthEvery?: number, diagnostics?: boolean }} [options]
 * @returns {Function}
 */
live.upload = function upload(fn, options) {
	_checkOptionNames('live.upload', options);
	_assertRpcWrapperTarget('live.upload()', fn);
	validateFunctionTimeout(options?.timeout);
	const maxSize = _limitOption('live.upload: maxSize', options?.maxSize, _BYTES);
	const maxConcurrentPerSession = _limitOption('live.upload: maxConcurrentPerSession', options?.maxConcurrentPerSession, 'a positive integer', true);
	fn = _handlerExport(fn);
	// Uploads always answer, even when the callback also serves a volatile RPC.
	delete /** @type {any} */ (fn).__volatileRpc;
	/** @type {any} */ (fn).__isLive = true;
	/** @type {any} */ (fn).__isUpload = true;
	// reauthEvery (bytes): when >0, every N bytes received past the last
	// re-auth, the chunk pump re-runs the module guard against the live
	// `ctx` so an upload in flight cannot outlive the session that
	// authorized it (token expiry, explicit logout, role downgrade). The
	// default is unset (legacy behavior: guard runs once at chunk-0 only).
	const reauthEvery = options?.reauthEvery;
	if (reauthEvery !== undefined && (typeof reauthEvery !== 'number' || !(reauthEvery > 0) || !Number.isFinite(reauthEvery))) {
		throw new Error('live.upload: reauthEvery must be a positive finite number of bytes');
	}
	// The receiver window: a sender in credit mode waits once this many
	// chunks are queued, so it has to admit at least one.
	const maxBufferedChunks = options?.maxBufferedChunks;
	if (maxBufferedChunks !== undefined && (!Number.isSafeInteger(maxBufferedChunks) || maxBufferedChunks < 1)) {
		throw new Error('live.upload: maxBufferedChunks must be a positive integer');
	}
	// Quotas shared across sessions: a positive integer, or Infinity to lift one.
	for (const name of ['maxConcurrentPerUser', 'maxConcurrentPerTenant', 'maxConcurrentTotal', 'maxBufferedBytesPerTenant', 'maxBufferedBytesTotal']) {
		const value = options?.[name];
		if (value !== undefined && value !== Infinity && (!Number.isSafeInteger(value) || value < 1)) {
			throw new Error('live.upload: ' + name + ' must be a positive integer or Infinity');
		}
	}
	const chunkTimeoutMs = options?.chunkTimeoutMs;
	if (chunkTimeoutMs !== undefined && chunkTimeoutMs !== Infinity && (!Number.isInteger(chunkTimeoutMs) || chunkTimeoutMs < 1 || chunkTimeoutMs > 2147483647)) {
		throw new Error('live.upload: chunkTimeoutMs must be an integer between 1 and 2147483647 milliseconds or Infinity');
	}
	const diagnostics = options?.diagnostics;
	if (diagnostics !== undefined && typeof diagnostics !== 'boolean') {
		throw new Error('live.upload: diagnostics must be a boolean');
	}
	state.uploadEndpoints = true;
	/** @type {any} */ (fn).__uploadOptions = {
		maxSize: maxSize ?? 104857600,
		maxConcurrentPerSession: maxConcurrentPerSession ?? 4,
		maxConcurrentPerUser: options?.maxConcurrentPerUser ?? 16,
		maxConcurrentPerTenant: options?.maxConcurrentPerTenant ?? 100,
		maxConcurrentTotal: options?.maxConcurrentTotal ?? 1000,
		maxBufferedChunks: maxBufferedChunks ?? 64,
		maxBufferedBytesPerTenant: options?.maxBufferedBytesPerTenant ?? 268435456,
		maxBufferedBytesTotal: options?.maxBufferedBytesTotal ?? 1073741824,
		reauthEvery: reauthEvery ?? 0,
		timeout: options?.timeout ?? 0,
		chunkTimeoutMs: chunkTimeoutMs ?? 120_000,
		diagnostics: diagnostics === true
	};
	return fn;
};

/**
 * Register a global middleware that runs before per-module guards for every RPC/stream call.
 * Middleware receives `(ctx, next)` - call `next()` to continue the chain.
 * Throw a LiveError to reject the call. The chain also encloses the loader
 * re-runs made later for a subscriber (invalidation and stale reloads,
 * per-argument derived recomputes), with that subscriber's ctx.
 *
 * @param {(ctx: any, next: () => Promise<any>) => Promise<any>} fn
 */
live.middleware = function middleware(fn) {
	_globalMiddleware.push(fn);
	// The plugin loads a live module that calls this before the first call. A
	// file which that module imports is not seen there, and comes too late.
	if (_routesLoading === 0 || _lateMiddlewareReported) return;
	_lateMiddlewareReported = true;
	emitRuntimeFailure({
		component: 'server.middleware', event: 'middleware.registered.late', severity: 'warn',
		message: 'live.middleware() ran while a call loaded a live module. All calls before that ran without this middleware. Call live.middleware() in src/hooks.ws.js.'
	}, {});
};

/** Test-only: clear all registered global middleware. */
export function _resetMiddleware() {
	_globalMiddleware.length = 0;
	_lateMiddlewareReported = false;
}

/**
 * Declarative access control helpers for subscribe-time gating.
 * These return predicates compatible with `live.stream({ access: ... })`.
 * Access predicates receive only `ctx` and are checked once at subscription time.
 * After that every subscriber of a topic receives every event on it. Give rows
 * that not everybody may see a topic of their own, per user or group, such as
 * `(ctx) => 'tasks:' + ctx.user.id`, or check each delivery with
 * `realtime({ authorizeDelivery })`. `pipe.filter()` filters the first load
 * only, and `transform` gives every subscriber the same result.
 */
/** Dev-warn dedup: one-shot when `owner()` denies a session that the
 * authenticated guard would have accepted through a different id alias. */
let _ownerAliasMissWarned = false;

/** Test hook: re-arm the one-shot warning below. */
export function _resetOwnerAliasWarning() {
	_ownerAliasMissWarned = false;
}

/**
 * `owner()` reads ONE field; `guard({ authenticated: true })` probes `id`,
 * `user_id` and `userId` in turn. A session shaped `{ user_id }` therefore passes
 * the guard and is denied by `owner()`, which from the app side reads as a
 * framework bug rather than a configuration one. Widening the probe would admit
 * connections that are denied today - an authorization change, not a fix - so the
 * behaviour stands and this makes it visible. Dev-only and one-shot.
 *
 * Every read is guarded: `ctx.user` is the app's session object and may be a
 * Proxy or carry throwing getters, and a diagnostic must never become the fault.
 * @param {any} ctx
 */
function _warnOwnerAliasMiss(ctx) {
	if (_ownerAliasMissWarned) return;
	try {
		const u = ctx && ctx.user;
		if (!u) return;
		const alias = _isIdentityValue(u.user_id) ? 'user_id' : (_isIdentityValue(u.userId) ? 'userId' : null);
		if (!alias) return;
		_ownerAliasMissWarned = true;
		console.warn(
			`[svelte-realtime] live.access.owner() denied a connection whose identity lives in \`${alias}\`, not \`id\`.\n` +
			'  owner() reads the ONE field you name (default `id`); guard({ authenticated: true }) probes id / user_id / userId.\n' +
			`  Name the field explicitly - live.access.owner('${alias}') - or expose that value as \`id\`.`
		);
	} catch { /* a diagnostic must never throw into an access decision */ }
}

live.access = {
	/**
	 * Only allow subscription if `ctx.user[field]` identifies somebody.
	 * For per-user data isolation, add a dynamic topic: `(ctx) => \`items:\${ctx.user.id}\``.
	 * This check runs before the topic function.
	 * @param {string} [field] - The field on ctx.user to check (default: 'id')
	 * @returns {(ctx: any) => boolean}
	 */
	owner(field = 'id') {
		// `_isIdentityValue`, not `!= null`: the field has to identify somebody. An
		// empty string is the standard no-session sentinel (`{ id: session?.userId
		// ?? '' }`) and is `!= null`, so a bare presence check let an anonymous
		// connection through the owner gate - the same hole the authenticated-guard
		// classification closed. `0` is still a valid id; object ids still work.
		//
		// Same VALUE rule as `guard({ authenticated: true })`, but deliberately NOT
		// the same FIELD probe: the guard tries `id`/`user_id`/`userId` in turn,
		// while this reads the one field you named. A `{ user_id }`-shaped session
		// therefore passes the guard and fails `owner()`. Widening the probe here
		// would admit connections that are denied today, so it is not something to
		// change silently - but the mismatch must not be silent either, hence the
		// one-shot dev warning below. It fires only on the DEFAULT field, only in
		// dev, and only when another alias would have identified the connection.
		const probesDefaultField = field === 'id';
		return (ctx) => {
			const allowed = _isIdentityValue(ctx.user?.[field]);
			if (!allowed && probesDefaultField && _IS_DEV) _warnOwnerAliasMiss(ctx);
			return allowed;
		};
	},

	/**
	 * Role-based access: map role names to boolean or predicate.
	 * @param {Record<string, true | ((ctx: any) => boolean)>} map
	 * @returns {(ctx: any) => boolean}
	 */
	role(map) {
		return (ctx) => {
			const role = ctx.user?.role;
			// Must be a non-empty STRING. A non-string role would index the map by
			// its coerced form, which is not what the caller declared.
			if (typeof role !== 'string' || role.length === 0) return false;
			// `hasOwnProperty`, NOT `in`: `in` walks the prototype chain, so a role
			// of 'constructor' or 'toString' matched an app map that never declared
			// it, and the looked-up "rule" was then an Object.prototype member. The
			// gate site is a TRUTHY test, so `map['constructor']` -> `Object(ctx)`
			// (a truthy object) and `map['toString']` -> '[object Undefined]' (a
			// truthy string) both ADMITTED the connection. Any app that maps a
			// client-influenced role claim onto ctx.user.role was one such string
			// away from passing a role gate it never declared.
			if (!Object.prototype.hasOwnProperty.call(map, role)) return false;
			const rule = map[role];
			// Only literal true grants access without a predicate. Treat
			// { viewer: false } as an ordinary denial without calling the value.
			if (typeof rule !== 'function') return rule === true;
			// Returned as-is, not coerced: a predicate may be async, and the gate
			// awaits it. `!!` here would turn a pending Promise<false> into an admit.
			return rule(ctx);
		};
	},

	/**
	 * Only allow subscription if `ctx.user.teamId` identifies a team.
	 * For per-team data isolation, add a dynamic topic: `(ctx) => \`items:\${ctx.user.teamId}\``.
	 * @returns {(ctx: any) => boolean}
	 */
	team() {
		// Same rule as `owner()` - see the note there on why presence is not enough.
		return (ctx) => _isIdentityValue(ctx.user?.teamId);
	},

	/**
	 * Org-scoped access: an extracted value (default arg 0) must equal
	 * `ctx.user[orgField]` (default `'organization_id'`). Returns false
	 * when `ctx.user` is null. Use to close authorization-bypass holes
	 * around per-org streams and RPCs.
	 *
	 * @param {{ from?: (ctx: any, ...args: any[]) => any, orgField?: string }} [opts]
	 * @returns {(ctx: any, ...args: any[]) => boolean}
	 */
	org(opts) {
		const orgField = (opts && opts.orgField) || 'organization_id';
		const from = (opts && opts.from) || ((_ctx, ...args) => args[0]);
		_assertPlainOption(from, 'live.access.org: from', 'Extract the ID synchronously, or use an async access predicate.');
		return (ctx, ...args) => {
			const expected = ctx && ctx.user && ctx.user[orgField];
			// Must identify an org, not merely be present: `''` is the no-session
			// sentinel and `'' == null` is false, so the old check accepted it and a
			// caller passing `''` as the compared value matched it exactly. The raw
			// `expected` is what gets compared below, so a numeric org id still needs
			// a numeric argument - this validates, it does not coerce.
			if (!_isIdentityValue(expected)) return false;
			const actual = _plainValue(from(ctx, ...args), 'live.access.org: from');
			return actual != null && actual === expected;
		};
	},

	/**
	 * User-scoped access: an extracted value (default arg 0) must equal
	 * `ctx.user[userField]` (default `'user_id'`, matching `[table]_id`
	 * convention). Returns false when `ctx.user` is null. Use for
	 * streams/RPCs that MUST belong to the calling user (e.g. private
	 * inbox); set `from` for handlers where the relevant id lives in
	 * a non-default position.
	 *
	 * @param {{ from?: (ctx: any, ...args: any[]) => any, userField?: string }} [opts]
	 * @returns {(ctx: any, ...args: any[]) => boolean}
	 */
	user(opts) {
		const userField = (opts && opts.userField) || 'user_id';
		const from = (opts && opts.from) || ((_ctx, ...args) => args[0]);
		_assertPlainOption(from, 'live.access.user: from', 'Extract the ID synchronously, or use an async access predicate.');
		return (ctx, ...args) => {
			const expected = ctx && ctx.user && ctx.user[userField];
			// Same rule as `org()` above - validates, does not coerce.
			if (!_isIdentityValue(expected)) return false;
			const actual = _plainValue(from(ctx, ...args), 'live.access.user: from');
			return actual != null && actual === expected;
		};
	},

	/**
	 * OR logic: any predicate returning true allows the subscription.
	 * Args are forwarded so args-aware predicates (`org`, `user`) compose.
	 * Sub-predicates may be sync or async; each is awaited in order so
	 * a Promise<false> correctly denies instead of short-circuiting on a
	 * truthy Promise object.
	 * @param {...((ctx: any, ...args: any[]) => boolean | Promise<boolean>)} predicates
	 * @returns {(ctx: any, ...args: any[]) => Promise<boolean>}
	 */
	any(...predicates) {
		return async (ctx, ...args) => {
			for (const p of predicates) {
				if (await p(ctx, ...args)) return true;
			}
			return false;
		};
	},

	/**
	 * AND logic: all predicates must return true to allow the subscription.
	 * Args are forwarded so args-aware predicates (`org`, `user`) compose.
	 * Sub-predicates may be sync or async; each is awaited in order so
	 * a Promise<false> correctly denies instead of falling through on a
	 * truthy Promise object.
	 * @param {...((ctx: any, ...args: any[]) => boolean | Promise<boolean>)} predicates
	 * @returns {(ctx: any, ...args: any[]) => Promise<boolean>}
	 */
	all(...predicates) {
		return async (ctx, ...args) => {
			// Vacuous truth must not admit. `all()` over an empty list returned true,
			// so a rule list that resolved empty - config-driven, env-gated, or a
			// `.filter()` that matched nothing - silently allowed EVERY connection,
			// anonymous included. An access combinator with nothing to check has not
			// authorized anything, so it denies. (`any()` is already correct: vacuous
			// false denies.) An app that means "no restriction" omits `access`.
			if (predicates.length === 0) return false;
			for (const p of predicates) {
				if (!(await p(ctx, ...args))) return false;
			}
			return true;
		};
	}
};

/**
 * Marker wrapper that declares an RPC is intentionally public (no
 * `_guard` required). Returns a marked handler unchanged; wraps a plain
 * function as callable so it needs no inner `live()` without mutating a
 * function that may also be exported raw. The vite codegen detects
 * `live.public(...)` in source and suppresses the build-time "no _guard"
 * warning for that module.
 *
 * Use per-export to flag intentionally open handlers (e.g. server-time or
 * public health probes). Existing guards and transport authorization still
 * apply. For module-wide public RPCs,
 * the `// realtime-allow-public` source comment is the lighter
 * alternative.
 *
 * @param {Function} fn - Handler function (ctx, ...args)
 * @returns {Function}
 *
 * @example
 * ```js
 * // src/live/health.js
 * import { live } from 'svelte-realtime/server';
 *
 * export const serverTime = live.public(async () => ({ now: Date.now() }));
 * ```
 */
live.public = function publicMarker(fn) {
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.public(fn) requires a handler function');
	}
	const f = /** @type {any} */ (fn);
	if (f.__isLive || f.__isUpload || f.__isStream || f.__isDerived || f.__isEffect || f.__isAggregate || f.__isCron || f.__isPiped || f.__isGated || f.__isScoped) {
		return fn;
	}
	const wrapper = _handlerExport(fn, false);
	/** @type {any} */ (wrapper).__isLive = true;
	return wrapper;
};

/**
 * Mark a handler as fire-and-forget (volatile). The server still runs the
 * full middleware / guard / rate-limit / validation chain, but does NOT
 * write a response frame back. The client calls the handler via
 * `.fireAndForget(...args)`, which sends a no-id wire frame and returns
 * void synchronously.
 *
 * Use for high-frequency one-way RPCs where the caller has no reply to
 * await: cursor moves, drag updates, telemetry beacons,
 * heartbeats. The handler-level marker is intent + documentation; the wire
 * shape (no `id` field) is the actual contract, so calling
 * `.fireAndForget()` on a non-volatile handler also works (server processes
 * it, just skips the reply). The marker exists so readers can see at a
 * glance that a handler is intentionally one-way and that errors will not
 * surface to the caller.
 *
 * Errors on a volatile call still run through the handler's error path
 * (metrics, server logs) but are not transmitted - per the fire-and-forget
 * contract. Pair with `live.rateLimit` + `ctx.shed` for admission control;
 * shed volatile calls naturally have no caller to inform.
 *
 * @param {Function} fn - Handler function (ctx, ...args)
 * @returns {Function}
 *
 * @example
 * ```js
 * // src/lib/realtime/cursors.js
 * import { live } from 'svelte-realtime';
 *
 * export const moveCursor = live.volatile(async (ctx, boardId, pos) => {
 *   cursor.update(ctx.ws, `board:${boardId}`, pos, ctx.platform);
 * });
 *
 * // Client:
 * import { moveCursor } from '$live/cursors';
 * moveCursor.fireAndForget('board-1', { x: 100, y: 200 });  // no await, no reply
 * ```
 */
live.volatile = function volatileMarker(fn) {
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.volatile(fn) requires a handler function');
	}
	for (let cur = /** @type {any} */ (fn), depth = 0; typeof cur === 'function' && depth < 16; cur = cur.__wrappedFn, depth++) {
		if (cur.__isUpload === true) {
			throw new LiveError('VALIDATION', '[svelte-realtime] live.volatile() cannot wrap live.upload(); uploads require a response frame');
		}
	}
	// Like live(job), only this export may be called. Other modules can
	// still use the same job as a schedule or an effect.
	if (/** @type {any} */ (fn).__isCron || /** @type {any} */ (fn).__isEffect) fn = _handlerExport(fn, false);
	/** @type {any} */ (fn).__isLive = true;
	/** @type {any} */ (fn).__volatileRpc = true;
	return fn;
};

/**
 * Mark a live function (RPC, stream, or channel) as deprecated. Additive: wrap
 * any RPC / stream / channel handler - `live.deprecate(live.stream('feed', init), { use: 'feedV2' })`
 * or `live.deprecate(async (ctx) => {...}, { since: '0.6' })` - and the marker
 * composes with the handler's other markers in any wrap order (it is found
 * through the rateLimit / validated / idempotency / lock / breaker chain and the
 * stream re-wrappers alike). The server sends a one-shot `deprecation` signal on
 * the first response to each connection for the deprecated path; the client
 * surfaces it as a single dev-mode console warning. Negligible cost: one small
 * field, sent once per connection per path, and the warning itself is dev-only
 * on the client. NOT wired for `live.upload` handlers (they have no client warn
 * surface; deprecate the upload's caller-facing wrapper or rely on docs/types).
 *
 * @param {Function} fn - the handler to mark (any live function)
 * @param {{ message?: string, since?: string, use?: string, removeBy?: string }} [options]
 *   `message` (why / what changed), `since` (version it was deprecated in),
 *   `use` (the replacement path to point callers at), `removeBy` (when it will
 *   be removed). All optional and free-form strings.
 * @returns {Function} the marked export. The handler itself stays unmarked, so a
 *   replacement path built from the same function does not warn.
 *
 * @example
 * ```js
 * // src/lib/realtime/feed.js
 * import { live } from 'svelte-realtime';
 * export const legacyFeed = live.deprecate(
 *   live.stream('legacy-feed', async (ctx) => loadFeed(ctx)),
 *   { since: '0.6', use: 'feed', removeBy: '0.7', message: 'paginated feed replaces it' }
 * );
 * ```
 */
live.deprecate = function deprecateMarker(fn, options) {
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.deprecate(fn, options?) requires a handler function');
	}
	/** @type {Record<string, string>} */
	const info = {};
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null) {
			throw new Error('[svelte-realtime] live.deprecate: options must be an object');
		}
		for (const key of ['message', 'since', 'use', 'removeBy']) {
			const v = /** @type {any} */ (options)[key];
			if (v !== undefined) {
				if (typeof v !== 'string') {
					throw new Error(`[svelte-realtime] live.deprecate: ${key} must be a string`);
				}
				info[key] = v;
			}
		}
	}
	if (/** @type {any} */ (fn).__isCron || /** @type {any} */ (fn).__isEffect) {
		/** @type {any} */ (fn).__deprecated = info;
		return fn;
	}
	if (!_hasNestedStream(fn)) fn = _handlerExport(fn);
	/** @type {any} */ (fn).__isLive = true;
	/** @type {any} */ (fn).__deprecated = info;
	return fn;
};

installRateLimit(live);

installDevWarnings(live);

/**
 * Reset the per-topic coalesce registry. Tests only.
 * @internal
 */
export function _resetCoalesceRegistry() {
	_topicCoalesce.clear();
	_declaredCoalesce.clear();
	_declaredCoalescePattern.clear();
}

/**
 * Reset the per-topic ws subscriber map. Tests only.
 * @internal
 */
export function _resetTopicWsCounts() {
	_topicWsCounts.clear();
	_leaving.clear();
	_topicWsCountsWarnFired = false;
}

installIdempotency(live);
installRevoke(live);

installPush(live);

installForget(live);

/** @param {any} schema @param {any} input */
function _validatedInput(schema, input) {
	const result = _validate(schema, input);
	if (!result.ok) {
		const err = new LiveError('VALIDATION', result.message);
		/** @type {any} */ (err).issues = result.issues;
		throw err;
	}
	return result.data;
}

/**
 * Mark a function as RPC-callable with schema validation.
 * Validates args[0] against the schema before calling fn.
 * Supports any Standard Schema-compatible schema (https://standardschema.dev/),
 * including Zod, ArkType, Valibot v1+, and others.
 *
 * @param {any} schema - Zod, ArkType, Valibot, or any Standard Schema-compatible schema
 * @param {Function} fn - Handler function (ctx, validatedInput, ...rest)
 * @returns {Function}
 */
live.validated = function validated(schema, fn) {
	_assertRpcWrapperTarget('live.validated()', fn);
	if (typeof fn !== 'function') throw new TypeError('[svelte-realtime] live.validated(schema, fn) expects a handler function');
	if (typeof schema?.['~standard']?.validate !== 'function' &&
		typeof schema?.safeParse !== 'function' && typeof schema?._run !== 'function') {
		throw new TypeError('[svelte-realtime] live.validated(schema, fn) expects a Standard Schema validator, Zod safeParse() or Valibot _run()');
	}
	const wrapper = async function validatedWrapper(ctx, ...args) {
		args[0] = _validatedInput(schema, args[0]);
		return fn(ctx, ...args);
	};
	/** @type {any} */ (wrapper).__isLive = true;
	// Only this function owns the validation step. A stream loader copies
	// enumerable metadata from its input but must retain its own call boundary.
	Object.defineProperty(wrapper, '__isValidated', { value: true });
	Object.defineProperty(wrapper, '__schema', { value: schema });
	_markLayer(wrapper);
	Object.defineProperty(wrapper, '__computeRewrap', { value: (/** @type {Function} */ inner) => validated(schema, inner) });
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

/** @param {PromiseLike<unknown>} result */
function _asyncSchemaFailure(result) {
	// Validation is synchronous. Observe a late rejection without exposing it.
	Promise.resolve(result).catch(() => {});
	return {
		ok: /** @type {const} */ (false),
		message: 'Async schemas are not supported in live.validated(). Use a synchronous schema.',
		issues: [{ path: [], message: 'Async schema not supported' }]
	};
}

/**
 * Validate input against a Standard Schema-compatible schema, with legacy Zod/Valibot fallbacks.
 * @param {any} schema
 * @param {any} input
 * @returns {{ ok: true, data: any } | { ok: false, message: string, issues: Array<{ path: string[], message: string }> }}
 */
function _validate(schema, input) {
	// Standard Schema: schema exposes `~standard.validate` (https://standardschema.dev/)
	if (schema?.['~standard'] && typeof schema['~standard'].validate === 'function') {
		const result = schema['~standard'].validate(input);
		if (typeof result?.then === 'function') return _asyncSchemaFailure(result);
		if (result?.issues == null && result && typeof result === 'object' && 'value' in result) {
			return { ok: true, data: result.value };
		}
		const issues = (Array.isArray(result?.issues) ? result.issues : []).map((/** @type {any} */ i) => ({
			path: (i.path || []).map((/** @type {any} */ p) => {
				const key = typeof p === 'object' && p !== null && 'key' in p ? p.key : p;
				return key != null ? String(key) : '';
			}).filter((k) => k !== ''),
			message: i.message || 'Validation failed'
		}));
		return { ok: false, message: 'Validation failed', issues };
	}

	// Zod legacy fallback: schema has .safeParse method
	if (typeof schema?.safeParse === 'function') {
		const result = schema.safeParse(input);
		if (typeof result?.then === 'function') return _asyncSchemaFailure(result);
		if (result?.success === true && 'data' in result) {
			return { ok: true, data: result.data };
		}
		const issues = (result?.error?.issues || result?.error?.errors || []).map((/** @type {any} */ i) => ({
			path: i.path?.map(String) || [],
			message: i.message || 'Validation failed'
		}));
		return {
			ok: false,
			message: 'Validation failed',
			issues
		};
	}

	// Legacy Valibot schemas expose a runner directly.
	if (typeof schema?._run === 'function') {
		try {
			const entries = schema._run({ typed: false, value: input }, {});
			if (typeof entries?.then === 'function') return _asyncSchemaFailure(entries);
			if (entries && !entries.issues && entries.typed !== false && 'output' in entries) {
				return { ok: true, data: entries.output };
			}
			if (entries?.typed === true && !entries.issues && 'value' in entries) {
				return { ok: true, data: entries.value };
			}
			if (entries?.issues) {
				const issues = entries.issues.map((/** @type {any} */ i) => ({
					path: i.path?.map((/** @type {any} */ p) => String(p.key)) || [],
					message: i.message || 'Validation failed'
				}));
				return { ok: false, message: 'Validation failed', issues };
			}
		} catch {
			// Fall through
		}
	}

	// Unknown schema type - reject. Passing unvalidated input through is a security risk.
	return {
		ok: false,
		message: 'Unrecognized schema type passed to live.validated(). Supported: Standard Schema (https://standardschema.dev/), Zod (.safeParse), Valibot (._run).',
		issues: [{ path: [], message: 'Unrecognized schema type' }]
	};
}

/**
 * Set a global error handler for server-side errors (cron, effects, derived).
 * Without this, errors are logged in dev and silently swallowed in production.
 * @param {import('./server.d.ts').ServerErrorHandler} handler
 */
export function onError(handler) {
	state.serverErrorHandler = handler;
}

/**
 * Create a server-side scheduled function that publishes to a topic on a cron schedule.
 *
 * @param {string} schedule - Cron expression (5 fields: minute hour day month weekday)
 * @param {string} topic - Topic to publish results to
 * @param {Function} fn - Async function to run on schedule
 * @param {{ scope?: 'tenant' | 'shared' }} [options]
 * @returns {Function}
 */
live.cron = function cron(schedule, topic, fn, options) {
	_checkOptionNames('live.cron', options);
	const scope = _validateScope(options?.scope);
	let wireTopic = topic;
	if (scope === 'shared') {
		_assertLogicalSharedTopic(topic);
		wireTopic = _sharedTopic(topic);
	} else if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS)) {
		throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
	}
	fn = _handlerExport(fn);
	delete /** @type {any} */ (fn).__isLive;
	delete /** @type {any} */ (fn).__isBinary;
	delete /** @type {any} */ (fn).__isUpload;
	/** @type {any} */ (fn).__isCron = true;
	/** @type {any} */ (fn).__cronSchedule = schedule;
	/** @type {any} */ (fn).__cronScope = scope;
	/** @type {any} */ (fn).__cronTopic = wireTopic;
	/** @type {any} */ (fn).__cronParsed = _parseCron(schedule);
	return fn;
};

/**
 * Publish to an explicitly shared surface (`@s/<logical>`) from server code
 * outside a handler using the active server platform.
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 */
function _publishSharedFromPlatform(topic, event, data, options) {
	const platform = state.derivedPlatform || state.cronPlatform;
	if (!platform) {
		throw reportDeploymentFault('shared-platform', new LiveError('INTERNAL_ERROR', 'live.shared.publish requires an active server platform; call it after the realtime server is wired (inside a handler use ctx.shared.publish instead).'));
	}
	const { publishScoped } = _getCtxHelpers(platform);
	// The topic is the sender: a batch shared with another topic would share its egress decision.
	return _publishShared((wire, ev, value, opts) => publishScoped(wire, ev, value, opts, wire, wire), topic, event, data, options, 'live.shared.publish');
}

installReactiveFamilies({
	flagCell: _flagCell,
	installFlagWatcher: _installFlagWatcher,
	publishShared: _publishSharedFromPlatform,
	validateWindowSpec: _validateWindowSpec,
	leadingScopedLoaderChecks: _leadingScopedLoaderChecks,
	scopedStreamFilter: _scopedStreamFilter,
	copyLoaderGate: _copyLoaderGate,
	handlerExport: _handlerExport,
	hasNestedStream: _hasNestedStream,
	nestedStreamError: _nestedStreamError
});

// live.flag/derived/effect/aggregate registration bodies live in
// src/server/reactive-families.js; these thin wrappers keep them on the factory.
live.flag = function flag(...args) { return _flagRegister(...args); };

// live.derived: registration body in src/server/reactive-families.js.
live.derived = function derived(sources, fn, options) {
	if (typeof sources !== 'function') _assertSharedDerivedPipe(_hasPerSubscriberPipe(fn));
	const timeoutMs = options?.timeoutMs;
	_validateLaneTimeout('live.derived()', timeoutMs);
	const stream = _derivedRegister(sources, fn, options);
	/** @type {any} */ (stream).__derivedTimeoutMs = timeoutMs;
	return stream;
};

/** @type {boolean} Whether any dynamic derived streams have been registered */
let _hasDynamicDerived = false;

// live.effect: registration body in src/server/reactive-families.js.
live.effect = function effect(...args) { return _effectRegister(...args); };

/**
 * Register an effect. Called by the Vite-generated registry module.
 * @param {string} path
 * @param {Function} fn
 */
export function __registerEffect(path, fn) {
	if (/** @type {any} */ (fn).__lazy) {
		_queueLazy({ type: 'effect', path, loader: fn });
		refreshWatcherSources();
		return;
	}
	const sources = /** @type {any} */ (fn).__effectSources;
	const debounce = /** @type {any} */ (fn).__effectDebounce || 0;
	if (!sources) return;
	_removeEffectRegistration(path);
	const entry = { id: path, sources, fn, debounce, leaderOnly: Boolean(/** @type {any} */ (fn).__effectLeaderOnly), timer: null, limits: /** @type {any} */ (fn).__effectLimits, _declaration: fn };
	effectRegistry.set(path, entry);
	for (const src of sources) {
		let set = _effectBySource.get(src);
		if (!set) { set = new Set(); _effectBySource.set(src, set); }
		set.add(entry);
		_watchedTopics.add(src);
	}
	_maybeLateActivate();
}

/** @param {string} path */
function _removeEffectRegistration(path) {
	const prev = effectRegistry.get(path);
	if (prev) {
		_stopEffectEntry(prev);
		for (const src of prev.sources) {
			const set = _effectBySource.get(src);
			if (set) {
				set.delete(prev);
				if (set.size === 0) {
					_effectBySource.delete(src);
					_pruneWatchedTopic(src);
				}
			}
		}
		effectRegistry.delete(path);
	}
}

/**
 * Register an outbound webhook. Called by the Vite-generated registry module.
 * Outbound webhooks are effect-like: they watch source topics and fire on
 * publish (leader-gated), so they register into the same watched-topic index.
 * @param {string} path
 * @param {any} fn - The outbound-webhook marker object from `live.webhooks.outbound`.
 */
export function __registerWebhookOut(path, fn) {
	if (/** @type {any} */ (fn).__lazy) {
		_queueLazy({ type: 'webhookOut', path, loader: fn });
		return;
	}
	const sources = /** @type {any} */ (fn).__webhookOutSources;
	const config = /** @type {any} */ (fn).__webhookOutConfig;
	if (!sources || !config) return;
	_checkSharedDeadLetters(sources);
	_removeWebhookOutRegistration(path);
	// The registration path is the stable webhook id, carried on the entry so a
	// dead-lettered event can be replayed by looking the webhook back up by id.
	const entry = { id: path, sources, config, _declaration: fn };
	webhookOutRegistry.set(path, entry);
	_webhookOutById.set(path, entry);
	for (const src of sources) {
		let set = _webhookOutBySource.get(src);
		if (!set) { set = new Set(); _webhookOutBySource.set(src, set); }
		set.add(entry);
		_watchedTopics.add(src);
	}
	_maybeLateActivate();
}

/**
 * Remove a registered outbound webhook from all lookup maps and watched topics.
 * @param {string} path
 */
function _removeWebhookOutRegistration(path) {
	const prev = webhookOutRegistry.get(path);
	if (!prev) return;
	webhookOutRegistry.delete(path);
	if (_webhookOutById.get(path) === prev) _webhookOutById.delete(path);
	for (const src of prev.sources) {
		const set = _webhookOutBySource.get(src);
		if (set) {
			set.delete(prev);
			if (set.size === 0) {
				_webhookOutBySource.delete(src);
				_pruneWatchedTopic(src);
			}
		}
	}
}

/**
 * Per-topic value cells for `live.flag`. The cell holds the flag's current
 * value and is shared between the flag export's accessors (`get`/`set`/the
 * loader) and the eager refresh watcher installed at registry load. Keying on
 * the topic (rather than the export path) lets the watcher install before the
 * flag module is imported - the value the watcher captures from inbound sets is
 * exactly the value the flag's `.get()` reads once the module is imported.
 * @type {Map<string, { value: any }>}
 */
const _flagCells = new Map();

/**
 * Per-topic refresh watcher entries, so the install is idempotent across the
 * eager registry call and the flag module's own import.
 * @type {Map<string, { sources: string[], fn: Function, debounce: number, timer: ReturnType<typeof setTimeout> | null }>}
 */
const _flagWatchers = new Map();

/**
 * Get (or create) the value cell for a flag topic. A cell created by the eager
 * watcher path may not have a meaningful seed yet; the first caller that knows
 * the declared `initialValue` (the watcher install or the flag body, whichever
 * runs first) seeds it. Inbound sets always overwrite the seed.
 * @param {string} topic
 * @param {any} [initialValue]
 * @returns {import('./server/flag-value.js').FlagCell}
 */
function _flagCell(topic, initialValue) {
	let cell = _flagCells.get(topic);
	if (!cell) {
		cell = _createFlagCell(initialValue);
		_flagCells.set(topic, cell);
	} else if (cell.value === undefined && initialValue !== undefined) {
		// Adopt the declared initial value when the cell was created without
		// one (e.g. the eager watcher had no static initialValue to pass).
		cell.value = initialValue;
	}
	return cell;
}

/**
 * Install the per-topic flag refresh watcher into the effect index. Idempotent:
 * one watcher per topic, regardless of how many times this is called. The
 * watcher updates the topic's value cell on every inbound `set`, so a sync
 * `.get()` reflects the cluster-latest value from boot on every running replica.
 *
 * The bus inbound relay reaches `derivedPublishLocal -> fireWatchers(topic,
 * event, data)`, so a `set` originating on any replica updates the cell here
 * (the self-set echo on the origin is idempotent). `_maybeLateActivate()`
 * installs the publish wrap even when the flag is declared before
 * `_activateDerived`.
 * @param {string} topic
 */
function _installFlagWatcher(topic) {
	if (_flagWatchers.has(topic)) return;
	const cell = _flagCell(topic);
	const watcher = {
		sources: [topic],
		fn: function flagWatcher(event, data) { if (event === 'set') _storeFlag(cell, data); },
		debounce: 0,
		timer: null,
		// The cell only needs the newest value: a burst of sets coalesces into
		// one waiting update, and the watcher stays out of the effect metrics.
		limits: { maxConcurrent: 1, maxQueued: 1, overflow: 'coalesce', metered: false }
	};
	_flagWatchers.set(topic, watcher);
	let watcherSet = _effectBySource.get(topic);
	if (!watcherSet) { watcherSet = new Set(); _effectBySource.set(topic, watcherSet); }
	watcherSet.add(watcher);
	_watchedTopics.add(topic);
	_maybeLateActivate();
}

/**
 * Register a flag's refresh watcher eagerly. Called by the Vite-generated
 * registry module at registry-module load (the same lifecycle that activates
 * `live.effect` watchers), so the watcher is live from server boot on every
 * replica WITHOUT waiting for the flag module's first local import or subscribe.
 *
 * Carries the static topic and (when statically analyzable) the declared
 * `initialValue` so the cell is seeded before any inbound `set`. The flag's
 * `__register` stream entry is emitted alongside this and remains lazy; only the
 * watcher install is hoisted to boot.
 * @param {string} topic
 * @param {any} [initialValue]
 */
export function __registerFlag(topic, initialValue, options) {
	if (typeof topic !== 'string' || topic.length === 0) return;
	const scope = _validateScope(options?.scope);
	const wireTopic = scope === 'shared' ? _sharedTopic(topic) : topic;
	_flagCell(wireTopic, initialValue);
	_installFlagWatcher(wireTopic);
}

/**
 * Maximum number of hop buckets a single sliding window may allocate.
 * Sliding state is `O(bucketCount * per-bucket state)`, so a 10-hour
 * sliding window with 1-minute slides already weighs in at 600 buckets;
 * 1000 is a generous default that catches obviously-wrong configs
 * (e.g. 1ms slide on a 1s window) at module load time. Override via
 * `_setCapsForTest` if needed.
 */
export let MAX_AGGREGATE_BUCKETS = 1000;

/**
 * Validate a single window spec at module-load time. Throws on:
 *  - unknown `type`
 *  - tumbling without either `period` or `durationMs`
 *  - tumbling `period` outside the supported set
 *  - tumbling `anchor` that is truthy and not a finite number within the
 *    Date range, or a tumbling `durationMs` under 1
 *  - sliding without `durationMs` / `slideMs`, or with `slideMs > durationMs`
 *  - sliding bucket count exceeding `MAX_AGGREGATE_BUCKETS`
 *  - sliding without a `combine` field on every reducer that has `reduce`
 *
 * Failing fast at registration is the difference between "the demo never
 * boots and prints a clear stack trace" and "the demo boots and starts
 * silently dropping events into a bucket array that does not exist."
 *
 * @param {string} name
 * @param {any} spec
 * @param {Record<string, any>} reducers
 */
function _validateWindowSpec(name, spec, reducers) {
	if (!spec || typeof spec !== 'object') {
		throw new Error(`[svelte-realtime] live.aggregate window '${name}': spec must be an object`);
	}
	const type = spec.type;
	if (type !== 'lifetime' && type !== 'tumbling' && type !== 'sliding') {
		throw new Error(`[svelte-realtime] live.aggregate window '${name}': unknown type '${type}' (expected 'lifetime', 'tumbling', or 'sliding')`);
	}
	if (spec.debounce !== undefined) {
		if (typeof spec.debounce !== 'number' || !Number.isFinite(spec.debounce) || spec.debounce < 0 || spec.debounce > _MAX_TIMER_DELAY_MS) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': debounce must be a non-negative finite number <= ${_MAX_TIMER_DELAY_MS}`);
		}
	}
	if (type === 'tumbling') {
		const hasPeriod = typeof spec.period === 'string';
		const hasDuration = spec.durationMs !== undefined;
		if (hasPeriod === hasDuration) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': tumbling spec must have exactly one of 'period' or 'durationMs'`);
		}
		if (hasDuration && (typeof spec.durationMs !== 'number' || !Number.isFinite(spec.durationMs) || spec.durationMs <= 0)) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': tumbling 'durationMs' must be a positive finite number`);
		}
		if (hasPeriod && !['minute', 'hour', 'daily', 'monthly'].includes(spec.period)) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': tumbling period '${spec.period}' is not supported (expected 'minute' | 'hour' | 'daily' | 'monthly')`);
		}
		// A Date or a string here turns the boundary arithmetic into string
		// concatenation, an anchor outside the Date range loses the precision
		// that keeps a boundary after the current time, and a duration under
		// 1 ms closes the window on every timer tick. A falsy anchor means 0.
		if (hasDuration && spec.anchor && !(Number.isFinite(spec.anchor) && Math.abs(spec.anchor) <= 8.64e15)) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': tumbling 'anchor' must be a finite number of epoch milliseconds within the Date range (for a Date, pass date.getTime())`);
		}
		if (hasDuration && spec.durationMs < 1) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': tumbling 'durationMs' must be at least 1`);
		}
	}
	if (type === 'sliding') {
		if (typeof spec.durationMs !== 'number' || !Number.isFinite(spec.durationMs) || spec.durationMs <= 0) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': sliding requires a finite positive 'durationMs'`);
		}
		if (typeof spec.slideMs !== 'number' || !Number.isFinite(spec.slideMs) || spec.slideMs < 1) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': sliding requires a finite positive 'slideMs' >= 1`);
		}
		if (spec.slideMs > _MAX_TIMER_DELAY_MS) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': sliding 'slideMs' (${spec.slideMs}) must be <= ${_MAX_TIMER_DELAY_MS}`);
		}
		if (spec.slideMs > spec.durationMs) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': slideMs (${spec.slideMs}) must be <= durationMs (${spec.durationMs})`);
		}
		const bucketCount = Math.ceil(spec.durationMs / spec.slideMs);
		if (!Number.isFinite(bucketCount) || bucketCount < 1 || bucketCount > MAX_AGGREGATE_BUCKETS) {
			throw new Error(`[svelte-realtime] live.aggregate window '${name}': sliding bucket count ${bucketCount} exceeds MAX_AGGREGATE_BUCKETS (${MAX_AGGREGATE_BUCKETS}). Increase slideMs or shorten durationMs.`);
		}
		// Sliding requires combine on every reducer that has a reduce(); otherwise
		// the cross-bucket state cannot be recombined. Catch at module load.
		for (const [field, r] of Object.entries(reducers)) {
			if (r.reduce && typeof r.combine !== 'function') {
				throw new Error(`[svelte-realtime] live.aggregate window '${name}' (sliding): reducer '${field}' has reduce() but no combine(). Sliding windows merge state across hop buckets and need an explicit combine. See built-in helpers: combineSum, combineCounts, combineMax, combineMin, combineMerge.`);
			}
		}
	}
}

/**
 * Compute the next boundary timestamp for a tumbling window of the
 * given period in the given IANA time zone (default 'UTC'). Uses
 * `Intl.DateTimeFormat` for zone-correct, DST-correct, leap-day-correct
 * arithmetic without a third-party dependency.
 *
 * A period follows the local calendar in `tz`: the boundary is the first
 * instant after `now` at which the local minute / hour / day / month
 * changes. Across a DST change a day lasts 23 or 25 hours, an hour the
 * clocks skip has no window, an hour the clocks repeat is one window, and
 * a minute window still closes every minute.
 *
 * @param {number} now - epoch ms reference
 * @param {'minute' | 'hour' | 'daily' | 'monthly'} period
 * @param {string} tz
 * @returns {number} epoch ms of the next boundary > now
 */
function _nextBoundaryForPeriod(now, period, tz = 'UTC') {
	const local = _wallClockUtcInTz(now, tz);
	const d = new Date(local); // determinism-allow: splits a given instant into UTC fields, not a clock read
	const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate(), h = d.getUTCHours();
	const nextLocal = period === 'minute' ? Date.UTC(y, mo, day, h, d.getUTCMinutes() + 1)
		: period === 'hour' ? Date.UTC(y, mo, day, h + 1)
			: period === 'daily' ? Date.UTC(y, mo, day + 1)
				: Date.UTC(y, mo + 1, 1);
	let next = _zonedInstantAfter(nextLocal, tz, now);
	const offset = _tzOffsetAt(now, tz);
	if (_tzOffsetAt(next, tz) !== offset) {
		// The clocks change before `next`. Setting them back can start a new
		// period at the change itself (a minute window at 01:59 when 02:00
		// becomes 01:00 again, or an hour window when 03:45 becomes 02:45), so
		// find the minute of the change and compare its period with now's.
		let lo = Math.floor(now / 60_000), hi = Math.ceil(next / 60_000);
		while (hi - lo > 1) {
			const mid = Math.floor((lo + hi) / 2);
			if (_tzOffsetAt(mid * 60_000, tz) === offset) lo = mid;
			else hi = mid;
		}
		const change = hi * 60_000;
		if (change < next && _periodIndex(_wallClockUtcInTz(change, tz), period) !== _periodIndex(local, period)) next = change;
	}
	// Never hand back a boundary that has passed: the window would close on
	// every timer tick.
	return next > now ? next : (Math.floor(now / 60_000) + 1) * 60_000;
}

/**
 * The first instant after `after` at which the wall clock in `tz` reads
 * `local` (wall-clock fields encoded as UTC ms). A wall time the clocks
 * repeat has two such instants and the earlier one after `after` wins. A
 * wall time the clocks skip has none; its period starts when the skip
 * happens, which is what the offset in effect before the change gives.
 *
 * @param {number} local
 * @param {string} tz
 * @param {number} after
 * @returns {number}
 */
function _zonedInstantAfter(local, tz, after) {
	// The instant is within 14 hours of `local`, so the offsets a day either
	// side are the ones in effect before and after any change near it.
	const early = local - _tzOffsetAt(local - 86_400_000, tz);
	const late = local - _tzOffsetAt(local + 86_400_000, tz);
	let best = Infinity;
	for (const t of [early, late]) {
		if (t > after && t < best && _wallClockUtcInTz(t, tz) === local) best = t;
	}
	return best !== Infinity ? best : early;
}

/**
 * The offset of `tz` from UTC at instant `ms`, in ms (local minus UTC).
 *
 * @param {number} ms
 * @param {string} tz
 * @returns {number}
 */
function _tzOffsetAt(ms, tz) {
	const whole = ms - (((ms % 1000) + 1000) % 1000);
	return _wallClockUtcInTz(whole, tz) - whole;
}

/**
 * Number the local period a wall-clock reading (UTC-encoded, from
 * `_wallClockUtcInTz`) falls in: equal numbers name the same minute, hour,
 * day or month.
 *
 * @param {number} local
 * @param {'minute' | 'hour' | 'daily' | 'monthly'} period
 * @returns {number}
 */
function _periodIndex(local, period) {
	if (period === 'minute') return Math.floor(local / 60_000);
	if (period === 'hour') return Math.floor(local / 3_600_000);
	if (period === 'daily') return Math.floor(local / 86_400_000);
	const d = new Date(local); // determinism-allow: splits a given instant into UTC fields, not a clock read
	return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

/** One formatter per zone: building an `Intl.DateTimeFormat` costs far more than using it. */
const _tzFormatters = new Map();

/**
 * Reverse of the formatter: given a UTC ms reference, what is the same
 * wall-clock (year-month-day-hour-min-sec) but interpreted as if it
 * were in `tz`? Returns the equivalent UTC ms. Used to compute the
 * tz->UTC offset by subtracting from the input.
 *
 * @param {number} ms
 * @param {string} tz
 * @returns {number}
 */
function _wallClockUtcInTz(ms, tz) {
	let fmt = _tzFormatters.get(tz);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat('en-US', {
			timeZone: tz,
			year: 'numeric', month: 'numeric', day: 'numeric',
			hour: 'numeric', minute: 'numeric', second: 'numeric',
			hour12: false
		});
		_tzFormatters.set(tz, fmt);
	}
	// formatToParts takes the numeric epoch-ms directly; no intermediate Date.
	const parts = fmt.formatToParts(ms);
	const get = (k) => Number(parts.find(p => p.type === k)?.value);
	let h = get('hour'); if (h === 24) h = 0; // some Intl impls render midnight as 24
	return Date.UTC(get('year'), get('month') - 1, get('day'), h, get('minute'), get('second'), 0);
}

/**
 * Compute the next boundary for a tumbling window of fixed duration
 * anchored at `anchor` (default UTC epoch).
 *
 * @param {number} now - epoch ms
 * @param {number} durationMs
 * @param {number} [anchor]
 * @returns {number}
 */
function _nextBoundaryForDuration(now, durationMs, anchor = 0) {
	const elapsed = now - anchor;
	const periods = Math.floor(elapsed / durationMs) + 1;
	const next = anchor + periods * durationMs;
	// Float rounding can put a boundary on `now` itself; it must come after.
	return next > now ? next : next + durationMs;
}

/**
 * Built-in `combine` helpers for the common reducer shapes. Pass any of
 * these as `combine` on a reducer when using a sliding window:
 *
 * ```js
 * counts: {
 *   init: () => ({}),
 *   reduce: (acc, event, data) => {
 *     const next = { ...acc };
 *     const prev = Object.hasOwn(next, data.id) ? next[data.id] : 0;
 *     Object.defineProperty(next, data.id, { value: prev + 1, enumerable: true, configurable: true, writable: true });
 *     return next;
 *   },
 *   combine: combineCounts
 * }
 * ```
 *
 * Hand-roll your own combine for non-trivial reducers (top-K, percentile
 * sketches, custom state shapes). The escape hatch is fully intact.
 */
export const combineSum = (...buckets) => buckets.reduce((s, b) => s + (b ?? 0), 0);
export const combineMax = (...buckets) => {
	let best = -Infinity, seen = false;
	for (const b of buckets) { if (b == null || Number.isNaN(b)) continue; if (!seen || b > best) { best = b; seen = true; } }
	return seen ? best : 0;
};
export const combineMin = (...buckets) => {
	let best = Infinity, seen = false;
	for (const b of buckets) { if (b == null || Number.isNaN(b)) continue; if (!seen || b < best) { best = b; seen = true; } }
	return seen ? best : 0;
};
const _hasOwn = Object.prototype.hasOwnProperty;
const _propIsEnum = Object.prototype.propertyIsEnumerable;
export const combineCounts = (...buckets) => {
	const merged = {};
	for (let i = 0; i < buckets.length; i++) {
		const b = buckets[i];
		if (b == null || (typeof b !== 'object' && typeof b !== 'function')) continue;
		const keys = Object.keys(b);
		for (let j = 0; j < keys.length; j++) {
			const k = keys[j], prev = merged[k];
			if (prev === undefined) merged[k] = 0 + b[k];
			// Names inherited from Object.prototype hold no numbers.
			else if (typeof prev === 'number' || _hasOwn.call(merged, k)) merged[k] = prev + b[k];
			else Object.defineProperty(merged, k, { value: 0 + b[k], enumerable: true, configurable: true, writable: true });
		}
	}
	return merged;
};
export const combineMerge = (...buckets) => {
	const len = buckets.length;
	if (len === 0) return {};
	if (len === 1) return { ...buckets[0] };
	if (len === 2) return { ...buckets[0], ...buckets[1] };
	if (len === 3) return { ...buckets[0], ...buckets[1], ...buckets[2] };
	if (len === 4) return { ...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3] };
	if (len === 5) return { ...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3], ...buckets[4] };
	const merged = {};
	for (let i = 0; i < len; i++) {
		const b = buckets[i];
		if (b == null) continue;
		// Object.assign would run the inherited `__proto__` setter.
		if (!_hasOwn.call(b, '__proto__')) { Object.assign(merged, b); continue; }
		for (const k of Reflect.ownKeys(b)) {
			if (_propIsEnum.call(b, k)) Object.defineProperty(merged, k, { value: b[k], enumerable: true, configurable: true, writable: true });
		}
	}
	return merged;
};


// live.aggregate: registration body in src/server/reactive-families.js.
live.aggregate = function aggregate(...args) { return _aggregateRegister(...args); };

/** @param {string} path */
function _removeAggregateRegistration(path) {
	const prev = aggregateRegistry.get(path);
	if (!prev) return;
	_invalidateAggregateGeneration(prev);
	prev._aggregateBlocked = true;
	_dropHeld(prev);
	_clearAggregateTimers(prev);
	const prevTopic = prev.windowed ? prev.baseTopic : prev.topic;
	if (prevTopic && _aggregateByTopic.get(prevTopic) === prev) _aggregateByTopic.delete(prevTopic);
	const prevSet = _aggregateBySource.get(prev.source);
	if (prevSet) {
		prevSet.delete(prev);
		if (prevSet.size === 0) {
			_aggregateBySource.delete(prev.source);
			_pruneWatchedTopic(prev.source);
		}
	}
	aggregateRegistry.delete(path);
	_dropGenerationWait(prev);
}

/** @param {string} path @param {any} entry */
function _restoreAggregateRegistration(path, entry) {
	// A durable generation may have advanced while this entry was absent.
	if (_recheckAggregateGenerationOnRestore(entry)) return __registerAggregate(path, entry._declaration);
	entry.timer = null;
	if (!entry._persistedGeneration) entry._aggregateBlocked = false;
	aggregateRegistry.set(path, entry);
	_aggregateByTopic.set(entry.baseTopic || entry.topic, entry);
	let srcSet = _aggregateBySource.get(entry.source);
	if (!srcSet) { srcSet = new Set(); _aggregateBySource.set(entry.source, srcSet); }
	srcSet.add(entry);
	_watchedTopics.add(entry.source);
	restartSnapshots(entry);
	if (entry.windowStates) for (const win of entry.windowStates.values()) {
		if (win.type === 'tumbling') _scheduleNextBoundary(entry, win);
		else if (win.type === 'sliding') _scheduleNextSlide(entry, win);
	}
}

/**
 * Register an aggregate. Called by the Vite-generated registry module.
 * @param {string} path
 * @param {Function} fn
 */
export function __registerAggregate(path, fn) {
	if (/** @type {any} */ (fn).__lazy) {
		_queueLazy({ type: 'aggregate', path, loader: fn });
		refreshWatcherSources();
		return;
	}
	const windowsSpec = /** @type {any} */ (fn).__aggregateWindows;
	if (windowsSpec) {
		_registerWindowedAggregate(path, fn);
		return;
	}
	const source = /** @type {any} */ (fn).__aggregateSource;
	const reducers = /** @type {any} */ (fn).__aggregateReducers;
	const topic = /** @type {any} */ (fn).__aggregateBaseTopic || /** @type {any} */ (fn).__streamTopic;
	const forget = /** @type {any} */ (fn).__aggregateForget;
	const snapshot = /** @type {any} */ (fn).__aggregateSnapshot;
	const debounce = /** @type {any} */ (fn).__aggregateDebounce || 0;
	if (!source || !topic) return;
	_removeAggregateRegistration(path);
	_declaredStreamTopic.add(topic);
	const privacy = /** @type {any} */ (fn).__aggregatePrivacy || null;
	const initial = _createAggregateState(reducers, forget);
	const entry = {
		path, source, reducers, topic, state: initial, snapshot, debounce, timer: null, forget, _generation: 0, _declaration: fn,
		replay: Boolean(/** @type {any} */ (fn).__replay),
		relayOutput: /** @type {any} */ (fn).__aggregateRelayOutput !== false,
		leaderOnly: Boolean(/** @type {any} */ (fn).__aggregateLeaderOnly),
		_reducerEntries: Object.entries(reducers), _hydrationPromise: null,
		// k-anon / DP privacy state. `cohort` counts distinct contributors (only
		// when a contributor extractor is configured); `_lastWire` holds the last
		// value that passed the gate (initialized to the zero state) so the
		// initial-load loader and a held suppression never expose the live
		// below-k aggregate. `_windowStart` 0 keeps the single-state seed stable.
		privacy,
		cohort: (privacy && privacy.contributor) ? new Set() : null,
		_windowStart: 0,
		_lastWire: privacy ? _computeAggregateState(forget === 'reset' ? _copyAggregateState(initial) : { ...initial }, reducers) : undefined
	};

	_bootstrapAggregateGeneration(entry);
	entry._startHydration = () => startSnapshots(entry, () => snapshot);

	aggregateRegistry.set(path, entry);
	_aggregateByTopic.set(topic, entry);
	let srcSet = _aggregateBySource.get(source);
	if (!srcSet) { srcSet = new Set(); _aggregateBySource.set(source, srcSet); }
	srcSet.add(entry);
	_watchedTopics.add(source);
	_maybeLateActivate();
	entry._startHydration();
}

/**
 * Register a windowed aggregate. Builds one entry that holds N window
 * states (`entry.windowStates: Map<windowName, winState>`), schedules
 * boundary timers (tumbling) and slide timers (sliding), and hydrates
 * each window from its optional per-window snapshot.
 *
 * @param {string} path
 * @param {Function} fn
 */
function _registerWindowedAggregate(path, fn) {
	const source = /** @type {any} */ (fn).__aggregateSource;
	const reducers = /** @type {any} */ (fn).__aggregateReducers;
	const baseTopic = /** @type {any} */ (fn).__aggregateBaseTopic;
	const forget = /** @type {any} */ (fn).__aggregateForget;
	const snapshots = /** @type {any} */ (fn).__aggregateSnapshots || {};
	const legacySnapshot = /** @type {any} */ (fn).__aggregateSnapshot;
	const debounce = /** @type {any} */ (fn).__aggregateDebounce || 0;
	const windowsSpec = /** @type {any} */ (fn).__aggregateWindows;
	if (!source || !baseTopic || !windowsSpec) return;
	_removeAggregateRegistration(path);
	const privacy = /** @type {any} */ (fn).__aggregatePrivacy || null;

	const _reducerEntries = Object.entries(reducers);
	/** @type {Map<string, any>} */
	const windowStates = new Map();
	const entry = {
		path,
		source,
		reducers,
		_reducerEntries,
		baseTopic,
		windowStates,
		debounce,
		_hydrationPromise: null,
		windowed: true,
		forget, _generation: 0, _declaration: fn,
		replay: Boolean(/** @type {any} */ (fn).__replay),
		relayOutput: /** @type {any} */ (fn).__aggregateRelayOutput !== false,
		leaderOnly: Boolean(/** @type {any} */ (fn).__aggregateLeaderOnly),
		// The event fold checks for a passed boundary only when a window tumbles.
		_tumbling: Object.values(windowsSpec).some((spec) => spec.type === 'tumbling'),
		privacy
	};

	// Boundaries and seeds come from the exact clock, not the 1 Hz-cached
	// `now()`: a window must close at its boundary, and an app naming the
	// current window from Date.now() must agree with it about which one that is.
	const wall = wallEpoch();
	for (const [wn, spec] of Object.entries(windowsSpec)) {
		const outputTopic = `${baseTopic}:${wn}`;
		_declaredStreamTopic.add(outputTopic);
		const winDebounce = (typeof spec.debounce === 'number' && spec.debounce >= 0) ? spec.debounce : debounce;
		if (spec.type === 'lifetime') {
			windowStates.set(wn, {
				type: 'lifetime', spec, name: wn, outputTopic,
				state: _createAggregateState(reducers, forget),
				debounce: winDebounce, timer: null
			});
		} else if (spec.type === 'tumbling') {
			const boundaryAfter = spec.period
				? (/** @type {number} */ t) => _nextBoundaryForPeriod(t, spec.period, spec.tz || 'UTC')
				: (/** @type {number} */ t) => _nextBoundaryForDuration(t, spec.durationMs, spec.anchor || 0);
			const nextBoundary = boundaryAfter(wall);
			windowStates.set(wn, {
				type: 'tumbling', spec, name: wn, outputTopic,
				state: _createAggregateState(reducers, forget),
				debounce: winDebounce, timer: null,
				boundaryTimer: null,
				boundaryAfter,
				nextBoundary,
				near: nextBoundary - wall <= _TUMBLE_LEAD_MS
			});
		} else if (spec.type === 'sliding') {
			const bucketCount = Math.ceil(spec.durationMs / spec.slideMs);
			const buckets = [];
			for (let i = 0; i < bucketCount; i++) {
				buckets.push(_createAggregateState(reducers, forget));
			}
			windowStates.set(wn, {
				type: 'sliding', spec, name: wn, outputTopic,
				buckets,
				bucketCount,
				bucketIndex: 0,
				debounce: winDebounce, timer: null,
				slideTimer: null
			});
		}
	}

	// Per-window privacy state. cohort (lifetime/tumbling) or bucketCohorts
	// (sliding) count distinct contributors; _windowStart seeds the per-window
	// noise (the tumbling boundary, so each window draws fresh noise); _lastWire
	// holds the last gated value (init = the zero window state) so the loader and
	// a held suppression never reveal the live below-k window.
	if (privacy) {
		for (const win of windowStates.values()) {
			win.privacy = privacy;
			if (win.type === 'sliding') {
				win.bucketCohorts = privacy.contributor ? win.buckets.map(() => new Set()) : null;
			} else {
				win.cohort = privacy.contributor ? new Set() : null;
			}
			// Seed the per-window noise. Tumbling: the boundary (fresh per window).
			// Sliding: the wall-clock slide epoch (fresh per slide, and aligned
			// across replicas which all floor the same clock) so the noise offset
			// does not stay constant for the whole process - a constant offset on a
			// continuously-sliding window lets an observer difference it away.
			// Lifetime / single-state stay 0 (no boundary; the constant-offset
			// continual-observation limit is documented).
			win._windowStart = win.type === 'tumbling'
				? win.nextBoundary
				: (win.type === 'sliding' ? Math.floor(wall / win.spec.slideMs) : 0);
			win._lastWire = forget === 'reset' ? _copyAggregateState(_computeWindowState(win, reducers)) : _computeWindowState(win, reducers);
		}
	}

	// Hydrate per-window snapshots in parallel. Lifetime can also be fed
	// by the legacy `snapshot` option for backwards compat with apps that
	// adopted windows by adding a single `lifetime` slot.
	_bootstrapAggregateGeneration(entry);
	entry._startHydration = () => startSnapshots(entry, ({ name }) =>
		(Object.hasOwn(snapshots, name) && snapshots[name]) || (name === 'lifetime' ? legacySnapshot : null));

	aggregateRegistry.set(path, entry);
	_aggregateByTopic.set(baseTopic, entry);
	let srcSet = _aggregateBySource.get(source);
	if (!srcSet) { srcSet = new Set(); _aggregateBySource.set(source, srcSet); }
	srcSet.add(entry);
	_watchedTopics.add(source);
	_maybeLateActivate();
	entry._startHydration();

	// Schedule boundary / slide timers. Captured `entry` lets the timer
	// re-arm itself across multiple boundaries without re-registering.
	for (const win of windowStates.values()) {
		if (win.type === 'tumbling') {
			_scheduleNextBoundary(entry, win);
		} else if (win.type === 'sliding') {
			_scheduleNextSlide(entry, win);
		}
	}
}

/**
 * Arm the boundary timer for a tumbling window. It wakes `_TUMBLE_LEAD_MS`
 * ahead of the boundary to mark the window `near` (the event fold then checks
 * the exact clock), and again at the boundary, where it closes the window if
 * the exact clock has reached it (`_rollTumblingWindow`) and re-arms toward
 * the next one. A wake before the boundary - the lead, a capped hop on a long
 * wait, or a wall clock stepped back while waiting - only re-arms, so the
 * window never closes early and never closes the same boundary twice.
 * Self-rearming so a window keeps tumbling for the lifetime of the process.
 *
 * @param {any} entry
 * @param {any} win
 */
function _scheduleNextBoundary(entry, win) {
	const remaining = win.nextBoundary - wallEpoch();
	const wait = remaining > _TUMBLE_LEAD_MS ? remaining - _TUMBLE_LEAD_MS : remaining;
	win.boundaryTimer = setTimer(() => {
		win.boundaryTimer = null;
		try {
			const wall = wallEpoch();
			win.near = win.nextBoundary - wall <= _TUMBLE_LEAD_MS;
			_rollTumblingWindow(entry, win, wall);
		} finally {
			// Always re-arm: an uncaught throw above (an app init()) would otherwise
			// leave the window permanently un-scheduled. The roll advances the
			// boundary before it runs app code, so this never re-arms at a boundary
			// that has passed and spins.
			_scheduleNextBoundary(entry, win);
		}
	}, Math.min(Math.max(0, wait), _MAX_TIMER_DELAY_MS));
	// Don't keep the event loop alive solely for cron-like tumbling --
	// matches the cron interval's implicit ref behavior; tests / clean
	// shutdown can still kill the timer via `_clearAggregateTimers`.
	if (typeof win.boundaryTimer.unref === 'function') win.boundaryTimer.unref();
}

/**
 * Comparable form of a computed window value, for the slide's unchanged-value
 * check. A value JSON cannot encode yields a fresh symbol, which never compares
 * equal, so such a slide re-seeds and publishes as before.
 * @param {unknown} value
 * @returns {string | symbol}
 */
function _slideFingerprint(value) {
	try {
		const s = JSON.stringify(value);
		return typeof s === 'string' ? s : Symbol('unencodable');
	} catch {
		return Symbol('unencodable');
	}
}

/**
 * Arm the slide timer for a sliding window. On fire: rotate the ring
 * (advance bucketIndex; init() the new current bucket), publish the
 * post-slide state when eviction changed the combined value, and re-arm.
 * Slides that leave the combined value unchanged skip publishing (avoiding
 * idle churn on every window and preventing fresh noise draws over an
 * unchanged value on privacy windows).
 *
 * @param {any} entry
 * @param {any} win
 */
function _scheduleNextSlide(entry, win) {
	win.slideTimer = setTimer(() => {
		win.slideTimer = null;
		try {
			if (entry._aggregateBlocked || entry._requiresGenerationStore) return;
			const generation = entry._generation;
			// Remember the combined value before the eviction so an idle slide
			// or empty-bucket eviction skips publishing (and for privacy windows,
			// avoids drawing fresh noise over an already-released value).
			let before;
			try {
				before = _slideFingerprint(_computeWindowState(win, entry.reducers, entry._reducerEntries));
			} catch (err) {
				_warnAggregateWindowFailure(entry, err);
				return;
			}
			if (generation !== entry._generation) return;
			let initial;
			try {
				initial = _createAggregateState(entry.reducers, entry.forget);
			} catch (err) {
				_warnAggregateWindowFailure(entry, err, 'init');
				return;
			}
			if (generation !== entry._generation) return;
			// Advance the ring head and clear the new current bucket.
			win.bucketIndex = (win.bucketIndex + 1) % win.bucketCount;
			win.buckets[win.bucketIndex] = initial;
			// The evicted bucket's contributors leave the k-anonymity cohort too.
			if (win.bucketCohorts) win.bucketCohorts[win.bucketIndex] = new Set();
			// An eviction that changes nothing (an idle window, or a bucket whose
			// removal leaves the combined value identical) keeps the current seed
			// and publishes nothing. Subscribers already hold the value, pending
			// debounced publishes still land, and privacy windows avoid releasing
			// independent noise draws over the same value. Eviction only shrinks
			// the cohort, so skipping cannot hide a value the threshold would newly
			// release.
			let afterState;
			try {
				afterState = _computeWindowState(win, entry.reducers, entry._reducerEntries);
			} catch (err) {
				_warnAggregateWindowFailure(entry, err);
				return;
			}
			if (generation !== entry._generation) return;
			const afterFingerprint = _slideFingerprint(afterState);
			if (generation !== entry._generation || before === afterFingerprint) return;
			// Refresh the noise seed on a slide that changes the value, from the
			// exact wall-clock slide epoch (replicas sliding in the same epoch share
			// it), so the noise offset does not stay constant across changing
			// releases. It moves forward on every re-seed: a clock stepped back, or
			// a slide that fires a hair early, would otherwise repeat an earlier seed
			// and with it that slide's noise.
			if (win.privacy) win._windowStart = Math.max(win._windowStart + 1, Math.floor(wallEpoch() / win.spec.slideMs));
			// Publish the post-slide combined state so a subscriber sees
			// values dropping out of the window even when no fresh events
			// are arriving.
			_dropHeld(win);
			try {
				_publishWindow(entry, win, state.cronPlatform, afterState);
			} catch (err) {
				_warnAggregateWindowFailure(entry, err);
			}
		} finally {
			// Always re-arm - see _scheduleNextBoundary.
			_scheduleNextSlide(entry, win);
		}
	}, win.spec.slideMs);
	if (typeof win.slideTimer.unref === 'function') win.slideTimer.unref();
}

/**
 * Tear down all timers belonging to a windowed aggregate entry. Called
 * from HMR clear and tests.
 *
 * @param {any} entry
 */
function _clearAggregateTimers(entry) {
	if (!entry || !entry.windowStates) return;
	for (const win of entry.windowStates.values()) {
		_dropHeld(win);
		if (win.boundaryTimer) { clearTimer(win.boundaryTimer); win.boundaryTimer = null; }
		if (win.slideTimer) { clearTimer(win.slideTimer); win.slideTimer = null; }
	}
}

/**
 * Test-only helper. Clear every registered aggregate (windowed or
 * single-state) and the source-watch index. Tests that register
 * windowed aggregates should call this in their `afterEach` to prevent
 * boundary / slide timers from leaking across cases.
 */
export function _resetAggregates() {
	for (const e of aggregateRegistry.values()) {
		_dropGenerationWait(e);
		_invalidateAggregateGeneration(e);
		e._aggregateBlocked = true;
		_dropHeld(e);
		_clearAggregateTimers(e);
	}
	aggregateRegistry.clear();
	_aggregateByTopic.clear();
	// Drop the keyed-noise block memo with the aggregates that produced it: it
	// retains derived key material whose lifetime should not outlive them (HMR
	// reloads, test teardown).
	_resetNoiseBlockCache();
	for (const src of _aggregateBySource.keys()) {
		_aggregateBySource.delete(src);
		_pruneWatchedTopic(src);
	}
}

/**
 * Conditional stream activation. Wraps a stream function with a predicate.
 * If the predicate returns false, responds with a gated (no-op) response.
 * Stacked gates evaluate outer-to-inner with short-circuiting so every
 * declared gate must pass before subscribing.
 *
 * @param {(ctx: any, ...args: any[]) => boolean | Promise<boolean>} predicate
 * @param {Function} fn - The stream function to wrap
 * @returns {Function}
 */
live.gate = function gate(predicate, fn) {
	if (typeof fn !== 'function') throw _gateRequiresStream();
	if (typeof predicate !== 'function') {
		throw new LiveError('VALIDATION', '[svelte-realtime] live.gate(predicate, fn) requires a predicate function');
	}
	_assertCheck(predicate, 'live.gate: the predicate');
	const wrapper = async function gatedWrapper(ctx, ...args) {
		return fn(ctx, ...args);
	};

	_copyStreamMeta(wrapper, fn);
	/** @type {any} */ (wrapper).__isLive = true;
	const prior = _streamGatePredicate(fn);
	_setStreamGate(wrapper, prior
		? async function composedGatePredicate(ctx, ...args) {
			if (!_passed(await predicate(ctx, ...args))) return false;
			return _passed(await prior(ctx, ...args));
		}
		: predicate);
	_markLayer(wrapper);
	// Registration walks this chain to stamp the path onto rate-limit and
	// idempotency wrappers inside the gated function.
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	if (/** @type {any} */ (fn).__isAggregate && /** @type {any} */ (fn).__windowStreams) {
		/** @type {Record<string, Function>} */
		const wrappedWindows = {};
		for (const [wn, winFn] of Object.entries(/** @type {any} */ (fn).__windowStreams)) {
			wrappedWindows[wn] = live.gate(predicate, /** @type {Function} */ (winFn));
		}
		/** @type {any} */ (wrapper).__windowStreams = wrappedWindows;
	}

	return wrapper;
};

// The first gate found already includes its inner gates. Looking through
// loader wrappers also finds gates whose metadata was not copied onto them.
/** @param {any} fn @returns {Function | null} */
function _streamGatePredicate(fn) {
	const seen = new Set();
	for (let layer = fn; typeof layer === 'function' && !seen.has(layer); layer = layer.__wrappedFn) {
		seen.add(layer);
		if (layer.__isGated && typeof layer.__gatePredicate === 'function') return layer.__gatePredicate;
	}
	return null;
}

/** @param {any} fn @param {Function | null} predicate */
function _setStreamGate(fn, predicate) {
	if (!predicate) return;
	fn.__isGated = true;
	fn.__gatePredicate = predicate;
}

/**
 * Hoist only leading `live.gate()` layers of a stream loader chain (at the top
 * or directly below leading `live.scoped()` layers). A `live.gate()` sitting
 * below another wrapper (`live.validated`, `live.rateLimit`, `live.idempotent`,
 * `live.lock`, `live.breaker`, etc.) would judge raw unvalidated args or bypass
 * the outer wrapper if hoisted, so it is refused at declaration with `VALIDATION`.
 *
 * @param {Function} target
 * @param {Function} loader
 * @param {string} [primitive]
 */
function _copyLoaderGate(target, loader, primitive = 'live.stream()') {
	let predicate = null;
	let sawOther = false;
	const seen = new Set();
	for (let layer = /** @type {any} */ (loader); typeof layer === 'function' && !seen.has(layer); layer = layer.__wrappedFn) {
		seen.add(layer);
		if (layer.__isGated && typeof layer.__gatePredicate === 'function') {
			if (sawOther) {
				throw new LiveError(
					'VALIDATION',
					'[svelte-realtime] live.gate() cannot sit below another wrapper in a ' + primitive +
					' loader: move live.gate() outside the wrapper (or wrap the stream declaration) so it does not judge raw args ahead of the outer wrapper.'
				);
			}
			if (!predicate) predicate = layer.__gatePredicate;
		} else if (layer.__isScoped === true) {
			// Leading live.scoped layers run ahead of the gate and remain transparent.
		} else {
			sawOther = true;
		}
	}
	_setStreamGate(target, predicate);
}

function _gateRequiresStream() {
	return new LiveError(
		realtimeErrorCode(REALTIME_ERROR_IDS.GATE_REQUIRES_STREAM),
		realtimeErrorMessage(REALTIME_ERROR_IDS.GATE_REQUIRES_STREAM)
	);
}

/** @param {any} fn */
function _assertGateRoute(fn) {
	if (!fn.__isStream && !(fn.__isAggregate && fn.__windowStreams) && _streamGatePredicate(fn)) {
		throw _gateRequiresStream();
	}
}

/**
 * Wrap a live function with an authorization predicate. Throws when the
 * predicate returns false: UNAUTHENTICATED when the connection carries no
 * authenticated identity, FORBIDDEN otherwise. Predicate may be sync or async.
 *
 * Around a stream or a channel the predicate is a subscribe-time access
 * check, the same as the stream's `access` option, and runs after any
 * `access` the wrapped stream declares. It gets the validated stream args and
 * runs before the socket joins the topic, so a refused subscribe gets no
 * subscription and no data: no loader result, channel answer, replay, delta
 * or `fromSeq` answer. A throwing predicate refuses too; a `LiveError` keeps
 * its code. Nested layers check from the outermost in. A background reload of
 * the loader checks it again under the subscriber it runs as and does not
 * publish what it refuses.
 *
 * Composes with `live.validated`, `live.rateLimit`, and other wrappers, in
 * the order they are declared. Declare it outside `live.breaker`:
 * `live.scoped(predicate, live.breaker(options, fn))`; `live.breaker` refuses
 * a scoped function at declaration.
 *
 * @param {(ctx: any, ...args: any[]) => boolean | Promise<boolean>} predicate
 * @param {Function} fn - Live function to wrap
 * @returns {Function}
 *
 * @example
 * ```js
 * export const updateOrg = live.scoped(
 *   live.access.org({ from: (ctx, input) => input?.orgId }),
 *   live.validated(OrgSchema, async (ctx, { orgId, ...patch }) => db.orgs.update(orgId, patch))
 * );
 * ```
 */
live.scoped = function scoped(predicate, fn) {
	if (typeof predicate !== 'function') {
		throw new Error('[svelte-realtime] live.scoped(predicate, fn) requires a predicate function');
	}
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.scoped(predicate, fn) requires a handler function');
	}
	_assertCheck(predicate, 'live.scoped: the predicate');
	const isStream = !!(/** @type {any} */ (fn).__isStream);
	// A stream's subscribe runs the predicate as its access filter, then calls
	// the loader with the same ctx and args. The filter records that admission
	// and the loader takes it, so one subscribe evaluates the predicate once;
	// dispatch drops the record when the subscribe settles. Any other call (a
	// reload runs under a copy of the ctx, a direct call from server code)
	// finds no record and checks the predicate itself. Args are compared by
	// identity, so the loader skips the check only for the exact values the
	// predicate saw.
	const wrapper = async function scopedWrapper(ctx, ...args) {
		// Also when `fn` is a plain loader: live.stream folds a scoped loader's
		// predicate into its filter, which records the admission for this wrapper.
		if (ctx !== null && typeof ctx === 'object' && _takeStreamAdmission(ctx, wrapper, args)) {
			return fn(ctx, ...args);
		}
		if (!_passed(await predicate(ctx, ...args))) {
			// Authenticated-identity semantics, not a ctx.user null check: the
			// adapter always upgrades with a non-null userData, so `ctx.user`
			// alone would classify every anonymous connection as FORBIDDEN.
			const code = ctx && _getAuthenticatedId(ctx) !== null ? 'FORBIDDEN' : 'UNAUTHENTICATED';
			throw new LiveError(code, code === 'UNAUTHENTICATED' ? 'Authentication required' : 'Access denied');
		}
		return fn(ctx, ...args);
	};
	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isScoped = true;
	_markLayer(wrapper);
	/** @type {any} */ (wrapper).__scopedPredicate = predicate;
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	if (isStream) {
		_copyStreamMeta(wrapper, fn);
		// Dispatch runs `__streamFilter` before the wire subscribe and before
		// every answer that carries data. A nested scoped layer, also one
		// reached through other wrappers, carries its chain on its filter, so
		// the layers share one chain.
		const prior = /** @type {any} */ (fn).__streamFilter;
		const innerChecks = prior ? prior.__scopedChecks : undefined;
		/** @type {any} */ (wrapper).__streamFilter = _scopedStreamFilter(
			innerChecks ? prior.__scopedAccess : prior,
			[{ owner: wrapper, predicate }, ...(innerChecks || [])]
		);
	} else if (/** @type {any} */ (fn).__isAggregate && /** @type {any} */ (fn).__windowStreams) {
		// Windowed aggregate root: propagate the predicate onto every per-window
		// stream so subscribing to any window checks the predicate before joining.
		_copyStreamMeta(wrapper, fn);
		/** @type {Record<string, Function>} */
		const wrappedWindows = {};
		for (const [wn, winFn] of Object.entries(/** @type {any} */ (fn).__windowStreams)) {
			wrappedWindows[wn] = live.scoped(predicate, /** @type {Function} */ (winFn));
		}
		/** @type {any} */ (wrapper).__windowStreams = wrappedWindows;
	}
	return wrapper;
};

/**
 * The subscribe-time access filter of a stream guarded by `live.scoped`. A
 * false result is refused by dispatch with the same UNAUTHENTICATED or
 * FORBIDDEN the loader would throw. The stream's own `access` runs first,
 * then the scoped predicates from the outermost in, the order the loaders
 * would check them. Admissions are recorded only once every check passed.
 *
 * @param {Function | null | undefined} access
 * @param {Array<{ owner: Function, predicate: Function }>} checks
 * @returns {Function}
 */
function _scopedStreamFilter(access, checks) {
	const filter = async function scopedStreamFilter(ctx, ...args) {
		if (access && !_passed(await access(ctx, ...args))) return false;
		for (const check of checks) {
			if (!_passed(await check.predicate(ctx, ...args))) return false;
		}
		if (ctx !== null && typeof ctx === 'object') {
			for (const check of checks) _recordStreamAdmission(ctx, check.owner, args);
		}
		return true;
	};
	/** @type {any} */ (filter).__scopedChecks = checks;
	/** @type {any} */ (filter).__scopedAccess = access || null;
	return filter;
}

/**
 * The `live.scoped` layers anywhere inside a wrapper chain, outermost first,
 * found through the `__wrappedFn` chain every wrapper records. `live.breaker`
 * uses this to refuse any scoped layer anywhere below it.
 *
 * @param {Function} fn
 * @returns {Array<{ owner: Function, predicate: Function }>}
 */
function _scopedLoaderChecks(fn) {
	/** @type {Array<{ owner: Function, predicate: Function }>} */
	const checks = [];
	const seen = new Set();
	for (let f = /** @type {any} */ (fn); typeof f === 'function' && !seen.has(f); f = f.__wrappedFn) {
		seen.add(f);
		if (f.__isScoped === true && typeof f.__scopedPredicate === 'function') checks.push({ owner: f, predicate: f.__scopedPredicate });
	}
	return checks;
}

/**
 * Leading `live.scoped` layers of a stream loader chain (the outermost layer
 * and any `live.scoped` layers directly below it). Declared order is the
 * semantics: a `live.scoped` layer sitting below any other wrapper
 * (`live.validated`, `live.rateLimit`, `live.idempotent`, `live.lock`, etc.)
 * is refused at declaration with `REALTIME-ERR-SCOPED-BELOW-WRAPPER` rather
 * than running the predicate ahead of the outer wrapper.
 *
 * @param {Function} fn
 * @param {string} [primitive]
 * @returns {Array<{ owner: Function, predicate: Function }>}
 */
function _leadingScopedLoaderChecks(fn, primitive = 'live.stream()') {
	/** @type {Array<{ owner: Function, predicate: Function }>} */
	const leading = [];
	let sawNonScoped = false;
	const seen = new Set();
	for (let f = /** @type {any} */ (fn); typeof f === 'function' && !seen.has(f); f = f.__wrappedFn) {
		seen.add(f);
		if (f.__isScoped === true && typeof f.__scopedPredicate === 'function') {
			if (sawNonScoped) {
				const hint = primitive === 'live.stream()'
					? ': move live.scoped() outermost (live.stream(topic, live.scoped(predicate, wrapper(loader)))) or, when the predicate needs validated input, validate with the stream args option (live.stream(topic, live.scoped(predicate, loader), { args: schema })), which runs before the subscribe filter'
					: primitive === 'live.room()'
						? ' (live.room()): move live.scoped() outermost on init or gate the room with its guard option'
						: ' (' + primitive + '): move live.scoped() outermost so it leads the loader chain or wraps the stream declaration';
				throw new LiveError(
					realtimeErrorCode(REALTIME_ERROR_IDS.SCOPED_BELOW_WRAPPER),
					realtimeErrorMessage(REALTIME_ERROR_IDS.SCOPED_BELOW_WRAPPER, hint)
				);
			}
			leading.push({ owner: _scopedExportOwners.get(f) || f, predicate: f.__scopedPredicate });
		} else {
			sawNonScoped = true;
		}
	}
	return leading;
}

/**
 * Build the registered declaration error for nesting a stream as another
 * stream primitive's loader.
 *
 * @param {string} [primitive]
 * @returns {LiveError}
 */
function _nestedStreamError(primitive = 'live.stream()') {
	return new LiveError(
		realtimeErrorCode(REALTIME_ERROR_IDS.NESTED_STREAM_LOADER),
		realtimeErrorMessage(
			REALTIME_ERROR_IDS.NESTED_STREAM_LOADER,
			' (' + primitive + '): pass the underlying loader function directly and compose access checks with live.scoped() or the access option'
		)
	);
}

/**
 * Static derived recomputation keeps computation wrappers and skips
 * subscription admission, which has already run for every recipient, and the
 * wrappers that serve one caller, because it has none.
 *
 * @param {Function} fn
 * @param {Set<any>} [seen]
 * @returns {Function}
 */
function _unwrapStaticDerivedCompute(fn, seen = new Set()) {
	let cur = /** @type {any} */ (fn);
	while (typeof cur === 'function' && !seen.has(cur) && typeof cur.__wrappedFn === 'function' && _isOwnLayer(cur)) {
		const rewrap = cur.__isDerivedWrapper ? null : cur.__breakerRewrap || cur.__pipeRewrap || cur.__computeRewrap;
		if (typeof rewrap === 'function') {
			seen.add(cur);
			const inner = _unwrapStaticDerivedCompute(cur.__wrappedFn, seen);
			if (inner === cur.__wrappedFn) return cur;
			const outer = rewrap(inner);
			outer.__wrappedFn = inner;
			outer.__breakerFallback = cur.__breakerFallback;
			return outer;
		}
		if (cur.__isScoped === true || cur.__isGated === true || cur.__isRateLimited === true || cur.__isIdempotent === true || cur.__isDerivedWrapper === true) {
			seen.add(cur);
			cur = cur.__wrappedFn;
			continue;
		}
		break;
	}
	return cur;
}

/**
 * Walk `__wrappedFn` to the innermost loader function for static inspection.
 * @param {any} fn
 * @returns {any}
 */
function _innermostWrappedFn(fn) {
	const seen = new Set();
	let cur = fn;
	while (typeof cur === 'function' && !seen.has(cur) && typeof cur.__wrappedFn === 'function') {
		seen.add(cur);
		cur = cur.__wrappedFn;
	}
	return cur;
}

/**
 * Report whether `fn` or any layer along its `__wrappedFn` chain carries a
 * per-subscriber `pipe()` transform (`pipe.filter` or a ctx-taking
 * `transformInit`).
 * @param {any} fn
 * @returns {boolean}
 */
function _hasPerSubscriberPipe(fn) {
	const seen = new Set();
	for (let f = fn; typeof f === 'function' && !seen.has(f); f = f.__wrappedFn) {
		seen.add(f);
		if (f.__hasPerSubscriberPipe === true) return true;
	}
	return false;
}

function _assertSharedDerivedPipe(perSubscriber) {
	if (perSubscriber) {
		throw new LiveError('VALIDATION', '[svelte-realtime] fixed-source live.derived() requires context-free pipe transforms (pipe.filter() and ctx-taking transformInit are always per-subscriber). Its recomputed value is shared by every subscriber.');
	}
}

/**
 * Advance past whitespace and comments in a JS source string.
 * @param {string} src
 * @param {number} i
 * @returns {number}
 */
function _skipJsTrivia(src, i) {
	while (i < src.length) {
		if (/\s/.test(src[i])) { i++; continue; }
		if (src[i] === '/' && src[i + 1] === '/') {
			const nl = src.indexOf('\n', i + 2);
			i = nl < 0 ? src.length : nl + 1;
			continue;
		}
		if (src[i] === '/' && src[i + 1] === '*') {
			const end = src.indexOf('*/', i + 2);
			i = end < 0 ? src.length : end + 2;
			continue;
		}
		break;
	}
	return i;
}

/**
 * Advance past a quoted string or template literal starting at `src[i]`.
 * Handles escapes and nested `${...}` expressions inside template literals.
 * @param {string} src
 * @param {number} i
 * @returns {number}
 */
function _skipJsString(src, i) {
	const quote = src[i++];
	while (i < src.length) {
		const ch = src[i++];
		if (ch === '\\') { i++; continue; }
		if (quote === '`' && ch === '$' && src[i] === '{') {
			i++;
			let depth = 1;
			while (i < src.length && depth > 0) {
				i = _skipJsTrivia(src, i);
				if (i >= src.length) break;
				const c = src[i];
				if (c === '\'' || c === '"' || c === '`') { i = _skipJsString(src, i); continue; }
				i++;
				if (c === '{') depth++;
				else if (c === '}') depth--;
			}
			continue;
		}
		if (ch === quote) return i;
	}
	return src.length;
}

/**
 * Split a comma-separated JS parameter list at top-level depth 0, skipping
 * comments, strings, templates, and nested brackets/braces/parens.
 * @param {string} paramsStr
 * @returns {string[]}
 */
function _splitTopLevelParams(paramsStr) {
	const out = [];
	let start = 0;
	let depth = 0;
	let i = 0;
	while (i < paramsStr.length) {
		const next = _skipJsTrivia(paramsStr, i);
		if (next !== i) { i = next; continue; }
		const ch = paramsStr[i];
		if (ch === '\'' || ch === '"' || ch === '`') { i = _skipJsString(paramsStr, i); continue; }
		if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
		else if (ch === ',' && depth === 0) {
			const part = paramsStr.slice(start, i).trim();
			if (part) out.push(part);
			start = i + 1;
		}
		i++;
	}
	const tail = paramsStr.slice(start).trim();
	if (tail) out.push(tail);
	return out;
}

/**
 * Parse a JS function's source into `{ isArrow, params, body }`.
 * Returns `null` for native or unrecognized forms.
 * @param {string} src
 * @returns {{ isArrow: boolean, params: string[], body: string } | null}
 */
function _parseFnSignature(src) {
	let i = _skipJsTrivia(src, 0);
	if (src.startsWith('async', i) && !/[$_\w]/.test(src[i + 5] || '')) {
		i = _skipJsTrivia(src, i + 5);
	}
	let isArrow = false;
	if (src.startsWith('function', i) && !/[$_\w]/.test(src[i + 8] || '')) {
		i = _skipJsTrivia(src, i + 8);
		if (src[i] === '*') i = _skipJsTrivia(src, i + 1);
		while (i < src.length && /[$_\w]/.test(src[i])) i++;
		i = _skipJsTrivia(src, i);
	} else {
		if (src[i] === '*') i = _skipJsTrivia(src, i + 1);
		if (src[i] === '\'' || src[i] === '"') {
			i = _skipJsTrivia(src, _skipJsString(src, i));
		} else if (src[i] === '[') {
			let bDepth = 1;
			i++;
			while (i < src.length && bDepth > 0) {
				const next = _skipJsTrivia(src, i);
				if (next !== i) { i = next; continue; }
				const ch = src[i];
				if (ch === '\'' || ch === '"' || ch === '`') { i = _skipJsString(src, i); continue; }
				i++;
				if (ch === '[') bDepth++;
				else if (ch === ']') bDepth--;
			}
			i = _skipJsTrivia(src, i);
		} else if (src[i] !== '(' && /[$_\w]/.test(src[i] || '')) {
			const start = i;
			while (i < src.length && /[$_\w]/.test(src[i])) i++;
			const word = src.slice(start, i);
			i = _skipJsTrivia(src, i);
			if (src.startsWith('=>', i)) {
				return { isArrow: true, params: [word], body: src.slice(i + 2) };
			}
			// Method shorthand (`name(...) { ... }`) falls through to '('
		}
	}
	if (src[i] !== '(') return null;
	const paramStart = i + 1;
	let depth = 1;
	i++;
	while (i < src.length && depth > 0) {
		const next = _skipJsTrivia(src, i);
		if (next !== i) { i = next; continue; }
		const ch = src[i];
		if (ch === '\'' || ch === '"' || ch === '`') { i = _skipJsString(src, i); continue; }
		i++;
		if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
	}
	if (depth !== 0) return null;
	const params = _splitTopLevelParams(src.slice(paramStart, i - 1));
	const afterParams = _skipJsTrivia(src, i);
	if (src.startsWith('=>', afterParams)) {
		isArrow = true;
		return { isArrow, params, body: src.slice(afterParams + 2) };
	}
	return { isArrow, params, body: src.slice(afterParams) };
}

/**
 * Strip comments and string/template literal contents from a JS body while
 * preserving exact `'user'`, `"user"`, `` `user` ``, `'ws'`, `"ws"`, `` `ws` ``
 * keys so bracket property lookups remain detectable without false positives
 * from comments or arbitrary string literals.
 * @param {string} body
 * @returns {string}
 */
function _stripBodyNoise(body) {
	let out = '';
	let i = 0;
	while (i < body.length) {
		const ch = body[i];
		if (ch === '/' && body[i + 1] === '/') {
			const nl = body.indexOf('\n', i + 2);
			out += ' ';
			i = nl < 0 ? body.length : nl;
			continue;
		}
		if (ch === '/' && body[i + 1] === '*') {
			const end = body.indexOf('*/', i + 2);
			out += ' ';
			i = end < 0 ? body.length : end + 2;
			continue;
		}
		if (ch === '\'' || ch === '"') {
			const end = _skipJsString(body, i);
			const lit = body.slice(i, end);
			const inner = lit.slice(1, -1);
			if (inner === 'user' || inner === 'ws') out += lit;
			else out += ch + ch;
			i = end;
			continue;
		}
		if (ch === '`') {
			const tplStart = i;
			i++;
			let hasExpr = false;
			let exprs = '';
			while (i < body.length) {
				const c = body[i++];
				if (c === '\\') { i++; continue; }
				if (c === '$' && body[i] === '{') {
					hasExpr = true;
					i++;
					const exprStart = i;
					let depth = 1;
					while (i < body.length && depth > 0) {
						i = _skipJsTrivia(body, i);
						if (i >= body.length) break;
						const ec = body[i];
						if (ec === '\'' || ec === '"' || ec === '`') { i = _skipJsString(body, i); continue; }
						i++;
						if (ec === '{') depth++;
						else if (ec === '}') depth--;
					}
					const exprSlice = body.slice(exprStart, depth === 0 ? i - 1 : i);
					exprs += ' ( ' + _stripBodyNoise(exprSlice) + ' ) ';
					continue;
				}
				if (c === '`') break;
			}
			if (!hasExpr) {
				const lit = body.slice(tplStart, i);
				const inner = lit.slice(1, -1);
				out += (inner === 'user' || inner === 'ws') ? lit : '``';
			} else {
				out += ' ' + exprs + ' ';
			}
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/**
 * Report whether an object destructuring pattern (`{ ... }`) binds top-level
 * property `user` or `ws` (ignoring nested sub-objects, default expressions,
 * and alias target names like `{ a: user }`).
 * @param {string} pattern
 * @returns {boolean}
 */
function _destructPatternHasViewerKey(pattern) {
	const trimmed = pattern.trim();
	if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
	const inner = trimmed.slice(1, -1);
	const entries = _splitTopLevelParams(inner);
	for (const entry of entries) {
		let i = _skipJsTrivia(entry, 0);
		if (entry.startsWith('...', i)) continue;
		let key = '';
		const ch = entry[i];
		if (ch === '\'' || ch === '"') {
			const end = _skipJsString(entry, i);
			key = entry.slice(i + 1, end - 1);
			i = _skipJsTrivia(entry, end);
		} else {
			const start = i;
			while (i < entry.length && /[$_\w]/.test(entry[i])) i++;
			key = entry.slice(start, i);
			i = _skipJsTrivia(entry, i);
		}
		if ((key === 'user' || key === 'ws') && (i >= entry.length || entry[i] === ':' || entry[i] === '=')) {
			return true;
		}
	}
	return false;
}

/**
 * Strip a top-level default initializer (`= ...`) from a single parameter.
 * @param {string} param
 * @returns {string}
 */
function _stripParamDefault(param) {
	let depth = 0;
	let i = 0;
	while (i < param.length) {
		const next = _skipJsTrivia(param, i);
		if (next !== i) { i = next; continue; }
		const ch = param[i];
		if (ch === '\'' || ch === '"' || ch === '`') { i = _skipJsString(param, i); continue; }
		if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
		else if (ch === '=' && depth === 0) return param.slice(0, i).trim();
		i++;
	}
	return param.trim();
}

/**
 * Report whether a `pipe()` transform's `transformInit` can observe the
 * subscriber `ctx` (2nd argument) - including default params, rest params,
 * and `arguments` access in non-arrow functions.
 * @param {any} t
 * @returns {boolean}
 */
function _transformInitTakesCtx(t) {
	if (!t) return false;
	if (t.__usesCtx === true) return true;
	const fn = t.transformInit;
	if (typeof fn !== 'function') return false;
	if (fn.length >= 2) return true;
	let src;
	try { src = Function.prototype.toString.call(fn); } catch { return false; }
	const sig = _parseFnSignature(src);
	if (!sig) return false;
	if (sig.params.length >= 2) return true;
	if (sig.params.length === 1 && sig.params[0].startsWith('...')) return true;
	if (!sig.isArrow) {
		const cleanBody = _stripBodyNoise(sig.body);
		if (/(?<![$_\w.])arguments(?![$_\w])/.test(cleanBody)) return true;
	}
	return false;
}

/** @param {string} clean @param {string} expr */
function _exprReadsViewerField(clean, expr) {
	const memberRe = new RegExp(`(?<![$_\\w.])${expr}\\s*(?:\\?\\.\\s*|\\.\\s*)(?:user|ws)(?![$_\\w])|(?<![$_\\w.])${expr}\\s*(?:\\?\\.\\s*)?\\[\\s*(?:'(?:user|ws)'|"(?:user|ws)"|\`(?:user|ws)\`)\\s*\\]|(?<![$_\\w])getIdentityKey\\s*\\)?\\s*\\(\\s*${expr}\\s*\\)`);
	if (memberRe.test(clean)) return true;
	// Match balanced `{ ... } = ctx`, `{ ... } = (ctx)`, or `{ ... } = ctx || {}` (excluding sub-properties like `= ctx.meta`).
	const assignRe = new RegExp(`\\}\\s*=\\s*\\(?\\s*${expr}\\s*\\)?(?:\\s*(?:\\|\\||\\?\\?)|(?![$_\\w.\\[]|\\?\\.))`, 'g');
	let match;
	while ((match = assignRe.exec(clean)) !== null) {
		let pos = match.index;
		let depth = 1;
		pos--;
		while (pos >= 0 && depth > 0) {
			const c = clean[pos];
			if (c === '}') depth++;
			else if (c === '{') depth--;
			if (depth > 0) pos--;
		}
		if (depth === 0 && _destructPatternHasViewerKey(clean.slice(pos, match.index + 1))) {
			return true;
		}
	}
	return false;
}

/** @param {string} body @param {string} name @param {Set<string>} [seen] */
function _bodyReadsViewerField(body, name, seen) {
	const clean = seen ? body : _stripBodyNoise(body);
	const visited = seen || new Set();
	if (visited.has(name)) return false;
	visited.add(name);
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	if (_exprReadsViewerField(clean, escaped)) return true;
	const aliasRe = new RegExp(`(?<![$_\\w.])(?:const|let|var)\\s+([$_a-zA-Z][$\\w]*)\\s*=\\s*${escaped}(?![$_\\w.\\[]|\\?\\.)`, 'g');
	let aliasMatch;
	while ((aliasMatch = aliasRe.exec(clean)) !== null) {
		if (_bodyReadsViewerField(clean, aliasMatch[1], visited)) return true;
	}
	return false;
}

/**
 * Best-effort dev-only static heuristic: report whether a loader function
 * directly reads per-connection viewer identity (`ctx.user`, `ctx.ws`, or
 * `getIdentityKey(ctx)`) from its first parameter. Indirect helper calls are not
 * traced. Used only to emit a dev warning on reloadable shared-topic streams.
 *
 * @param {any} fn
 * @returns {boolean}
 */
function _fnReadsViewerCtx(fn) {
	if (typeof fn !== 'function') return false;
	let src;
	try { src = Function.prototype.toString.call(fn); } catch { return false; }
	const sig = _parseFnSignature(src);
	if (!sig) return false;
	if (sig.params.length === 0) {
		if (sig.isArrow) return false;
		const clean = _stripBodyNoise(sig.body);
		return _exprReadsViewerField(clean, 'arguments\\s*\\[\\s*0\\s*\\]');
	}
	const firstParam = _stripParamDefault(sig.params[0]);
	if (!firstParam) return false;
	if (firstParam.startsWith('...')) {
		const restName = firstParam.slice(3).trim();
		if (!/^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u.test(restName)) return false;
		const clean = _stripBodyNoise(sig.body);
		const escaped = restName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return _exprReadsViewerField(clean, `${escaped}\\s*\\[\\s*0\\s*\\]`);
	}
	if (firstParam.startsWith('{')) {
		return _destructPatternHasViewerKey(firstParam);
	}
	if (!/^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u.test(firstParam)) return false;
	return _bodyReadsViewerField(sig.body, firstParam);
}

/**
 * Compose stream transforms that apply to the initial data load. Each
 * transform's `transformInit(data, ctx)` runs once per subscription. For
 * per-event projection on live publishes, use the `transform` option on
 * `live.stream({ transform })` instead.
 *
 * @param {Function} stream - The stream function to wrap
 * @param {...{ transformInit?: Function }} transforms
 * @returns {Function}
 */
export function pipe(stream, ...transforms) {
	if (/** @type {any} */ (stream)?.__isUpload === true) throw new LiveError('VALIDATION', '[svelte-realtime] pipe() cannot wrap live.upload(); export the upload itself\n  See: https://svti.me/uploads');
	const hasPerSubscriberTransform = transforms.some(_transformInitTakesCtx);
	if (/** @type {any} */ (stream)?.__derivedSources) _assertSharedDerivedPipe(hasPerSubscriberTransform);
	if (hasPerSubscriberTransform && stream && (/** @type {any} */ (stream).__streamStaleAfterMs || /** @type {any} */ (stream).__streamInvalidateOn)) {
		throw new LiveError(
			'VALIDATION',
			'[svelte-realtime] pipe(): cannot combine a per-subscriber transform (such as pipe.filter) with staleAfterMs or invalidateOn; background reloads broadcast one refreshed event to every subscriber of the topic. Scope the topic per viewer and filter inside the loader, or use the stream transform option instead.'
		);
	}
	const wrap = (target) => async function pipedWrapper(ctx, ...args) {
		let data = await target(ctx, ...args);

		// Handle paginated responses
		let isPaginated = false;
		let paginationMeta = {};
		if (data && typeof data === 'object' && !Array.isArray(data) && 'data' in data && 'hasMore' in data) {
			isPaginated = true;
			paginationMeta = { hasMore: data.hasMore, cursor: data.cursor };
			data = data.data;
		}

		// Apply each transform to the initial data
		for (const t of transforms) {
			if (t.transformInit) {
				data = await t.transformInit(data, ctx);
			}
		}

		if (isPaginated) {
			return { data, ...paginationMeta };
		}
		return data;
	};

	const wrapper = wrap(stream);
	_copyStreamMeta(wrapper, stream);
	/** @type {any} */ (wrapper).__isPiped = true;
	/** @type {any} */ (wrapper).__pipeRewrap = wrap;
	_markLayer(wrapper);
	/** @type {any} */ (wrapper).__wrappedFn = stream;
	if (hasPerSubscriberTransform) /** @type {any} */ (wrapper).__hasPerSubscriberPipe = true;
	if (stream && /** @type {any} */ (stream).__isAggregate && /** @type {any} */ (stream).__windowStreams) {
		/** @type {Record<string, Function>} */
		const wrappedWindows = {};
		for (const [wn, winFn] of Object.entries(/** @type {any} */ (stream).__windowStreams)) {
			wrappedWindows[wn] = pipe(/** @type {Function} */ (winFn), ...transforms);
		}
		/** @type {any} */ (wrapper).__windowStreams = wrappedWindows;
	}

	return wrapper;
}

/**
 * Finish a `pipe.filter` from the first row whose answer is a promise. The
 * predicate runs for the other rows at once, and the rows keep their order.
 * @param {(ctx: any, item: any) => any} predicate
 * @param {any} ctx
 * @param {any[]} data
 * @param {number} from
 * @param {any} first The answer for that row.
 * @param {any[]} kept The rows kept before it.
 */
async function _filterAsync(predicate, ctx, data, from, first, kept) {
	const answers = [first];
	const { length } = data;
	try {
		for (let i = from + 1; i < length; i++) answers.push(predicate(ctx, data[i]));
	} catch (error) {
		// The load fails with this error. An answer that rejects later must not end the process.
		Promise.allSettled(answers);
		throw error;
	}
	const settled = await Promise.all(answers);
	for (let i = 0; i < settled.length; i++) if (settled[i]) kept.push(data[from + i]);
	return kept;
}

/**
 * Filter transform: removes items that don't match the predicate from
 * the INITIAL data only. For per-event projection on a live stream,
 * use the `transform` option on `live.stream({ transform })` - it
 * fires for both the initial load and every live publish.
 *
 * @param {(ctx: any, item: any) => boolean | Promise<boolean>} predicate
 * @returns {{ transformInit: Function }}
 */
pipe.filter = function pipeFilter(predicate) {
	return {
		__usesCtx: true,
		transformInit(data, ctx) {
			if (!Array.isArray(data)) return data;
			/** @type {any[]} */
			const kept = [];
			const { length } = data;
			for (let i = 0; i < length; i++) {
				const item = data[i];
				const keep = predicate(ctx, item);
				if (keep === true) kept.push(item);
				else if (keep) {
					if (typeof keep.then === 'function') return _filterAsync(predicate, ctx, data, i, keep, kept);
					kept.push(item);
				}
			}
			return kept;
		}
	};
};

/**
 * Sort transform: sorts initial data by a field.
 * @param {string} field
 * @param {'asc' | 'desc'} [direction]
 * @returns {{ transformInit: Function }}
 */
pipe.sort = function pipeSort(field, direction = 'asc') {
	return {
		transformInit(data) {
			if (!Array.isArray(data)) return data;
			return [...data].sort((a, b) => {
				const va = a[field], vb = b[field];
				if (va < vb) return direction === 'asc' ? -1 : 1;
				if (va > vb) return direction === 'asc' ? 1 : -1;
				return 0;
			});
		}
	};
};

/**
 * Limit transform: caps the number of initial data items.
 * @param {number} n
 * @returns {{ transformInit: Function }}
 */
pipe.limit = function pipeLimit(n) {
	return {
		transformInit(data) {
			if (!Array.isArray(data)) return data;
			return data.slice(0, n);
		}
	};
};

/**
 * Join transform: enriches each item by resolving a field via an async function.
 * @param {string} field - Field to look up
 * @param {(value: any) => Promise<any>} resolver - Async resolver
 * @param {string} as - Field name to attach the resolved value
 * @returns {{ transformInit: Function }}
 */
pipe.join = function pipeJoin(field, resolver, as) {
	return {
		async transformInit(data) {
			if (!Array.isArray(data)) return data;
			return Promise.all(data.map(async (item) => {
				const resolved = await resolver(item[field]);
				return { ...item, [as]: resolved };
			}));
		}
	};
};

installRoom({
	callTopicFn: _callTopicFn,
	isRollingBack: _isRollingBack,
	leadingScopedLoaderChecks: _leadingScopedLoaderChecks,
	scopedStreamFilter: _scopedStreamFilter,
	copyLoaderGate: _copyLoaderGate,
	assertGateRoute: _assertGateRoute,
	hasNestedStream: _hasNestedStream,
	nestedStreamError: _nestedStreamError
});

// live.room builds a collaborative room (data stream, presence, cursors, scoped
// actions); its registration body lives in src/server/room.js. This thin wrapper
// keeps live.room on the factory while the body moved out.
live.room = function room(...args) { return _roomRegister(...args); };

installMultiplayer({ callTopicFn: _callTopicFn });

// live.multiplayer builds a collaborative room namespace; its registration body
// lives in src/server/multiplayer.js. This thin wrapper keeps live.multiplayer
// on the factory while the body moved out.
live.multiplayer = function multiplayer(...args) { return _multiplayerRegister(...args); };

installSmooth({ callTopicFn: _callTopicFn });

// live.smooth attaches to the exported live(); its machinery lives in
// src/server/smooth.js (loaded lazily). This thin wrapper keeps live.smooth on
// the factory while the registration body moved out.
live.smooth = function smooth(config) { return _smoothRegister(config); };

// `live.doc()` / `live.map()` / `live.array()` declare conflict-free shared
// documents: every client holds a local replica, every local edit applies
// immediately (no pending state), and concurrent edits from any number of
// peers merge to the same value on every replica without a transform step.
// The server keeps the authoritative replica per topic, answers each sync
// with exactly the structs the joiner lacks (a state-vector diff), fans
// inbound updates out to the other subscribers over the reserved CRDT wire
// topic, and schedules durable persistence through the app's `persist`
// hooks. The guard resolves to a per-document `{read, write, comment}`
// access record (a boolean return widens to all three rights); the record is
// cached per connection per document at sync time and every inbound update
// is checked against it.
//
// The heavy machinery (the replica authority, the wire codec, the topic
// prefix) lives in the adapter and is loaded lazily on first use, exactly
// like live.smooth: registration stays synchronous, apps that never declare
// a document never resolve the module (or its CRDT library), and the loader
// doubles as the version gate with an actionable error.

installCrdt({ callTopicFn: _callTopicFn });

/**
 * Declare a conflict-free shared document with named containers.
 *
 * The component constructs its replica from the same export and mutates it
 * directly: every read is local (renderable offline), every write applies
 * immediately and merges everywhere, reconnects and offline sessions
 * reconcile through one idempotent state-vector exchange.
 *
 * ```js
 * // $live/board.js
 * import { live } from 'svelte-realtime';
 *
 * export const board = live.doc({
 *   topic: (ctx, boardId) => `board:${boardId}`,
 *   guard({ user }) {
 *     const role = roleFor(user);
 *     return { read: role !== null, write: role === 'editor' || role === 'owner' };
 *   },
 *   persist: {
 *     load: (topic) => db.loadSnapshot(topic),
 *     store: (topic, bytes) => db.saveSnapshot(topic, bytes)
 *   }
 * });
 * ```
 *
 * Options: `topic` (string or `(ctx, ...args) => string`), `guard?` (returns
 * a boolean - widened to all rights - or a `{read, write, comment}` record;
 * `comment` is carried for the rich-text marks layer and grants nothing
 * extra yet), `persist?` (`load`/`store` hooks - the app owns the I/O, the
 * framework owns the schedule), `debounceWait?` (persist this long after the
 * last edit, default 2000ms), `debounceMaxWait?` (force a persist at least
 * this often under sustained editing, default 10000ms), `snapshotEvery?`
 * (compact every N updates, default 200), `persistOnEmpty?` (final store
 * when the last subscriber leaves, default true), `gc?` (default true),
 * `onError?` (persist I/O failure observer), `topicArgs?` (explicit room-arg
 * count when the topic function's arity cannot express it).
 *
 * @param {{ topic: string | Function, guard?: Function, validate?: Function, admissionStore?: { load: Function, commit: Function }, maxUpdateBytes?: number, maxDocumentBytes?: number, persist?: { load?: Function, store?: Function }, debounceWait?: number, debounceMaxWait?: number, snapshotEvery?: number, persistOnEmpty?: boolean, gc?: boolean, onError?: Function, topicArgs?: number }} config
 */
live.doc = function doc(config) {
	return _crdtRegister('doc', config);
};

/**
 * Declare a conflict-free shared map: `live.doc` sugar whose component-side
 * store IS the keyed container (`live.map(t)` is `live.doc(t)`'s `'root'`
 * map). Same options as {@link live.doc}.
 * @param {{ topic: string | Function, guard?: Function, validate?: Function, admissionStore?: { load: Function, commit: Function }, maxUpdateBytes?: number, maxDocumentBytes?: number, persist?: { load?: Function, store?: Function }, debounceWait?: number, debounceMaxWait?: number, snapshotEvery?: number, persistOnEmpty?: boolean, gc?: boolean, onError?: Function, topicArgs?: number }} config
 */
live.map = function map(config) {
	return _crdtRegister('map', config);
};

/**
 * Declare a conflict-free shared list: `live.doc` sugar whose component-side
 * store IS the ordered container (`live.array(t)` is `live.doc(t)`'s `'root'`
 * array). Same options as {@link live.doc}.
 * @param {{ topic: string | Function, guard?: Function, validate?: Function, admissionStore?: { load: Function, commit: Function }, maxUpdateBytes?: number, maxDocumentBytes?: number, persist?: { load?: Function, store?: Function }, debounceWait?: number, debounceMaxWait?: number, snapshotEvery?: number, persistOnEmpty?: boolean, gc?: boolean, onError?: Function, topicArgs?: number }} config
 */
live.array = function array(config) {
	return _crdtRegister('array', config);
};

installAdmission(live);

installMetrics(live);

installBreaker({ copyStreamMeta: _copyStreamMeta, scopedLoaderChecks: _scopedLoaderChecks });

// live.breaker wraps a stream initFn with a circuit breaker; the body lives in
// src/server/breaker.js. This thin wrapper keeps live.breaker on the factory
// while the registration body moved out. A live.validated layer directly inside
// the breaker runs before breaker admission so malformed input never spends a
// probe or receives a fallback.
live.breaker = function breaker(options, fn) {
	const input = /** @type {any} */ (fn);
	if (input?.__isValidated !== true || !_isOwnLayer(input)) return _breakerRegister(options, fn);
	_assertRpcWrapperTarget('live.breaker()', input);
	const guarded = live.breaker(options, input.__wrappedFn);
	const schema = input.__schema;
	const wrap = (/** @type {Function} */ target) => function validatedBreaker(/** @type {any} */ ctx, /** @type {any[]} */ ...args) {
		try {
			args[0] = _validatedInput(schema, args[0]);
		} catch (error) {
			return Promise.reject(error);
		}
		return target(ctx, ...args);
	};
	const wrapper = wrap(guarded);
	Object.defineProperty(wrapper, '__computeRewrap', { value: wrap });
	_copyStreamMeta(wrapper, fn);
	_copyUploadMeta(wrapper, fn);
	// Forward in-place route and volatile markers stamped directly on the
	// validated wrapper (e.g. live(live.validated(...), { timeout, perRouteConcurrent })
	// or live.volatile(live.validated(...))) because fn is detached from __wrappedFn.
	if (input.__perRouteConcurrent !== undefined) /** @type {any} */ (wrapper).__perRouteConcurrent = input.__perRouteConcurrent;
	if (input.__rpcTimeout !== undefined) /** @type {any} */ (wrapper).__rpcTimeout = input.__rpcTimeout;
	if (input.__volatileRpc) /** @type {any} */ (wrapper).__volatileRpc = true;
	/** @type {any} */ (wrapper).__isLive = true;
	_markLayer(wrapper);
	/** @type {any} */ (wrapper).__wrappedFn = guarded;
	return wrapper;
};

/**
 * Declare a tenant and (optionally) its config, returning a server-side handle.
 *
 * Tenant isolation is automatic and OPT-IN via `realtime({ tenant })`: once a
 * resolver is configured, every topic and key is scoped by the connection's
 * server-trusted `ctx.tenantId`, and inside a handler `ctx.tenant(id).publish(...)`
 * is the cross-tenant escape. This factory is a thin complement for code OUTSIDE a
 * request handler:
 * - it validates `id` (the same delimiter-safe, length-bounded charset as the resolver),
 * - it records application metadata in a registry without installing quota
 *   enforcement or automatically configuring an adapter or extension, and
 * - it returns a handle whose `.publish(topic, event, data)` targets the tenant's
 *   scope using the active server platform.
 *
 * @param {string} id - tenant id ([a-zA-Z0-9_-], <= 64 chars)
 * @param {import('./server.js').TenantConfig} [config] - validated metadata snapshot; no automatic budget enforcement
 * @returns {import('./server.js').TenantHandle}
 */
live.tenant = function tenant(id, config) {
	const tenantId = _validTenantId(id);
	if (config !== undefined) _tenantConfigRegistry.set(tenantId, _validateTenantConfig(config));
	return {
		id: tenantId,
		// Read live so a later re-declare with new config is reflected.
		get config() { const c = _tenantConfigRegistry.get(tenantId); return c === undefined ? null : c; },
		publish(topic, event, data, options) {
			// Outside a request handler there is no ctx; use the platform the server
			// activated (the same one cron publishes through). Inside a handler prefer
			// ctx.tenant(id).publish, which carries the connection's own platform.
			const platform = state.derivedPlatform || state.cronPlatform;
			if (!platform) {
				throw reportDeploymentFault('tenant-platform', new LiveError('INTERNAL_ERROR', 'live.tenant(...).publish requires an active server platform; call it after the realtime server is wired (inside a handler use ctx.tenant(id).publish instead).'));
			}
			const { publishScoped } = _getCtxHelpers(platform);
			// The tenant is the sender: a batch shared with another tenant would share its egress decision.
			return _makeTenantScope((wire, ev, value, opts, logical) => publishScoped(wire, ev, value, opts, logical, tenantId), tenantId).publish(topic, event, data, options);
		}
	};
};

/**
 * Explicit publisher and wire-topic helper for `scope: 'shared'` surfaces
 * (`@s/<logical>`) outside a request handler. Inside a handler prefer
 * `ctx.shared`, which carries the connection's platform and participates in
 * `ctx.batch(fn)`.
 */
live.shared = Object.freeze({
	publish: _publishSharedFromPlatform,
	topic(logical) {
		_assertPublishSharedTopic(logical, 'live.shared.topic');
		return _sharedTopic(logical);
	}
});

/** @param {string} path */
function _removeDerivedRegistration(path) {
	const prev = derivedRegistry.get(path);
	if (!prev) return;
	if (prev.dynamic) {
		for (const fn of [prev.fn, ...prev.fns]) if (_dynamicDerivedByFn.get(fn) === prev) _dynamicDerivedByFn.delete(fn);
		for (const inst of prev.instances.values()) {
			_stopDerivedEntry(inst);
			_unwatchDerived(inst);
		}
	} else {
		_stopDerivedEntry(prev);
		for (const src of prev.sources || []) {
			const set = _derivedBySource.get(src);
			if (set) {
				set.delete(prev);
				if (set.size === 0) {
					_derivedBySource.delete(src);
					_pruneWatchedTopic(src);
				}
			}
		}
	}
	derivedRegistry.delete(path);
	// Another path can still own the same dynamic derived declaration.
	if (prev.dynamic && !_dynamicDerivedByFn.has(prev.fn)) {
		for (const held of derivedRegistry.values()) {
			if (held.dynamic && held.fn === prev.fn) _dynamicDerivedByFn.set(prev.fn, held);
		}
	}
}

/**
 * Register a derived stream. Called by the Vite-generated registry module.
 * @param {string} path
 * @param {Function} fn
 */
export function __registerDerived(path, fn) {
	if (/** @type {any} */ (fn).__lazy) {
		_queueLazy({ type: 'derived', path, loader: fn });
		refreshWatcherSources();
		_hasDynamicDerived = true;
		return;
	}

	// CRUD applies row events. A recomputation replaces all rows, including deletions.
	const snapshotEvent = /** @type {any} */ (fn).__streamOptions?.merge === 'crud' ? 'refreshed' : 'set';
	const timeoutMs = /** @type {any} */ (fn).__derivedTimeoutMs;
	const replay = Boolean(/** @type {any} */ (fn).__replay);
	if (/** @type {any} */ (fn).__derivedDynamic) {
		const existing = derivedRegistry.get(path);
		const previous = existing?.fn === fn ? existing : _openDerived.get(path);
		_removeDerivedRegistration(path);
		const sourceFactory = /** @type {any} */ (fn).__derivedSourceFactory;
		const debounce = /** @type {any} */ (fn).__derivedDebounce || 0;

		_configureDynamicDerived(fn, path);
		const topicFn = /** @type {any} */ (fn).__streamTopic;

		const entry = {
			id: path, sources: null, sourceFactory, fn, _declaration: fn, topic: topicFn, snapshotEvent, replay,
			debounce, timeoutMs, timer: null, dynamic: true, instances: new Map(), fns: new Set()
		};
		derivedRegistry.set(path, entry);
		_dynamicDerivedByFn.set(fn, entry);
		_hasDynamicDerived = true;
		if (previous) _reopenDerived(entry, previous);
		return;
	}

	/** @type {any} */ (fn).__streamTopic = path;
	const isShared = /** @type {any} */ (fn).__streamScope === 'shared';
	const wireTopic = isShared ? _sharedTopic(path) : path;
	if (replay) _declareReplayTopic(wireTopic);
	const sources = /** @type {any} */ (fn).__derivedSources;
	const debounce = /** @type {any} */ (fn).__derivedDebounce || 0;
	if (!sources) return;
	_removeDerivedRegistration(path);
	_declaredStreamTopic.add(wireTopic);
	// Static derived streams recompute globally without a subscriber ctx; skip
	// leading live.scoped layers on background recompute while keeping them on
	// the exported stream's subscribe filter and direct calls.
	const computeFn = _unwrapStaticDerivedCompute(fn);
	const entry = { id: path, sources, fn: computeFn, _declaration: fn, topic: wireTopic, snapshotEvent, replay, debounce, leaderOnly: Boolean(/** @type {any} */ (fn).__derivedLeaderOnly), timeoutMs, timer: null, active: true, generation: 0, running: null, abandoned: 0, pending: false, retryTimer: null, retries: 0 };
	derivedRegistry.set(path, entry);
	for (const src of sources) {
		let set = _derivedBySource.get(src);
		if (!set) { set = new Set(); _derivedBySource.set(src, set); }
		set.add(entry);
		_watchedTopics.add(src);
	}
	_maybeLateActivate();
}

/**
 * Remove a single test registration, including the indexes and timers
 * maintained by the corresponding registration function.
 * @internal
 * @param {string} path
 * @param {string} kind
 * @param {any} [previousAggregate]
 */
export function _unregisterForTest(path, kind, previousAggregate) {
	switch (kind) {
		case 'cron': return _removeCronRegistration(path);
		case 'derived': return _removeDerivedRegistration(path);
		case 'effect': return _removeEffectRegistration(path);
		case 'webhookOut': return _removeWebhookOutRegistration(path);
		case 'aggregate': {
			const entry = aggregateRegistry.get(path);
			const topic = entry?.baseTopic || entry?.topic;
			_removeAggregateRegistration(path);
			if (previousAggregate) _restoreAggregateRegistration(path, previousAggregate);
			// A different path can still own the same output topic.
			if (topic && !_aggregateByTopic.has(topic)) {
				for (const held of aggregateRegistry.values()) {
					if ((held.baseTopic || held.topic) === topic) _aggregateByTopic.set(topic, held);
				}
			}
			return;
		}
		case 'guard':
			if (guards.delete(path)) state.registrationRevision++;
			return;
		case 'live': {
			const fn = registry.get(path);
			if (!fn) return;
			_replaceStreamProjection(path, fn, {});
			registry.delete(path);
			registryModulePaths.delete(path);
			state.registrationRevision++;
			if (_streamsWithUnsubscribe.has(fn) && !Array.from(registry.values()).includes(fn)) {
				_streamsWithUnsubscribe.delete(fn);
			}
		}
	}
}

/**
 * Activate derived stream listeners. Call after platform is available.
 * Source topics are watched via a simple polling mechanism or should be
 * triggered externally when the platform fires publish.
 * @param {import('svelte-adapter-uws').Platform} platform
 */
installReactive({ cronLeader: _getCronLeader, scheduleBoundary: _scheduleNextBoundary, releaseStream: (ws, topic, platform, fn, tenantId) => _unsubscribeStream(ws, topic, platform, fn, tenantId), runWithMiddleware: _runWithMiddleware });

export function _activateDerived(platform) {
	state.derivedPlatform = platform;
	state.activateDerivedCalled = true;
	// Install the framework's publish wrap unconditionally, even when no
	// derived, effect or aggregate is registered. The wrap also routes every
	// publish through the bus (each publish surface consults `_getBus()` via
	// `derivedPublish`), so installing it only once a reactive primitive
	// registers would leave a window in which a publish escapes routing. The
	// per-publish overhead of an empty wrap is
	// one function call plus a `Map.has` check on an empty Map (`O(1)`,
	// branch-predicted to false); the install cost is one closure scope
	// per platform, paid once at init.
	_ensureWrap(platform);
	// Eagerly-registered aggregates are checked now; lazily-registered ones (what
	// the Vite codegen emits) are checked again when the lazy queue drains.
	_captureAggregateCoordinator(platform, true);
	_assertAggregateGenerationConfiguration();
	_assertPrivacySecretConfigured();
	const load = () => { _startPolicies(); };
	if (!_untilInitEnds(load)) load();
}

// Re-run each config assertion independently once the lazy queue has drained,
// so one misconfiguration (such as a missing aggregateGenerationStore) never
// masks another (such as a missing privacySecret).
_setAfterLazyResolve(_assertAggregateGenerationConfiguration, _assertPrivacySecretConfigured);

/**
 * Fail at INIT, not at the first noise draw. A `perturb` aggregate would throw
 * on its first publish, but a `hybrid` one suppresses below k and so only
 * throws at the arbitrary later moment its cohort first reaches k - which is
 * exactly the misconfiguration that reaches production unnoticed. By init both
 * the registrations and the `realtime({ privacySecret })` config are known, so
 * the check can be complete and up front.
 */
function _assertPrivacySecretConfigured() {
	if (typeof state.privacySecret === 'string' && state.privacySecret.length > 0) return;
	const offenders = [];
	for (const [path, entry] of aggregateRegistry) {
		if (!entry) continue;
		// Windowed entries keep per-window state in a `windowStates` MAP and carry
		// the shared config on the entry; single-state entries carry it directly.
		// Read both, and read the map rather than a `windows` array that has never
		// existed on either shape.
		const cfgs = [entry.privacy];
		if (entry.windowStates && typeof entry.windowStates.values === 'function') {
			for (const win of entry.windowStates.values()) if (win) cfgs.push(win.privacy);
		}
		if (cfgs.some((/** @type {any} */ c) => c && (c.strategy === 'perturb' || c.strategy === 'hybrid'))) {
			offenders.push(entry.baseTopic || entry.topic || path);
		}
	}
	if (offenders.length === 0) return;
	throw new Error(
		'[svelte-realtime] live.aggregate privacy: keyed statistical noise requires an operator secret, but ' +
		offenders.length + " aggregate(s) declare a noise strategy without one: '" + offenders.join("', '") + "'.\n" +
		'  Set realtime({ privacySecret: process.env.PRIVACY_SECRET }) - the same value on every replica, so they ' +
		"draw identical noise. Use strategy 'suppress' for k-anonymity only."
	);
}

installLazy({ registerCron: __registerCron, register: __register, registerDerived: __registerDerived, registerEffect: __registerEffect, registerWebhookOut: __registerWebhookOut, registerAggregate: __registerAggregate, deliverEarly: _deliverEarly, refuseCalls: _refuseCalls, ensureWrap: _ensureWrap });

/**
 * Register room actions lazily. Called by the Vite-generated registry module
 * when a live.room() export needs its __actions registered.
 * @param {string} basePath
 * @param {Function} loader - Lazy loader that resolves to the room export
 */
export function __registerRoomActions(basePath, loader) {
	_queueLazy({ type: 'room-actions', path: basePath, loader });
}

/**
 * Load a live module before the first call, because it sets something up for
 * every call. Called by the Vite-generated registry module.
 * @param {string} path
 * @param {Function} loader
 * @param {boolean} middleware - refuse all calls when the module does not load
 */
export function __registerSetup(path, loader, middleware) {
	_queueLazy({ type: 'setup', path, loader, middleware });
}

/**
 * Load a live module at startup because it declares stream policies. Called by
 * the Vite-generated registry module.
 * @param {() => unknown} loader
 * @param {boolean} required - whether the module may redact or project
 * @param {string} [file] - for messages
 * @param {string} [modulePath] - in development, where it loads on demand and an edit can repair it
 */
export function __registerStreamPolicy(loader, required, file, modulePath) {
	_queuePolicy(modulePath === undefined ? loader : async () => {
		await loader();
		// After a reload the module can come from Vite's cache. It does not run
		// again then, so its streams have to declare their policies here.
		const prefix = modulePath + '/';
		for (const [path, entry] of registry) {
			// admin/users/list belongs to admin/users, not to admin.
			if (/** @type {any} */ (entry).__lazy && path.startsWith(prefix) && /^\w+(?:\/__|$)/.test(path.slice(prefix.length))) await _resolveRegistryEntry(path, true);
		}
	}, required, file, modulePath !== undefined);
}

let _hmrGeneration = 0;

/**
 * Snapshot and clear all registries for HMR. Returns a snapshot that can be
 * passed to `_restoreHmr()` if the re-import fails, so old handlers survive
 * a syntax error in the edited file.
 * @returns {object}
 */
export function _prepareHmr() {
	state.registrationRevision++;
	const snap = {
		lazyQueue: _snapshotLazyQueue(),
		policies: _snapshotPolicies(),
		refusesCalls: _globalMiddleware[0] === _refuseEveryCall,
		hasDynamicDerived: _hasDynamicDerived,
		generation: ++_hmrGeneration,
		registry: new Map(registry),
		registryModulePaths: new Map(registryModulePaths),
		guards: new Map(guards),
		cron: new Map(cronRegistry),
		derived: new Map(derivedRegistry),
		effects: new Map(effectRegistry),
		webhooksOut: new Map(webhookOutRegistry),
		aggregates: new Map(aggregateRegistry),
		smooth: new Map(_smoothTopics),
		flags: [..._flagWatchers.keys()],
		hadCron: _cronTimerActive(),
		declaredCoalesce: new Map(_declaredCoalesce),
		declaredCoalescePattern: new Map(_declaredCoalescePattern),
		declaredStreamTopic: new Set(_declaredStreamTopic),
		topicOwners: _retireTopicOwners(_isHmrReloading()),
		declaredTransform: new Map(_declaredTransform),
		declaredTransformPatterns: new Set(_declaredTransformPatterns),
		otherTransformOwners: new Set(_otherTransformOwners),
		crdtConfigs: new Map(_crdtCurrentConfigs),
		smoothLiteralTopics: new Map(_smoothLiteralTopics),
	};

	if (_isHmrReloading()) _holdTransforms(snap);

	// Retire in-flight recomputes and clear debounce timers.
	for (const e of derivedRegistry.values()) {
		const entries = e.instances ? e.instances.values() : [e];
		for (const entry of entries) _stopDerivedEntry(entry);
	}
	for (const [path, entry] of derivedRegistry) if (entry.instances?.size) _openDerived.set(path, entry);
	for (const [path, entry] of _openDerived) if (entry.instances.size === 0) _openDerived.delete(path);
	for (const e of effectRegistry.values()) _stopEffectEntry(e);
	for (const e of aggregateRegistry.values()) {
		_dropGenerationWait(e);
		_invalidateAggregateGeneration(e);
		e._aggregateBlocked = true;
		_dropHeld(e);
		_clearAggregateTimers(e);
	}

	// Clear orphaned throttle/debounce timers to prevent stale platform.publish refs
	for (const [, entry] of _throttles) clearTimer(entry.timer);
	_throttles.clear();
	for (const [, entry] of _debounces) clearTimer(entry.timer);
	_debounces.clear();

	// Clear cron timers (keep state.cronPlatform and slot ledger across HMR so a
	// reload mid-slot cannot fire the same job a second time in the same slot).
	_clearCron({ preserveSlots: true });

	// Clear pending alarm timers; keeps the store/leader config like cron.
	_resetAlarms();

	// Erasure retry timers start over; the forget config and the work it owes stay.
	_restartForgetTimers();

	// The reload loads the module with the missing middleware again.
	if (snap.refusesCalls) _globalMiddleware.shift();

	// Clear lazy queue and reset lazy init state
	_lazyQueue.length = 0;
	_resetPolicies();
	_resetLazy(_openDerived.size > 0);
	// A reload can fix a module that failed before, so its next failure reports.
	_clearLoadFailureReports();
	// Clear all registries and lookup maps
	registry.clear();
	registryModulePaths.clear();
	_declaredCoalesce.clear();
	_declaredCoalescePattern.clear();
	_declaredStreamTopic.clear();
	_declaredTransform.clear();
	_declaredTransformPatterns.clear();
	_otherTransformOwners.clear();
	_refreshProjectionCache();
	_forgetUnresolvedReplay();
	guards.clear();
	derivedRegistry.clear();
	effectRegistry.clear();
	webhookOutRegistry.clear();
	aggregateRegistry.clear();
	_smoothDropForReload();
	// The document records (_crdtDecls) deliberately survive HMR (they hold
	// unpersisted edits). The re-import registers the current configs again
	// so the declaration can re-attach to its retained record.
	_crdtCurrentConfigs.clear();
	_smoothLiteralTopics.clear();
	_derivedBySource.clear();
	_effectBySource.clear();
	_webhookOutBySource.clear();
	_webhookOutById.clear();
	_aggregateBySource.clear();
	_aggregateByTopic.clear();
	_watchedTopics.clear();
	// Drop the flag watcher index so `__registerFlag` reinstalls watchers on
	// the regenerated registry load. The value cells persist across HMR - the
	// flag's cluster-latest value should not reset when an unrelated module is
	// edited - and the reinstalled watcher rebinds to the surviving cell.
	_flagWatchers.clear();
	_streamsWithUnsubscribe.clear();
	_hasDynamicDerived = false;
	_dynamicDerivedByFn.clear();
	// A view can close before its stream registers again.
	for (const entry of _openDerived.values()) for (const fn of entry.fns) _dynamicDerivedByFn.set(fn, entry);
	state.activateDerivedCalled = false;
	state.warnedActivateDerived = false;

	refreshWatcherSources();
	return snap;
}

/**
 * Re-attach stream projection and replay registrations for lazy routes that
 * were already loaded before a dev HMR reload. Unchanged modules resolve from
 * Vite's module cache without re-executing; edited modules load their updated
 * declarations.
 * @internal
 * @param {any} snap
 */
export async function _rehydrateHmrStreams(snap) {
	if (!snap?.registry) return;
	for (const [path, prev] of snap.registry) {
		const loaded = prev?.__lazy ? prev.__loaded : prev;
		if (!loaded?.__streamProjection) continue;
		const current = registry.get(path);
		if (current && /** @type {any} */ (current).__lazy) {
			await _resolveRegistryEntry(path, true);
		}
	}
	// Every policy was known before the edit. One that is lost now restores it.
	if (snap.policies?.length === 0) await _startReloadedPolicies();
}

/**
 * Restore registries from a snapshot produced by `_prepareHmr()`.
 * Called when re-import fails so the server keeps working with old handlers.
 * Whatever the failed reload registered is dropped first, so the snapshot
 * replaces the registries instead of merging into them.
 * @param {object} snap
 */
export function _restoreHmr(snap) {
	if (snap.generation !== undefined && snap.generation !== _hmrGeneration) return;
	_prepareHmr();
	for (const entry of snap.lazyQueue || []) _queueLazy(entry);
	for (const { load, required, name } of snap.policies || []) _queuePolicy(load, required, name, true);
	if (snap.refusesCalls) _refuseCalls();
	_hasDynamicDerived = snap.hasDynamicDerived || false;
	_declaredCoalesce.clear();
	_declaredCoalescePattern.clear();
	for (const [key, value] of snap.declaredCoalesce || []) _declaredCoalesce.set(key, value);
	for (const [key, value] of snap.declaredCoalescePattern || []) _declaredCoalescePattern.set(key, value);
	for (const topic of snap.declaredStreamTopic || []) _declaredStreamTopic.add(topic);
	for (const [key, value] of snap.declaredTransform || []) _declaredTransform.set(key, value);
	for (const entry of snap.declaredTransformPatterns || []) _declaredTransformPatterns.add(entry);
	for (const owner of snap.otherTransformOwners || []) _otherTransformOwners.add(owner);
	_restoreTopicOwners(snap.topicOwners || []);
	_refreshProjectionCache();
	for (const [key, value] of snap.crdtConfigs || []) _crdtCurrentConfigs.set(key, value);
	for (const [key, value] of snap.smoothLiteralTopics || []) _smoothLiteralTopics.set(key, value);
	for (const [k, v] of snap.registry) {
		registry.set(k, v);
		if (/** @type {any} */ (v).__isStream && /** @type {any} */ (v).__onUnsubscribe) {
			_streamsWithUnsubscribe.add(v);
		}
	}
	for (const [k, v] of snap.registryModulePaths || []) registryModulePaths.set(k, v);
	for (const [k, v] of snap.guards) guards.set(k, v);

	// Restore cron
	for (const [k, v] of snap.cron) _restoreCronEntry(k, v);
	if (snap.hadCron && (cronRegistry.size > 0 || _lazyQueue.some(entry => entry.type === 'cron'))) _ensureCronInterval();

	// Restore derived (rebuild source maps from entries)
	for (const [k, v] of snap.derived) {
		v.timer = null;
		derivedRegistry.set(k, v);
		if (v.dynamic) {
			_hasDynamicDerived = true;
			_dynamicDerivedByFn.set(v.fn, v);
			_reopenDerived(v, _openDerived.get(k) || v);
		} else {
			v.active = true;
			for (const src of v.sources) {
				let set = _derivedBySource.get(src);
				if (!set) { set = new Set(); _derivedBySource.set(src, set); }
				set.add(v);
				_watchedTopics.add(src);
			}
		}
	}

	// Restore effects
	for (const [k, v] of snap.effects) {
		v.timer = null;
		effectRegistry.set(k, v);
		for (const src of v.sources) {
			let set = _effectBySource.get(src);
			if (!set) { set = new Set(); _effectBySource.set(src, set); }
			set.add(v);
			_watchedTopics.add(src);
		}
	}

	// Restore outbound webhooks
	for (const [k, v] of snap.webhooksOut || []) {
		webhookOutRegistry.set(k, v);
		_webhookOutById.set(k, v);
		for (const src of v.sources) {
			let set = _webhookOutBySource.get(src);
			if (!set) { set = new Set(); _webhookOutBySource.set(src, set); }
			set.add(v);
			_watchedTopics.add(src);
		}
	}

	// Restore aggregates
	for (const [k, v] of snap.aggregates) {
		_restoreAggregateRegistration(k, v);
	}

	// Restore smooth topic records. Timers were cancelled in the snapshot
	// pass; nulling the handle here lets the next enqueue re-arm the tick.
	if (snap.smooth) _smoothRestoreForReload(snap.smooth);

	// Reinstall the flag watchers. They bind to the value cells, which survive
	// HMR, so a restored flag keeps following inbound sets.
	if (snap.flags) for (const topic of snap.flags) _installFlagWatcher(topic);
	_deliverRestored();
}

// live.webhook bridges an external HTTP webhook into a topic; the body lives in
// src/server/webhooks.js. This thin wrapper keeps live.webhook on the factory.
live.webhook = function webhook(...args) { return _webhookRegister(...args); };

// live.webhooks is the webhook namespace: inbound aliases live.webhook; outbound
// fires leader-gated HTTP webhooks. Both bodies live in src/server/webhooks.js.
live.webhooks = {
	inbound: live.webhook,
	outbound(...args) { return _webhooksOutboundRegister(...args); }
};

installUpload({ unknownPathReply: _unknownPathReply, isLazyResolved: _isLazyResolved, whenAllLoaded: _whenAllLoaded, resolveRegistryEntry: _resolveRegistryEntry, resolveWhenLoaded: _resolveWhenLoaded, resolveGuard: _resolveGuard, runGuard: _runGuard, runWithMiddleware: _runWithMiddleware });

/**
 * Run global middleware chain, then call `handler`.
 * If no middleware is registered, calls handler directly (zero overhead).
 * @param {any} ctx
 * @param {() => Promise<any>} handler
 * @param {() => Promise<never> | null} [late] - checked by every `next()`; a
 *   promise it returns is that call's result, and the chain below does not run
 * @returns {Promise<any>}
 */
function _runWithMiddleware(ctx, handler, late) {
	if (_globalMiddleware.length === 0) return handler();

	let idx = 0;
	// Each frame creates its own one-shot `next()` closure. Calling `next`
	// twice from the same middleware would re-enter the chain and run the
	// downstream handler twice (double-charge customer, double-send email,
	// double-bump counter). This is a bug-causing-bug:
	// it only fires when a middleware author writes `next().then(() =>
	// next())`, but every release lands shoulder-to-shoulder with new
	// middleware that may exhibit the pattern. Throwing on the second call
	// gives a loud, actionable signal at the call site instead of a silent
	// duplicate side effect.
	function dispatch() {
		if (idx >= _globalMiddleware.length) return handler();
		const fn = _globalMiddleware[idx++];
		let called = false;
		const next = () => {
			if (called) {
				throw new Error(
					'middleware: next() called more than once. Each middleware must call ' +
					'next() at most once; calling it twice would re-enter the chain and ' +
					'run the downstream handler more than once.'
				);
			}
			called = true;
			if (late) {
				const refused = late();
				if (refused) return refused;
			}
			return dispatch();
		};
		return fn(ctx, next);
	}
	return dispatch();
}

/**
 * Subscribe a WebSocket to its user's signal topic.
 * Call this in your `open` hook, after the one of `realtime()`, to enable
 * `ctx.signal()` delivery.
 *
 * @param {any} ws - The WebSocket connection
 * @param {{ idField?: string }} [options] - Options (defaults to `ws.getUserData().id`)
 */
export function enableSignals(ws, options) {
	const idField = options?.idField || 'id';
	// An async open hook may resume after the native socket has closed.
	let userData;
	try { userData = ws.getUserData(); } catch { return; }
	const raw = userData?.[idField];
	// null / undefined = anonymous connection, silently skip (no signal
	// subscription wired). This preserves the documented pattern of
	// calling `enableSignals(ws)` unconditionally in the open hook.
	if (raw === undefined || raw === null) return;
	// A number, bigint or binary id signals under its text, as in the identity key.
	const userId = _scalarId(raw) ?? raw;
	const reason = _validUserIdReason(userId);
	if (reason !== null) {
		throw new Error('[svelte-realtime] enableSignals: ' + reason + '. The userData field "' + idField + '" must be a non-empty string safe to embed in a topic name (no control chars / CR / LF / NUL / quotes / backslash, max ' + _MAX_USER_ID_LENGTH + ' chars), or null / undefined for anonymous connections.');
	}
	// Point-to-point signals key by the user id you supply, NOT by the tenant: the
	// channel is delivered to the client under `__signal:<userId>` (the client keys
	// its onSignal store on that logical topic and has no way to learn a server-only
	// tenant prefix), so a tenant-scoped channel would silently never reach the
	// client. Under multi-tenancy, use globally-unique user ids (the norm) so signals
	// stay isolated; see docs/multi-tenancy.md.
	const topic = '__signal:' + userId;
	if (_subscribeTracked(ws, topic) === null && state.bus) _followSignal(ws, topic);
}

/**
 * Handle a real-time topic unsubscribe event. Fires onUnsubscribe lifecycle
 * hooks for the stream function that owns the topic.
 *
 * The adapter 0.4.0 calls this when a client's topic reference count reaches zero.
 * Export from hooks.ws.js:
 * ```js
 * export { unsubscribe } from 'svelte-realtime/server';
 * ```
 *
 * @param {any} ws
 * @param {string} topic
 * @param {{ platform: import('svelte-adapter-uws').Platform }} ctx
 */
export function unsubscribe(ws, topic, { platform }) {
	_unsubscribeStream(ws, topic, platform);
}

function _unsubscribeStream(ws, topic, platform, releasedDerived, releasedTenant) {
	_releaseCursorPublisherTopic(ws, topic, platform);
	_releaseEnumVisibility(ws, topic);
	forgetDeliverySubscription(ws, topic);
	_forgetGuardedTopic(ws, topic);
	const topicMap = _wsStreamOwners.get(ws);
	if (!topicMap) return;
	const owners = topicMap.get(topic);
	if (!owners || owners.length === 0) return;

	// Drains reuse admitted ownership even if user lookup or tenant resolution
	// fails later. App publishers stay scoped; framework hooks use _publishWire
	// for topics that already carry the admitted tenant prefix.
	const _helpers = _getCtxHelpers(platform);

	const wsSet = _topicWsCounts.get(topic);
	if (wsSet) {
		wsSet.delete(ws);
		if (wsSet.size === 0) {
			_topicWsCounts.delete(topic);
			releaseWatcherSource(topic);
			_unregisterStaleWatch(topic);
			for (const entry of owners) _unregisterInvalidationWatch(topic, entry.fn);
			_disarmSilentTopicWatch(topic);
		} else {
			_releaseReloadBindings(topic, ws, owners);
		}
	}

	// Drain every logical subscriber for this topic. The hook runs once for
	// each, always with the same number of remaining sockets.
	const leave = _leaveOf(ws, topic);
	for (const entry of owners) {
		const unsubCtx = Object.assign(_buildCtx(entry.user, ws, platform, _helpers, null, undefined, undefined, entry.tenantId), { _releasedDerived: releasedDerived, [CALL_PATH]: _leavePath(entry.fn) });
		for (let i = 0; i < entry.count; i++) {
			if (state.metricsInstruments) state.metricsInstruments.streamGauge.dec();
			if (/** @type {any} */ (entry.fn).__onUnsubscribe) {
				_runLeaveHook(leave, (remaining) => /** @type {any} */ (entry.fn).__onUnsubscribe(unsubCtx, topic, remaining)).catch(() => {});
			}
			_releasePublicObserver(leave, entry, unsubCtx);
		}
	}
	topicMap.delete(topic);
	_unregisterCoalesce(ws, topic);
	_unregisterTransform(ws, topic);
	_unregisterRedact(ws, topic);
	_unregisterVolatile(ws, topic);

	let fired = _firedUnsubscribes.get(ws);
	if (!fired) { fired = new Set(); _firedUnsubscribes.set(ws, fired); }
	fired.add(topic);
}

/** @type {WeakMap<object, Set<string>>} Topics whose hooks already fired via unsubscribe() */
const _firedUnsubscribes = new WeakMap();

/**
 * Handle a WebSocket close event. Fires onUnsubscribe lifecycle hooks
 * for any stream functions that define them.
 *
 * Call this from your `close` hook in hooks.ws.js:
 * ```js
 * export { close } from 'svelte-realtime/server';
 * ```
 *
 * @param {any} ws
 * @param {{ platform: import('svelte-adapter-uws').Platform, subscriptions?: Set<string> | string[], code?: number, leave?: boolean }} ctx
 */
export function close(ws, ctx) {
	_closeConnectionState(ws, ctx, false);
}

/**
 * Drain server-side connection state (streams, watch timers, room memberships,
 * uploads, smooth/CRDT refs, push/revocation entries) for test-environment
 * cleanup without permanently closing the socket's RPC admission handle so
 * surviving test handles and in-flight calls can still complete.
 *
 * @internal
 * @param {any} ws
 * @param {{ platform: import('svelte-adapter-uws').Platform, subscriptions?: Set<string> | string[], code?: number, leave?: boolean }} ctx
 */
export function _cleanupTestConnection(ws, ctx) {
	_closeConnectionState(ws, ctx, true);
}

/**
 * Shared connection teardown for `close()` and `_cleanupTestConnection()`.
 * @param {any} ws
 * @param {{ platform: import('svelte-adapter-uws').Platform, subscriptions?: Set<string> | string[], code?: number, leave?: boolean }} ctx
 * @param {boolean} forTest
 */
function _closeConnectionState(ws, ctx, forTest) {
	try {
		_drainConnectionState(ws, ctx, forTest);
	} finally {
		// The registry shared by live.push, live.notify and live.revoke holds
		// the socket strongly, so it is released even if a drain throws.
		_deregisterRevocationConnection(ws);
	}
}

function _drainConnectionState(ws, ctx, forTest) {
	const { platform, subscriptions } = ctx;
	_closeSignals(ws);
	_closeEnumVisibility(ws);
	forgetDeliverySubscription(ws);
	_forgetGuardedTopic(ws);
	if (!forTest && state.metricsInstruments) _rpcClosedSockets.add(ws);
	const topicMap = _wsStreamOwners.get(ws);
	let user = null;
	let userAvailable = false;
	try { user = ws.getUserData(); userAvailable = true; } catch {
		// The adapter may no longer expose a closed socket's data. Tracked
		// stream ownership still carries the admitted user and tenant.
		if (topicMap) {
			for (const owners of topicMap.values()) {
				if (owners.length > 0) { user = owners[0].user; break; }
			}
		}
	}
	if (!forTest) {
		// Mark the socket closed before any drain or abort callback runs: an
		// in-flight stream subscribe, open hook, smooth sync/command, or doc
		// sync awoken after this call re-checks the mark and bails instead of
		// registering state no close can ever release.
		_closedWs.add(ws);
		// Refuse the socket's later calls, fire the signals its running calls read
		// and drop its queued calls; running calls keep their permits until their
		// handlers settle.
		_closeRpcConnection(user, ws);
		// Drop the calls that still wait for the import of their module, too.
		_dropLoadingCalls(ws);
	}
	_closeRateLimitGuest(ws);

	_closeCursorPublishers(ws, platform, ctx);

	const alreadyFired = _firedUnsubscribes.get(ws);

	let _helpers = null;
	const _getCloseHelpers = () => _helpers || (_helpers = _getCtxHelpers(platform));

	// Drain tracked stream subscriptions (from the RPC subscribe path)
	if (topicMap) {
		for (const [topic, owners] of topicMap) {
			_unregisterCoalesce(ws, topic);
			_unregisterTransform(ws, topic);
			_unregisterRedact(ws, topic);
			_unregisterVolatile(ws, topic);
			const wsSet = _topicWsCounts.get(topic);
			if (wsSet) {
				wsSet.delete(ws);
				if (wsSet.size === 0) {
					_topicWsCounts.delete(topic);
					releaseWatcherSource(topic);
					_unregisterStaleWatch(topic);
					for (const entry of owners) _unregisterInvalidationWatch(topic, entry.fn);
					_disarmSilentTopicWatch(topic);
				} else {
					_releaseReloadBindings(topic, ws, owners);
				}
			}
			if (alreadyFired && alreadyFired.has(topic)) continue;
			const leave = _leaveOf(ws, topic);
			for (const entry of owners) {
				// A drain releases admitted ownership. Re-running the resolver here
				// can fail or select another tenant after the subscription was made.
				const closeCtx = _buildCtx(entry.user, ws, platform, _getCloseHelpers(), null, undefined, undefined, entry.tenantId);
				closeCtx[CALL_PATH] = _leavePath(entry.fn);
				for (let i = 0; i < entry.count; i++) {
					if (state.metricsInstruments) state.metricsInstruments.streamGauge.dec();
					if (/** @type {any} */ (entry.fn).__onUnsubscribe) {
						_runLeaveHook(leave, (remaining) => /** @type {any} */ (entry.fn).__onUnsubscribe(closeCtx, topic, remaining)).catch(() => {});
					}
					_releasePublicObserver(leave, entry, closeCtx);
				}
				entry.count = 0;
			}
		}
	}

	// Also check static-topic streams for manually subscribed topics not tracked via RPC
	let subscribedTopics = subscriptions;
	if (!subscribedTopics && typeof ws.getTopics === 'function') {
		try { subscribedTopics = ws.getTopics(); } catch {}
	}
	if (subscribedTopics && _streamsWithUnsubscribe.size > 0) {
		const subSet = subscribedTopics instanceof Set ? subscribedTopics : new Set(subscribedTopics);
		let tenantId;
		for (const fn of [..._streamsWithUnsubscribe]) {
			const rawTopic = /** @type {any} */ (fn).__streamTopic;
			if (typeof rawTopic !== 'string') continue;
			const wireTopic = /** @type {any} */ (fn).__streamScope === 'shared' ? _sharedTopic(rawTopic) : rawTopic;
			if (!subSet.has(wireTopic)) continue;
			if (alreadyFired && alreadyFired.has(wireTopic)) continue;
			if (topicMap && topicMap.has(wireTopic)) continue; // already handled above
			let closeCtx;
			try {
				if (!userAvailable) throw new Error('Closed socket user data is unavailable');
				if (tenantId === undefined) tenantId = _resolveTenant(user);
				closeCtx = _buildCtx(user, ws, platform, _getCloseHelpers(), null, undefined, undefined, tenantId);
				closeCtx[CALL_PATH] = _leavePath(fn);
			} catch {
				// There is no admitted tenant to reuse for manual subscriptions.
				// Skip their hooks without interrupting the essential drains below.
				try {
					emitOperationalEvent({
						source: 'svelte-realtime', component: 'server.close',
						event: 'close.tenant.failed', severity: 'error',
						message: 'A close hook was skipped because its tenant could not be resolved.',
						attributes: { help: 'https://svti.me/tenant' }
					});
				} catch {}
				break;
			}
			// Subscribed by hand, so the ws-set does not count such sockets.
			_runLeaveHook(_leaveOf(ws, wireTopic), (remaining) => /** @type {any} */ (fn).__onUnsubscribe(closeCtx, wireTopic, remaining)).catch(() => {});
		}
	}

	_wsStreamOwners.delete(ws);
	_firedUnsubscribes.delete(ws);

	// Drain in-flight uploads so handlers exit cleanly on disconnect.
	if (forTest) _drainUploadsForTest(ws);
	else _drainUploadsOnClose(ws);

	try {
		// Drain smoothed entities owned by this socket: departures broadcast to
		// the remaining subscribers and emptied topics drop their tick records.
		// Throws when a departure could not be sent.
		_drainSmoothOnClose(ws);
	} finally {
		// Release the document replica references this socket held: emptied
		// documents run their final persist-on-empty store and unload.
		_drainCrdtOnClose(ws, ctx.code);
	}
}

/**
 * Reset the one-shot dev-warn flag for tests. Production deployments
 * don't need this - the warning is meant to fire once per process and
 * the flag never needs resetting outside test isolation.
 */
export function _resetManualPlatformCallbackWarn() {
	state.manualPlatformCallbackWarnFired = false;
}

// ---------------------------------------------------------------------------
// Cluster wiring: process-wide bus + composed-platform accessors
// ---------------------------------------------------------------------------

/**
 * Configure the process-wide cluster bus. Consumed by every framework
 * publish surface in lockstep: RPC `ctx.publish` (via the `message` /
 * `createMessage` auto-wrap), cron tick publishes, reactive watchers'
 * publish wrap (`live.effect`, `live.derived`, `live.aggregate`,
 * `live.webhook`), and the top-level `publish()` helper. One
 * declaration of cluster intent covers all of them.
 *
 * Pass a bus exposing `.wrap(platform)` (e.g. `createPubSubBus(redis)` from
 * `svelte-adapter-uws-extensions/redis/pubsub`) to enable cluster
 * fan-out. Pass `null` to clear and revert to single-replica behaviour.
 *
 * `configureCron({ bus })` is equivalent to `setBus(bus)` for the bus
 * field - they write the same backing state. Pick whichever reads more
 * naturally at the call site; the typical app uses
 * `realtime({ bus, leader })` instead and never calls either directly.
 * Manual wiring must call this before activation on each worker and
 * call `setBus(null)` before deactivating the subscriber.
 *
 * @param {{ wrap: (platform: any) => any } | null} bus
 *
 * @example
 * ```js
 * // hooks.ws.js (Layer 1 / expert wiring)
 * import { realtime, setBus, onShutdown } from 'svelte-realtime/server';
 * import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
 * import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
 * import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
 *
 * const redis = createRedisClient();
 * const bus = createPubSubBus(redis);
 * setBus(bus);
 * const hooks = realtime({ leader: createLeader(redis).isLeader });
 * export const { open, message, close, unsubscribe, shutdown } = hooks;
 * export async function init(ctx) {
 *   await bus.activate(ctx.platform);
 *   await hooks.init(ctx);
 * }
 * onShutdown(() => {
 *   setBus(null);
 *   return bus.deactivate();
 * });
 * ```
 */
export function setBus(bus) {
	_setBus(bus);
}

/**
 * Read the process-wide bus, or `null` when none is configured. Useful
 * for diagnostics, conditional cluster-only wiring, and tests.
 *
 * @returns {{ wrap: (platform: any) => any } | null}
 */
export function getBus() {
	return _getBus();
}

/**
 * Read the framework-owned composed platform - the same reference handed
 * to every `live.effect` / `live.derived` / `live.aggregate` handler and
 * threaded through `ctx.platform` in RPC / cron / webhook contexts.
 *
 * Returns `null` before `setCronPlatform(platform)` /
 * `_activateDerived(platform)` / `realtime().init({ platform })` has
 * captured the adapter platform on this worker.
 *
 * Use for publish from outside a framework handler (e.g. a `+server.js`
 * HTTP handler) when you want the same cluster semantics. Most callers
 * should reach for the top-level `publish()` helper instead.
 *
 * @returns {import('svelte-adapter-uws').Platform | null}
 */
export function getPlatform() {
	return state.derivedPlatform || state.cronPlatform || null;
}

/**
 * Publish from outside a framework handler. Routes through the
 * framework-owned composed platform, so the same publish reaches every
 * local subscriber, fires every reactive watcher (`live.effect`,
 * `live.derived`, `live.aggregate`), and relays to other cluster
 * instances when a bus is wired. An accepted publication also triggers
 * matching local `invalidateOn` loaders, even if the source has no subscribers.
 * It leaves at once, after what `ctx.publish` calls of the same turn still
 * hold back. The exported helper uses the supplied wire topic. Use `ctx.publish` for
 * handler-scoped publication.
 *
 * Throws when the platform has not yet been captured (called before
 * the adapter's `init({ platform })` hook fires, or in a process where
 * no svelte-realtime wiring ran). For the rare case where you genuinely
 * want a no-op when the platform is absent (e.g. a shared utility
 * that may run in non-realtime contexts), guard with `getPlatform()`.
 *
 * @param {string} topic
 * @param {string} event
 * @param {unknown} data
 * @param {unknown} [options]
 *
 * @example
 * ```js
 * // src/routes/webhooks/+server.js
 * import { publish } from 'svelte-realtime/server';
 *
 * export async function POST({ request }) {
 *   const payload = await request.json();
 *   publish('audit', 'webhook', payload);
 *   return new Response();
 * }
 * ```
 */
export function publish(topic, event, data, options) {
	_assertNotSharedPrefix(topic, 'publish');
	const platform = getPlatform();
	if (!platform) {
		throw new Error('[svelte-realtime] publish: platform has not been captured yet. Wire `realtime({ ... }).init` (or `setCronPlatform` + `_activateDerived`) from your hooks.ws.js init({ platform }) hook before calling publish() at module scope.');
	}
	_flushWaiting();
	return _publishTransformedAndRedacted(platform, topic, event, data, options);
}

// ---------------------------------------------------------------------------
// realtime() - Layer 2 convenience factory
// ---------------------------------------------------------------------------

// A bus can survive a Vite reload. Only the most recent activation owns
// teardown, even if an earlier drain or failed init is still settling.
/** @type {WeakMap<object, () => void>} */
const subscriberOwners = new WeakMap();

/**
 * One-call setup that wires every framework seam from a single
 * declaration of cluster intent. Returns the standard adapter hook
 * set (`open`, `close`, `message`, `unsubscribe`, `init`, `shutdown`) plus optional `upgrade`,
 * so `hooks.ws.js` is a one-import-one-destructure file:
 *
 * ```js
 * // src/hooks.ws.js (single-replica)
 * import { realtime } from 'svelte-realtime/server';
 * export const { upgrade, open, close, message, unsubscribe, init, shutdown } = realtime({
 *   upgrade: async ({ cookies }) => {
 *     const session = await validateSession(cookies.session_id);
 *     return session ? { id: session.userId } : false;
 *   },
 * });
 * ```
 *
 * ```js
 * // src/hooks.ws.js (cluster)
 * import { realtime } from 'svelte-realtime/server';
 * import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
 * import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
 * import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
 *
 * const redis = createRedisClient();
 * export const { upgrade, open, close, message, unsubscribe, init, shutdown } = realtime({
 *   bus: createPubSubBus(redis),
 *   leader: createLeader(redis).isLeader,
 *   upgrade: async ({ cookies }) => {
 *     const session = await validateSession(cookies.session_id);
 *     return session ? { id: session.userId } : false;
 *   },
 * });
 * ```
 *
 * Handler-level code (`live.rpc`, `live.effect`, `live.derived`,
 * `live.aggregate`, `live.cron`, `live.webhook`, ...) is byte-identical
 * between the two modes - the only difference between single-replica
 * and cluster is whether `bus` and `leader` are passed at the top.
 *
 * `realtime()` is sugar over the existing primitives. Internally it
 * calls `setBus(bus)`, `configureCron({ leader })`,
 * `setCronPlatform(platform)`, and `_activateDerived(platform)` in the
 * right order when the adapter's `init` hook fires. Mixing `realtime()`
 * with direct calls to those primitives is supported - the primitives
 * remain first-class and write the same backing state.
 * With an activatable bus, return or await `init(ctx)` in any wrapper.
 * Activation failure rejects startup. `shutdown` stops the subscriber
 * after draining. Connection-level health still requires the bus's `open` hook.
 *
 * @param {{
 *   bus?: import('./server.d.ts').ClusterBus | null,
 *   leader?: (() => boolean) | null,
 *   upgrade?: (...args: any[]) => any,
 *   onError?: import('./server.d.ts').ServerErrorHandler,
 *   privacySecret?: string,
 *   aggregateGenerationStore?: import('./server.d.ts').AggregateGenerationStore | null,
 *   authorizeDelivery?: (ctx: any, delivery: any) => unknown,
 *   message?: typeof message,
 *   deliveryAuthorizationOptions?: { maxPendingBytes?: number, timeoutMs?: number },
 *   rpc?: { perConnectionConcurrent?: number, perConnectionQueue?: number, perRouteConcurrent?: number, globalConcurrent?: number, maxQueue?: number, timeout?: number },
 *   topicMetadata?: import('./server.d.ts').TopicMetadataOptions,
 *   platformContract?: import('svelte-adapter-uws/platform-contract').PlatformContract | null,
 * }} [config]
 */
export function realtime(config) {
	const cfg = config || {};
	_checkOptionNames('realtime', cfg);
	const messageHook = cfg.message === undefined ? message : cfg.message;
	if (typeof messageHook !== 'function') throw new TypeError('[svelte-realtime] realtime({ message }) requires a message hook function');
	const { bus, leader, upgrade: upgradeFn, onError, tenant, admin, webhooks, protocolVersion, maskNotFound, authorizeWireSubscribe, allowUnscopedTopics, privacySecret, aggregateGenerationStore, authorizeDelivery, deliveryAuthorizationOptions, rpc, subscribe: appSubscribe, subscribeBatch: appSubscribeBatch, platformContract } = cfg;
	if (authorizeWireSubscribe !== undefined && typeof authorizeWireSubscribe !== 'boolean') {
		throw new Error('[svelte-realtime] realtime({ authorizeWireSubscribe }): must be a boolean');
	}
	const requireStrictWire = authorizeWireSubscribe !== undefined ? authorizeWireSubscribe : state.authorizeWireSubscribe;
	/** @type {string[]} */
	const requiredContractMembers = ['publish', 'send'];
	if (requireStrictWire) requiredContractMembers.push('authorizeWireSubscribe');
	if (authorizeDelivery !== undefined && authorizeDelivery !== null) requiredContractMembers.push('authorizeDelivery');
	const platformCaps = resolvePlatformContract(platformContract, 'realtime', requiredContractMembers);
	// The subscribe hooks scope every subscribed topic to the connection's tenant
	// before the application's own gate sees it. Validated here, at startup.
	if (allowUnscopedTopics !== undefined && typeof allowUnscopedTopics !== 'boolean') {
		throw new TypeError('[svelte-realtime] realtime({ allowUnscopedTopics }): must be a boolean');
	}
	const subscribeHooks = _createSubscribeHooks(appSubscribe, appSubscribeBatch, allowUnscopedTopics === true);

	// RPC admission limits for this worker. Validated here, so a bad value
	// fails at startup; omitted keys keep their defaults.
	if (rpc !== undefined) configureRpc(rpc);

	// Per-recipient delivery authorization (opt-in). Validated here and installed
	// at the first capture point: init fails without the adapter capability, and
	// an app without an init export has each connection closed instead.
	const deliveryPolicy = configureDeliveryAuthorization(authorizeDelivery, deliveryAuthorizationOptions);

	if (aggregateGenerationStore !== undefined) _configureAggregateGeneration(aggregateGenerationStore);

	// Aggregate noise key (opt-in, required for keyed noise): the operator
	// secret that keys the per-window noise seed (HMAC-SHA256 over
	// topic|windowStart; the tenant slot is reserved and empty). Share it across every replica so they draw
	// identical noise. Without it a `perturb` / `hybrid` privacy aggregate
	// refuses to publish rather than emit attacker-removable noise.
	if (privacySecret !== undefined) {
		if (typeof privacySecret !== 'string' || privacySecret.length === 0) {
			throw new Error('[svelte-realtime] realtime({ privacySecret }): must be a non-empty string');
		}
		state.privacySecret = privacySecret;
	}

	// Enumeration-safe unknown-path handling (opt-in): answer a wire RPC to an
	// unregistered path exactly as a guard denial would answer the same caller,
	// so probing cannot separate "exists but forbidden" from "does not exist".
	if (maskNotFound !== undefined) {
		if (typeof maskNotFound !== 'boolean') {
			throw new Error('[svelte-realtime] realtime({ maskNotFound }): must be a boolean');
		}
		state.maskNotFound = maskNotFound;
	}

	// Wire-subscribe authorization (default on). Closes the raw-wire subscribe
	// bypass: a client can only subscribe to a topic the server authorized for it
	// through a stream RPC. Opt out only for a hybrid app that deliberately relies
	// on raw client-initiated adapter subscriptions.
	if (authorizeWireSubscribe !== undefined) {
		state.authorizeWireSubscribe = authorizeWireSubscribe;
	}

	// Protocol compatibility. A numeric value preserves the original one-way,
	// notice-only contract. The range policy contains both rollout directions:
	// below-minimum clients and above-current clients after rollback. `reject`
	// returns PROTOCOL_MISMATCH before application code; `notify` is the staged
	// observation lane.
	if (protocolVersion !== undefined) {
		if (typeof protocolVersion === 'number') {
			if (!Number.isInteger(protocolVersion)) {
				throw new Error('[svelte-realtime] realtime({ protocolVersion }): must be an integer');
			}
			state.serverProtocolVersion = protocolVersion;
			state.serverProtocolPolicy = undefined;
		} else if (protocolVersion && typeof protocolVersion === 'object' && !Array.isArray(protocolVersion)) {
			const policy = normalizeProtocolPolicy(protocolVersion);
			state.serverProtocolVersion = policy.current;
			state.serverProtocolPolicy = policy;
		} else {
			throw new Error('[svelte-realtime] realtime({ protocolVersion }): must be an integer or policy object');
		}
	}

	if (bus !== undefined) _setBus(bus);
	if (leader !== undefined) configureCron({ leader });
	// `webhooks.deadLetter` retains undeliverable events for admin replay.
	// `webhooks.budget` limits retries and `webhooks.breaker` ejects failing
	// endpoints. `webhooks.admission` gates first attempts.
	if (webhooks !== undefined) configureWebhooks(webhooks);
	// Multi-tenancy opt-in: a resolver mapping the server-trusted authenticated
	// user (ws.getUserData()) to a tenant id auto-scopes every topic and key.
	// Passing nothing (or null) leaves the framework single-tenant and zero-cost.
	if (tenant !== undefined) _setTenantResolver(tenant);
	if (typeof onError === 'function') {
		// Routes through the existing module-level setter so the
		// behaviour matches a direct `onError(handler)` call - one
		// source of truth for the cron / effect / derived error path.
		state.serverErrorHandler = onError;
	}

	const lifecycleGen = _IS_DEV ? _beginLifecycleGeneration() : 0;
	/** @param {any} platform */
	async function startSubscriber(platform) {
		if (!bus || typeof bus.activate !== 'function') return;
		subscriberOwners.get(bus)?.();
		const unregister = _onPlatformShutdown(platform, stopSubscriber);
		subscriberOwners.set(bus, unregister);
		async function stopSubscriber() {
			if (!bus || subscriberOwners.get(bus) !== unregister) return;
			subscriberOwners.delete(bus);
			unregister();
			_stopSignalRouting(bus);
			const released = stopWatcherSources(bus);
			if (released) await released;
			await bus.deactivate?.();
		}
		try {
			await bus.activate(platform);
			if (typeof bus.followBatch === 'function' && typeof bus.unfollow === 'function' && subscriberOwners.get(bus) === unregister) {
				await _resolveAllLazy();
				if (subscriberOwners.get(bus) === unregister) await startWatcherSources(bus);
			}
		} catch (error) {
			// A rejected Redis activation can keep retrying. Do not retain a
			// subscriber for a server whose init failed.
			if (deliveryPolicy !== null) abandonDeliveryAuthorization(platform);
			try { await stopSubscriber(); } catch { /* Preserve the startup error. */ }
			throw error;
		}
	}
	// A failed module evaluation must not retire the running listener.
	let revocation = cfg.revocation;
	function activateRevocation() {
		if (revocation === undefined) return;
		const config = revocation;
		revocation = undefined;
		configureRevocation(config);
	}
	/** @param {any} ws @param {any} ctx */
	function open(ws, ctx) {
		if (revocation !== undefined) activateRevocation();
		if (!_openPushConnection(ws, ctx)) return;
		// Only the adapter knows which hook receives this socket's messages.
		// A detached or wrapped open may have a completely different receiver.
		let mounted;
		try { mounted = ctx.message; } catch { /* Missing attestation leaves JSON available. */ }
		_bindIngressRpcPolicy(ws, ctx.platform, mounted);
	}
	const hooks = {
		open,
		close: pushHooks.close,
		message: messageHook,
		subscribe: subscribeHooks.subscribe,
		subscribeBatch: subscribeHooks.subscribeBatch,
		unsubscribe,
		init(ctx) {
			if (!ctx || !ctx.platform) {
				throw new Error('[svelte-realtime] realtime().init: missing platform on hook context (expected adapter init({ platform }) signature)');
			}
			if (_isRetiredLifecycleInit(ctx.platform, lifecycleGen)) return;
			_installTenantSubscribeGate(!!(appSubscribe || appSubscribeBatch));
			platformCaps.assertWorker(ctx.platform);
			if (state.authorizeWireSubscribe) {
				let activePolicy;
				try {
					activePolicy = /** @type {any} */ (ctx.platform).authorizeWireSubscribe('strict');
				} catch (error) {
					throw new Error(
						'[svelte-realtime] realtime().init: the adapter refused strict wire-subscribe authorization. ' +
						'Upgrade svelte-adapter-uws or explicitly opt out with realtime({ authorizeWireSubscribe: false }).',
						{ cause: error }
					);
				}
				if (activePolicy !== 'strict') {
					throw new Error(
						'[svelte-realtime] realtime().init: the adapter did not confirm strict wire-subscribe authorization. ' +
						'Upgrade svelte-adapter-uws to a build that returns \'strict\', ' +
						'or explicitly opt out with realtime({ authorizeWireSubscribe: false }).'
					);
				}
				_noteInitWireArmed(ctx.platform);
			}
			if (deliveryPolicy !== null) ensureDeliveryAuthorization(ctx.platform, deliveryPolicy);
			try {
				_startSignalRouting(bus);
				_captureCronPlatform(ctx.platform);
				_activateDerived(ctx.platform);
				_activateLifecyclePlatform(ctx.platform, lifecycleGen);
				activateRevocation();
				const revoked = _resumeRevocationChannels(ctx.platform);
				const failed = (error) => {
					if (deliveryPolicy !== null) abandonDeliveryAuthorization(ctx.platform);
					throw error;
				};
				const activate = () => {
					try { _whenPoliciesLoaded(() => _inspectReplayOwners(ctx.platform)); } catch (error) { failed(error); }
					return typeof bus?.activate === 'function' ? startSubscriber(ctx.platform) : undefined;
				};
				const start = () => {
					const policies = _startPolicies();
					const ready = policies ? Promise.all([policies, revoked]) : revoked;
					const started = ready ? ready.then(activate, failed) : activate();
					if (started) return started.then(() => _startTopicBroadcast(ctx.platform));
					_startTopicBroadcast(ctx.platform);
				};
				// The live files with stream policies may use at their top what the
				// app's own init still prepares, after this call or beside it.
				return _untilInitEnds(start) ? revoked : start();
			} catch (error) {
				if (deliveryPolicy !== null) abandonDeliveryAuthorization(ctx.platform);
				throw error;
			}
		},
		// Graceful shutdown: the adapter calls this once on SIGTERM, before it
		// closes the listen socket and flushes the WebSockets. Drains in-flight
		// work (rejecting new RPC/SSR/cron with UNAVAILABLE) and runs registered
		// onShutdown() handlers. Idempotent and zero-config (drains even with no
		// handler registered). Composes with an app's own teardown via onShutdown.
		shutdown(ctx) {
			return _runShutdown(ctx, lifecycleGen);
		},
		// Post-drain teardown for two-phase adapter shutdown: when an adapter
		// calls `shutdown({ platform, deferDispose: true })`, call `dispose(ctx)`
		// after WS 1001 close hooks and HTTP drain complete to run platform
		// teardowns (bus deactivation) and registered onShutdown() handlers.
		// Idempotent when standalone `shutdown(ctx)` already ran teardown.
		dispose(ctx) {
			return _runDispose(ctx, lifecycleGen);
		},
	};
	if (deliveryPolicy !== null) {
		// Without init, the first connection hook installs the policy. open and
		// message refuse to serve a connection the policy cannot be installed for;
		// unsubscribe and close still run their cleanup after closing it.
		const policy = deliveryPolicy;
		hooks.open = (ws, ctx) => { if (guardDeliveryAuthorization(ws, ctx?.platform, policy, true)) return open(ws, ctx); };
		hooks.message = (ws, ctx) => { if (guardDeliveryAuthorization(ws, ctx?.platform, policy, false)) return messageHook(ws, ctx); };
		_registerFixedMessageAlias(hooks.message, messageHook,
			(ws, platform) => guardDeliveryAuthorization(ws, platform, policy, false));
		hooks.unsubscribe = (ws, topic, ctx) => { guardDeliveryAuthorization(ws, ctx?.platform, policy, false); return unsubscribe(ws, topic, ctx); };
		hooks.close = (ws, ctx) => { guardDeliveryAuthorization(ws, ctx?.platform, policy, false); return pushHooks.close(ws, ctx); };
	}
	if (typeof upgradeFn === 'function') /** @type {any} */ (hooks).upgrade = upgradeFn;
	// Admin / observability plane (opt-in, fail-closed): `admin: { requires }` adds
	// a Web Request -> Response handler for the reserved `/__realtime/*` path. With
	// no `admin` configured there is no handler at all - the route cannot exist
	// without an explicit auth check. Mount it yourself (a SvelteKit `+server.js`
	// re-exporting the hook) or let the adapter wire the reserved path to it.
	if (admin !== undefined && admin !== null) {
		if (typeof admin !== 'object') {
			throw new Error('[svelte-realtime] realtime({ admin }): admin must be an object like { requires: (request) => boolean }');
		}
		/** @type {any} */ (hooks).admin = _createAdminHandler(admin);
	}
	if (cfg.topicMetadata !== undefined) {
		const families = _configureTopicMetadata(cfg.topicMetadata, next => {
			if (_hmrGeneration || _isHmrReloading()) throw new TypeError('Install topicMetadata families before module reloads begin');
			_checkReplayFamilies(next);
		});
		if (families?.size) {
			_installRedactFamilies(families);
			_installReplayFamilies(families);
		}
	}
	return hooks;
}
