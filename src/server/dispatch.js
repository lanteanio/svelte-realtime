// @ts-check
//
// The RPC dispatch nucleus: handleRpc + the guard/execute/respond/migrate chain,
// __directCall, and the message/createMessage hooks. The stateful staying machinery
// (subscription bookkeeping, registry/guard/lazy resolvers, middleware, shared
// validators) lives in server.js and is injected once at init via installDispatch.
import { MAX_RPC_BATCH_CALLS } from '../shared/rpc-limits.js';
import { _answerSize, _dataSize } from './answer-size.js';
import { _assertCheck, _isIterator, _passed, _plainValue } from './plain-value.js';
import { _keepAnswer, _refuseLater, _sendAnswer } from './refused-answers.js';
import { isPage } from '../shared/merge.js';
import { diagnosticErrorMessage, emitOperationalEvent, formatDiagnostic } from '../shared/diagnostic.js';
import { printDevStack } from './runtime-failure.js';
import { getRuntimeEnv, monotonicNow, randomUuid, setImmediateTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { _handlerOf } from './stream-declaration.js';
import { CALL_HANDLER, CALL_ONE_WAY, CALL_PATH, ON_CALL_REFUSED, _assertRegistrationRevision } from './registration.js';
import { reportObserverFailure } from './runtime-failure.js';
import { _serializationError, _reportUnserializableResponse } from './response-serialize.js';
import { _report } from './reporter.js';
import { _bindResponseFence, _fenceResponse, _responseFenceFailure } from './response-fence.js';
import { _subscribeTracked } from './membership.js';
import { _beginGuardedSubscribe, _endGuardedSubscribe, _cancelGuardedSubscribe, _undoUnguardedSubscribe, TENANT_GUARD_REQUIRED, TENANT_GUARD_CLIENT_MESSAGE, _subscribeAnswer } from './subscribe-gate.js';
import { copyErrorIssues, copyErrorMetadata } from '../shared/error-metadata.js';
import { _IS_DEV } from './env.js';
import { _validPathRe, _DEFAULT_MAX_ENVELOPE_DEPTH, exceedsEnvelopeDepth } from './validate.js';
import { state, registry, modulePathFor, guards, cronRegistry, _pendingSubscribeHooks, _closedWs, _topicWsCounts } from './state.js';
import { _getBus } from './bus.js';
import { _ensureWrap, _relayUnwrapped, _armWireSubscribe, _prepareDynamicDerivedSources } from './reactive.js';
import { followPageTopic, reserveDerivedSources } from './watcher-sources.js';
import { _endStreamAdmissions } from './stream-admission.js';
import { _contextFailure, _getCtxHelpers, _buildCtx, _callCtx, _startCall, _endCall } from './ctx.js';
import { _rateLimitConfig, _checkRegistryRateLimit } from './rate-limit.js';
import { _recordRpcMetrics, _recordRpcDelivery, _recordRejectedRpc, _recordRpcOverload, _registeredPathLabel, _rpcClosedSockets } from './metrics.js';
import { _shouldShed } from './admission.js';
import { _getIdentityKey, _getSurfaceIdentityKey, _getAuthenticatedId } from './identity.js';
import { _bindAlarmCtx } from './alarm.js';
import { topicFamily, beginTopicAdmission, endTopicAdmission } from './topic-reservations.js';
import { _countsEvents, _reserveReplayTopic, _sharedReplayRefusal } from './replay-routing.js';
import { _checkProjectionOwner, _reserveRedactTopic, _resolveCoalesce, _resolveRedactor, _transformRow, _projectBusWrapper, _projectWrapper } from './publish-helpers.js';
import { hasPlatformCapability, linkPlatformCapabilities } from './platform-contract.js';
import { _stripAnyTenantTopic, _resolveSurfaceTopic, _tenantKey, _resolveTenant, _isTenancyEnabled } from './tenant.js';
import { _derivedScope } from './derived-topic.js';
import { SOURCE_GAP_EVENT } from '../shared/source-gap.js';
import { _beginRoomClaims, _finishRoomClaims, _claimGateBegin, _claimGateEnd } from './room-owner.js';
import { _DEGRADED_SNAPSHOT } from './room-instances.js';
import { _runTracked, _trackFallback } from './breaker.js';
import { _UPLOAD_FRAME_CHUNK, _UPLOAD_FRAME_CONTROL, _handleUploadChunkFrame, _handleUploadControlFrame, _rejectUploadForProtocol, _forgetUploadCapAnnouncement, _takeUploadCapAnnouncement } from './upload.js';
import { _isShuttingDown, _enterInFlight, _exitInFlight, _isRetiredLifecyclePlatform, _observeLifecyclePlatform, _linkLifecyclePlatform } from './lifecycle.js';
import { protocolMismatchMessage, protocolMismatchReason } from './protocol-policy.js';
import { beginDeliveryAdmission, endDeliveryAdmission } from './delivery-authorization.js';
import { RPC_ROUTE, _RPC_DISCONNECTED, rpcTick, _rpcRoute, _tryImmediateRpc, _admitRpc, _releaseRpc, _QUEUE_FULL, _CONNECTION_QUEUE_FULL, _STARTING, _CLOSED_WAITING } from './rpc-admission.js';
import { _roughSize } from './early-events.js';
import { _lazyGeneration } from './lazy.js';
import { _checkOptionNames, _limitOption } from './option-names.js';
import { _retryMark } from './idempotency.js';
import { RETRY_MARK_PATH } from '../shared/retry-mark.js';

const textDecoder = new TextDecoder();

// Keep the await boundary for synchronous steps without allocating a new
// fulfilled promise on every call. This matters when async hooks are active.
const _settled = Promise.resolve(null);

// Synchronous ingress launches async dispatch without awaiting its response.
// Keep the final observer non-throwing, including when delivery or telemetry
// fails after the dispatcher's ordinary request error handling has run.
function _dispatchFailed() {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.rpc',
			event: 'rpc.dispatch.failed', severity: 'error',
			message: 'An RPC dispatch could not complete.',
			attributes: { help: 'https://svti.me/errors' }
		});
	} catch {}
}

/**
 * Load failures already reported, keyed by path, each holding the error
 * messages seen. A module whose import fails keeps failing on every call, so
 * the diagnostic fires once per distinct failure instead of once per frame. A
 * successful load clears the path, so a later breakage reports again.
 * @type {Map<string, Set<string>>}
 */
const _reportedLoadFailures = new Map();
const _LOAD_FAILURE_REPORT_CAP = 256;

/** Forget reported load failures; a development reload starts the reports over. */
export function _clearLoadFailureReports() {
	_reportedLoadFailures.clear();
}

/**
 * Resolve the live function a call names. A module that fails to load (a
 * syntax error saved in development, a module whose top level throws) answers
 * the call as an internal error instead of rejecting outside the caller's
 * error handling. The entry stays lazy, so a later call loads it again.
 * Callers look a loaded entry up directly and come here only for a lazy or
 * missing one, so a call into a loaded handler allocates nothing extra.
 * @param {string} path
 * @param {string | undefined} requestId
 * @returns {Promise<{ fn: Function | null, failure?: undefined, error?: undefined } | { fn?: undefined, failure: { ok: false, code: string, error: string }, error: unknown }>}
 */
async function _resolveForCall(path, requestId) {
	try {
		const fn = await _resolveRegistryEntry(path);
		if (_reportedLoadFailures.size !== 0) _reportedLoadFailures.delete(path);
		return { fn };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		let seen = _reportedLoadFailures.get(path);
		if (!seen?.has(message)) {
			if (_reportedLoadFailures.size < _LOAD_FAILURE_REPORT_CAP) {
				if (!seen) { seen = new Set(); _reportedLoadFailures.set(path, seen); }
				if (seen.size < _LOAD_FAILURE_REPORT_CAP) seen.add(message);
			}
			emitOperationalEvent({
				source: 'svelte-realtime',
				component: 'server.rpc',
				event: 'rpc.module.load-failed',
				severity: 'error',
				dataClass: 'application',
				message: 'A live module failed to load; the call received an internal error.',
				attributes: { path, requestId, error: diagnosticError(err), help: 'https://svti.me/errors' }
			});
			printDevStack(err);
		}
		return { failure: { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' }, error: err };
	}
}

// Calls that wait for an import: of their own live module, or of all modules
// that load before the first call. Their route is not known yet, so the
// admission cannot count them, and an import can take for ever: a top-level
// await on a database that does not answer. They are limited by the data they
// hold, and a connection that closes gives its place back.
/** The most data that waits on this worker, and for one connection. */
const _LOADING_MAX_BYTES = 64 * 1024 * 1024;
const _LOADING_MAX_CONNECTION_BYTES = 4 * 1024 * 1024;
/** About what a waiting call takes besides its frame. */
const _LOADING_CALL_BYTES = 2048;
let _loadingBytes = 0;
/** @typedef {{ settle: (result: any) => void }} LoadingCall */
/** @type {WeakMap<object, { bytes: number, calls: Set<LoadingCall> }>} */
const _loadingConnections = new WeakMap();
/**
 * What a frame holds and how many of its calls wait. A batch stays in memory
 * as a whole until its last entry is done, so it counts once, in full, while
 * any entry waits.
 * @type {WeakMap<object, { bytes: number, waiting: number }>}
 */
const _loadingFrames = new WeakMap();
/** As many calls for one import start a load of their own. A later one may finish first; further calls share the newest. */
const _LOADING_MAX_LOADS = 16;
/**
 * The loads under way for a key, each with the calls that wait for it.
 * @type {WeakMap<object, Set<LoadingCall>[]>}
 */
const _loadingKeys = new WeakMap();

/**
 * Let a call wait for an import. Answers a rejection instead when the call may
 * not wait, because its connection or the worker already holds as much as may
 * wait, or when its connection closes.
 * @param {object} ws
 * @param {object} key - calls with the same key wait for the same import
 * @param {object} frame - the parsed frame of the call, or the batch it is in
 * @param {number} payloadBytes - binary data the call holds besides the frame
 * @param {() => Promise<any>} start
 * @returns {Promise<any>}
 */
function _whenLoaded(ws, key, frame, payloadBytes, start) {
	// A batch goes on with its next entry after a close, and nothing would drop that one.
	if (_closedWs.has(ws)) return Promise.resolve(_CLOSED_WAITING);
	let held = _loadingFrames.get(frame);
	if (held === undefined) _loadingFrames.set(frame, held = { bytes: _roughSize(frame) + payloadBytes, waiting: 0 });
	const cost = _LOADING_CALL_BYTES + (held.waiting === 0 ? held.bytes : 0);
	let waiting = _loadingConnections.get(ws);
	let loads = _loadingKeys.get(key);
	if (loads === undefined) _loadingKeys.set(key, loads = []);
	// The first call for an import may always wait, so that calls which wait for one
	// module cannot keep another module from loading. The adapter limits its size.
	if (loads.length !== 0) {
		if (waiting && waiting.bytes !== 0 && waiting.bytes + cost > _LOADING_MAX_CONNECTION_BYTES) return Promise.resolve(_CONNECTION_QUEUE_FULL);
		if (_loadingBytes !== 0 && _loadingBytes + cost > _LOADING_MAX_BYTES) return Promise.resolve(_QUEUE_FULL);
	}
	if (!waiting) _loadingConnections.set(ws, waiting = { bytes: 0, calls: new Set() });
	/** @type {Set<LoadingCall>} */
	let calls;
	if (loads.length < _LOADING_MAX_LOADS) {
		// A load that never settles keeps its place, so at most this many stay behind for a key.
		const own = calls = new Set(), under = loads;
		under.push(own);
		const load = start();
		/** @param {any} result */
		const end = result => {
			under.splice(under.indexOf(own), 1);
			for (const call of own) call.settle(result);
		};
		load.then(end, () => end(load));
	} else calls = loads[loads.length - 1];
	const connection = waiting, shared = held;
	shared.waiting++;
	connection.bytes += cost;
	_loadingBytes += cost;
	return new Promise(resolve => {
		/** @type {LoadingCall} */
		const call = {
			settle(result) {
				connection.calls.delete(call);
				calls.delete(call);
				const freed = _LOADING_CALL_BYTES + (--shared.waiting === 0 ? shared.bytes : 0);
				connection.bytes -= freed;
				_loadingBytes -= freed;
				resolve(result);
			}
		};
		connection.calls.add(call);
		calls.add(call);
	});
}

/**
 * Resolve the function of a call whose module is not loaded yet.
 *
 * A development reload registers a new entry, so an edited module does not wait
 * for the version that hangs.
 * @param {object} ws
 * @param {Function} entry - the lazy registry entry of the path
 * @param {string} path
 * @param {string | undefined} requestId
 * @param {object} frame
 * @param {number} [payloadBytes]
 * @returns {Promise<any>}
 */
export function _resolveWhenLoaded(ws, entry, path, requestId, frame, payloadBytes = 0) {
	return _whenLoaded(ws, entry, frame, payloadBytes, () => _resolveForCall(path, requestId));
}

/** What the wait for all modules answers when the call may go on. @type {{ reason?: undefined, scope?: undefined }} */
const _LOADED = Object.freeze({});
const _loadAll = () => _resolveAllLazy().then(isStarting => isStarting ? _STARTING : _LOADED);
let _allKey = {};
let _allGeneration = -1;

/**
 * Wait for the modules that load before the first call. Answers a rejection,
 * which has a `reason`, when the call may not wait.
 * @param {object} ws @param {object} frame @param {number} [payloadBytes]
 * @returns {Promise<any>}
 */
export function _whenAllLoaded(ws, frame, payloadBytes = 0) {
	// Calls after a development reload do not wait for the modules before it.
	if (_allGeneration !== _lazyGeneration) {
		_allGeneration = _lazyGeneration;
		_allKey = {};
	}
	return _whenLoaded(ws, _allKey, frame, payloadBytes, _loadAll);
}

/** What the calls that wait for an import hold, in bytes. */
export function _loadingBytesForTest() { return _loadingBytes; }

/** The connection closed, so nobody waits for its calls any more. @param {object} ws */
export function _dropLoadingCalls(ws) {
	const waiting = _loadingConnections.get(ws);
	if (waiting) for (const call of [...waiting.calls]) call.settle(_CLOSED_WAITING);
}

function diagnosticError(error) {
	let name = 'Error';
	let code = null;
	try {
		if (typeof error?.name === 'string') name = error.name;
	} catch {
		// Preserve the response path when application code throws a hostile Proxy.
	}
	try {
		if (error?.code != null) code = diagnosticErrorMessage(error.code);
	} catch {
		// Leave code absent when reading it itself throws.
	}
	return {
		name,
		code,
		message: diagnosticErrorMessage(error)
	};
}

const _MAX_REQUEST_ID_LENGTH = 128;

/**
 * Resolve a client envelope id into the bounded identifier exposed to handler
 * code. Valid printable-ASCII ids are preserved exactly so clients can join
 * logs to their own envelope; malformed ids get a fresh safe server id.
 * @param {unknown} value
 */
function _operationRequestId(value) {
	if (typeof value !== 'string' || value.length < 1 || value.length > _MAX_REQUEST_ID_LENGTH) return randomUuid();
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x21 || code > 0x7e) return randomUuid();
	}
	return value;
}

/** @param {any} result @param {string} requestId */
function _withFailureRequestId(result, requestId) {
	return result && result.ok === false && result.requestId === undefined
		? { ...result, requestId }
		: result;
}

// Seam: stateful staying machinery (subscription bookkeeping, registry/guard/lazy
// resolvers, middleware, shared validators), injected once by server.js at init.
let _isHmrReloading, _trackStreamSub, _rollbackStreamSubscribe, _streamReleaseGeneration, _registerStaleWatch, _registerInvalidationWatch, _watchLoad, _resolveRegistryEntry, _resolveGuard, _resolveAllLazy, _runWithMiddleware, _validate, _callTopicFn, _applyInitTransform, _abandonStreamAdmission;
/** @type {() => boolean} */
let _isLazyResolved;
/** @type {() => boolean} */
let _hasMiddleware;
/** @type {(modulePath: string) => boolean} */
let _hasModuleGuard;
export function installDispatch(seams) {
	_isLazyResolved = seams.isLazyResolved;
	_isHmrReloading = seams.isHmrReloading;
	_trackStreamSub = seams.trackStreamSub;
	_rollbackStreamSubscribe = seams.rollbackStreamSubscribe;
	_abandonStreamAdmission = seams.abandonStreamAdmission;
	_streamReleaseGeneration = seams.streamReleaseGeneration;
	_registerStaleWatch = seams.registerStaleWatch;
	_registerInvalidationWatch = seams.registerInvalidationWatch;
	_watchLoad = seams.watchLoad;
	_resolveRegistryEntry = seams.resolveRegistryEntry;
	_resolveGuard = seams.resolveGuard;
	_hasModuleGuard = seams.hasModuleGuard;
	_resolveAllLazy = seams.resolveAllLazy;
	_runWithMiddleware = seams.runWithMiddleware;
	_hasMiddleware = seams.hasMiddleware;
	_validate = seams.validate;
	_callTopicFn = seams.callTopicFn;
	_applyInitTransform = seams.applyInitTransform;
}

/**
 * @typedef {object} RpcChainHooks
 * @property {string} [path] - the called path, for diagnostics
 * @property {boolean} [isStream] - the frame is a stream subscribe
 * @property {() => void} [cancel] - the call was refused while its chain still runs
 * @property {() => void} [settled] - that still-running chain has ended
 * @property {{ pending?: Promise<void> }} [track] - receives the promise that settles with that chain
 */

/** Ends a subscribe chain that a middleware answered while it ran. */
const _CALL_ANSWERED = new LiveError('INVALID_REQUEST', 'Call already answered');

/** @param {any} v */
function _isEnvelope(v) {
	return v !== null && typeof v === 'object' && typeof v.ok === 'boolean';
}

/** @param {any} v */
function _isFailureEnvelope(v) {
	return v !== null && typeof v === 'object' && v.ok === false && typeof v.code === 'string';
}

/**
 * What is needed to undo or report a call whose answer cannot be sent.
 * @typedef {object} RpcTrack
 * @property {Promise<void>} [pending]
 * @property {string} [requestId]
 * @property {any} [ctx]
 * @property {any} [fn]
 * @property {boolean} [stream] - A stream subscribe, which the client asks again
 * @property {{ topic: any, isActive?: () => boolean }} [opened]
 */

/**
 * Release the subscribe of a stream whose answer the client never gets.
 * Every stream open fills a track, so it holds plain values: creating a
 * rollback closure per open cost a measurable share of the whole call.
 * @param {any} ws
 * @param {RpcTrack | undefined} track
 */
function _rollbackOpened(ws, track) {
	const opened = track?.opened;
	if (!opened) return;
	track.opened = undefined;
	_rollbackStreamSubscribe(ws, opened.topic, track.fn, track.ctx, opened.isActive);
}

/**
 * Run an RPC's guard/handler chain inside the global middleware and return the
 * answer. Without middleware the chain's own outcome is the answer.
 *
 * With middleware: a returned failure envelope (`{ ok: false, code, error }`)
 * or a thrown error answers at once, so a middleware can time a call out
 * while the handler keeps running; the in-flight count and `hooks.settled`
 * wait for that handler. Any other return waits for the chain, and answers
 * with the middleware's envelope when it returned one, else with the chain's
 * own outcome (a failure the middleware swallowed included). A middleware
 * that returns without calling `next()` and without an envelope fails the
 * call; so does an ok envelope for a stream subscribe, which carries no topic.
 * Once the answer is decided, a late `next()` returns a rejected promise
 * instead of running the rest of the chain.
 *
 * @param {any} ctx
 * @param {() => Promise<any>} runChain
 * @param {RpcChainHooks} [hooks]
 * @returns {Promise<any>}
 */
function _runRpcChain(ctx, runChain, hooks) {
	return _hasMiddleware() ? _runRpcChainThroughMiddleware(ctx, runChain, hooks) : runChain();
}

/**
 * @param {any} ctx
 * @param {() => Promise<any>} runChain
 * @param {RpcChainHooks} [hooks]
 * @returns {Promise<any>}
 */
async function _runRpcChainThroughMiddleware(ctx, runChain, hooks) {
	/** @type {Promise<any> | null} */
	let chainRun = null;
	let chainDone = false;
	let decided = false;
	const path = hooks?.path;
	const detach = () => {
		decided = true;
		const run = chainRun;
		if (!run || chainDone) return;
		hooks?.cancel?.();
		_enterInFlight();
		const settled = run.then(() => {}, (err) => {
			// Nobody receives this failure: the caller already has its answer.
			// A subscribe stopped because of that answer is not a failure.
			if (err === _CALL_ANSWERED) return;
			emitOperationalEvent({
				source: 'svelte-realtime',
				component: 'server.rpc',
				event: 'rpc.execution.failed-after-answer',
				severity: 'warn',
				dataClass: 'application',
				message: 'An RPC handler failed after a middleware had already answered the call.',
				attributes: { path, error: { name: err instanceof Error ? err.name : typeof err, code: err instanceof LiveError ? err.code : null } }
			});
		}).then(() => {
			_exitInFlight();
			hooks?.settled?.();
		});
		if (hooks?.track) hooks.track.pending = settled;
	};
	// Every next() checks this, so after the answer neither an inner
	// middleware nor the handler runs. A rejected promise, not a throw:
	// `setTimeout(next)` must not become an uncaught exception, while an
	// awaiting caller still sees why nothing ran.
	const late = () => {
		if (!decided) return null;
		emitOperationalEvent({
			source: 'svelte-realtime',
			component: 'server.rpc',
			event: 'rpc.middleware.next-after-answer',
			severity: 'warn',
			dataClass: 'application',
			message: 'A middleware called next() after the call was answered; the rest of the chain did not run.',
			attributes: { path }
		});
		const refused = Promise.reject(new Error('middleware called next() after the call was answered'));
		refused.catch(() => {});
		return refused;
	};
	let answer;
	try {
		answer = await _runWithMiddleware(ctx, () => {
			const run = runChain();
			chainRun = run;
			// The middleware may drop the promise; the outcome is read below.
			run.then(() => { chainDone = true; }, () => { chainDone = true; });
			return run;
		}, late);
	} catch (err) {
		detach();
		throw err;
	}
	if (chainRun === null) {
		decided = true;
		if (_isFailureEnvelope(answer)) return answer;
		if (answer && typeof answer === 'object' && answer.ok === true) {
			if (!hooks?.isStream) return answer;
			throw new Error('middleware answered a stream subscribe without calling next(); a subscribe needs next() to run');
		}
		throw new Error('middleware returned without calling next() and without a response envelope; return next() or { ok: false, code, error }');
	}
	if (_isFailureEnvelope(answer) && !chainDone) {
		detach();
		return answer;
	}
	let value;
	try {
		value = await /** @type {Promise<any>} */ (chainRun);
	} catch (err) {
		decided = true;
		if (_isEnvelope(answer)) return answer;
		throw err;
	}
	decided = true;
	if (answer === value) return value;
	if (_isEnvelope(answer)) return answer;
	return value;
}

/**
 * Dev-mode warn dedup for fire-and-forget calls against non-volatile
 * handlers. Bounded so a script-driven barrage doesn't anchor unbounded
 * memory; first 256 distinct paths warn once each, then quiet.
 * @type {Set<string>}
 */
const _volatileWarnSet = new Set();
const _VOLATILE_WARN_CAP = 256;

/**
 * Per-connection record of deprecated paths already signaled, so the wire
 * `deprecation` field is sent at most once per (ws, path) rather than on every
 * call. WeakMap keyed by ws - GC'd with the socket, no explicit cleanup.
 * @type {WeakMap<object, Set<string>>}
 */
const _deprecationInformed = new WeakMap();

/**
 * Per-connection one-shot guard for the protocol-stale notice: a stale client is
 * told once per connection, not on every frame it sends. Keyed by ws, GC'd with
 * the socket.
 * @type {WeakSet<object>}
 */
const _protocolSignaled = new WeakSet();

/**
 * First protocol advertisement received on each connection. A changed second
 * advertisement is invalid: compatibility cannot be renegotiated after calls
 * may already have run.
 * @type {WeakMap<object, { received: true, value: unknown }>}
 */
const _protocolAdvertisement = new WeakMap();

/**
 * @typedef {{ options: object, transform: ((p: any) => any) | null, guard?: (ws: any, platform: any) => boolean }} IngressRpcPolicy
 */
/** @type {IngressRpcPolicy} */
const _defaultMessagePolicy = { options: Object.freeze({}), transform: null };
/** @type {WeakMap<Function, IngressRpcPolicy>} */
const _messagePolicies = new WeakMap();
/** @type {WeakMap<Function, (args: any[]) => number>} */
const _smoothSyncHandlers = new WeakMap();
/**
 * Handlers that a plain call has to reach through the general dispatcher.
 * Filled on registration, so an ordinary call pays one lookup for all of them.
 * @type {WeakSet<Function>}
 */
const _notPlain = new WeakSet();
// Order syncs before asynchronous middleware and guards can finish out of
// order. Direct invocations (including custom registries) get an order too.
let _smoothSequence = 0;
const _smoothSyncOrders = new WeakMap();
/** @param {object} ctx */
export function _smoothSyncOrder(ctx) { return _smoothSyncOrders.get(ctx) ?? ++_smoothSequence; }
// Keep transport-only binding data off user-visible RPC arguments, even
// across asynchronous admission, guard and middleware boundaries.
const _ingressData = new WeakMap();
/** @param {object} ctx */
export function _readIngressData(ctx) { return _ingressData.get(ctx); }
// Only framework-created functions may run without entering the asynchronous
// handler chain. A path or opcode alone never authorizes a command.
const _smoothCommands = new WeakMap();

/**
 * An open hook fixes the binary policy before processing any client frames.
 * @type {WeakMap<object, { platform: any, policy: IngressRpcPolicy | null, epoch: number, binding?: any }>}
 */
const _rpcLanes = new WeakMap();
/** Monotonic epoch bumped on dev hooks replacement so old lanes cannot outlive the hooks. */
let _rpcLaneEpoch = 0;

/** Invalidate recorded connection lanes when the dev hooks platform is replaced. */
export function _invalidateRpcLanes() {
	_rpcLaneEpoch++;
}

/**
 * Internal delivery wrappers preserve the mounted hook's fixed RPC policy.
 * Recheck each wrapper in order before any binary work, including fast paths.
 * @param {Function} wrapper
 * @param {Function} target
 * @param {(ws: any, platform: any) => boolean} guard
 */
export function _registerFixedMessageAlias(wrapper, target, guard) {
	const policy = target === message ? _defaultMessagePolicy : _messagePolicies.get(target);
	if (!policy) return;
	const inner = policy.guard;
	_messagePolicies.set(wrapper, { ...policy, guard: inner ? (ws, p) => guard(ws, p) && inner(ws, p) : guard });
}

/**
 * @param {object} ws
 * @param {any} platform
 * @param {Function | undefined} hook
 */
export function _bindIngressRpcPolicy(ws, platform, hook) {
	if (!platform) return;
	if (_IS_DEV) {
		_observeLifecyclePlatform(platform);
		if (_isRetiredLifecyclePlatform(platform)) return;
	}
	const policy = hook === message ? _defaultMessagePolicy : (hook && _messagePolicies.get(hook)) || null;
	_rpcLanes.set(ws, { platform, policy, epoch: _rpcLaneEpoch });
}

/** @param {Function} fn @param {(args: any[]) => number} version
 * @param {{ command: Function, run: Function, contextual: boolean, center?: Function, report?: Function }} [immediate] */
export function _registerSmoothSyncHandler(fn, version, immediate) {
	_smoothSyncHandlers.set(fn, version);
	_notPlain.add(fn);
	if (immediate) _smoothCommands.set(fn, immediate);
}

/** An upload or binary function reads a payload that a plain call does not carry. @param {any} fn */
export function _registerPayloadHandler(fn) {
	// A wrapper such as live.rateLimit around a binary function has no mark of
	// its own, and the function inside still reads the payload.
	const seen = new Set();
	for (let cur = fn; typeof cur === 'function' && !seen.has(cur); cur = cur.__wrappedFn) {
		if (cur.__isUpload || cur.__isBinary) { _notPlain.add(fn); return; }
		seen.add(cur);
	}
}

/** Whether a transport binding can run calls under this connection's message hook. */
export function _acceptsIngressRpcBinding(ws, platform, args) {
	const lane = _rpcLanes.get(ws);
	return !!(lane?.policy && lane.epoch === _rpcLaneEpoch && lane.platform === platform &&
		!(_IS_DEV && _isRetiredLifecyclePlatform(platform)) &&
		!exceedsEnvelopeDepth(args, /** @type {any} */ (lane.policy.options).maxEnvelopeDepth || _DEFAULT_MAX_ENVELOPE_DEPTH, 2));
}

function _matchesIngressRpcPolicy(ws, options) {
	const lane = _rpcLanes.get(ws);
	return lane?.policy && lane.epoch === _rpcLaneEpoch && lane.policy.options === options;
}

/** @param {object} ws */
function _protocolMismatch(ws) {
	const policy = state.serverProtocolPolicy;
	if (!policy) return null;
	const advertisement = _protocolAdvertisement.get(ws);
	const received = advertisement !== undefined;
	const value = advertisement?.value;
	const reason = protocolMismatchReason(policy, received, value);
	if (!reason) return null;
	return {
		code: 'PROTOCOL_MISMATCH',
		reason,
		server: { current: policy.current, minimum: policy.minimum },
		client: Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0 ? value : null,
		action: policy.onMismatch
	};
}

/**
 * Tell only the affected connection about a range mismatch. This is advisory
 * metadata; `_protocolRejection` owns whether application work is denied.
 * @param {object} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {ReturnType<typeof _protocolMismatch>} mismatch
 */
function _signalProtocolMismatch(ws, platform, mismatch) {
	if (!mismatch || _protocolSignaled.has(ws)) return;
	_protocolSignaled.add(ws);
	try {
		platform.send(ws, '__realtime', 'protocol-mismatch', mismatch);
	} catch { /* a closed socket must never break the message hook */ }
}

/**
 * Return the typed application rejection for a strict incompatible connection,
 * or null when policy is disabled, compatible, or staged as notify-only.
 * @param {object} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 */
function _protocolRejection(ws, platform) {
	const mismatch = _protocolMismatch(ws);
	if (!mismatch) return null;
	_signalProtocolMismatch(ws, platform, mismatch);
	if (state.serverProtocolPolicy?.onMismatch !== 'reject') return null;
	return {
		ok: false,
		code: 'PROTOCOL_MISMATCH',
		error: protocolMismatchMessage(mismatch.reason),
		protocol: mismatch
	};
}

/**
 * Compare a connecting client's advertised protocol version to this server's
 * declared `protocolVersion` (realtime({ protocolVersion })). When the server is
 * NEWER than the client - an older, potentially-incompatible client bundle running
 * against a freshly-deployed server - send that ONE connection a `protocol-stale`
 * notice on the `__realtime` channel so the client can prompt a reload. Unicast via
 * platform.send (NOT publish): staleness is a property of the one connection, never
 * broadcast to every subscriber. Off entirely when the server declared no
 * protocolVersion (one property read). One-shot per connection.
 *
 * The gate is REACTIVE to the client's own advertisement: a client that never sends
 * a proto frame (a bundle predating this feature, or any client that did not set
 * configure({ protocolVersion })) is never signaled. That is by design - the server
 * cannot distinguish a silent old connection from a current one - and it is the one
 * case the signal cannot cover.
 * @param {object} ws
 * @param {{ v?: unknown }} msg - the parsed { type: 'proto', v } frame
 * @param {import('svelte-adapter-uws').Platform} platform
 */
function _protocolGate(ws, msg, platform) {
	const server = state.serverProtocolVersion;
	if (typeof server !== 'number') return; // signal not enabled on this server
	const policy = state.serverProtocolPolicy;
	if (policy) {
		const previous = _protocolAdvertisement.get(ws);
		if (!previous) {
			_protocolAdvertisement.set(ws, { received: true, value: msg?.v });
		} else if (!Object.is(previous.value, msg?.v)) {
			// A connection gets one immutable compatibility identity. Mark a
			// conflicting re-advertisement invalid rather than letting a client
			// switch versions after work may already have executed.
			_protocolAdvertisement.set(ws, { received: true, value: null });
		}
		_signalProtocolMismatch(ws, platform, _protocolMismatch(ws));
		return;
	}
	const client = msg && typeof msg.v === 'number' ? msg.v : 0;
	if (server <= client) return; // client is current (or ahead); nothing actionable
	if (_protocolSignaled.has(ws)) return;
	_protocolSignaled.add(ws);
	try {
		platform.send(ws, '__realtime', 'protocol-stale', { server, client });
	} catch { /* a closed socket must never break the message hook */ }
}

/**
 * Shared proto-frame interception for BOTH message hooks (the default `message` and
 * the `createMessage`-built `customMessage`), so the protocol-compat signal fires on
 * the custom-hook path (clustered / rate-limited deployments) too, and the two hooks
 * cannot drift. Returns true when server protocol versioning is configured and the
 * frame was the connect-time proto advertisement (the caller should then return
 * without running the RPC / onJsonMessage path). When `serverProtocolVersion` is
 * unset, `{ type: 'proto' }` frames pass through so applications using custom
 * `proto` messages with `createMessage({ onJsonMessage })` receive them.
 * @param {object} ws
 * @param {any} msg - the adapter-forwarded parsed control frame (ctx.msg), or undefined
 * @param {import('svelte-adapter-uws').Platform} platform
 * @returns {boolean}
 */
function _maybeHandleProto(ws, msg, platform) {
	if (msg && msg.type === 'proto' && typeof state.serverProtocolVersion === 'number') {
		_protocolGate(ws, msg, platform);
		return true;
	}
	return false;
}

/**
 * Return the one-shot `deprecation` signal for a `live.deprecate`-marked handler
 * the first time it responds on a connection (per ws+path), else undefined. Lets
 * the text and binary RPC response paths attach it uniformly with no per-call
 * wire cost on a hot deprecated endpoint. Non-deprecated handlers return
 * undefined immediately (one property read; the common case stays free).
 * @param {object} ws
 * @param {string} path
 * @param {Function} fn
 * @returns {({ path: string } & Record<string, string>) | undefined}
 */
function _deprecationSignal(ws, path, fn) {
	// Walk the __wrappedFn chain (bounded depth 8, like _hasVolatileMarker) so a
	// live.deprecate core wrapped by rateLimit / validated / idempotency / lock /
	// breaker still signals regardless of wrap order. Stream re-wrappers (gate,
	// derived, ...) copy __deprecated forward via _copyStreamMeta, so for those
	// the first iteration finds it directly.
	let info;
	let cur = /** @type {any} */ (fn);
	for (let i = 0; cur && i < 8; i++) {
		if (cur.__deprecated) { info = cur.__deprecated; break; }
		cur = cur.__wrappedFn;
	}
	if (!info) return undefined;
	let informed = _deprecationInformed.get(ws);
	if (!informed) { informed = new Set(); _deprecationInformed.set(ws, informed); }
	if (informed.has(path)) return undefined;
	informed.add(path);
	return { path, ...info };
}

/**
 * Create a per-module guard. Accepts middleware functions (variadic) and/or
 * a single declarative options object as the first argument:
 *
 * - `{ authenticated: true }` - throws UNAUTHENTICATED unless the connection
 *   carries an authenticated identity (`_getAuthenticatedId`: a `ctx.user`
 *   with an `id` / `user_id` / `userId` field). Anonymous adapter-shaped
 *   userData (`{}` / `{ remoteAddress }`) does NOT pass - the adapter always
 *   upgrades with a non-null userData object, so a bare null check would
 *   never fire on a real socket. Cheaper to write than the equivalent
 *   function and harder to forget.
 *
 * Function-style middleware composes: `guard({ authenticated: true }, customCheck)`
 * runs the auth check first, then `customCheck(ctx)`. If any refuses, the
 * chain stops. A function refuses when it throws or returns a falsy value
 * other than undefined. Bare-error throws are auto-classified to LiveError
 * (UNAUTHENTICATED if no authenticated identity, FORBIDDEN otherwise) at the
 * call site.
 *
 * @param {...(Function | { authenticated?: boolean })} parts
 * @returns {Function}
 */
export function guard(...parts) {
	const fns = [];
	for (const part of parts) {
		if (typeof part === 'function') {
			_assertCheck(part, 'guard()');
			fns.push(part);
			continue;
		}
		if (part && typeof part === 'object') {
			_checkOptionNames('guard', part);
			if (part.authenticated !== undefined && typeof part.authenticated !== 'boolean') {
				throw new TypeError('[svelte-realtime] guard(): authenticated must be a boolean');
			}
			if (part.authenticated === true) {
				fns.push(_guardAuthenticated);
			}
			continue;
		}
		throw new Error('[svelte-realtime] guard() accepts middleware functions or an options object');
	}
	if (fns.length === 0) {
		throw new Error('[svelte-realtime] guard() requires at least one function or option');
	}
	if (fns.length === 1) {
		/** @type {any} */ (fns[0]).__isGuard = true;
		return fns[0];
	}
	const composite = async (ctx) => {
		for (const fn of fns) _admit(fn, ctx, await fn(ctx));
	};
	/** @type {any} */ (composite).__isGuard = true;
	return composite;
}

async function _guardAuthenticated(ctx) {
	if (!ctx || _getAuthenticatedId(ctx) === null) {
		throw new LiveError('UNAUTHENTICATED', 'Authentication required');
	}
}

/** The error a caller sees when a guard refuses without choosing one. @param {any} ctx */
function _guardDenial(ctx) {
	const code = ctx && _getAuthenticatedId(ctx) !== null ? 'FORBIDDEN' : 'UNAUTHENTICATED';
	return new LiveError(code, code === 'UNAUTHENTICATED' ? 'Authentication required' : 'Access denied');
}

/** @param {unknown} err @param {any} ctx */
function _guardFailure(err, ctx) {
	if (err instanceof LiveError) return err;
	const wrapped = _guardDenial(ctx);
	/** @type {any} */ (wrapped).cause = err;
	return wrapped;
}

// Guards whose return value was explained once in development.
const _explainedAdmissions = new WeakSet();
const _explainedRefusals = new WeakSet();

/** @param {Function} guardFn @param {any} ctx @param {unknown} result @param {boolean} admitted */
function _explainGuardResult(guardFn, ctx, result, admitted) {
	const seen = admitted ? _explainedAdmissions : _explainedRefusals;
	if (seen.has(guardFn)) return;
	seen.add(guardFn);
	const attributes = {
		guard: guardFn.name || 'anonymous',
		path: ctx?.[CALL_PATH],
		returned: result === null ? 'null' : typeof result,
		help: 'https://svti.me/guard'
	};
	if (admitted) console.warn(formatDiagnostic({
		source: 'svelte-realtime',
		component: 'server.rpc',
		event: 'rpc.guard.value-admitted',
		severity: 'warn',
		message: 'A guard admitted the caller by returning a value that is neither true nor undefined.',
		attributes
	}));
	else console.warn(formatDiagnostic({
		source: 'svelte-realtime',
		component: 'server.rpc',
		event: 'rpc.guard.value-refused',
		severity: 'warn',
		message: 'A guard refused the caller by returning a falsy value.',
		attributes
	}));
}

/**
 * Judge what a guard returned. `undefined` admits, because a guard that only
 * throws returns nothing. Any other falsy value refuses, so a predicate works
 * as a guard, and a returned Error counts as thrown.
 * @param {Function} guardFn
 * @param {any} ctx
 * @param {unknown} result
 */
function _admit(guardFn, ctx, result) {
	if (result === undefined || result === true) return;
	if (result instanceof Error) throw result;
	if (_isIterator(result)) throw new TypeError('[svelte-realtime] A guard returned the iterator of a generator function, whose body has not run. Use a plain or an async function.');
	if (_IS_DEV) _explainGuardResult(guardFn, ctx, result, !!result);
	if (!result) throw _guardDenial(ctx);
}

/**
 * Run a guard of a module, room or smooth topic with auto-classification of
 * non-LiveError throws. See `_admit` for what a returned value means.
 *
 * - LiveError thrown by the guard -> propagated as-is (caller-controlled
 *   code AND message reach the client).
 * - Bare Error / non-Error thrown -> wrapped as
 *   `LiveError(UNAUTHENTICATED, 'Authentication required')` when the
 *   connection has no authenticated identity (`_getAuthenticatedId`),
 *   otherwise `LiveError(FORBIDDEN, 'Access denied')`.
 *   The original error is preserved on `.cause` for server-side logging
 *   but is NOT propagated to the client (avoids accidentally leaking
 *   internal details like a DB error message through a guard).
 *
 * Net: a guard can `throw new Error('whatever')` and the client sees a
 * 4xx-class typed error instead of `INTERNAL_ERROR` (5xx), without any
 * raw error text reaching the wire. To surface a specific reason, throw
 * `new LiveError('FORBIDDEN', 'Account suspended')` directly.
 *
 * @param {Function} guardFn
 * @param {any} ctx
 * @param {any[]} [args] Topic arguments for a room guard.
 * @returns {Promise<void>}
 */
export async function _runGuard(guardFn, ctx, args) {
	try {
		_admit(guardFn, ctx, args ? await guardFn(ctx, ...args) : await guardFn(ctx));
	} catch (err) {
		throw _guardFailure(err, ctx);
	}
}

/**
 * Run the guard of a document, whose return value is its answer
 * (`{ read, write, comment }`), with the same classification of throws.
 * @param {Function} guardFn
 * @param {any} ctx
 * @param {any[]} args
 * @returns {Promise<any>} What the guard returned.
 */
export async function _runDocGuard(guardFn, ctx, args) {
	try {
		return await guardFn(ctx, ...args);
	} catch (err) {
		throw _guardFailure(err, ctx);
	}
}

/**
 * The wire reply for an unregistered path. With `realtime({ maskNotFound })`
 * set, answer exactly as `_runGuard` answers a denied caller - same code
 * selection off the same user object, same fixed message - so probing cannot
 * separate "exists but forbidden" from "does not exist". The RPC metric
 * records NOT_FOUND either way; only the wire reply masks.
 *
 * @param {any} ws
 * @param {string} path
 * @returns {{ ok: false, code: string, error: string }}
 */
export function _unknownPathReply(ws, path) {
	if (_isHmrReloading && _isHmrReloading()) {
		return { ok: false, code: 'UNAVAILABLE', error: 'Live handlers are reloading; retry' };
	}
	if (_IS_DEV) {
		console.warn(formatDiagnostic({
			source: 'svelte-realtime',
			component: 'server.rpc',
			event: 'rpc.path.not-found',
			severity: 'warn',
			message: 'An RPC call did not match a registered live function.',
			attributes: { path, help: 'https://svti.me/rpc' }
		}));
	}
	if (state.maskNotFound) {
		return _maskedPathReply(typeof ws?.getUserData === 'function' ? ws.getUserData() : null);
	}
	return { ok: false, code: 'NOT_FOUND', error: 'Not found' };
}

/** @param {unknown} user */
function _maskedPathReply(user) {
	const code = _getAuthenticatedId({ user }) !== null ? 'FORBIDDEN' : 'UNAUTHENTICATED';
	return { ok: false, code, error: code === 'UNAUTHENTICATED' ? 'Authentication required' : 'Access denied' };
}

/**
 * Refuse a plain call to a function that reads a payload. While paths are
 * masked the caller learns nothing, so development says it in the log.
 * @param {any} fn @param {string} path @param {any} ctx
 */
function _refusePlainCall(fn, path, ctx) {
	const reason = fn.__isUpload
		? 'This is an upload endpoint: it needs an upload, not a plain call'
		: 'This is a binary endpoint: it needs a binary payload, not a plain call';
	if (!state.maskNotFound) throw new LiveError('INVALID_REQUEST', reason);
	if (_IS_DEV) {
		console.warn(formatDiagnostic({
			source: 'svelte-realtime',
			component: 'server.rpc',
			event: 'rpc.path.wrong-kind',
			severity: 'warn',
			message: 'A plain call reached an upload or binary endpoint.',
			attributes: { path, reason, help: fn.__isUpload ? 'https://svti.me/uploads' : 'https://svti.me/binary' }
		}));
	}
	return _maskedPathReply(ctx.user);
}

/**
 * Refuse a depth that every comparison is false with, such as 'deep'. What
 * limits goes on to work, and NaN or 0 goes on to mean the default.
 * @param {string} option @param {any} depth
 */
function _checkDepth(option, depth) {
	if (typeof depth !== 'number' && depth && Number.isNaN(Number(depth))) _limitOption(option, depth, 'a number of levels above 0, such as 64,');
}

/**
 * Check whether a raw WebSocket message is an RPC request and handle it.
 *
 * @param {any} ws
 * @param {ArrayBuffer} data - Raw message data from the adapter message hook
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void, maxEnvelopeDepth?: number }} [options]
 * @returns {boolean} true if the message was an RPC request
 */
export function handleRpc(ws, data, platform, options) {
	if (options) _checkDepth('handleRpc: maxEnvelopeDepth', options.maxEnvelopeDepth);
	// An app's own message hook may route frames here without realtime's
	// `init`, `open` or `message` hook; arm wire-subscribe authorization until
	// the platform or socket has a confirmed answer, and close with 1011 when
	// strict mode cannot be confirmed.
	if (!_armWireSubscribe(platform, ws, true)) return false;
	_relayUnwrapped(platform);
	return _handleRpc(ws, data, _projectBusWrapper(platform), options);
}

/**
 * Execute application RPC frames using the options of this message hook.
 * @param {any} ws
 * @param {ArrayBuffer} data
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {any} options
 * @returns {boolean}
 */
function _handleRpc(ws, data, platform, options) {
	// Auto-capture platform for cron jobs
	if (!state.cronPlatform && cronRegistry.size > 0) state.cronPlatform = platform;

	// Fast path: only process ArrayBuffer
	if (!(data instanceof ArrayBuffer) || data.byteLength < 4) return false;
	const bytes = new Uint8Array(data);

	// Binary RPC: byte[0] = 0x00, byte[1-2] = header length (uint16 BE)
	if (bytes[0] === 0x00 && data.byteLength > 3) {
		const headerLen = (bytes[1] << 8) | bytes[2];
		if (headerLen > 0 && 3 + headerLen <= data.byteLength) {
			try {
				const headerJson = textDecoder.decode(bytes.subarray(3, 3 + headerLen));
				const header = JSON.parse(headerJson);
				// Same post-parse depth cap as the text-RPC path below: the
				// uint16 header budget (~64 KB) still admits ~30000 nesting
				// levels, enough to stack-overflow a host-app recursive walker
				// on the header's args.
				const maxEnvelopeDepth = (options && options.maxEnvelopeDepth) || _DEFAULT_MAX_ENVELOPE_DEPTH;
				if (exceedsEnvelopeDepth(header, maxEnvelopeDepth)) {
					return false;
				}
				if (typeof header.rpc === 'string' && typeof header.id === 'string') {
					if (_rejectInvalidRpc(ws, platform, header)) return true;
					// Only the payload outlives the adapter callback.
					const payload = data.slice(3 + headerLen);
					_executeBinaryRpc(ws, header, payload, platform, options).catch(_dispatchFailed);
					return true;
				}
			} catch (err) {
				if (_IS_DEV) {
					console.warn(formatDiagnostic({
						source: 'svelte-realtime',
						component: 'server.rpc',
						event: 'rpc.binary-header.parse-failed',
						severity: 'warn',
						message: 'A binary RPC header could not be parsed.',
						attributes: {
							error: diagnosticError(err),
							help: 'https://svti.me/binary'
						}
					}));
				}
			}
		}
		return false;
	}

	// Upload chunk: byte[0] = 0x01 (live.upload streaming)
	if (bytes[0] === _UPLOAD_FRAME_CHUNK) {
		const rejection = _protocolRejection(ws, platform);
		if (rejection) {
			_rejectUploadForProtocol(ws, data, platform, rejection);
			return true;
		}
		_handleUploadChunkFrame(ws, data, platform, options);
		return true;
	}

	// Upload control: byte[0] = 0x02 (cancel etc)
	if (bytes[0] === _UPLOAD_FRAME_CONTROL) {
		const rejection = _protocolRejection(ws, platform);
		if (rejection) {
			_rejectUploadForProtocol(ws, data, platform, rejection);
			return true;
		}
		_handleUploadControlFrame(ws, data, platform);
		return true;
	}

	// Text RPC: must start with {"r or {"b
	if (data.byteLength < 10) return false;
	// byte[0] = '{' (0x7B), byte[1] = '"' (0x22)
	if (bytes[0] !== 0x7B || bytes[1] !== 0x22) return false;
	// byte[2] = 'r' (0x72) for RPC, or 'b' (0x62) for batch
	if (bytes[2] !== 0x72 && bytes[2] !== 0x62) return false;

	/** @type {any} */
	let msg;
	try {
		msg = JSON.parse(textDecoder.decode(data));
	} catch {
		return false;
	}
	// An invalid batch needs no element inspection, including the depth walk.
	// JSON parsing is bounded by the transport's ingress byte limit.
	if (Array.isArray(msg.batch) && msg.batch.length > MAX_RPC_BATCH_CALLS) {
		_executeBatch(ws, msg, platform, options).catch(_dispatchFailed);
		return true;
	}

	// Post-parse depth cap. The adapter's `maxPayloadLength` (default 1 MB)
	// already bounds the bytes JSON.parse ever sees, so this is defense
	// in depth against downstream handlers / instrumentation that recursively
	// walk the parsed object and could stack-overflow on pathological depth.
	// Iterative stack so the check itself never overflows.
	const maxEnvelopeDepth = (options && options.maxEnvelopeDepth) || _DEFAULT_MAX_ENVELOPE_DEPTH;
	if (exceedsEnvelopeDepth(msg, maxEnvelopeDepth)) {
		return false;
	}

	// Batch request: {"batch": [...]}
	if (Array.isArray(msg.batch)) {
		_executeBatch(ws, msg, platform, options).catch(_dispatchFailed);
		return true;
	}

	if (typeof msg.rpc !== 'string') return false;

	// Volatile (fire-and-forget) RPC: frames with no `id` field signal
	// "no reply expected". Server runs the full handler chain but skips
	// the response emit. The wire shape (id absent) is the contract; the
	// matching client surface is `rpc.fireAndForget(...)` plus the
	// `live.volatile()` server-side marker.
	if (msg.id === undefined) {
		if (msg.rpc.length === 0) return false;
		_executeVolatileRpc(ws, msg, platform, options).catch(_dispatchFailed);
		return true;
	}

	if (typeof msg.id !== 'string') return false;

	if (_rejectInvalidRpc(ws, platform, msg)) return true;

	// Validated as RPC - handle asynchronously, return true synchronously
	_executeRpc(ws, msg, platform, options);
	return true;
}

function _rejectInvalidRpc(ws, platform, msg) {
	const idTooLong = msg.id.length > _MAX_REQUEST_ID_LENGTH;
	if (msg.rpc.length && msg.id.length && !idTooLong) return false;
	const replyId = idTooLong ? '' : msg.id;
	const requestId = _operationRequestId(msg.id);
	const rejection = _protocolRejection(ws, platform) || (_isShuttingDown(platform)
		? { ok: false, code: 'UNAVAILABLE', error: 'Server is shutting down' } : null);
	if (rejection) {
		_recordRejectedRpc('__invalid__', rejection.code, ws);
		_respond(ws, platform, replyId, rejection, requestId, '__invalid__');
		return true;
	}
	const start = state.metricsInstruments ? monotonicNow() : 0;
	_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', start);
	const error = idTooLong
		? `RPC id exceeds maximum length of ${_MAX_REQUEST_ID_LENGTH}`
		: 'RPC requires a non-empty path and id';
	_respond(ws, platform, replyId, { id: replyId, ok: false, code: 'INVALID_REQUEST', error }, requestId, '__invalid__');
	return true;
}

/**
 * Fast path for an ordinary RPC on an already opened socket: no tracing,
 * middleware, stream subscribe, lazy loading or beforeExecute, and a free
 * admission place. Returns false, having done nothing, for every other call.
 * A call of a batch passes what it shares with the others and its place there.
 * @param {any} ws
 * @param {{ rpc: string, id: string, args?: any[], stream?: boolean, cursor?: any, idempotencyKey?: any }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void }} [options]
 * @param {import('./ctx.js').CallGroup} [group]
 * @param {number} [index]
 * @returns {boolean}
 */
function _tryExecutePlainRpc(ws, msg, platform, options, group, index) {
	if (platform?.trace?.enabled || _hasMiddleware() || options?.beforeExecute || !_isLazyResolved()) return false;
	const { rpc: path, args } = msg;
	if (!_validPathRe.test(path) || (args !== undefined && !Array.isArray(args))) return false;
	const fn = registry.get(path);
	if (!fn || /** @type {any} */ (fn).__lazy || /** @type {any} */ (fn).__isStream || _notPlain.has(fn)) return false;
	const modulePath = modulePathFor(path);
	const guarded = _hasModuleGuard(modulePath) ? modulePath : null;
	if (_protocolRejection(ws, platform) || _isShuttingDown(platform)) return false;

	const route = /** @type {any} */ (fn)[RPC_ROUTE] || _rpcRoute(path, fn);
	const conn = _tryImmediateRpc(ws, route);
	if (!conn) return false;
	let user;
	try { user = ws.getUserData(); } catch { _releaseRpc(route, conn, null); return false; }
	_enterInFlight();
	_executePlainRpc(ws, msg, platform, options, fn, user, route, conn, guarded, group, index);
	return true;
}

/**
 * Run and answer a call `_tryExecutePlainRpc` admitted, in one async frame
 * instead of the general dispatcher's nested ones but on the same turns: the
 * handler starts one turn after the frame arrived, its outcome is recorded and
 * the permit released one turn after it settles, and the reply leaves two turns
 * later. So work a handler queued, publishes a single worker groups until the
 * next turn, error hooks and the replies to other calls keep one order whichever
 * path a call takes. A call of a batch hands its result over one turn after the
 * permit went back. Never rejects.
 * @param {any} ws
 * @param {{ rpc: string, id: string, args?: any[], cursor?: any, idempotencyKey?: any }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ onError?: (path: string, error: unknown, ctx: any) => void } | undefined} options
 * @param {Function} fn
 * @param {any} user
 * @param {any} route
 * @param {import('./rpc-admission.js').RpcConn} conn
 * @param {string | null} guarded The module whose guard decides about the call
 * @param {import('./ctx.js').CallGroup | undefined} group
 * @param {number | undefined} index
 */
async function _executePlainRpc(ws, msg, platform, options, fn, user, route, conn, guarded, group, index) {
	const { rpc: path, id } = msg;
	const arrived = rpcTick;
	const requestId = _operationRequestId(id);
	const metricsStart = state.metricsInstruments ? monotonicNow() : 0;
	/** @type {any} */
	let ctx = null;
	/** @type {any} */
	let result = null;
	try {
		try {
			ctx = _callCtx(user, ws, platform, msg.cursor !== undefined ? msg.cursor : null, msg.idempotencyKey, requestId, group);
			ctx[CALL_PATH] = path;
			ctx[CALL_HANDLER] = fn;
			if (msg.retry) ctx._retry = msg.retry;
		} catch (err) {
			ctx = null;
			_recordRpcMetrics(path, 'INTERNAL_ERROR', metricsStart, ws);
			result = { id, ..._contextFailure(path, requestId, err, options) };
		}
		if (ctx !== null) {
			_startCall(ctx, conn, route.ticks === 0 ? -1 : arrived + route.ticks);
			const registrationRevision = state.registrationRevision;
			let settled = false;
			if (guarded === null) await _settled;
			try {
				if (guarded !== null) {
					const guardFn = await _resolveGuard(guarded);
					if (guardFn) await _runGuard(guardFn, ctx);
				}
				const retryAfter = _checkRegistryRateLimit(fn, path, ctx);
				if (retryAfter !== null) {
					result = { id, ok: false, code: 'RATE_LIMITED', error: 'Too many requests', retryAfter };
				} else {
					_assertRegistrationRevision(registrationRevision);
					let data = _handlerOf(fn)(ctx, ...(msg.args || []));
					// Only objects and functions can be thenables; `await` settles them.
					if (data !== null && (typeof data === 'object' || typeof data === 'function')) data = await data;
					else await _settled;
					result = { id, ok: true, data };
				}
				await _settled;
				settled = true;
				_assertRegistrationRevision(registrationRevision);
				const dep = result.ok ? _deprecationSignal(ws, path, fn) : undefined;
				if (dep) result.deprecation = dep;
				_recordRpcMetrics(path, result.ok ? '' : result.code, metricsStart, ws);
				_assertRegistrationRevision(registrationRevision);
				_bindResponseFence(ctx, result, requestId);
			} catch (err) {
				if (!settled) await _settled;
				result = _rpcFailure(ws, path, id, ctx, requestId, metricsStart, options, err);
			}
		}
		result = _withFailureRequestId(result, requestId);
	} catch {
		result = null;
		if (group === undefined) _reportDispatchFailure();
	}
	_releaseRpc(route, conn, ctx ? _endCall(ctx) : null);
	await _settled;
	if (group !== undefined) {
		_exitInFlight();
		if (result === null) _dispatchFailed();
		else group.settled(/** @type {number} */ (index), result);
		return;
	}
	await _settled;
	_exitInFlight();
	if (result === null) return;
	try { _respond(ws, platform, id, result, undefined, path, false, options, ctx); }
	catch { _reportDispatchFailure(); }
}

/**
 * Report a failed call and build its failure envelope.
 * @param {any} ws
 * @param {string} path
 * @param {string} id
 * @param {any} ctx
 * @param {string} requestId
 * @param {number} metricsStart
 * @param {{ onError?: (path: string, error: unknown, ctx: any) => void } | undefined} options
 * @param {unknown} err
 * @returns {any}
 */
function _rpcFailure(ws, path, id, ctx, requestId, metricsStart, options, err) {
	_recordRpcMetrics(path, err instanceof LiveError ? err.code : 'INTERNAL_ERROR', metricsStart, ws);
	if (err instanceof LiveError) {
		/** @type {any} */
		const result = { id, ok: false, code: err.code, error: err.message };
		if ('params' in err || 'details' in err || 'retryAfter' in err) Object.assign(result, copyErrorMetadata(err));
		const issues = copyErrorIssues(err);
		if (issues !== undefined) result.issues = issues;
		return result;
	}
	_reportUnexpected(path, requestId, ctx, options, err);
	return { id, ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' };
}

/** Tell the operator about an error whose text the client never sees. */
function _reportUnexpected(path, requestId, ctx, options, err) {
	_report(options, 'onError', path, err, ctx);
	_reportRpcError(path, requestId, err);
}

/**
 * @param {any} ws
 * @param {{ rpc: string, id: string, args?: any[], stream?: boolean, seq?: number, version?: any }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void }} [options]
 */
function _executeRpc(ws, msg, platform, options) {
	if (_tryExecutePlainRpc(ws, msg, platform, options)) return;
	const track = (msg.stream === true || options?.onError) ? { stream: msg.stream === true } : undefined;
	_executeSingleRpc(ws, msg, platform, options, track).then(result => {
		try {
			_respond(ws, platform, msg.id, result, undefined, msg.rpc, false, options, undefined, track);
		} catch {
			_reportDispatchFailure();
		}
	}, _reportDispatchFailure);
}

// Schedule the final observer only on failure, after the response turn.
function _reportDispatchFailure() {
	_settled.then(_dispatchFailed);
}

/** @type {object | null} */
let _callIdEnv = null;
let _callIdPrefix = '';
let _callIdCount = 0;

/**
 * An id for a call that arrived without one. Games send such calls 60 times a
 * second per player, so one UUID per server thread and a counter replace a
 * UUID per call. A swapped runtime environment starts a new series.
 */
function _nextCallId() {
	const env = getRuntimeEnv();
	if (env !== _callIdEnv) {
		_callIdPrefix = randomUuid() + '-';
		_callIdCount = 0;
		_callIdEnv = env;
	}
	// V8 keeps decimal strings of numbers in a cache, which outlive the call there.
	return _callIdPrefix + (++_callIdCount).toString(36);
}

/**
 * Execute a fire-and-forget RPC. Runs the full handler chain (middleware,
 * guards, rate limits, validation) but does NOT write a response frame.
 * `msg.id` is absent on the wire; an internal correlation id is synthesized
 * so metrics, devtools, and `_executeSingleRpc`'s response shape stay
 * uniform without leaking onto the wire.
 *
 * Dev-mode warns once per non-volatile handler that receives a fire-and-forget
 * call (bounded by `_VOLATILE_WARN_CAP` distinct paths) so accidental
 * `.fireAndForget()` calls against handlers that have a meaningful return
 * value surface in the server log.
 *
 * @param {any} ws
 * @param {{ rpc: string, args?: any[] }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void }} [options]
 * @param {(fn: any, args: any[]) => boolean} [accepts] - decides on the resolved handler
 *   and args before anything else runs; a refused call runs nothing
 */
function _executeVolatileRpc(ws, msg, platform, options, accepts) {
	/** @type {any} */ (msg).id = _nextCallId();
	// No _respond - fire-and-forget contract.
	return _IS_DEV && accepts === undefined
		? _executeCheckedVolatileRpc(ws, msg, platform, options)
		: _executeSingleRpc(ws, /** @type {any} */ (msg), platform, options, undefined, accepts, true);
}

/** Development only: also warn about a handler that is not marked volatile. */
async function _executeCheckedVolatileRpc(ws, msg, platform, options) {
	const path = msg.rpc;
	// A lazy entry is checked after the call has loaded it, so a module that
	// fails to load is imported once per call, not twice.
	// An ingress call names only handlers its kind declares, and a refused one
	// is reported by that kind: neither is a misused fire-and-forget call.
	const entry = registry.get(path);
	const checkAfter = !entry || !!(/** @type {any} */ (entry).__lazy);
	if (entry && !checkAfter) _warnUnmarkedVolatile(path, entry);
	await _executeSingleRpc(ws, msg, platform, options, undefined, undefined, true);
	if (checkAfter) {
		const fn = registry.get(path);
		if (fn && !/** @type {any} */ (fn).__lazy) _warnUnmarkedVolatile(path, fn);
	}
}

/**
 * Run one decoded binary ingress frame with the server's fixed message
 * options and a fresh application of its platform transform. The volatile
 * executor runs the same middleware, guards, admission and rate limits as a
 * JSON command. `accepts` checks the resolved handler first.
 *
 * @param {any} ws
 * @param {any} platform - the adapter's platform for this connection
 * @param {string} path
 * @param {any[]} args
 * @param {(fn: any, args: any[]) => boolean} accepts
 * @param {any} [data]
 * @returns {'connection' | 'options' | 'depth' | 'platform' | null} why the frame was
 *   refused before dispatch, or null when it was dispatched
 */
export function _executeIngressRpc(ws, platform, path, args, accepts, data) {
	if (_IS_DEV) _observeLifecyclePlatform(platform);
	const lane = _rpcLanes.get(ws);
	if (
		lane === undefined ||
		lane.epoch !== _rpcLaneEpoch || lane.platform !== platform ||
		(_IS_DEV && _isRetiredLifecyclePlatform(platform))
	) return 'connection';
	const policy = lane.policy;
	if (!policy) return 'options';
	if (policy.guard) {
		try { if (!policy.guard(ws, platform)) return 'connection'; }
		catch { return 'connection'; }
	}
	const maxEnvelopeDepth = /** @type {any} */ (policy.options).maxEnvelopeDepth || _DEFAULT_MAX_ENVELOPE_DEPTH;
	if (exceedsEnvelopeDepth(args, maxEnvelopeDepth, 2)) return 'depth';
	if (lane.binding && !policy.transform) {
		try {
			if (_trySmoothCommand(lane.binding, platform, path, args, policy.options, accepts, data)) return null;
		} catch { _dispatchFailed(); return null; }
	}
	let p = platform;
	if (policy.transform !== null) {
		try {
			_ensureWrap(platform);
			p = _callPlatformOption(policy.transform, platform);
			if (!p || typeof p !== 'object') return 'platform';
		} catch {
			return 'platform';
		}
	}
	const msg = { rpc: path, args };
	if (data) _ingressData.set(msg, data);
	_executeVolatileRpc(ws, msg, p, policy.options, accepts).catch(_dispatchFailed);
	return null;
}

/** @param {string} path @param {string} requestId @param {unknown} err */
function _reportRpcError(path, requestId, err) {
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.rpc',
		event: 'rpc.execution.non-live-error',
		severity: 'warn',
		dataClass: 'application',
		message: 'An RPC handler threw a non-LiveError; raw errors are hidden from clients.',
		attributes: {
			path,
			requestId,
			error: diagnosticError(err),
			help: 'https://svti.me/errors'
		}
	});
	printDevStack(err);
}

/**
 * Only the latest successful local sync is cached on a connection. Anything
 * that may need a hook, a policy decision or queueing uses ordinary dispatch.
 * Dynamic room functions still receive a fresh, operation-scoped context.
 * @param {any} binding @param {any} platform @param {string} path
 * @param {any[]} args @param {any} options @param {Function} accepts @param {any} data
 */
function _trySmoothCommand(binding, platform, path, args, options, accepts, data) {
	const { ws, handler, revision } = binding;
	const fn = /** @type {any} */ (registry.get(path));
	const run = fn === handler.command ? handler.run : fn && fn === handler.center ? handler.report : null;
	if (!run || revision !== state.registrationRevision ||
		!_isLazyResolved() || _hasMiddleware() || _rateLimitConfig || _isTenancyEnabled() ||
		options.beforeExecute || options.onError || platform.trace?.enabled || platform.smooth ||
		state.serverProtocolPolicy || state.metricsInstruments || _isShuttingDown(platform)) return false;
	const modulePath = modulePathFor(path);
	if (_hasModuleGuard(modulePath)) return false;
	const user = ws.getUserData();
	if (user !== binding.user || binding.key !== _getIdentityKey(binding) || revision !== state.registrationRevision) return false;
	if (!accepts(fn, args)) return true;
	const route = fn[RPC_ROUTE] || _rpcRoute(path, fn);
	const permit = _tryImmediateRpc(ws, route);
	if (!permit) return false;
	_enterInFlight();
	let ctx;
	try {
		if (handler.contextual) {
			ctx = _callCtx(user, ws, platform, null, undefined, _nextCallId());
			_startCall(ctx, permit, route.ticks === 0 ? -1 : rpcTick + route.ticks);
		}
		_assertRegistrationRevision(revision);
		run(ctx || binding, args, data);
	} catch (error) {
		if (!(error instanceof LiveError)) _reportRpcError(path, ctx?.requestId ?? _nextCallId(), error);
	} finally {
		_releaseRpc(route, permit, ctx ? _endCall(ctx) : null);
		_exitInFlight();
	}
	return true;
}

/**
 * Warn once per path when a fire-and-forget call reaches a handler that is not
 * marked `live.volatile()`. Development only.
 * @param {string} path
 * @param {Function} fn
 */
function _warnUnmarkedVolatile(path, fn) {
	if (_hasVolatileMarker(fn) || _volatileWarnSet.has(path)) return;
	if (_volatileWarnSet.size < _VOLATILE_WARN_CAP) _volatileWarnSet.add(path);
	console.warn(formatDiagnostic({
		source: 'svelte-realtime',
		component: 'server.rpc',
		event: 'rpc.volatile.unmarked',
		severity: 'warn',
		message: 'A fire-and-forget call reached a handler that is not marked live.volatile(); errors will be silently dropped.',
		attributes: { path, help: 'https://svti.me/volatile' }
	}));
}

/**
 * Walk the `__wrappedFn` chain produced by `live.rateLimit` / `live.idempotent`
 * / `live.breaker` / `live.validated` / `live.lock` to find an inner
 * `__volatileRpc` marker. Lets users wrap a `live.volatile(handler)` core
 * with any combination of the other markers in any order without tripping
 * the dev-mode "not marked volatile" warning. Bounded walk (depth 8) so a
 * pathological cycle cannot loop forever.
 * @param {any} fn
 */
function _hasVolatileMarker(fn) {
	let cur = fn;
	for (let i = 0; cur && i < 8; i++) {
		if (cur.__volatileRpc) return true;
		cur = cur.__wrappedFn;
	}
	return false;
}

/**
 * Reject a batch entry whose path or correlation id is missing, empty, or
 * exceeds the reply-event length bound.
 * @param {any} call
 * @param {number} metricsStart
 */
function _invalidBatchEntry(call, metricsStart) {
	const hasRpc = call && typeof call.rpc === 'string' && call.rpc.length > 0;
	const hasId = call && typeof call.id === 'string' && call.id.length > 0;
	const idTooLong = hasId && call.id.length > _MAX_REQUEST_ID_LENGTH;
	if (hasRpc && hasId && !idTooLong) return null;
	_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', metricsStart);
	const replyId = hasId && !idTooLong ? call.id : '';
	const error = idTooLong
		? `RPC id exceeds maximum length of ${_MAX_REQUEST_ID_LENGTH}`
		: 'Each batch entry requires rpc and id';
	return { id: replyId, ok: false, code: 'INVALID_REQUEST', error, requestId: _operationRequestId(call?.id) };
}

/**
 * Execute a batch of RPC calls. Supports parallel (default) and sequential modes.
 *
 * @param {any} ws
 * @param {{ batch: Array<{ rpc: string, id: string, args?: any[], stream?: boolean }>, sequential?: boolean }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void }} [options]
 */
async function _executeBatch(ws, msg, platform, options) {
	const { batch, sequential } = msg;
	const _batchMetricsStart = state.metricsInstruments ? monotonicNow() : 0;

	if (batch.length > MAX_RPC_BATCH_CALLS) {
		return _rejectOversizedBatch(ws, platform, options, _batchMetricsStart);
	}

	if (!_isLazyResolved()) {
		const loaded = await _whenAllLoaded(ws, msg);
		if (loaded.reason !== undefined) {
			const refused = batch.map(call => _invalidBatchEntry(call, _batchMetricsStart) ??
				{ id: call.id, ..._overloaded(_registeredPathLabel(call.rpc), loaded, _batchMetricsStart, ws), requestId: _operationRequestId(call.id) });
			_respond(ws, platform, '__batch', { batch: refused }, undefined,
				state.metricsInstruments ? batch.map(call => typeof call?.id === 'string' ? call.rpc : null) : undefined, true, options, batch);
			return;
		}
	}
	const registrationRevision = state.registrationRevision;

	/** @type {Array<{ id: string, ok: boolean, data?: any, code?: string, error?: string }>} */
	const results = new Array(batch.length);
	/** @type {RpcTrack[] | undefined} */
	let streamTracks;
	/** @type {number[]} Entries that are done and not answered yet */
	let ready = [];
	let inOrder = true;
	let left = batch.length;
	let scheduled = false;

	// Each entry is answered when it is done, so none waits for a slower one.
	// What is done in the same turn of the event loop leaves together.
	const flush = () => {
		if (ready.length === 0) return;
		const indexes = inOrder ? ready : ready.sort((a, b) => a - b);
		ready = [];
		inOrder = true;
		if (state.registrationRevision !== registrationRevision) {
			for (const i of indexes) {
				const result = results[i];
				if (result.ok !== true) continue;
				// The client never accepts this stream result. Give up only the
				// ownership this entry admitted; another call can keep the topic.
				_rollbackOpened(ws, streamTracks?.[i]);
				results[i] = { id: result.id, ok: false, code: 'UNAVAILABLE', error: 'Live handlers changed; retry the request', requestId: /** @type {any} */ (result).requestId };
			}
		}
		_answerEntries(ws, platform, options, batch, results, streamTracks, indexes);
	};
	const flushScheduled = () => {
		scheduled = false;
		try { flush(); } catch (err) { _dispatchFailed(err); } finally { _exitInFlight(); }
	};
	// Members that end a few microtasks apart need no turn of the event loop.
	const flushSoon = async () => {
		for (let i = 0; i < 4 && left > 0; i++) await _settled;
		if (left > 0) return void setImmediateTimer(flushScheduled);
		// The last member asked for the flush one turn after itself. Going first
		// here would overtake a call which arrived before the batch.
		await _settled;
		flushScheduled();
	};
	/** @param {number} i @param {any} result */
	const done = (i, result) => {
		results[i] = result;
		if (ready.length > 0 && ready[ready.length - 1] > i) inOrder = false;
		ready.push(i);
		if (--left === 0) {
			// One turn later, when a call sent alone is answered: an answer must
			// not overtake that of a call which arrived before it.
			if (sequential) flush();
			else _settled.then(flush).catch(_dispatchFailed);
		} else if (!scheduled) {
			scheduled = true;
			// A shutdown waits for answers that are on their way.
			_enterInFlight();
			flushSoon();
		}
	};

	if (sequential) {
		for (let i = 0; i < batch.length; i++) {
			const call = batch[i];
			const invalid = _invalidBatchEntry(call, _batchMetricsStart);
			if (invalid) {
				done(i, invalid);
				continue;
			}
			// An entry a middleware answered early may still be running; the
			// next entry starts only after it ends.
			/** @type {RpcTrack} */
			const track = { stream: call.stream === true };
			if (track.stream || options?.onError) (streamTracks ||= [])[i] = track;
			done(i, await _executeSingleRpc(ws, call, platform, options, track, undefined, false, msg));
			if (track.pending) await track.pending;
		}
	} else {
		/** @param {number} i @param {any} result */
		const settled = (i, result) => {
			try { done(i, result); } catch { _dispatchFailed(); }
		};
		// None of these calls runs before all of them have their context.
		const group = { helpers: null, bound: null, settled };
		batch.forEach((call, i) => {
			const invalid = _invalidBatchEntry(call, _batchMetricsStart);
			if (invalid) return done(i, invalid);
			const track = (call.stream === true || options?.onError) ? { stream: call.stream === true } : undefined;
			if (track) (streamTracks ||= [])[i] = track;
			if (!track && _tryExecutePlainRpc(ws, call, platform, options, group, i)) return;
			_executeSingleRpc(ws, call, platform, options, track, undefined, false, msg, result => settled(i, result), _dispatchFailed);
		});
	}
}

/** Small answers share a frame up to about this many characters. */
const _SHARED_ANSWER_MAX = 256 * 1024;

/**
 * Send the answers of some entries of a batch. Small ones share a frame and a
 * large one gets its own: the browser client drops a message above 1 MiB, and
 * with it every answer inside.
 * @param {any} ws @param {any} platform @param {any} options @param {any[]} batch
 * @param {any[]} results @param {RpcTrack[] | undefined} tracks @param {number[]} indexes
 */
function _answerEntries(ws, platform, options, batch, results, tracks, indexes) {
	/** @param {number[]} part */
	const send = part => {
		const whole = part.length === batch.length;
		const calls = whole ? batch : part.map(i => batch[i]);
		_respond(ws, platform, '__batch', { batch: whole ? results : part.map(i => results[i]) }, undefined,
			state.metricsInstruments ? calls.map(call => typeof call?.id === 'string' ? call.rpc : null) : undefined, true,
			options, calls, whole ? tracks : tracks && part.map(i => tracks[i]));
	};
	if (indexes.length === 1) return send(indexes);
	/** @type {number[] | null} The entries of the shared frame, null while it is all of them */
	let shared = null;
	let size = 0;
	// Without middleware the envelope of a call has a few short fields next to its data.
	const plain = !_hasMiddleware();
	for (let at = 0; at < indexes.length; at++) {
		const i = indexes[at];
		const own = plain && results[i].ok === true && batch[i].stream !== true ? _dataSize(results[i].data) : _answerSize(results[i]);
		if (size + own <= _SHARED_ANSWER_MAX) {
			size += own;
			shared?.push(i);
			continue;
		}
		shared ??= indexes.slice(0, at);
		if (own === Infinity) send([i]);
		else {
			send(shared);
			shared = [i];
			size = own;
		}
	}
	shared ??= indexes;
	if (shared.length > 0) send(shared);
}

/** @param {any} ws @param {any} platform @param {any} options @param {number} started */
async function _rejectOversizedBatch(ws, platform, options, started) {
	const path = '__batch__';
	const requestId = randomUuid();
	const close = () => { try { ws.end?.(1008, 'RPC batch limit exceeded'); } catch {} };
	/** @param {any} result */
	const respond = result => {
		// Metrics and delivery observers cannot keep this connection open.
		try { _recordRpcMetrics(path, result.code, started, ws); } catch {}
		try { _respond(ws, platform, '__batch', { ...result, batchRejected: true }, requestId, path); } catch {}
		finally { close(); }
	};
	const protocol = _protocolRejection(ws, platform);
	if (protocol) { respond(protocol); return; }
	if (_isShuttingDown(platform)) {
		respond({ ok: false, code: 'UNAVAILABLE', error: 'Server is shutting down' });
		return;
	}
	_enterInFlight();
	const route = _rpcRoute(path, _rejectOversizedBatch);
	/** @type {import('./rpc-admission.js').RpcConn | null} */
	let conn = null;
	try {
		let permit = /** @type {any} */ (_admitRpc(ws.getUserData(), ws, route, rpcTick));
		if (permit.active === undefined) {
			if (permit.reason === undefined) permit = await permit;
			if (permit.active === undefined) {
				try { _respond(ws, platform, '__batch', { ..._overloaded(path, permit, started, ws), batchRejected: true }, requestId, path); } catch {}
				finally { close(); }
				return;
			}
		}
		conn = permit;
		// One fixed envelope charge; untrusted elements never reach the hook.
		if (options?.beforeExecute) await options.beforeExecute(ws, path, []);
		respond({ ok: false, code: 'INVALID_REQUEST', error: `Batch exceeds maximum of ${MAX_RPC_BATCH_CALLS} calls` });
	} catch (err) {
		if (err instanceof LiveError) {
			/** @type {any} */
			const result = { ok: false, code: err.code, error: err.message, ...copyErrorMetadata(err) };
			const issues = copyErrorIssues(err);
			if (issues !== undefined) result.issues = issues;
			respond(result);
		} else {
			_report(options, 'onError', path, err, null);
			respond({ ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' });
		}
	} finally {
		if (conn) _releaseRpc(route, conn, null);
		_exitInFlight();
	}
}

/** @param {any} ws @param {{ roomClaims?: ReturnType<typeof _beginRoomClaims> }} subscribedRef */
function _settleClaimBarriers(ws, subscribedRef, admitted = false) {
	const claims = subscribedRef.roomClaims;
	if (!claims) return;
	subscribedRef.roomClaims = undefined;
	_finishRoomClaims(ws, claims, admitted);
}

/**
 * Validate the head that a replay backend read beside its events.
 * @param {any} read
 * @returns {read is import('svelte-adapter-uws/plugins/replay').ReplayRead}
 */
function _hasReplayHead(read) {
	return read != null && Number.isSafeInteger(read.seq) && read.seq >= 0 && Number.isSafeInteger(read.epoch);
}

/**
 * A counter-numbered timeline must cover every sequence in the same generation.
 * @param {import('svelte-adapter-uws/plugins/replay').ReplayRead} read
 * @param {number} seq
 * @param {unknown} epoch
 */
function _continuesReplay(read, seq, epoch) {
	// A new generation may reuse an old sequence.
	if (read.complete !== true || read.epoch !== epoch || !Array.isArray(read.events)) return false;
	if (!Number.isSafeInteger(seq) || seq < 0 || read.seq - seq !== read.events.length) return false;
	// A notice stands for rows that are not in the buffer.
	return read.events.every((entry, index) => entry?.seq === seq + index + 1 && entry.event !== SOURCE_GAP_EVENT);
}

// An application log may have sparse IDs. A complete read without an epoch
// proves the retention floor covers this cursor even after a buffer restart.
function _continuesApplicationLog(read, since) {
	if (read?.complete !== true || !Array.isArray(read.events)) return false;
	for (const entry of read.events) {
		// An increasing but sparse answer cannot distinguish a legitimate
		// gap from a late writer refused below the head. Ask the log.
		if (!Number.isSafeInteger(entry?.seq) || entry.seq !== since + 1) return false;
		since = entry.seq;
	}
	return read.seq === since;
}

/**
 * The redactor for rows that a stream reads itself: its own, or else the one
 * another stream declared for the topic. Every live event and reload of the
 * topic goes through that one, so a load must not show what they hide.
 * @param {any} fn @param {any} topic - the wire name
 * @returns {{ redact: Function, onError?: Function | null } | null}
 */
function _loadRedactor(fn, topic) {
	if (fn.__streamPiiRedact) return { redact: fn.__streamPiiRedact, onError: fn.__streamOnError };
	return _resolveRedactor(topic, !!fn.__derivedDynamic);
}

// A diff has the loader's row shape. Keep deletion markers outside both
// projections, which can return fresh or frozen objects and lists.
function _projectDiff(rows, transform, redact, key = 'id') {
	if (!transform && !redact) return rows;
	const length = rows.length;
	const projected = transform ? new Array(length) : rows;
	let deleted;
	for (let i = 0; i < length; i++) {
		const row = rows[i];
		const removed = row?._deleted === true;
		if (transform) projected[i] = _transformRow(transform, row);
		if (removed) (deleted ??= []).push({ index: i, id: projected[i]?.[key] });
	}
	const data = redact ? redact(projected) : projected;
	if (!Array.isArray(data) || data.length !== length) return null;
	if (!deleted) return data;
	// Copying can bypass a custom serializer. A redactor can also move a
	// different key into the deleted row's slot. Reload in either case.
	if (typeof /** @type {any} */ (data).toJSON === 'function') return null;
	const diff = data.slice();
	for (const { index, id } of deleted) {
		const item = data[index];
		if (typeof item?.toJSON === 'function') return null;
		diff[index] = { ...item, _deleted: true };
		if (id == null || diff[index][key] !== id) return null;
	}
	return diff;
}

/**
 * Stream branch of `_executeSingleRpc`: validate args, gate, resolve topic,
 * subscribe, run optional channel/delta/replay/seq-delta short-circuits, run
 * the loader, apply transform/migration, build the response envelope.
 *
 * Mutates `subscribedRef.topic` on successful subscribe so the caller's
 * catch block can roll the subscription back if a later step throws, and
 * `subscribedRef.roomClaims` while a claim barrier is open. The finally
 * block releases reservations on any early return or exception. Loader
 * exceptions also bubble up to the caller's catch for membership rollback.
 *
 * @param {any} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {Function} fn
 * @param {any} ctx
 * @param {any[]} args
 * @param {{ id: string, seq?: number, epoch?: number, applicationSeq?: boolean, schemaVersion?: number, version?: any, attach?: boolean }} msg
 * @param {{ topic: any, roomClaims?: ReturnType<typeof _beginRoomClaims>, sources?: ReturnType<typeof reserveDerivedSources>, cancelled?: boolean, validate?: () => void, isActive?: () => boolean, load?: { run: <T>(load: () => T) => T, end: () => void } }} subscribedRef
 * @returns {Promise<any>}
 */
async function _executeStreamRpc(ws, platform, fn, ctx, args, msg, subscribedRef, registrationRevision) {
	let result;
	try {
		result = await _executeStreamRpcInner(ws, platform, fn, ctx, args, msg, subscribedRef, registrationRevision);
	} finally {
		subscribedRef.sources?.release();
		subscribedRef.load?.end();
		_settleClaimBarriers(ws, subscribedRef);
		// A scoped stream's access filter records its admission for the loader;
		// answers that never call the loader leave it, so drop it here.
		_endStreamAdmissions(ctx);
	}
	_assertRegistrationRevision(registrationRevision);
	subscribedRef.loaded = result?.ok === true && result.gated !== true;
	return result;
}

/** @param {any} fn @param {import('./topic-reservations.js').TopicFamily} family */
function matchesFamily(fn, family) {
	return Boolean(fn.__replay) === family.replay && family.piiRedact === fn.__streamPiiRedact &&
		(!family.piiRedact || family.onError === fn.__streamOnError);
}

async function _executeStreamRpcInner(ws, platform, fn, ctx, args, msg, subscribedRef, registrationRevision) {
	_assertRegistrationRevision(registrationRevision);
	const { id, seq: clientSeq, epoch: clientEpoch, schemaVersion: clientSchemaVersion } = msg;

	// Validate args BEFORE topic resolution - prevents topic injection
	// via malformed dynamic-topic args (e.g. `audit:${orgId}` with
	// orgId crafted to escape the topic namespace). The validated
	// tuple is bound to a stream-branch-local `let` to keep the
	// outer `args` const for the non-stream path's V8 inline cache.
	let streamArgs = args;
	const argsSchema = /** @type {any} */ (fn).__streamArgs;
	if (argsSchema) {
		const result = _validate(argsSchema, streamArgs);
		if (!result.ok) {
			const err = { id, ok: false, code: 'VALIDATION', error: result.message };
			/** @type {any} */ (err).issues = result.issues;
			return err;
		}
		if (Array.isArray(result.data)) streamArgs = result.data;
	}

	// Authorization (`access` / `live.scoped` / `room.guard`) runs BEFORE
	// `live.gate` and BEFORE topic resolution so an unauthorized client neither
	// learns a gate predicate's verdict (`gated: true`) nor triggers topic
	// factory work or claim-barrier allocation. For owner/presence room data
	// streams, open a lightweight per-socket pre-topic gate synchronously first
	// so paired `:owner` and `:presence` items in the same parallel batch wait
	// until this item either opens its per-(ws, topic) claim barriers or exits.
	const streamScope = /** @type {any} */ (fn).__streamScope;
	const isShared = streamScope === 'shared';
	const needsClaimBarrier = !!(/** @type {any} */ (fn).__hasOwner || /** @type {any} */ (fn).__hasPresence);
	let _claimGate = needsClaimBarrier ? _claimGateBegin(ws) : null;
	let rawTopic;
	let topic;
	try {
		const streamFilter = /** @type {any} */ (fn).__streamFilter;
		if (streamFilter && !_passed(await streamFilter(ctx, ...streamArgs))) {
			const code = _getAuthenticatedId(ctx) !== null ? 'FORBIDDEN' : 'UNAUTHENTICATED';
			return { id, ok: false, code, error: code === 'UNAUTHENTICATED' ? 'Authentication required' : 'Access denied' };
		}

		_assertRegistrationRevision(registrationRevision);
		if (/** @type {any} */ (fn).__isGated) {
			const predicate = /** @type {any} */ (fn).__gatePredicate;
			// Await the predicate so an async predicate that returns `false`
			// is denied correctly. A sync predicate is awaited just the same
			// (await unwraps non-Promise values transparently).
			if (!_passed(await predicate(ctx, ...streamArgs))) {
				return { id, ok: true, data: null, gated: true };
			}
			_assertRegistrationRevision(registrationRevision);
		}

		rawTopic = /** @type {any} */ (fn).__streamTopic;
		topic = typeof rawTopic === 'function' ? _callTopicFn(rawTopic, ctx, streamArgs) : rawTopic;
		// The reserved-prefix guard runs on the LOGICAL topic (an app cannot subscribe
		// to a `__` system channel) before the tenant or shared prefix is applied.
		if (typeof topic === 'string' && topic.startsWith('__')) {
			return { id, ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' };
		}
		// Resolve the logical topic according to the stream's declared scope:
		// `scope: 'shared'` always resolves to `@s/<logical>` (refusing reserved
		// prefixes); default `'tenant'` wraps under `@t/<tenantId>/` for tenanted
		// connections and refuses `@t/` (on unscoped) and `@s/` (always).
		if (typeof topic === 'string') {
			const logical = topic;
			topic = _resolveSurfaceTopic(streamScope, ctx.tenantId, topic);
			_checkProjectionOwner(/** @type {any} */ (fn).__streamProjection, isShared ? topic : logical);
		}
		if (/** @type {any} */ (fn).__derivedDynamic) {
			const scopeKey = /** @type {any} */ (fn).__derivedScopeKey;
			const admittedScope = _derivedScope(ctx, streamArgs, scopeKey, isShared);
			const validate = () => {
				try {
					if (subscribedRef.isActive && !subscribedRef.isActive()) throw new Error('Subscription revoked');
					const user = ws.getUserData();
					const current = _callCtx(user, ws, platform, ctx.cursor);
					const scope = _derivedScope(current, streamArgs, scopeKey, isShared);
					if (_resolveTenant(user) === ctx.tenantId && scope[0] === admittedScope[0] && scope[1] === admittedScope[1]) return;
				} catch {}
				throw new LiveError('FORBIDDEN', 'Derived scope changed; resubscribe to receive the current view');
			};
			subscribedRef.validate = validate;
		}
		// First-joiner owner and presence delivery: open the per-(socket, topic)
		// claim barriers now that authorization and topic resolution succeeded, then
		// release the pre-topic gate so paired `:owner` and `:presence` loaders in
		// the same batch immediately observe these barriers.
		if (typeof topic === 'string' && needsClaimBarrier) {
			subscribedRef.roomClaims = _beginRoomClaims(ws, topic, /** @type {any} */ (fn).__hasOwner, /** @type {any} */ (fn).__hasPresence);
		}
		if (_claimGate) { _claimGateEnd(ws, _claimGate); _claimGate = null; }
	} finally {
		if (_claimGate) _claimGateEnd(ws, _claimGate);
	}
	const streamOpts = /** @type {any} */ (fn).__streamOptions;
	// Per-room alarm: when this stream declares an `alarm` config, bind
	// ctx.setAlarm/getAlarm/deleteAlarm to the resolved WIRE topic so the loader (and
	// any handler running with this ctx) can arm the room's single pending alarm.
	// Keyed by the wire topic so two tenants' same logical room never share an alarm.
	if (streamOpts && streamOpts.alarm && typeof topic === 'string') {
		// Pass the RPC path (`msg.rpc`, the registry key) + tenant as the durable row's
		// resolver metadata so a cross-restart recovery poll can re-find onAlarm via
		// registry.get(path) (the in-memory onAlarm closure is gone after a restart).
		_bindAlarmCtx(ctx, { wireTopic: topic, onAlarm: streamOpts.alarm.onAlarm, alarmId: streamOpts.alarm.id, path: msg.rpc, tenantId: isShared ? null : ctx.tenantId, misfireMs: streamOpts.alarm.misfireMs });
	}
	const replayOpts = /** @type {any} */ (fn).__replay;

	/** @type {string[] | null | undefined} */
	let resolvedDerivedSources;
	if (/** @type {any} */ (fn).__derivedDynamic && typeof topic === 'string') {
		resolvedDerivedSources = _prepareDynamicDerivedSources(fn, topic, ctx.tenantId, streamArgs);
	}

	_assertRegistrationRevision(registrationRevision);
	const classOfService = /** @type {any} */ (fn).__classOfService;
	if (classOfService && state.admissionConfig) {
		try {
			if (_shouldShed(platform, classOfService)) {
				return { id, ok: false, code: 'OVERLOADED', error: `Stream class '${classOfService}' shed under pressure`, reason: 'shed' };
			}
		} catch (err) {
			return { id, ok: false, code: 'INVALID_REQUEST', error: /** @type {Error} */ (err).message };
		}
	}

	// Wire-level subscribe gate + atomic subscribe. `platform.subscribe`
	// runs the adapter's `subscribe` / `subscribeBatch` hook chain,
	// enforces `MAX_SUBSCRIPTIONS_PER_CONNECTION`, and updates the
	// adapter-side per-connection subscription state (the `subs` Set,
	// `totalSubscriptions` counter, and the close-hook's
	// `ctx.subscriptions` parameter). Without going through this path,
	// the loader would run, deliver initial data, and the room's
	// __onSubscribe would publish a 'join' before the adapter's hook
	// fires (which only fires on the client's follow-on subscribe-batch
	// wire frame, AFTER the stream RPC returns), AND the resulting
	// subscription would be invisible to the adapter's observability
	// surface (close-hook subscriptions set, per-conn cap). The
	// optional-chain on `platform.subscribe` keeps older adapters
	// working: if the method isn't there, we fall back to raw
	// `ws.subscribe` and only the in-realtime gates (`__streamFilter`,
	// `live.room({ guard })`) remain the stream-RPC access checks.
	if (subscribedRef.cancelled) {
		return { id, ok: false, code: 'INVALID_REQUEST', error: 'Call already answered' };
	}
	// Access already passed. Reserve capacity before the async adapter check,
	// but only keep the exact policy for a successful, current admission.
	const refusal = replayOpts ? _sharedReplayRefusal(fn, platform) : null;
	if (refusal) return { id, ok: false, code: 'VALIDATION', error: refusal.message };
	const dynamic = typeof rawTopic === 'function';
	const redact = /** @type {any} */ (fn).__streamPiiRedact;
	const family = dynamic && typeof topic === 'string' && topicFamily(ctx.tenantId ? _stripAnyTenantTopic(topic) : topic);
	if (family && !matchesFamily(fn, family)) {
		return { id, ok: false, code: 'VALIDATION', error: 'Stream policy conflicts with its topicMetadata family' };
	}
	if (resolvedDerivedSources?.length) {
		const reservation = reserveDerivedSources(resolvedDerivedSources);
		if (reservation) {
			subscribedRef.sources = reservation;
			try { await reservation.ready; }
			catch { return { id, ok: false, code: 'UNAVAILABLE', error: 'Could not subscribe to the derived stream sources' }; }
			if (ctx[_RPC_DISCONNECTED]) return { id, ok: false, code: 'CONNECTION_CLOSED', error: 'WebSocket closed' };
			_assertRegistrationRevision(registrationRevision);
			if (subscribedRef.cancelled) throw _CALL_ANSWERED;
		}
	}
	const settleReplay = replayOpts && typeof topic === 'string' && (dynamic || ctx.tenantId) &&
		!(/** @type {any} */ (fn).__implicitReplay)
		? _reserveReplayTopic(topic, Boolean(platform.replay), ctx, dynamic ? fn : undefined) : null;
	const settleRedact = settleReplay !== false && !family && dynamic && redact && typeof topic === 'string'
		? _reserveRedactTopic(topic, redact, /** @type {any} */ (fn).__streamOnError || null, ctx) : null;
	if (settleReplay === false || settleRedact === false) {
		if (settleReplay) settleReplay(false);
		return { id, ok: false, code: 'OVERLOADED', error: 'Resolved stream topic limit reached', reason: 'topic_limit' };
	}
	// Attribute the topic before the adapter can deliver on it: a frame
	// published as soon as the subscribe takes effect reaches the delivery
	// policy with this stream's rpc and args. A refused admission drops it.
	let _admission;
	let _subscribeDenial = null;
	let keepTopicMetadata = false;
	// A tenant-scoped topic must pass the subscribe hooks from realtime(), which
	// hand the application's gate the logical topic; a gate that sees the wire
	// topic would match none of its patterns and let the subscribe through.
	let _guard = null;
	try {
		if (dynamic) beginTopicAdmission();
		_admission = beginDeliveryAdmission(ws, topic, msg.rpc, streamArgs);
		if (_closedWs.has(ws)) {
			_subscribeDenial = 'CONNECTION_CLOSED';
		} else if (hasPlatformCapability(platform, 'subscribe')) {
			// Another stream's failed admission on this socket may release the
			// shared membership after this admission resolved but before this
			// continuation runs. Admit again in that case; the adapter judges a
			// topic it no longer holds through the subscribe hook.
			for (;;) {
				const releases = _streamReleaseGeneration(ws);
				if (ctx.tenantId || (_isTenancyEnabled() && isShared)) _guard = _beginGuardedSubscribe(ws, topic);
				_subscribeDenial = _subscribeAnswer(await platform.subscribe(ws, topic));
				if (!_subscribeDenial && _closedWs.has(ws)) _subscribeDenial = 'CONNECTION_CLOSED';
				if (_subscribeDenial || _streamReleaseGeneration(ws) === releases || state.registrationRevision !== registrationRevision) break;
				if (_guard) {
					const _unguarded = _endGuardedSubscribe(ws, topic, _guard, _subscribeDenial);
					_guard = null;
					if (_unguarded !== null) {
						_undoUnguardedSubscribe(platform, ws, topic);
						_subscribeDenial = _unguarded;
						break;
					}
				}
			}
		} else {
			_subscribeDenial = _subscribeTracked(ws, topic);
		}
		if (_guard) {
			const unguarded = _endGuardedSubscribe(ws, topic, _guard, _subscribeDenial);
			if (unguarded !== null) {
				_undoUnguardedSubscribe(platform, ws, topic);
				_subscribeDenial = unguarded;
			}
		}
		keepTopicMetadata = !_subscribeDenial && !subscribedRef.cancelled && state.registrationRevision === registrationRevision;
	} catch {
		if (_guard) _cancelGuardedSubscribe(ws, topic, _guard);
		endDeliveryAdmission(ws, topic, msg.rpc, streamArgs, false, _admission);
		return { id, ok: false, code: 'CONNECTION_CLOSED', error: 'WebSocket closed' };
	} finally {
		if (dynamic) endTopicAdmission();
		settleReplay?.(keepTopicMetadata);
		settleRedact?.(keepTopicMetadata);
	}
	endDeliveryAdmission(ws, topic, msg.rpc, streamArgs, !_subscribeDenial, _admission);
	if (state.registrationRevision !== registrationRevision) {
		if (!_subscribeDenial) {
			subscribedRef.isActive = _trackStreamSub(ws, topic, fn, ctx, msg.rpc);
			subscribedRef.topic = topic;
		}
		_assertRegistrationRevision(registrationRevision);
	}
	if (_subscribeDenial === 'CONNECTION_CLOSED') {
		return { id, ok: false, code: 'CONNECTION_CLOSED', error: 'WebSocket closed' };
	}
	if (_subscribeDenial === 'INTERNAL_ERROR') {
		// The adapter's word for a subscribe hook that threw: no decision was made.
		return { id, ok: false, code: 'UNAVAILABLE', error: 'The subscription could not be checked' };
	}
	if (_subscribeDenial) {
		return { id, ok: false, code: _subscribeDenial, error: _subscribeDenial === 'UNAUTHENTICATED' ? 'Authentication required' : _subscribeDenial === TENANT_GUARD_REQUIRED ? TENANT_GUARD_CLIENT_MESSAGE : 'Access denied' };
	}
	if (subscribedRef.cancelled) {
		// Answered by a middleware while the adapter admitted the subscribe:
		// record it so the chain's end releases it, and run no loader.
		subscribedRef.isActive = _trackStreamSub(ws, topic, fn, ctx, msg.rpc);
		subscribedRef.topic = topic;
		throw _CALL_ANSWERED;
	}
	// Name the wire topic to the client once the adapter admitted the
	// subscribe, and before the loader reads its snapshot. The client only
	// learns the topic from the subscribe response, and that response leaves
	// after this item's loader (and, in a batch, after every sibling's). Every
	// frame the subscription delivers in between reaches a socket whose client
	// has no store for the topic yet, and the adapter client drops such frames:
	// a peer's presence join published in that window would be in neither the
	// snapshot nor the live stream. With the attach frame ahead of the loader
	// the client's listener exists for every frame published after the
	// snapshot read can no longer see it, and buffers them until the snapshot
	// lands. A frame published between the adapter's subscribe and this send is
	// dropped by the client, but it was published before the loader runs, so
	// the snapshot carries its state. Sending after admission keeps a caller
	// the adapter's subscribe hook denies from ever learning the resolved
	// (possibly tenant-scoped) topic. Sent only when the request opts in, so an
	// older client never sees a non-ok frame.
	_assertRegistrationRevision(registrationRevision);
	if (msg.attach === true && typeof topic === 'string' && _respond(ws, platform, id, { attach: true, topic })) {
		// Without this frame the page cannot see events of the topic while the
		// loader runs, so a connection that has no room for it is refused here.
		_abandonStreamAdmission(ws, topic);
		return { id, ok: false, code: 'OVERLOADED', error: 'The connection has no room for more data' };
	}
	subscribedRef.isActive = _trackStreamSub(ws, topic, fn, ctx, msg.rpc);
	subscribedRef.topic = topic;
	subscribedRef.owner = subscribedRef.isActive.owner;

	// Before the loader reads: what another worker publishes after that has to
	// arrive here.
	const following = typeof topic === 'string' ? followPageTopic(topic) : undefined;
	// Awaited below, after the join hook, so that every leave hook has its join.
	following?.catch(() => {});
	_assertRegistrationRevision(registrationRevision);
	if (/** @type {any} */ (fn).__onSubscribe) {
		// `streamArgs` (3rd arg) lets a room enumeration registry capture the
		// room-identifying args of the topic that just gained a subscriber; the
		// presence hook ignores it.
		// Register before invoking user code: even a synchronous hook can close
		// its socket. Drains capture these records before releasing ownership.
		// Most joins finish before a drain. Allocate their completion promise only
		// when a drain actually needs to wait, avoiding an extra hook microtask.
		const joining = /** @type {import('./state.js').PendingSubscribeHook} */ ({ topic, complete: null, promise: null, next: _pendingSubscribeHooks.get(ws) || null });
		_pendingSubscribeHooks.set(ws, joining);
		try {
			await (resolvedDerivedSources !== undefined
				? /** @type {any} */ (fn).__onSubscribe(ctx, topic, streamArgs, resolvedDerivedSources)
				: /** @type {any} */ (fn).__onSubscribe(ctx, topic, streamArgs));
		} catch {}
		finally {
			joining.complete?.();
			const head = _pendingSubscribeHooks.get(ws);
			if (head === joining) {
				if (joining.next) _pendingSubscribeHooks.set(ws, joining.next);
				else _pendingSubscribeHooks.delete(ws);
			} else {
				for (let previous = head; previous; previous = previous.next) {
					if (previous.next === joining) { previous.next = joining.next; break; }
				}
			}
		}
	}
	if (following) {
		try { await following; }
		catch { throw new LiveError('UNAVAILABLE', 'Could not follow the topic on the bus'); }
		if (_closedWs.has(ws)) return { id, ok: false, code: 'CONNECTION_CLOSED', error: 'WebSocket closed' };
		if (!subscribedRef.isActive()) return { id, ok: false, code: 'FORBIDDEN', error: 'Access denied' };
		if (subscribedRef.cancelled) throw _CALL_ANSWERED;
		_assertRegistrationRevision(registrationRevision);
	}
	// The derived instance now owns its inputs. A close during a slow
	// snapshot must be able to release them immediately.
	if (subscribedRef.sources) {
		subscribedRef.sources.release();
		subscribedRef.sources = undefined;
	}
	_assertRegistrationRevision(registrationRevision);
	// Settle both claim barriers this subscribe opened on the happy path: a no-op
	// when the data-join already resolved with the claimed owner / roster entry,
	// otherwise a null resolution so the paired :owner / :presence loader (a
	// reconnect, an eviction-cap early return, or a hook that threw) reads the
	// shared store instead of waiting on a claim that will never come.
	_settleClaimBarriers(ws, subscribedRef, true);
	subscribedRef.validate?.();

	if (/** @type {any} */ (fn).__isDerived && !state.activateDerivedCalled && !state.warnedActivateDerived) {
		if (_IS_DEV) {
			state.warnedActivateDerived = true;
			console.warn('[svelte-realtime] live.derived() subscribed before a platform was activated. Derived streams will not receive live updates.\n  Export the init hook of realtime() from src/hooks.ws.js, or call _activateDerived(platform) in your own init hook.\n  See: https://svti.me/derived');
		}
	}

	// Channel fast-path
	if (/** @type {any} */ (fn).__isChannel) {
		const emptyValue = streamOpts.merge === 'set' ? null : [];
		return { id, ok: true, data: emptyValue, topic, merge: streamOpts.merge, key: streamOpts.key, rowVersion: streamOpts.rowVersion, max: streamOpts.max, channel: true };
	}

	const load = msg.cursor == null && /** @type {any} */ (fn).__streamInvalidateOn?.length ? subscribedRef.load = _watchLoad(topic, fn, ctx, platform) : null;

	// Record this subscriber for the stream's background reloads (stale
	// watchdog, invalidation watchers) on every path that completes the
	// subscribe, so a reload can run under any current subscriber, including
	// one that resumed from a replay or a delta without running the loader.
	const armReloads = () => {
		_assertRegistrationRevision(registrationRevision);
		// A queued loadMore can finish before the reconnect snapshot. Never
		// bind its cursor or extra arguments to the topic's first-page loader.
		if (msg.cursor != null) return;
		// A close, unsubscribe or revoke during a resume await already drained
		// this subscription; binding it now would arm reloads for a dead socket.
		if ((subscribedRef.isActive && !subscribedRef.isActive()) || !_topicWsCounts.get(topic)?.has(ws)) return;
		if (/** @type {any} */ (fn).__streamStaleAfterMs) _registerStaleWatch(topic, fn, ctx, streamArgs, platform);
		if (/** @type {any} */ (fn).__streamInvalidateOn) _registerInvalidationWatch(topic, fn, ctx, streamArgs, platform);
	};

	// Deltas and replay events only apply to a baseline in the same schema.
	// An older client needs the loader snapshot even without migration hooks.
	const serverVersion = /** @type {any} */ (fn).__streamVersion;
	const olderSchema = serverVersion !== undefined && Number.isInteger(clientSchemaVersion)
		&& clientSchemaVersion >= 0 && clientSchemaVersion < serverVersion;
	// Shared room/multiplayer streams report the connection's server-assigned
	// participant key so `MultiplayerRoom` (`me`, `others`, `typing`,
	// `selections`, `isOwner`) matches server keys on shared multi-tenant
	// rooms without manual key formatting on the client. Default tenant rooms
	// omit `self` so single-tenant wire frames stay byte-identical.
	const roomSelf = (isShared && /** @type {any} */ (fn).__roomSelf) ? _getSurfaceIdentityKey(ctx, true) : undefined;

	// Delta sync. Every delta hook receives, after its cursor, the ctx and
	// arguments the loader receives, so a stream whose topic depends on them
	// can read only that topic's changes.
	const deltaOpts = /** @type {any} */ (fn).__delta;
	const transform = /** @type {any} */ (fn).__streamTransform;
	const clientVersion = msg.version;
	const sharedFlag = /** @type {any} */ (fn).__isFlag;
	// A value that also lives elsewhere is only taken from the buffer if it is still the one there.
	const seedCurrent = /** @type {any} */ (fn).__seedCurrent;
	// Where numbers get lost between workers a store can still hold the value
	// of a flag, but a cursor into it would skip events.
	const counts = !replayOpts || !platform.replay || _countsEvents(platform);
	// The buffer never sees a coalesced value, so it cannot tell what a page missed.
	// Another stream on the same topic can be the one that coalesces.
	const replay = replayOpts && !(/** @type {any} */ (fn).__coalesceBy || _resolveCoalesce(topic)) && (counts || sharedFlag) ? platform.replay : undefined;
	const hasLog = typeof deltaOpts?.fromSeq === 'function';
	const applicationReplay = !!replayOpts && hasLog;
	const logCursor = hasLog && !olderSchema && clientEpoch === undefined && Number.isSafeInteger(clientSeq) && clientSeq >= 0;
	const logResume = logCursor && (!applicationReplay || msg.applicationSeq === true);
	// A snapshot without a proven head can see a first live frame. Only a
	// complete caller-numbered read can promote that tentative cursor.
	const tentative = logCursor && applicationReplay && msg.applicationSeq === false;
	const resumesFromBuffer = !!(replay && typeof clientSeq === 'number');
	// A flag starts its page with the last event of the store, or without numbers with its value.
	const seeds = counts && !resumesFromBuffer;
	// A backend without atomic reads can still use an independent application
	// version. A generation-bound cursor always requires a checked read.
	const needsReplayCheck = (applicationReplay && (logResume || tentative)) || clientEpoch !== undefined || (resumesFromBuffer && typeof replay.read === 'function');
	// A pipe needs the whole list when the version changed or cannot be
	// checked. Read the replay head before loading, even on a full snapshot.
	const versionedPipe = clientVersion !== undefined && !!(/** @type {any} */ (fn).__isPiped);
	let snapshot = olderSchema || versionedPipe;
	let currentVersion;
	if (!olderSchema && clientVersion !== undefined && deltaOpts?.version && (versionedPipe || (!needsReplayCheck && deltaOpts.diff))) {
		try {
			currentVersion = await deltaOpts.version(ctx, ...streamArgs);
			_assertRegistrationRevision(registrationRevision);
			if (currentVersion === clientVersion) {
				snapshot = false;
				if (!needsReplayCheck && deltaOpts.diff) {
					armReloads();
					return { id, ok: true, data: [], topic, merge: streamOpts.merge, key: streamOpts.key, rowVersion: streamOpts.rowVersion, prepend: streamOpts.prepend, max: streamOpts.max, unchanged: true, version: currentVersion, ...(roomSelf !== undefined && { self: roomSelf }) };
				}
			} else if (!versionedPipe) {
				const rows = await deltaOpts.diff(clientVersion, ctx, ...streamArgs);
				_assertRegistrationRevision(registrationRevision);
				// A null diff permits log recovery. A failed projection requires a snapshot.
				snapshot = rows != null;
				const diff = Array.isArray(rows) && _projectDiff(rows, transform, _loadRedactor(fn, topic)?.redact, streamOpts.key);
				if (diff) {
					armReloads();
					return { id, ok: true, data: diff, topic, merge: streamOpts.merge, key: streamOpts.key, rowVersion: streamOpts.rowVersion, prepend: streamOpts.prepend, max: streamOpts.max, delta: true, version: currentVersion, ...(roomSelf !== undefined && { self: roomSelf }) };
				}
			}
		} catch {}
	}

	const replayReply = (data, cursor, incremental) => {
		armReloads();
		return { id, ok: true, data, topic, merge: streamOpts.merge, key: streamOpts.key, rowVersion: streamOpts.rowVersion, prepend: streamOpts.prepend, max: streamOpts.max, ...cursor, replay: incremental, ...(roomSelf !== undefined && { self: roomSelf }) };
	};
	let head;
	if (applicationReplay) {
		// Read before loading. A counter or an unknown head cannot seed an
		// application cursor. A full reload after a failed bridge also retires
		// the old cursor, since the log may be ahead of the buffer.
		if (typeof replay?.read === 'function') {
			try {
				if (!snapshot && (logResume || tentative)) {
					const read = await replay.read(topic, clientSeq);
					_assertRegistrationRevision(registrationRevision);
					if (_continuesApplicationLog(read, clientSeq)) {
						return replayReply(read.events, { seq: read.seq, applicationSeq: true }, true);
					}
				} else {
					const { seq } = await replay.read(topic, Number.MAX_SAFE_INTEGER);
					_assertRegistrationRevision(registrationRevision);
					if (Number.isSafeInteger(seq) && seq > 0) {
						const proof = await replay.read(topic, seq);
						_assertRegistrationRevision(registrationRevision);
						if (_continuesApplicationLog(proof, seq)) head = { seq };
					}
				}
			} catch {}
		}
	} else if (replay && typeof replay.read === 'function') {
		try {
			// Read before the loader so a publish during the load cannot move the
			// returned cursor beyond the snapshot. An out-of-range cursor requests
			// just the head when there is no incremental read or flag to seed.
			const checkedResume = counts && !snapshot && resumesFromBuffer && Number.isSafeInteger(clientEpoch) && Number.isSafeInteger(clientSeq) && clientSeq >= 0;
			let read = await replay.read(topic, checkedResume ? clientSeq : sharedFlag ? 0 : Number.MAX_SAFE_INTEGER, checkedResume ? clientEpoch : undefined);
			_assertRegistrationRevision(registrationRevision);
			if (_hasReplayHead(read)) {
				if (counts) head = { seq: read.seq, epoch: read.epoch };
				if (checkedResume && _continuesReplay(read, clientSeq, clientEpoch)) return replayReply(read.events, head, true);
			}
			// A flag's last set is the shared source of truth. If its cursor is
			// incomplete, read that full value to replace the client's state.
			if (sharedFlag) {
				if (checkedResume) {
					read = await replay.read(topic, 0);
					_assertRegistrationRevision(registrationRevision);
				}
				if (_hasReplayHead(read)) {
					if (counts) head = { seq: read.seq, epoch: read.epoch };
					const newest = Array.isArray(read.events) ? read.events.at(-1) : null;
					if (newest?.event === 'set' && newest.seq === read.seq && (!seedCurrent || await seedCurrent(platform, topic, newest.data))) {
						return replayReply(seeds ? [newest] : newest.data, head, seeds);
					}
				}
			}
		} catch {}
	} else if (replay) {
		try {
			// A legacy backend can supply the live sequence for a snapshot.
			// Flags can still take a full value from the shared buffer.
			const seq = await replay.seq(topic);
			_assertRegistrationRevision(registrationRevision);
			if (counts) head = { seq };
			if (sharedFlag) {
				const events = await replay.since(topic, 0);
				_assertRegistrationRevision(registrationRevision);
				const newest = events?.at(-1);
				if (newest?.event === 'set' && newest.seq === seq && (!seedCurrent || await seedCurrent(platform, topic, newest.data))) {
					return replayReply(seeds ? [newest] : newest.data, head, seeds);
				}
			}
		} catch {}
	}

	// An incomplete or unavailable buffer falls through to the durable log.
	if (!snapshot && logResume) {
		try {
			let events = await deltaOpts.fromSeq(clientSeq, ctx, ...streamArgs);
			_assertRegistrationRevision(registrationRevision);
			if (Array.isArray(events)) {
				// The log supplies original event payloads. Buffered events
				// above already passed through both hooks at publish time.
				// Arrays and empty payloads follow the same rules as live events.
				const redact = _loadRedactor(fn, topic)?.redact;
				if (transform || redact) {
					events = events.map(({ event, data, seq }) => {
						if (transform) data = _applyInitTransform(transform, data);
						if (redact && data != null) data = redact(data);
						return { event, data, seq };
					});
				}
				// The cursor stays in the application's numbering: an answer without
				// a numbered event carries no seq, so the client keeps its cursor.
				let respSeq;
				if (events.length > 0) {
					const last = events[events.length - 1];
					if (last && typeof last.seq === 'number') respSeq = last.seq;
				}
				const deltaResp = {
					id, ok: true, data: events, topic,
					merge: streamOpts.merge, key: streamOpts.key, rowVersion: streamOpts.rowVersion,
					prepend: streamOpts.prepend, max: streamOpts.max,
					// The application numbers these events, not a replay buffer:
					// the client applies them without checking their continuity.
					replay: true, fromSeq: true, applicationSeq: true,
					...(roomSelf !== undefined && { self: roomSelf })
				};
				if (respSeq !== undefined) deltaResp.seq = respSeq;
				if (currentVersion !== undefined) deltaResp.version = currentVersion;
				armReloads();
				return deltaResp;
			}
		} catch {}
	}

	// Read before the loader: a write that lands while it runs then makes the
	// next version differ, so the client asks for that write again.
	if (deltaOpts?.version && currentVersion === undefined) {
		try { currentVersion = await deltaOpts.version(ctx, ...streamArgs); } catch {}
	}

	let result;
	const tracked = _trackFallback(fn);
	try {
		_assertRegistrationRevision(registrationRevision);
		result = await (load ? load.run(() => _runTracked(tracked, fn, ctx, ...streamArgs)) : _runTracked(tracked, fn, ctx, ...streamArgs));
	} catch (err) {
		_report(fn, '__streamOnError', err, ctx, topic);
		throw err;
	}
	if (tracked?.failure) {
		subscribedRef.failure = tracked.failure;
		_report(fn, '__streamOnError', tracked.failure.err, ctx, topic);
	}

	// A fallback is not the next page: the client keeps its rows and its cursor.
	const breakerFallback = tracked !== null && tracked.fallback;
	if (breakerFallback && msg.cursor !== undefined) {
		throw new LiveError('SERVICE_UNAVAILABLE', 'Service is temporarily unavailable, try again shortly');
	}

	// The loader succeeded: arm the watchdog and invalidation watchers (one
	// per topic, or per (pattern, topic)) and record this subscriber.
	armReloads();

	const isPaginated = isPage(result);
	let resultData = isPaginated ? result.data : result;

	// Apply transform to initial data: per-item for arrays
	// (crud/latest/presence/cursor merge), whole-value for non-arrays
	// (set merge). Live-event transforms run separately at publish time.
	if (transform && resultData != null) {
		resultData = _applyInitTransform(transform, resultData);
	}

	// PII redaction on the initial-load egress, after transform. The redactor
	// is non-mutating and handles arrays itself, so it applies to the whole
	// result. Fail-closed: a throwing redactor must never return un-redacted
	// initial data, so drop to null and surface to the stream's onError.
	const redactor = resultData == null ? null : _loadRedactor(fn, topic);
	if (redactor) {
		try {
			resultData = redactor.redact(resultData);
		} catch (err) {
			_report(redactor, 'onError', err, ctx, topic);
			resultData = null;
		}
	}

	const migrateFns = /** @type {any} */ (fn).__streamMigrate;
	if (olderSchema && migrateFns) {
		resultData = _migrateData(resultData, clientSchemaVersion, serverVersion, migrateFns);
	}

	const response = {
		id, ok: true, data: resultData, topic, merge: streamOpts.merge,
		key: streamOpts.key, rowVersion: streamOpts.rowVersion, prepend: streamOpts.prepend, max: streamOpts.max,
		hasMore: undefined, cursor: undefined, seq: head?.seq, epoch: head?.epoch,
		version: undefined, schemaVersion: undefined, replay: undefined
	};

	if (isPaginated) {
		response.hasMore = result.hasMore;
		if (result.cursor !== undefined) response.cursor = result.cursor;
	}
	if (typeof clientSeq === 'number') response.replay = false;
	if (breakerFallback) {
		// Nothing to resume from: the client asks again and loads everything.
		response.seq = null;
		response.epoch = undefined;
		/** @type {any} */ (response).degraded = true;
		/** @type {any} */ (response).degradedRetry = true;
	} else {
		if (hasLog) {
			response.applicationSeq = !replay || !!head;
			if (!head) response.seq = null;
		}
		response.version = currentVersion;
	}
	if (serverVersion !== undefined) response.schemaVersion = serverVersion;
	if (roomSelf !== undefined) /** @type {any} */ (response).self = roomSelf;
	if (/** @type {any} */ (ctx)?.[_DEGRADED_SNAPSHOT]) /** @type {any} */ (response).degraded = true;

	return response;
}

/**
 * Execute a single RPC call and return the result (used by batch and single execution).
 *
 * @param {any} ws
 * @param {{ rpc: string, id: string, args?: any[], stream?: boolean }} msg
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void }} [options]
 * @returns {Promise<{ id: string, ok: boolean, data?: any, code?: string, error?: string, requestId?: string }>}
 */
/**
 * Graceful-shutdown wrapper around the RPC funnel (text + volatile + batch +
 * the stream-subscribe branch all flow through here). Once a drain has begun,
 * new calls are rejected with `UNAVAILABLE` and are NOT counted in-flight (they
 * return immediately); every accepted call is counted so `onShutdown`'s drain
 * waits for it to settle. Counting happens before the first `await` so there is
 * no gap between the gate check and the in-flight increment.
 *
 * A batch passes `settled` and `failed`, neither of which may throw, in place of
 * a second promise for each member. The returned promise is then of no use.
 */
function _executeSingleRpc(ws, msg, platform, options, track, accepts, isVolatile = false, frame = msg, settled = undefined, failed = undefined) {
	let requestId, traced;
	try {
		requestId = isVolatile ? msg.id : _operationRequestId(msg.id);
		const protocolRejection = _protocolRejection(ws, platform);
		if (protocolRejection) {
			_recordRejectedRpc(msg.rpc, protocolRejection.code, ws);
			const refused = { id: msg.id, ...protocolRejection, requestId };
			return settled ? settled(refused) : Promise.resolve(refused);
		}
		if (_isShuttingDown(platform)) {
			_recordRejectedRpc(msg.rpc, 'UNAVAILABLE', ws);
			const refused = { id: msg.id, ok: false, code: 'UNAVAILABLE', error: 'Server is shutting down', requestId };
			return settled ? settled(refused) : Promise.resolve(refused);
		}
		traced = platform?.trace?.enabled;
	} catch (err) {
		return failed ? failed() : Promise.reject(err);
	}
	_enterInFlight();
	if (traced) {
		const run = _executeTracedRpc(ws, msg, platform, options, requestId, track, accepts, isVolatile, frame);
		return settled ? run.then(settled, failed) : run;
	}
	// Handlers on the promise instead of an async function around the call: it
	// settles on the same turn and costs less, which a batch pays per member.
	return _executeSingleRpcInner(ws, msg, platform, options, requestId, track, accepts, isVolatile, frame).then(
		result => {
			_exitInFlight();
			result = _withFailureRequestId(result, requestId);
			return settled ? settled(result) : result;
		},
		err => {
			_exitInFlight();
			if (failed) return failed();
			throw err;
		}
	);
}

async function _executeTracedRpc(ws, msg, platform, options, requestId, track, accepts, isVolatile, frame) {
	try {
		return _withFailureRequestId(await platform.trace.run('realtime.rpc', {
			kind: 'server',
			parent: platform.traceContext,
			attributes: { 'rpc.system': 'svelte-realtime' }
		}, () => _executeSingleRpcInner(ws, msg, platform, options, requestId, track, accepts, isVolatile, frame)), requestId);
	} finally {
		_exitInFlight();
	}
}

async function _executeSingleRpcInner(ws, msg, platform, options, requestId, track, accepts, isVolatile, frame) {
	const { rpc: path, id, args: rawArgs, stream: isStream, cursor: clientCursor } = msg;
	const _metricsStart = state.metricsInstruments ? monotonicNow() : 0;

	if (!_validPathRe.test(path)) {
		_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', _metricsStart);
		return { id, ok: false, code: 'INVALID_REQUEST', error: 'Invalid path' };
	}

	if (rawArgs !== undefined && !Array.isArray(rawArgs)) {
		// Pre-registry (path not yet resolved), so it may be unregistered and
		// client-controlled: fold to a bounded label rather than record the raw path.
		_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', _metricsStart);
		return { id, ok: false, code: 'INVALID_REQUEST', error: 'args must be an array' };
	}

	// A cold registry can resolve the second sync first. Stamp the generated
	// path before loading and apply the stamp only to genuine sync handlers.
	const syncOrder = typeof path === 'string' && path.endsWith('/__smooth/sync') ? ++_smoothSequence : 0;
	if (!_isLazyResolved()) {
		const loaded = await _whenAllLoaded(ws, frame);
		if (loaded.reason !== undefined) return { id, ..._overloaded(_registeredPathLabel(path), loaded, _metricsStart, ws) };
		if (_isHmrReloading && _isHmrReloading()) {
			_recordRpcMetrics('__unknown__', 'UNAVAILABLE', _metricsStart);
			return { id, ok: false, code: 'UNAVAILABLE', error: 'Live handlers are reloading; retry' };
		}
	}
	const registrationRevision = state.registrationRevision;

	const args = rawArgs || [];
	let fn = registry.get(path);
	if (fn === undefined || /** @type {any} */ (fn).__lazy) {
		// The offline queue asks this before it sends calls. No application code runs.
		if (path === RETRY_MARK_PATH && accepts === undefined) {
			try {
				return { id, ok: true, data: _retryMark(_buildCtx(ws.getUserData(), ws, platform, _getCtxHelpers(platform), null, undefined, requestId)) };
			} catch (err) {
				return { id, ..._contextFailure(path, requestId, err, options) };
			}
		}
		const resolved = fn === undefined ? await _resolveForCall(path, requestId) : await _resolveWhenLoaded(ws, fn, path, requestId, frame);
		if (resolved.reason !== undefined) return { id, ..._overloaded(path, resolved, _metricsStart, ws) };
		if (resolved.failure) {
			if (options?.onError) {
				try { _report(options, 'onError', path, resolved.error, _callCtx(ws.getUserData(), ws, platform, clientCursor !== undefined ? clientCursor : null, msg.idempotencyKey, requestId)); } catch {}
			}
			_recordRpcMetrics(path, 'INTERNAL_ERROR', _metricsStart);
			return { id, ...resolved.failure };
		}
		fn = resolved.fn;
	}
	if (!fn && _isHmrReloading && _isHmrReloading()) {
		_recordRpcMetrics('__unknown__', 'UNAVAILABLE', _metricsStart);
		return { id, ok: false, code: 'UNAVAILABLE', error: 'Live handlers are reloading; retry' };
	}
	// An ingress call may run only the handlers its kind accepts. Checked on the
	// function that would run, after every await above, before admission, the
	// guard and beforeExecute. Unknown paths are refused here too, by the kind.
	if (accepts !== undefined && !accepts(fn, args)) {
		_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', _metricsStart);
		return { id, ok: false, code: 'INVALID_REQUEST', error: 'Invalid path' };
	}
	if (!fn) {
		// Fold the unregistered (client-controlled) path to a bounded label - an
		// unauthenticated caller must not be able to allocate a metric series per
		// distinct unknown path. See metrics.js for the length backstop.
		const reply = _unknownPathReply(ws, path);
		_recordRpcMetrics('__unknown__', reply.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'NOT_FOUND', _metricsStart);
		return { id, ...reply };
	}

	// Occupancy admission: a call that cannot start waits in the bounded queue
	// or is refused at once, and a refused call runs nothing.
	const user = ws.getUserData();
	const route = /** @type {any} */ (fn)[RPC_ROUTE] || _rpcRoute(path, fn);
	const arrived = rpcTick;
	let permit = _admitRpc(user, ws, route, arrived);
	if (/** @type {any} */ (permit).active === undefined) {
		if (/** @type {any} */ (permit).reason === undefined) permit = await permit;
		if (/** @type {any} */ (permit).active === undefined) {
			if (isVolatile) /** @type {any} */ (fn)[ON_CALL_REFUSED]?.(ws, platform, args);
			return { id, ..._overloaded(path, /** @type {any} */ (permit), _metricsStart, ws) };
		}
	}
	const conn = /** @type {import('./rpc-admission.js').RpcConn} */ (permit);
	// A middleware that answers early leaves the handler running; its permit
	// then goes back when that handler settles.
	let detached = false;

	let ctx;
	try {
		ctx = _callCtx(user, ws, platform, clientCursor !== undefined ? clientCursor : null, msg.idempotencyKey, requestId);
		ctx[CALL_PATH] = path;
		ctx[CALL_HANDLER] = fn;
		if (msg.retry) ctx._retry = msg.retry;
	} catch (err) {
		_releaseRpc(route, conn, null);
		_recordRpcMetrics(path, 'INTERNAL_ERROR', _metricsStart, ws);
		return { id, ..._contextFailure(path, requestId, err, options) };
	}
	if (track) {
		track.requestId = requestId;
		track.ctx = ctx;
	}
	if (accepts && _ingressData.has(msg)) _ingressData.set(ctx, _ingressData.get(msg));
	const smoothVersion = _smoothSyncHandlers.get(fn);
	if (smoothVersion) _smoothSyncOrders.set(ctx, syncOrder || ++_smoothSequence);
	_startCall(ctx, conn, route.ticks === 0 ? -1 : arrived + route.ticks);
	/** @type {{ topic: any, roomClaims?: ReturnType<typeof _beginRoomClaims>, cancelled?: boolean, failure?: { err: unknown }, validate?: () => void, isActive?: (() => boolean) & { publicAttached?: boolean } }} */
	const _subscribedRef = { topic: null };
	// Only a middleware can answer while the chain still runs; the chain's
	// subscribe bookkeeping is then released when it ends, not here.
	if (isVolatile) ctx[CALL_ONE_WAY] = true;
	const isStreamSubscribe = isStream === true && !isVolatile;
	const _hooks = _hasMiddleware() ? {
		path,
		track,
		isStream: isStreamSubscribe,
		cancel() { _subscribedRef.cancelled = true; detached = true; },
		settled() {
			if (_subscribedRef.topic) _rollbackStreamSubscribe(ws, _subscribedRef.topic, fn, ctx, _subscribedRef.isActive);
			_releaseRpc(route, conn, _endCall(ctx));
		}
	} : undefined;

	try {
		let _result = await _runRpcChain(ctx, async () => {
		const modulePath = modulePathFor(path);
		const guardFn = await (_hasModuleGuard(modulePath) ? _resolveGuard(modulePath) : _settled);
		if (guardFn) await _runGuard(guardFn, ctx);

		// A stream entry is its loader: calling it as a plain RPC would skip
		// the subscribe-side access/filter, args schema and gate, and return
		// the snapshot. Only a subscribe frame reaches a stream. Checked after
		// the guard so the endpoint kind stays private until access is granted.
		const isStreamEntry = /** @type {any} */ (fn).__isStream;
		if (isStreamEntry && !isStreamSubscribe) {
			if (state.maskNotFound) return { id, ..._maskedPathReply(ctx.user) };
			throw new LiveError('INVALID_REQUEST', 'Streams must be subscribed, not called');
		}
		// Asked of the set first: reading a missing mark of an export is slow.
		const needsPayload = _notPlain.has(fn) && !_smoothSyncHandlers.has(fn);
		if (needsPayload && state.maskNotFound) {
			_checkRegistryRateLimit(fn, path, ctx);
			return { id, ..._refusePlainCall(fn, path, ctx) };
		}

		if (options?.beforeExecute) {
			await options.beforeExecute(ws, path, args);
		}

		if (isStreamEntry) {
			const reply = await _executeStreamRpc(ws, platform, fn, ctx, args, msg, _subscribedRef, registrationRevision);
			// The page got the fallback of a breaker, so nothing was thrown.
			const failure = _subscribedRef.failure;
			if (failure && !(failure.err instanceof LiveError)) _reportUnexpected(path, requestId, ctx, options, failure.err);
			return reply;
		} else {
			// Registry-level rate limit. An outermost `live.rateLimit(...)`
			// runs its own check immediately and bypasses the registry; an
			// inner `live.rateLimit(...)` below another wrapper pre-charges a
			// separate registry bucket so calls rejected before reaching it
			// remain bounded, and refunds that pre-charge on entry so calls
			// reaching the inner limiter are charged once.
			const _retryAfter = _checkRegistryRateLimit(fn, path, ctx);
			if (_retryAfter !== null) {
				return { id, ok: false, code: 'RATE_LIMITED', error: 'Too many requests', retryAfter: _retryAfter };
			}
			_assertRegistrationRevision(registrationRevision);
			// Refused after the limit, so refused calls use it up too.
			if (needsPayload) _refusePlainCall(fn, path, ctx);
			let result = _handlerOf(fn)(ctx, ...args);
			// Only objects and functions can be thenables. Let await inspect
			// them directly, including a getter for then that can throw.
			if (result !== null && (typeof result === 'object' || typeof result === 'function')) result = await result;
			else await _settled;
			return { id, ok: true, data: result };
		}
		}, _hooks); // end middleware chain
		_assertRegistrationRevision(registrationRevision);
		// A middleware's own envelope answers for this call id.
		if (_result.id !== id) _result = { ..._result, id };
		if (_subscribedRef.topic && !_subscribedRef.cancelled) {
			if (_result.ok === false) {
				// A middleware refused a subscribe the chain completed.
				_rollbackStreamSubscribe(ws, _subscribedRef.topic, fn, ctx, _subscribedRef.isActive);
			} else {
				_subscribedRef.validate?.();
			}
		}
		if (/** @type {any} */ (fn).__isStream && _result.ok === true && _subscribedRef.loaded && _subscribedRef.owner &&
			_subscribedRef.isActive() && (/** @type {any} */ (fn).__onSubscribeSuccess || /** @type {any} */ (fn).__onUnsubscribePublic)) {
			_subscribedRef.owner.publicAttached = (_subscribedRef.owner.publicAttached || 0) + 1;
			// A later registration change can roll back just this attachment.
			_subscribedRef.isActive.publicAttached = true;
			const joining = { topic: _subscribedRef.topic, complete: null, promise: null, next: _pendingSubscribeHooks.get(ws) || null };
			_pendingSubscribeHooks.set(ws, joining);
			try { await /** @type {any} */ (fn).__onSubscribeSuccess?.(ctx, _subscribedRef.topic ?? _result.topic); }
			catch (error) { reportObserverFailure('onSubscribe', _subscribedRef.topic, error); }
			finally {
				joining.complete?.();
				const head = _pendingSubscribeHooks.get(ws);
				if (head === joining) {
					if (joining.next) _pendingSubscribeHooks.set(ws, joining.next);
					else _pendingSubscribeHooks.delete(ws);
				} else {
					for (let previous = head; previous; previous = previous.next) {
						if (previous.next === joining) { previous.next = joining.next; break; }
					}
				}
			}
		}
		_assertRegistrationRevision(registrationRevision);
		// Deprecation signal (live.deprecate): one-shot per (ws, path), attached to
		// the first ok response so the client warns once. Covers text/batch/
		// stream-subscribe (all flow through here); binary RPC attaches its own.
		// Skip fire-and-forget calls: no response is sent, so consuming the
		// one-shot would silently swallow it and starve a later real call.
		if (_result && _result.ok !== false && !isVolatile) {
			const dep = _deprecationSignal(ws, path, fn);
			if (dep) /** @type {any} */ (_result).deprecation = dep;
		}
		_recordRpcMetrics(path, (_result && _result.ok === false) ? (_result.code || 'UNKNOWN') : '', _metricsStart, ws);
		_assertRegistrationRevision(registrationRevision);
		if (!isVolatile) {
			const commandIngress = smoothVersion && _result.ok === true && _matchesIngressRpcPolicy(ws, options) && smoothVersion(args);
			if (commandIngress) {
				const handler = _smoothCommands.get(fn);
				const lane = _rpcLanes.get(ws);
				if (handler && lane && _result.data && !platform.smooth && !lane.policy?.transform &&
					!options.beforeExecute && !options.onError) {
					lane.binding = { handler, revision: registrationRevision, ws, user: ctx.user, key: _result.data.you, tenantId: null };
				}
				_result.data = { ..._result.data, commandIngress };
			}
			_bindResponseFence(ctx, _result, requestId);
		}
		// A stream can finish before its batch siblings. Keep its cleanup
		// until the batch decides whether this successful result may be sent.
		if (track && _result.ok === true && _subscribedRef.topic && !_subscribedRef.cancelled) {
			track.fn = fn;
			track.opened = _subscribedRef;
		}
		return _result;
	} catch (err) {
		// After an early middleware answer, the still-running chain releases its
		// own subscribe when it ends.
		if (!_subscribedRef.cancelled) {
			if (_subscribedRef.topic) _rollbackStreamSubscribe(ws, _subscribedRef.topic, fn, ctx, _subscribedRef.isActive);
		}
		return _rpcFailure(ws, path, id, ctx, requestId, _metricsStart, options, err);
	} finally {
		if (!detached) _releaseRpc(route, conn, _endCall(ctx));
	}
}

/**
 * Count a call admission refused and build its failure envelope. A call
 * whose connection closed while it waited ends without an admission label;
 * nobody receives its reply.
 * @param {string} path
 * @param {import('./rpc-admission.js').RpcRejection} rejection
 * @param {number} metricsStart
 * @param {any} ws
 */
function _overloaded(path, rejection, metricsStart, ws) {
	if (rejection.closed) {
		_recordRpcMetrics(path, 'CONNECTION_CLOSED', metricsStart, ws);
		return { ok: false, code: 'CONNECTION_CLOSED', error: 'The connection closed' };
	}
	const { reason, scope } = rejection;
	_recordRpcMetrics(path, 'OVERLOADED', metricsStart, ws);
	_recordRpcOverload(path, reason, scope);
	if (rejection === _STARTING) return { ok: false, code: 'OVERLOADED', error: 'The server is still starting; retry', reason, scope };
	if (rejection.expired) return { ok: false, code: 'OVERLOADED', error: 'The call waited past its deadline', reason, scope };
	if (reason === 'queue_full') return { ok: false, code: 'OVERLOADED', error: 'The call queue is full', reason, scope };
	return { ok: false, code: 'OVERLOADED', error: 'Too many concurrent calls', reason, scope };
}

/**
 * Execute a binary RPC call.
 *
 * @param {any} ws
 * @param {{ rpc: string, id: string, args?: any[] }} header
 * @param {ArrayBuffer} payload - Raw binary data
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ beforeExecute?: Function, onError?: Function }} [options]
 */
async function _executeBinaryRpc(ws, header, payload, platform, options) {
	const requestId = _operationRequestId(header.id);
	const protocolRejection = _protocolRejection(ws, platform);
	if (protocolRejection) {
		_recordRejectedRpc(header.rpc, protocolRejection.code, ws);
		_respond(ws, platform, header.id, protocolRejection, requestId, header.rpc);
		return;
	}
	if (_isShuttingDown(platform)) {
		_recordRejectedRpc(header.rpc, 'UNAVAILABLE', ws);
		_respond(ws, platform, header.id, { ok: false, code: 'UNAVAILABLE', error: 'Server is shutting down' }, requestId, header.rpc);
		return;
	}
	_enterInFlight();
	try {
		const trace = platform?.trace;
		if (trace?.enabled) {
			await trace.run('realtime.rpc.binary', {
				kind: 'server',
				parent: platform.traceContext,
				attributes: { 'rpc.system': 'svelte-realtime' }
			}, () => _executeBinaryRpcInner(ws, header, payload, platform, options, requestId));
		} else {
			await _executeBinaryRpcInner(ws, header, payload, platform, options, requestId);
		}
	} finally {
		_exitInFlight();
	}
}

async function _executeBinaryRpcInner(ws, header, payload, platform, options, requestId) {
	const { rpc: path, id, args: extraArgs } = header;
	const _metricsStart = state.metricsInstruments ? monotonicNow() : 0;

	if (!_validPathRe.test(path)) {
		_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', _metricsStart);
		_respond(ws, platform, id, { ok: false, code: 'INVALID_REQUEST', error: 'Invalid path' }, requestId, path);
		return;
	}

	if (extraArgs !== undefined && !Array.isArray(extraArgs)) {
		// Pre-registry (path not yet resolved), so it may be unregistered and
		// client-controlled: fold to a bounded label rather than record the raw path.
		_recordRpcMetrics('__invalid__', 'INVALID_REQUEST', _metricsStart);
		_respond(ws, platform, id, { ok: false, code: 'INVALID_REQUEST', error: 'args must be an array' }, requestId, path);
		return;
	}

	if (!_isLazyResolved()) {
		const loaded = await _whenAllLoaded(ws, header, payload.byteLength);
		if (loaded.reason !== undefined) {
			_respond(ws, platform, id, _overloaded(_registeredPathLabel(path), loaded, _metricsStart, ws), requestId, path);
			return;
		}
		if (_isHmrReloading && _isHmrReloading()) {
			_recordRpcMetrics('__unknown__', 'UNAVAILABLE', _metricsStart);
			_respond(ws, platform, id, { ok: false, code: 'UNAVAILABLE', error: 'Live handlers are reloading; retry' }, requestId, path);
			return;
		}
	}
	const registrationRevision = state.registrationRevision;
	let fn = registry.get(path);
	if (fn === undefined || /** @type {any} */ (fn).__lazy) {
		const resolved = fn === undefined ? await _resolveForCall(path, requestId) : await _resolveWhenLoaded(ws, fn, path, requestId, header, payload.byteLength);
		if (resolved.reason !== undefined) {
			_respond(ws, platform, id, _overloaded(path, resolved, _metricsStart, ws), requestId, path);
			return;
		}
		if (resolved.failure) {
			if (options?.onError) {
				try { _report(options, 'onError', path, resolved.error, _callCtx(ws.getUserData(), ws, platform, null, null, requestId)); } catch {}
			}
			_recordRpcMetrics(path, 'INTERNAL_ERROR', _metricsStart);
			_respond(ws, platform, id, resolved.failure, requestId, path);
			return;
		}
		fn = resolved.fn;
	}
	if (!fn) {
		// Fold the unregistered (client-controlled) path to a bounded label - an
		// unauthenticated caller must not be able to allocate a metric series per
		// distinct unknown path. See metrics.js for the length backstop.
		const reply = _unknownPathReply(ws, path);
		_recordRpcMetrics('__unknown__', reply.code === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'NOT_FOUND', _metricsStart);
		_respond(ws, platform, id, reply, requestId, path);
		return;
	}

	const user = ws.getUserData();
	const route = /** @type {any} */ (fn)[RPC_ROUTE] || _rpcRoute(path, fn);
	const arrived = rpcTick;
	let permit = _admitRpc(user, ws, route, arrived);
	if (/** @type {any} */ (permit).active === undefined) {
		if (/** @type {any} */ (permit).reason === undefined) permit = await permit;
		if (/** @type {any} */ (permit).active === undefined) {
			_respond(ws, platform, id, _overloaded(path, /** @type {any} */ (permit), _metricsStart, ws), requestId, path);
			return;
		}
	}
	const conn = /** @type {import('./rpc-admission.js').RpcConn} */ (permit);
	let detached = false;

	let ctx;
	try {
		ctx = _callCtx(user, ws, platform, null, null, requestId);
		ctx[CALL_PATH] = path;
		ctx[CALL_HANDLER] = fn;
	} catch (err) {
		_releaseRpc(route, conn, null);
		_recordRpcMetrics(path, 'INTERNAL_ERROR', _metricsStart, ws);
		_respond(ws, platform, id, _contextFailure(path, requestId, err, options), requestId, path);
		return;
	}
	_startCall(ctx, conn, route.ticks === 0 ? -1 : arrived + route.ticks);

	try {
		let answer = await _runRpcChain(ctx, async () => {
			const modulePath = modulePathFor(path);
			const guardFn = await _resolveGuard(modulePath);
			if (guardFn) await _runGuard(guardFn, ctx);

			// Endpoint type and limits are private until the guard permits access.
			const endpoint = /** @type {any} */ (fn);
			if (endpoint.__isStream) {
				if (state.maskNotFound) return _maskedPathReply(ctx.user);
				throw new LiveError('INVALID_REQUEST', 'Not a binary endpoint');
			}
			if (!endpoint.__isBinary) throw new LiveError('INVALID_REQUEST', 'Not a binary endpoint');
			const maxBinarySize = /** @type {any} */ (fn).__maxBinarySize || 10485760;
			if (payload.byteLength > maxBinarySize) throw new LiveError('PAYLOAD_TOO_LARGE', 'Binary payload exceeds size limit');

			if (options?.beforeExecute) {
				await options.beforeExecute(ws, path, [payload, ...(extraArgs || [])]);
			}

			const _retryAfter = _checkRegistryRateLimit(fn, path, ctx);
			if (_retryAfter !== null) {
				return { ok: false, code: 'RATE_LIMITED', error: 'Too many requests', retryAfter: _retryAfter };
			}

			_assertRegistrationRevision(registrationRevision);
			const result = await _handlerOf(fn)(ctx, payload, ...(extraArgs || []));
			return { ok: true, data: result };
		}, _hasMiddleware() ? { path, cancel() { detached = true; }, settled() { _releaseRpc(route, conn, _endCall(ctx)); } } : undefined);
		_assertRegistrationRevision(registrationRevision);
		// Consumed only by an answer that succeeds, so a middleware refusal
		// leaves the one-shot deprecation signal for a later call.
		if (answer.ok !== false) {
			const _dep = _deprecationSignal(ws, path, fn);
			if (_dep) answer = { ...answer, deprecation: _dep };
		}
		_bindResponseFence(ctx, answer, requestId);
		_respond(ws, platform, id, answer, requestId, path, false, options, ctx);
		_recordRpcMetrics(path, answer.ok === false ? (answer.code || 'UNKNOWN') : '', _metricsStart, ws);
	} catch (err) {
		_recordRpcMetrics(path, err instanceof LiveError ? err.code : 'INTERNAL_ERROR', _metricsStart, ws);
		if (err instanceof LiveError) {
			/** @type {any} */
			const result = { ok: false, code: err.code, error: err.message };
			if ('params' in err || 'details' in err || 'retryAfter' in err) Object.assign(result, copyErrorMetadata(err));
			const issues = copyErrorIssues(err);
			if (issues !== undefined) result.issues = issues;
			_respond(ws, platform, id, result, requestId, path, false, options, ctx);
		} else {
			_report(options, 'onError', path, err, ctx);
			emitOperationalEvent({
					source: 'svelte-realtime',
					component: 'server.rpc',
					event: 'rpc.binary.execution-failed',
					severity: 'error',
					dataClass: 'application',
					message: 'A binary RPC handler failed.',
					attributes: {
						path,
						requestId,
						error: diagnosticError(err),
						help: 'https://svti.me/binary'
					}
				});
			printDevStack(err);
			_respond(ws, platform, id, { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' }, requestId, path);
		}
	} finally {
		if (!detached) _releaseRpc(route, conn, _endCall(ctx));
	}
}

/**
 * Send an RPC response to a single client.
 * @param {any} ws
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} correlationId
 * @param {Record<string, any>} payload
 */
/**
 * Apply schema migration functions to data.
 * Chains migrations from clientVersion to serverVersion.
 * @param {any} data
 * @param {number} fromVersion
 * @param {number} toVersion
 * @param {Record<number, (item: any) => any>} migrateFns
 * @returns {any}
 */
function _migrateData(data, fromVersion, toVersion, migrateFns) {
	if (Array.isArray(data)) {
		return data.map(item => _migrateItem(item, fromVersion, toVersion, migrateFns));
	}
	return _migrateItem(data, fromVersion, toVersion, migrateFns);
}

/**
 * Apply chained migrations to a single item.
 * @param {any} item
 * @param {number} fromVersion
 * @param {number} toVersion
 * @param {Record<number, (item: any) => any>} migrateFns
 * @returns {any}
 */
function _migrateItem(item, fromVersion, toVersion, migrateFns) {
	let result = item;
	for (let v = fromVersion; v < toVersion; v++) {
		const fn = migrateFns[v];
		if (fn) {
			result = _plainValue(fn(result), `live.stream: migrate[${v}]`);
		} else if (_IS_DEV) {
			console.warn(formatDiagnostic({
				source: 'svelte-realtime',
				component: 'server.rpc',
				event: 'rpc.schema.migration-missing',
				severity: 'warn',
				message: 'An RPC schema migration function is missing.',
				attributes: { fromVersion: v, toVersion: v + 1, help: 'https://svti.me/schema' }
			}));
		}
	}
	return result;
}

/** @param {any} obj @param {string} key @returns {string | undefined} */
function _safeStringProp(obj, key) {
	if (!obj || typeof obj !== 'object') return undefined;
	try {
		const value = obj[key];
		return typeof value === 'string' ? value : undefined;
	} catch {
		return undefined;
	}
}

/** @param {any} payload @param {string} correlationId @returns {string | undefined} */
function _safeFallbackId(payload, correlationId) {
	if (!payload || typeof payload !== 'object') return undefined;
	try {
		if (!('id' in payload)) return undefined;
		return typeof payload.id === 'string' ? payload.id : correlationId;
	} catch {
		return correlationId;
	}
}

/** Longer texts of a failure do not fit into a notice about it. */
const _NOTICE_TEXT_MAX = 500;

/**
 * Streams, and calls whose answer is the present state of a shared object,
 * are asked for again: what they returned is outdated when it waits.
 * @param {RpcTrack | undefined} track @param {any} path
 */
function _asksAgain(track, path) {
	return track?.stream === true || (typeof path === 'string' && (path.endsWith('/__doc/sync') || path.endsWith('/__smooth/sync')));
}

/**
 * Take care of the answers in a frame that the connection had no room for.
 * What the page asks for again is refused, and the rest is kept until there is
 * room. Returns false when an answer did not stay whole.
 * @param {any} ws @param {any} platform @param {string} correlationId @param {any} payload @param {boolean} isBatch
 * @param {any} calls The calls of a batch, or the path of a single call
 * @param {any} tracks The tracks of a batch, or the track of a single call
 */
function _keepRefused(ws, platform, correlationId, payload, isBatch, calls, tracks) {
	// The caller deals with a refused attach frame, and a rejected batch closes the connection.
	if (!isBatch && (payload?.attach === true || payload?.batchRejected === true)) return false;
	const answers = isBatch ? payload.batch : [payload];
	const texts = new Array(answers.length);
	// All of them first: a value without a JSON form throws before any is put away.
	for (let i = 0; i < answers.length; i++) {
		if (_asksAgain(isBatch ? tracks?.[i] : tracks, isBatch ? calls?.[i]?.rpc : calls)) continue;
		texts[i] = JSON.stringify(isBatch ? answers[i] : { ...answers[i], id: correlationId });
		if (typeof texts[i] !== 'string') throw new TypeError('Value has no JSON representation');
	}
	let whole = true;
	for (let i = 0; i < answers.length; i++) {
		const answer = answers[i];
		const track = isBatch ? tracks?.[i] : tracks;
		const id = isBatch ? answer?.id : correlationId;
		const failed = answer?.ok === false;
		const requestId = answer?.requestId ?? track?.requestId ?? _operationRequestId(id);
		if (texts[i] === undefined) {
			_rollbackOpened(ws, track);
			_refuseLater(ws, platform, failed ? { ...answer, id, requestId }
				: { id, ok: false, code: 'OVERLOADED', error: 'The connection has no room for more data', requestId });
			whole = false;
		} else if (!_keepAnswer(ws, platform, texts[i], failed ? { id, ok: false, code: answer.code, error: String(answer.error).slice(0, _NOTICE_TEXT_MAX), requestId }
			: { id, ok: false, code: 'TIMEOUT', error: 'The call ran, but the connection had no room for its answer', requestId })) whole = false;
	}
	return whole;
}

/**
 * Whether a send that returned 2 was refused by an open connection, which has
 * too much in its send buffer. A closed one returns 2 as well.
 * @param {any} ws @param {any} platform @param {any} closedBefore
 */
function _isFull(ws, platform, closedBefore) {
	return !_closedWs.has(ws) && !_rpcClosedSockets.has(ws) && !(closedBefore !== undefined && platform.closedWsAborts > closedBefore);
}

/** Returns true when the open connection refused the frame, because too much waits in its send buffer. */
function _respond(ws, platform, correlationId, payload, requestId, paths, isBatch = false, options = undefined, ctxOrBatch = undefined, trackOrTracks = undefined) {
	const source = payload;
	if (requestId && payload && payload.ok === false && payload.requestId === undefined) {
		payload = { ...payload, requestId };
	}
	// The first response on a connection carries the upload frame cap, so a
	// client that called anything before uploading sizes chunk 0 from it.
	let cap = 0;
	if (state.uploadEndpoints) {
		cap = _takeUploadCapAnnouncement(ws, platform);
		if (cap > 0) payload = { ...payload, __cap: cap };
	}
	if (_IS_DEV) {
		// Estimate size without double-serialization. Guard against hostile
		// Proxies or throwing getters so they still enter the recovery catch.
		try {
			const data = payload?.data;
			if ((Array.isArray(data) && data.length > 5000) || (typeof data === 'string' && data.length > 800_000)) {
				console.warn(formatDiagnostic({
					source: 'svelte-realtime',
					component: 'server.rpc',
					event: 'rpc.response.large',
					severity: 'warn',
					message: 'An RPC response may exceed maxPayloadLength.',
					attributes: {
						correlationId,
						length: data.length,
						help: 'https://svti.me/adapter-config'
					}
				}));
			}
		} catch {}
	}
	const trackDelivery = state.metricsInstruments !== null && paths !== undefined;
	const closedBefore = trackDelivery ? platform.closedWsAborts : undefined;
	let refused = false;
	/** @type {'delivered' | 'backpressure' | 'closed' | 'exception'} */
	let outcome = 'exception';
	/** @type {Array<'delivered' | 'backpressure' | 'closed' | 'exception'> | undefined} */
	let memberOutcomes;
	try {
		payload = _fenceResponse(source, payload, requestId ?? correlationId, isBatch);
		const result = _sendAnswer(ws, platform, correlationId, payload);
		if (trackDelivery) {
			// Native sends return 1 on success, 0 for buffered backpressure,
			// and 2 when dropped. The adapter counts closed-socket aborts.
			outcome = _rpcClosedSockets.has(ws) || platform.closedWsAborts > closedBefore ? 'closed'
				: result === 0 || result === 2 ? 'backpressure' : 'delivered';
		}
		// 0 is accepted and waits in the buffer. 2 is refused, also by a closed socket.
		if (result === 2 && _isFull(ws, platform, closedBefore)) {
			refused = true;
			const whole = _keepRefused(ws, platform, correlationId, payload, isBatch, isBatch ? ctxOrBatch : paths, trackOrTracks);
			// No answer that got through named the cap.
			if (cap > 0) _forgetUploadCapAnnouncement(ws);
			if (_IS_DEV && !whole) {
				console.warn(formatDiagnostic({
					source: 'svelte-realtime',
					component: 'server.rpc',
					event: 'rpc.response.undelivered',
					severity: 'warn',
					message: 'An RPC response was not delivered.',
					attributes: { correlationId, reason: 'backpressure' }
				}));
			}
		}
	} catch (err) {
		let handled = false;
		if (!_closedWs.has(ws)) {
			const members = isBatch && Array.isArray(payload?.batch) ? payload.batch : null;
			if (members) {
				const batchCalls = Array.isArray(ctxOrBatch) ? ctxOrBatch : null;
				const tracks = Array.isArray(trackOrTracks) ? trackOrTracks : null;
				// Snapshot every passing member as plain JSON so the retry send
				// cannot invoke stateful getters or toJSON methods a second time.
				const replaced = new Array(members.length);
				/** @type {Array<{ index: number, path: string, requestId: string, error: unknown, value: any, ctx: any }>} */
				const failures = [];
				for (let i = 0; i < members.length; i++) {
					const member = members[i];
					try {
						const json = JSON.stringify(member);
						if (typeof json !== 'string') throw new TypeError('Value has no JSON representation');
						replaced[i] = JSON.parse(json);
					} catch (memberErr) {
						_rollbackOpened(ws, tracks?.[i]);
						const memberId = typeof batchCalls?.[i]?.id === 'string'
							? batchCalls[i].id
							: (_safeStringProp(member, 'id') ?? '');
						const memberReqId = tracks?.[i]?.requestId
							?? _safeStringProp(member, 'requestId')
							?? _operationRequestId(memberId);
						replaced[i] = {
							id: memberId,
							ok: false,
							code: 'INTERNAL_ERROR',
							error: 'Internal server error',
							requestId: memberReqId
						};
						const memberPath = typeof batchCalls?.[i]?.rpc === 'string'
							? batchCalls[i].rpc
							: (Array.isArray(paths) && typeof paths[i] === 'string' ? paths[i] : '__batch__');
						failures.push({
							index: i,
							path: memberPath,
							requestId: memberReqId,
							error: memberErr,
							value: member,
							ctx: tracks?.[i]?.ctx ?? null
						});
					}
				}
				const retryPayload = cap > 0 ? { batch: replaced, __cap: cap } : { batch: replaced };
				let retryResult;
				let retryThrew = false;
				try {
					retryResult = _sendAnswer(ws, platform, correlationId, retryPayload);
					if (retryResult === 2 && _isFull(ws, platform, closedBefore)) {
						_keepRefused(ws, platform, correlationId, retryPayload, true, batchCalls, tracks);
						if (cap > 0) _forgetUploadCapAnnouncement(ws);
						// It waits like a frame in the buffer.
						retryResult = 0;
					}
				} catch {
					retryThrew = true;
				}
				const retryDropped = retryThrew || retryResult === 2 || (trackDelivery && platform.closedWsAborts > closedBefore);
				if (failures.length > 0) {
					if (trackDelivery) {
						const retryOutcome = retryThrew
							? (_rpcClosedSockets.has(ws) ? 'closed' : 'exception')
							: (_rpcClosedSockets.has(ws) || platform.closedWsAborts > closedBefore ? 'closed'
								: retryResult === 0 || retryResult === 2 ? 'backpressure' : 'delivered');
						const failedIndices = new Set(failures.map(f => f.index));
						memberOutcomes = members.map((_, i) => failedIndices.has(i) ? 'exception' : retryOutcome);
					}
					for (const f of failures) {
						_reportUnserializableResponse('server.rpc', f.path, f.requestId, f.error, f.value, options?.onError, f.ctx);
					}
					handled = true;
				} else if (!retryDropped) {
					// A stateful toJSON/getter threw on the first send and serialized cleanly on retry.
					if (trackDelivery) outcome = retryResult === 0 ? 'backpressure' : 'delivered';
					handled = true;
				}
			} else if (!isBatch) {
				const resolvedRequestId = requestId
					?? _safeStringProp(ctxOrBatch, 'requestId')
					?? trackOrTracks?.requestId
					?? _safeStringProp(payload, 'requestId')
					?? _operationRequestId(correlationId);
				const fallbackId = _safeFallbackId(payload, correlationId);
				/** @type {Record<string, any>} */
				const fallback = fallbackId !== undefined
					? { id: fallbackId, ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error', requestId: resolvedRequestId }
					: { ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error', requestId: resolvedRequestId };
				if (cap > 0) fallback.__cap = cap;
				let fallbackResult;
				let fallbackThrew = false;
				try {
					fallbackResult = _sendAnswer(ws, platform, correlationId, fallback);
					if (fallbackResult === 2 && _isFull(ws, platform, closedBefore)) {
						_keepRefused(ws, platform, correlationId, fallback, false, paths, trackOrTracks);
						if (cap > 0) _forgetUploadCapAnnouncement(ws);
						fallbackResult = 0;
					}
				} catch {
					fallbackThrew = true;
				}
				const fallbackDropped = fallbackThrew || fallbackResult === 2 || (trackDelivery && platform.closedWsAborts > closedBefore);
				const serErr = fallbackDropped ? _serializationError(payload) : undefined;
				if (!fallbackDropped || serErr !== undefined) {
					_rollbackOpened(ws, trackOrTracks);
					const path = typeof paths === 'string' ? paths : '__unknown__';
					const ctx = ctxOrBatch !== undefined ? ctxOrBatch : (trackOrTracks?.ctx ?? null);
					_reportUnserializableResponse('server.rpc', path, resolvedRequestId, serErr ?? err, payload, options?.onError, ctx);
					handled = true;
				} else {
					_rollbackOpened(ws, trackOrTracks);
				}
			}
		}
		if (!handled) {
			if (trackDelivery && _rpcClosedSockets.has(ws)) outcome = 'closed';
			// uWS throws when accessing a closed WebSocket - expected during mid-RPC disconnect.
			if (_IS_DEV && !_closedWs.has(ws)) {
				console.warn(formatDiagnostic({
					source: 'svelte-realtime',
					component: 'server.rpc',
					event: 'rpc.response.undelivered',
					severity: 'warn',
					message: 'An RPC response was not delivered.',
					attributes: {
						correlationId,
						reason: 'send-threw',
						error: diagnosticError(err)
					}
				}));
			}
		}
	} finally {
		if (trackDelivery) {
			if (Array.isArray(paths)) {
				if (memberOutcomes) {
					for (let i = 0; i < paths.length; i++) _recordRpcDelivery(paths[i], memberOutcomes[i] ?? outcome);
				} else {
					for (const path of paths) _recordRpcDelivery(path, outcome);
				}
			} else _recordRpcDelivery(paths, outcome);
		}
	}
	return refused;
}

/**
 * Execute a live function directly (in-process), without WebSocket.
 * Used by SSR load functions to call live functions server-side.
 *
 * Opt-in `fallback` / `onError` for partial-degradation:
 * - When `fallback` is set in `options`, ANY error thrown during
 *   execution (loader, validation, guard, filter) is caught,
 *   `onError` is invoked with the error if provided, and the
 *   `fallback` value is returned in place of the loader's result.
 * - When `fallback` is NOT in `options`, errors propagate as before
 *   (back-compat). The presence of the key opts in - the value
 *   itself can be anything (empty array, sentinel object, even
 *   `null` or `undefined`).
 *
 * Apps wire `fallback` per-stream so a single failed loader on a
 * multi-stream page renders an empty placeholder rather than taking
 * down the entire `+page.server.js` `load()`.
 *
 * @param {string} path - RPC path (e.g. 'chat/messages')
 * @param {any[]} args - Arguments to pass (excluding ctx)
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {{ user?: any, fallback?: any, onError?: (err: any) => void | Promise<void> }} [options]
 * @returns {Promise<any>}
 */
export async function __directCall(path, args, platform, options) {
	const hasFallback = options ? ('fallback' in options) : false;
	const fallback = hasFallback ? options.fallback : undefined;

	_enterInFlight();
	try {
		const execution = { ctx: null };
		const trace = platform?.trace;
		const result = trace?.enabled
			? await trace.run('realtime.direct', {
				kind: 'server',
				parent: platform.traceContext,
				attributes: { 'rpc.system': 'svelte-realtime' }
			}, () => _runDirectCall(path, args, platform, options, execution))
			: await _runDirectCall(path, args, platform, options, execution);
		const failure = _responseFenceFailure(execution.ctx);
		if (failure) throw new LiveError(failure.code, failure.error);
		return result;
	} catch (err) {
		if (!hasFallback) throw err;
		emitOperationalEvent({
			source: 'svelte-realtime',
			component: 'server.direct-call',
			event: 'direct-call.fallback.used',
			severity: 'error',
			dataClass: 'application',
			message: 'A direct live-function call failed and returned its configured fallback.',
			attributes: { path, error: diagnosticError(err) }
		});
		if (!(err instanceof LiveError)) printDevStack(err);
		_report(options, 'onError', err);
		return fallback;
	} finally {
		_exitInFlight();
	}
}

async function _runDirectCall(path, args, platform, options, execution) {
	if (_isShuttingDown(platform)) {
		// Reject new SSR loads during a drain. A caller that passed `fallback`
		// gets it (the page renders degraded); otherwise the load throws
		// UNAVAILABLE. __directCall counts this in-flight either way.
		throw new LiveError('UNAVAILABLE', 'Server is shutting down');
	}
	if (!_isLazyResolved()) {
		if (await _resolveAllLazy()) throw new LiveError('UNAVAILABLE', 'The server is still starting; retry');
		if (_isHmrReloading && _isHmrReloading()) {
			throw new LiveError('UNAVAILABLE', 'Live handlers are reloading; retry');
		}
	}
	const registrationRevision = state.registrationRevision;
	const fn = await _resolveRegistryEntry(path);
	if (!fn) {
		if (_isHmrReloading && _isHmrReloading()) {
			throw new LiveError('UNAVAILABLE', 'Live handlers are reloading; retry');
		}
		throw new LiveError('NOT_FOUND', `Live function '${path}' not found`);
	}

	// Distinguish "user explicitly passed (even as null)" from "user omitted".
	// Omitted + guarded stream is almost always a load() bug - throw a
	// descriptive Error so the SSR overlay surfaces the fix immediately.
	const userExplicit = options ? ('user' in options) : false;
	const userValue = userExplicit ? options.user : null;

	const _h = _getCtxHelpers(platform);
	const ctx = _buildCtx(userValue, null, platform, _h, null);
	ctx[CALL_PATH] = path;
	ctx[CALL_HANDLER] = fn;
	execution.ctx = ctx;

	// Run global middleware chain, then guard, then execution
	// A direct call answers with what the middleware returns, so redacting,
	// caching and catch-and-default middleware keep working. Only a response
	// envelope is a wire answer, turned back into what `.load()` expects: its
	// data, or a LiveError so `fallback` and `onError` apply.
	let _chainValue;
	let _chainReturned = false;
	const _answer = await _runWithMiddleware(ctx, async () => {
		const value = await _directCallChain();
		_chainValue = value;
		_chainReturned = true;
		return value;
	});
	_assertRegistrationRevision(registrationRevision);
	if (_chainReturned && _answer === _chainValue) return _answer;
	if (_isEnvelope(_answer)) {
		if (_answer.ok === true) return _answer.data;
		const err = new LiveError(typeof _answer.code === 'string' ? _answer.code : 'INTERNAL_ERROR', typeof _answer.error === 'string' ? _answer.error : undefined, _answer);
		const issues = copyErrorIssues(_answer);
		if (issues !== undefined) /** @type {any} */ (err).issues = issues;
		throw err;
	}
	return _answer;

	async function _directCallChain() {
	// Run module guard
	const modulePath = modulePathFor(path);
	const guardFn = await _resolveGuard(modulePath);
	if (guardFn) {
		if (!userExplicit) {
			throw new Error(
				`[svelte-realtime] '${path}' has a guard but .load() was called without a user.\n` +
				`  Pass it explicitly:    stream.load(platform, { user: locals.user })\n` +
				`  Or opt into anonymous: stream.load(platform, { user: null })\n` +
				`  See: https://svti.me/ssr`
			);
		}
		await _runGuard(guardFn, ctx);
	}

	if (/** @type {any} */ (fn).__isStream) {
		const argsSchema = /** @type {any} */ (fn).__streamArgs;
		if (argsSchema) {
			const result = _validate(argsSchema, args);
			if (!result.ok) {
				const err = new LiveError('VALIDATION', result.message);
				/** @type {any} */ (err).issues = result.issues;
				throw err;
			}
			args = Array.isArray(result.data) ? result.data : args;
		}

		const streamFilter = /** @type {any} */ (fn).__streamFilter;
		let topic;
		let result;
		try {
			if (streamFilter && !_passed(await streamFilter(ctx, ...args))) {
				const code = _getAuthenticatedId(ctx) !== null ? 'FORBIDDEN' : 'UNAUTHENTICATED';
				throw new LiveError(code, code === 'UNAUTHENTICATED' ? 'Authentication required' : 'Access denied');
			}
			if (/** @type {any} */ (fn).__isGated) {
				const predicate = /** @type {any} */ (fn).__gatePredicate;
				// Await for parity with the wire-level path: an async predicate
				// that returns `false` would otherwise produce a truthy Promise
				// here and be treated as "allow". Runs after `__streamFilter` so
				// an unauthorized caller never learns the gate's verdict.
				if (!_passed(await predicate(ctx, ...args))) return null;
			}
			// Resolve the topic once so BOTH the loader-error handler and the
			// redaction fail-closed handler below can pass it to onError. (The
			// redact catch previously referenced an out-of-scope `topic`, throwing a
			// ReferenceError instead of failing closed.) Resolution errors are
			// swallowed - a best-effort label for onError.
			try {
				const rawTopic = /** @type {any} */ (fn).__streamTopic;
				topic = typeof rawTopic === 'function' ? _callTopicFn(rawTopic, ctx, args, false) : rawTopic;
			} catch {}
			const family = topicFamily(topic);
			if (family && !matchesFamily(fn, family)) throw new LiveError('VALIDATION', 'Stream policy conflicts with its topicMetadata family');
			try {
				_assertRegistrationRevision(registrationRevision);
				result = await fn(ctx, ...args);
			} catch (err) {
				_report(fn, '__streamOnError', err, ctx, topic);
				throw err;
			}
		} finally {
			// The filter's admissions belong to this load: a loader skipped by a
			// wrapper (such as a rate limiter) leaves them, so drop them here.
			_endStreamAdmissions(ctx);
		}
		const initTransform = /** @type {any} */ (fn).__streamTransform;
		if (initTransform && result != null) {
			// Match the WS subscribe path: paginated responses transform .data only.
			if (result && typeof result === 'object' && !Array.isArray(result) && 'data' in result && 'hasMore' in result) {
				result = { ...result, data: _applyInitTransform(initTransform, result.data) };
			} else {
				result = _applyInitTransform(initTransform, result);
			}
		}
		// PII redaction on the resume/unchanged egress, after transform. Mirrors
		// the paginated-vs-whole split above. Fail-closed: a throwing redactor
		// nulls the data rather than returning un-redacted resume payload.
		let wireTopic = topic;
		try { if (typeof topic === 'string') wireTopic = _resolveSurfaceTopic(/** @type {any} */ (fn).__streamScope, ctx.tenantId, topic); } catch {}
		const redactor = result == null ? null : _loadRedactor(fn, wireTopic);
		if (redactor) {
			try {
				if (result && typeof result === 'object' && !Array.isArray(result) && 'data' in result && 'hasMore' in result) {
					result = { ...result, data: redactor.redact(result.data) };
				} else {
					result = redactor.redact(result);
				}
			} catch (err) {
				_report(redactor, 'onError', err, ctx, topic);
				if (result && typeof result === 'object' && !Array.isArray(result) && 'data' in result && 'hasMore' in result) result = { ...result, data: null };
				else result = null;
			}
		}
		return result;
	}

	_assertRegistrationRevision(registrationRevision);
	return _handlerOf(fn)(ctx, ...args);
	}
}

/**
 * Ready-made message hook. Re-export from hooks.ws.js for zero-config
 * RPC routing.
 *
 * First call per platform installs the framework's publish wrap via
 * `_ensureWrap` (idempotent), so apps that wire `setBus(bus)` and
 * re-export `message` but never call `_activateDerived` /
 * `setCronPlatform` themselves still get cluster routing on first
 * RPC. Subsequent calls are no-ops on the wrap path. Without a bus,
 * the wrap's per-publish overhead is one function call plus a
 * `Map.has` check on an empty Map - well below noise.
 *
 * Signature matches the adapter's message hook exactly.
 *
 * @param {any} ws
 * @param {{ data: ArrayBuffer, platform: import('svelte-adapter-uws').Platform }} ctx
 */
export function message(ws, { data, platform, msg }) {
	if (!_ensureWrap(platform, ws, true)) return;
	// Protocol-compat signal: a client advertises its baked protocol version once on
	// connect as { type: 'proto', v }. When serverProtocolVersion is configured,
	// intercept it here and return (it never reaches handleRpc). `msg` is the
	// adapter's forwarded parse of a control frame whose type matched none of the
	// adapter's own; undefined on an older adapter / binary / parse-miss, in which
	// case a proto frame simply falls through to handleRpc (which returns false).
	if (_maybeHandleProto(ws, msg, platform)) return;
	_handleRpc(ws, data, platform, _defaultMessagePolicy.options);
}

/**
 * Run the `platform` option of `createMessage`. Rows are projected before the
 * wrapper gets them, so a bus it adds relays nothing raw.
 * @param {(platform: any) => any} option @param {any} platform
 */
function _callPlatformOption(option, platform) {
	const wrapped = option(platform);
	if (!wrapped || wrapped === platform || typeof wrapped !== 'object') return wrapped;
	linkPlatformCapabilities(wrapped, platform);
	const p = _projectWrapper(wrapped);
	if (_IS_DEV) for (const derived of new Set([wrapped, p])) _linkLifecyclePlatform(derived, platform);
	return p;
}

/**
 * Create a custom message hook with options baked in.
 *
 * @param {{ platform?: (p: import('svelte-adapter-uws').Platform) => import('svelte-adapter-uws').Platform, beforeExecute?: (ws: any, rpcPath: string, args: any[]) => Promise<void> | void, onError?: (path: string, error: unknown, ctx: any) => void, onJsonMessage?: (ws: any, msg: any, platform: import('svelte-adapter-uws').Platform) => void, maxJsonDepth?: number, onUnhandled?: (ws: any, data: ArrayBuffer, platform: import('svelte-adapter-uws').Platform) => void }} [options]
 * @returns {(ws: any, ctx: { data: ArrayBuffer, msg?: any, platform: import('svelte-adapter-uws').Platform }) => void | Promise<void>}
 */
export function createMessage(options) {
	if (!options) return message;

	const { platform: transformPlatform, beforeExecute, onError, onJsonMessage, onUnhandled } = options;
	_checkDepth('createMessage: maxJsonDepth', options.maxJsonDepth);
	const maxJsonDepth = options.maxJsonDepth || _DEFAULT_MAX_ENVELOPE_DEPTH;

	/** @type {any} */
	const rpcOpts = {};
	if (beforeExecute) rpcOpts.beforeExecute = beforeExecute;
	if (onError) rpcOpts.onError = onError;
	Object.freeze(rpcOpts);

	function customMessage(ws, ctx) {
		const { data, platform } = ctx;
		// `msg` is forwarded by svelte-adapter-uws when it JSON-parsed the
		// frame for control-message routing but no control type matched.
		// Undefined on older adapter versions / binary / prefix-miss / parse-
		// fail / non-object. See svelte-adapter-uws MessageContext docs.
		const forwardedMsg = /** @type {any} */ (ctx).msg;
		// Install the framework's publish wrap on the platform (idempotent
		// per platform). After this returns, `platform.publish` is
		// `derivedPublish`, which is the single bus-routing site for the
		// whole framework. Done BEFORE any transform callback so the
		// callback sees the wrapped publish path (correct ordering for
		// non-bus transforms like metrics instrumentation; double-wrap
		// detected and warned for legacy bus.wrap callbacks).
		if (!_ensureWrap(platform, ws, true)) return;
		let p;
		if (transformPlatform) {
			// Dev-only nudge: a `platform` callback against an
			// already-activated platform with a process-wide bus wired
			// almost always means a legacy `(p) => bus.wrap(p)` callback
			// is layered on top of `derivedPublish`'s inner bus.wrap,
			// which double-relays every RPC publish. Warn once per
			// process; users with a non-bus transform (e.g. metrics
			// instrumentation) can ignore.
			if (_IS_DEV
				&& !state.manualPlatformCallbackWarnFired
				&& _getBus()
			) {
				state.manualPlatformCallbackWarnFired = true;
				console.warn(
					"[svelte-realtime] createMessage({ platform: callback }) is redundant when `setBus(...)` is wired: " +
					"the framework already routes ctx.publish through the bus, so a manual `bus.wrap(p)` callback double-relays every RPC publish to other replicas. " +
					"Drop the `platform` option to fix. If your callback does a non-bus transform (e.g. metrics) you can ignore this warning.\n" +
					"  See: https://svti.me/cluster-relay"
				);
			}
			p = _callPlatformOption(transformPlatform, platform);
		} else {
			p = platform;
		}
		// Protocol-compat signal: when serverProtocolVersion is configured, intercept
		// { type: 'proto', v } here before handleRpc / onJsonMessage so the signal
		// works on the custom-hook (cluster / rate-limited) path too. When unset, let
		// application-level { type: 'proto' } frames pass through to onJsonMessage.
		if (_maybeHandleProto(ws, forwardedMsg, p)) return;
		const handled = _handleRpc(ws, data, p, rpcOpts);
		if (handled) return;
		// A strict range mismatch contains custom JSON/plugin dispatch too. RPCs
		// above receive their typed PROTOCOL_MISMATCH response; untyped custom
		// envelopes are dropped after the same one-shot system notice.
		if (_protocolRejection(ws, p)) return;

		// JSON-envelope dispatch. Plugin-layer frames (cursor `{type:'cursor',...}`,
		// future presence-snapshot, typing indicators, etc.) reach a single
		// callback with the parsed value, so user wiring doesn't re-parse on
		// every frame.
		//
		// Two-tier lookup:
		// 1) Fast path - if the adapter already parsed for control routing,
		//    use the forwarded `msg` directly (one parse total).
		// 2) Fallback - if the adapter didn't forward (older adapter version,
		//    frame > 8 KiB, or first byte not `{"ty`), parse here.
		//
		// `exceedsEnvelopeDepth` mirrors `handleRpc`'s defense-in-depth against
		// host walkers; deeper-than-cap envelopes fall through to `onUnhandled`
		// with raw bytes so callers can log without crashing.
		//
		// The adapter's `maxPayloadLength` (default 1 MB) already bounds the
		// bytes `JSON.parse` ever sees - no separate size cap needed here.
		if (onJsonMessage) {
			/** @type {any} */
			let dispatchMsg;
			if (forwardedMsg !== undefined && forwardedMsg !== null && typeof forwardedMsg === 'object') {
				if (!exceedsEnvelopeDepth(forwardedMsg, maxJsonDepth)) {
					dispatchMsg = forwardedMsg;
				}
				// Adapter forwarded an envelope but depth busted -> skip fallback
				// (re-parsing the same bytes would produce the same too-deep object).
			} else if (data instanceof ArrayBuffer && data.byteLength >= 2) {
				const bytes = new Uint8Array(data);
				if (bytes[0] === 0x7B /* '{' */) {
					try {
						const parsed = JSON.parse(textDecoder.decode(data));
						if (parsed !== null && typeof parsed === 'object' && !exceedsEnvelopeDepth(parsed, maxJsonDepth)) {
							dispatchMsg = parsed;
						}
					} catch { /* fall through to onUnhandled */ }
				}
			}
			// What the callback returns goes back to the adapter, which contains
			// a rejected promise as it contains a throw: one report, and only
			// this connection is closed.
			if (dispatchMsg !== undefined) return onJsonMessage(ws, dispatchMsg, p);
		}

		if (onUnhandled) return onUnhandled(ws, data, p);
	}
	_messagePolicies.set(customMessage, { options: rpcOpts, transform: transformPlatform || null });
	return customMessage;
}
