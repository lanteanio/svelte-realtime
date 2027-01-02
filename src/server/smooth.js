// @ts-check
import { live } from '../server.js';
import { monotonicNow, wallEpoch, setTimer, clearTimer, setImmediateTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { reportDeploymentFault, reportUnsharedState } from './deployment-error.js';
import { _beginGuardedSubscribe, _endGuardedSubscribe, _cancelGuardedSubscribe, _undoUnguardedSubscribe, _forgetGuardedTopic, _subscribeAnswer, _denialCode } from './subscribe-gate.js';
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { _setResponseFence } from './response-fence.js';
import { _subscribeTracked, releaseSubscription } from './membership.js';
import { _getSurfaceIdentityKey, _sharedParticipantKeyFromAuthKey } from './identity.js';
import { _resolveSurfaceTopic, _stripTenantTopic, _topicInTenant, _validateScope, _isSharedTopic, _sharedTopic, _assertLogicalSharedTopic, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _isTenancyEnabled } from './tenant.js';
import { createInterestState, targetDelayMs } from './interest.js';
import { cellRange, MAX_CELL_BLOCK } from './spatial.js';
import { createLagComp, rayCircleHit, rayAabbHit } from './lagcomp.js';
import { createRttTracker } from './rtt.js';
import { createMonotonicClock } from './monoclock.js';
import { _runGuard, _executeIngressRpc, _registerSmoothSyncHandler, _acceptsIngressRpcBinding, _readIngressData, _smoothSyncOrder } from './dispatch.js';
import { _platformSource } from './ctx.js';
import { adapterPackage, getPlatformCapabilities } from './platform-contract.js';
import { _validPathRe } from './validate.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _IS_DEV } from './env.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import { _assertPlainOption, _dropResult, _plainValue } from './plain-value.js';
import { state as _serverState, _closedWs as _smoothClosedWs } from './state.js';
import { _checkOptionNames } from './option-names.js';
import { _report } from './reporter.js';

// Seam: the shared topic-fn resolver (_callTopicFn) stays in server.js (used by
// several live.* families); smooth registration reaches it through this, set at
// init (mirrors installCrdt).
let _callTopicFn;
export function installSmooth(seams) {
	_callTopicFn = seams.callTopicFn;
}

// --- Smoothed entities: prediction-friendly authoritative state ---
//
// `live.smooth()` declares a topic of server-authoritative entities whose
// owners predict their own input client-side. The server is the only writer
// of entity state: clients send COMMANDS (id-stamped input samples over a
// lossy volatile send), a per-topic tick drains them in arrival order through
// the app's shared `apply(state, command, ctx)`, and every drained owner gets
// an acknowledgement carrying the id of its last applied command plus the
// authoritative state - the client's reconciliation basis. Broadcast updates
// ride a reserved wire topic so the binary codec engages by prefix; with echo
// suppression on (the default) an owner's own commanded updates are excluded
// from the broadcast - the acknowledgement IS the owner's copy. Motion from
// `onMissing` produces no acknowledgement and is never excluded: the owner
// learns about server-side movement from the broadcast like everyone else.
//
// The heavy machinery (the authority, the wire codec, the topic prefix) lives
// in the adapter and is loaded lazily on first use: registration stays
// synchronous and apps that never declare a smooth export never resolve the
// module. The loader is also the version gate - an adapter without the smooth
// plugin fails with an actionable error, not a resolution crash at boot.

/** @type {{ createSmoothAuthority: Function, createSmoothWireCodec: Function, SMOOTH_TOPIC_PREFIX: string } | null} */
let _smoothRuntime = null;
/** @type {Promise<any> | null} */
let _smoothRuntimePromise = null;

// The specifier is assembled at runtime and the import carries @vite-ignore:
// defer loading the plugin until first use and let Node resolve it natively.
const _SMOOTH_PLUGIN_SPECIFIER = adapterPackage + '/plugins/smooth';

// The specifier actually imported. Equals the canonical constant in production;
// a test repoints it (see _setSmoothSpecifierForTest) to exercise the load-failure
// path against a real, rejecting resolution.
let _smoothSpecifier = _SMOOTH_PLUGIN_SPECIFIER;

// Whether the client->server binary command ingress route has been registered
// with the adapter (once per process). The route is global (keyed by the smooth
// command kind on the adapter's global ingress registry), so one registration
// serves every smooth topic; the per-topic destination rides each client's
// `ingress-bind`. Registered when the runtime resolves - and the runtime load is
// warmed eagerly at declaration (see the export builder) so the route is armed
// before any client binds.
let _ingressRouteRegistered = false;
let _smoothV2 = false;
const _smoothViewId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** @param {any} value */
function _validView(value) {
	return typeof value === 'string' && _smoothViewId.test(value);
}

// The command handlers `live.smooth()` creates, mapped to their declared topic
// argument arity (`argCount`). The binary command route runs a handler only
// when it is in this map and the bind target's room array matches its arity:
// the bind target is client input, so neither the path spelling nor extra room
// elements may steer or spoof the batch argument.
/** @type {WeakMap<Function, number>} */
const _smoothCommandArity = new WeakMap();

const _smoothCenterArity = new WeakMap();
const _smoothActionArity = new WeakMap();

/** @param {WeakMap<Function, number>} handlers */
function _acceptSmoothOperation(handlers) {
	return (/** @type {any} */ fn, /** @type {any[]} */ args) => {
		const expectedArity = handlers.get(fn);
		if (expectedArity === undefined) {
			_refuseCommandFrame('handler');
			return false;
		}
		if (args.length - 1 !== expectedArity) {
			_refuseCommandFrame('target');
			return false;
		}
		return true;
	};
}
const _acceptSmoothCommand = _acceptSmoothOperation(_smoothCommandArity);
const _acceptSmoothCenter = _acceptSmoothOperation(_smoothCenterArity);
const _acceptSmoothAction = _acceptSmoothOperation(_smoothActionArity);

// Refused binary command frames are reported at most once a minute per reason
// per process, with that reason's count since its previous report: a burst of
// one reason cannot flood the log or hide another reason's count. The report
// names the reason only; the path and room are client input.
const _REFUSED_REPORT_INTERVAL_MS = 60000;
/** @type {Map<string, { count: number, reportedAt: number }>} */
const _refusedByReason = new Map();

/** @param {'target' | 'connection' | 'options' | 'depth' | 'platform' | 'handler'} reason */
function _refuseCommandFrame(reason) {
	let bucket = _refusedByReason.get(reason);
	if (bucket === undefined) {
		bucket = { count: 0, reportedAt: -Infinity };
		_refusedByReason.set(reason, bucket);
	}
	bucket.count++;
	const at = monotonicNow();
	if (at - bucket.reportedAt < _REFUSED_REPORT_INTERVAL_MS) return;
	bucket.reportedAt = at;
	const refused = bucket.count;
	bucket.count = 0;
	emitOperationalEvent({
		source: 'svelte-realtime',
		component: 'server.smooth',
		event: 'smooth.command.frame-refused',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A binary smooth command frame was refused; nothing ran for it.',
		attributes: { reason, refused, help: 'https://svti.me/smooth' }
	});
}

/**
 * Register the smooth command ingress route with the adapter, if the loaded
 * runtime exposes the ingress surface (an adapter older than the ingress
 * feature simply lacks it, and the client then stays on the JSON command path -
 * no ack, no binary, no loss). Decode turns a `0x03` payload back into the
 * `Array<{id,cmd}>` batch. Joined local commands without hooks or application
 * policies can enqueue synchronously under ordinary RPC occupancy limits.
 * Delegated and guarded calls use the full volatile handler chain. Both paths
 * check ownership and unpack commands before enqueueing. The bind
 * target is client input; anything but a smooth command handler runs nothing,
 * and no refusal is answered on the wire.
 * @param {any} rt - the loaded adapter smooth plugin module
 */
function _registerSmoothIngress(rt) {
	if (_ingressRouteRegistered || !rt) return;
	if (rt.features?.ingressBind !== true || typeof rt.registerIngress !== 'function' ||
		typeof rt.decodeSmoothCommandBatch !== 'function' ||
		typeof rt.SMOOTH_COMMAND_CAPABILITY !== 'string') return;
	_ingressRouteRegistered = true;
	rt.registerIngress(rt.SMOOTH_COMMAND_CAPABILITY, {
		bind(ws, target, platform) {
			// Keep v1 target/arity diagnostics at dispatch, including lazy routes.
			const room = Array.isArray(target?.room) ? target.room : [];
			return _acceptsIngressRpcBinding(ws, platform, [...room, null]);
		},
		decode: (payload, schemaVersion) => rt.decodeSmoothCommandBatch(payload, schemaVersion),
		route: (ws, target, batch, platform) => _routeSmoothIngress(ws, target, batch, platform, 'command')
	});
	// The older experimental v2 codec lacks application-defined actions.
	// Negotiate only the complete interface, never the older opcode set.
	if (typeof rt.smoothCommandV2IngressCodec !== 'function' || typeof rt.SMOOTH_COMMAND_V2_CAP !== 'string' ||
		typeof rt.CMD_OP_ACTION !== 'number') return;
	rt.registerIngress(rt.SMOOTH_COMMAND_V2_CAP, rt.smoothCommandV2IngressCodec({
		bind(ws, target, platform) {
			return typeof target?.path === 'string' && _validPathRe.test(target.path) &&
				target.path.endsWith('/__smooth/command') && Array.isArray(target.room) &&
				_validView(target.binding) && _validView(target.view) &&
				_acceptsIngressRpcBinding(ws, platform, [...target.room, null]);
		},
		onBatch: (ws, target, msg, platform) => {
			const src = msg.entries;
			const len = src.length;
			const batch = new Array(len);
			for (let i = 0; i < len; i++) {
				const entry = src[i];
				batch[i] = { id: entry.id, cmd: entry.input };
			}
			const lastId = len > 0 ? batch[len - 1].id : undefined;
			_routeSmoothIngress(ws, target, batch, platform, 'command', true, lastId);
		},
		onCenter: (ws, target, msg, platform) => _routeSmoothIngress(ws, target, { x: msg.x, y: msg.y }, platform, 'center', true, null),
		onCenterClear: (ws, target, _msg, platform) => _routeSmoothIngress(ws, target, null, platform, 'center', true, null),
		onAction: (ws, target, msg, platform) => _routeSmoothIngress(ws, target, msg.data, platform, 'action', true, null)
	}));
	_smoothV2 = true;
}

/** @param {any} ws @param {any} target @param {any} value @param {any} platform
 * @param {'command' | 'center' | 'action'} op @param {boolean} [v2] @param {any} [lastId] */
function _routeSmoothIngress(ws, target, value, platform, op, v2 = false, lastId) {
	if (!ws || typeof target?.path !== 'string' || !_validPathRe.test(target.path) ||
		(target.room !== undefined && !Array.isArray(target.room)) ||
		(target.view !== undefined && !_validView(target.view)) ||
		(v2 && (!target.path.endsWith('/__smooth/command') || !_validView(target.view) || !_validView(target.binding)))) {
		_refuseCommandFrame('target');
		return;
	}
	const path = op === 'command' ? target.path : target.path.slice(0, -'command'.length) + op;
	const accepts = op === 'command' ? _acceptSmoothCommand : op === 'center' ? _acceptSmoothCenter : _acceptSmoothAction;
	const room = target.room;
	let args;
	if (room === undefined || room.length === 0) {
		args = [value];
	} else if (room.length === 1) {
		args = [room[0], value];
	} else {
		args = new Array(room.length + 1);
		for (let i = 0; i < room.length; i++) args[i] = room[i];
		args[room.length] = value;
	}
	const meta = v2 ? { view: target.view, binding: target.binding, platform, id: lastId }
		: target.view ? { view: target.view } : undefined;
	const refused = _executeIngressRpc(ws, platform, path, args, accepts, meta);
	if (refused !== null) _refuseCommandFrame(refused);
}

function _loadSmoothRuntime() {
	if (_smoothRuntime) return Promise.resolve(_smoothRuntime);
	if (!_smoothRuntimePromise) {
		// Capture the promise locally: if `_setSmoothRuntime` swaps the runtime
		// while this import is in flight, the late settlement must not clobber
		// the injected module - both handlers check that this promise is still
		// the live one before touching shared state.
		const p = import(/* @vite-ignore */ _smoothSpecifier).then(
			(mod) => {
				if (_smoothRuntimePromise !== p) {
					return _smoothRuntime !== null ? _smoothRuntime : mod;
				}
				_smoothRuntime = /** @type {any} */ (mod);
				_registerSmoothIngress(_smoothRuntime);
				return mod;
			},
			(err) => {
				if (_smoothRuntimePromise !== p) {
					if (_smoothRuntime !== null) return _smoothRuntime;
				} else {
					_smoothRuntimePromise = null;
				}
				throw _smoothLoadError(err);
			}
		);
		_smoothRuntimePromise = p;
	}
	return _smoothRuntimePromise;
}

/**
 * Missing plugin imports report an installation fault. Keep other failures
 * and their causes on the server.
 * @param {any} err
 * @returns {Error}
 * @internal exported for tests
 */
export function _smoothLoadError(err) {
	let code;
	try { code = err?.code; } catch {}
	if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
		return reportDeploymentFault('smooth-plugin', new LiveError(
			'INTERNAL_ERROR',
			'live.smooth() could not load the smooth plugin. Check the svelte-adapter-uws installation.'
		));
	}
	return new Error('live.smooth() failed to load the adapter smooth plugin', { cause: err });
}

/**
 * Test seam: inject a smooth runtime module (or null to restore the lazy
 * loader). Lets the orchestration be exercised against a scripted authority
 * without resolving the adapter subpath.
 * @param {any} mod
 */
export function _setSmoothRuntime(mod) {
	_smoothRuntime = mod;
	_smoothRuntimePromise = null;
	_registerSmoothIngress(mod);
}

/**
 * Test seam: repoint the lazily-imported plugin specifier (or pass null to
 * restore the default). Lets the load-failure path be exercised against a real
 * rejecting resolution without depending on the installed adapter version.
 * @param {string | null} spec
 * @internal
 */
export function _setSmoothSpecifierForTest(spec) {
	_smoothSpecifier = spec == null ? _SMOOTH_PLUGIN_SPECIFIER : spec;
	_smoothRuntime = null;
	_smoothRuntimePromise = null;
}

/**
 * Per-topic smooth records: the authority, its codec, the owning platform,
 * and the demand-armed tick timer. Created on first sync/command for a
 * topic, deleted once the last entity leaves.
 * @type {Map<string, { name: string, wireTopic: string, authority: any, codec: any, platform: any, tickMs: number, noEcho: boolean, timer: any }>}
 */
export const _smoothTopics = new Map();

/** Literal logical topics and the declaration configs that reserve them. */
export const _smoothLiteralTopics = new Map();

/** Bound the number of recently departed players retained for reconnects. */
const _SMOOTH_LC_INACTIVE_CAP = 1024;

/**
 * Window over which re-syncs are counted (see `_SMOOTH_SYNC_MAX_PER_WINDOW`).
 * The sync reply's roster costs O(catalog) to build AND serialize, and the RPC
 * has no transport-level rate limit, so an unthrottled stream of ~60-byte sync
 * frames is a large work-per-byte asymmetry against a populated topic.
 */
const _SMOOTH_RESYNC_WINDOW_MS = 1000;

/**
 * Hard ceiling on re-syncs per IDENTITY per window. Past this many syncs in one
 * window the RPC is refused instead of answered.
 *
 * Sized for legitimate bursts, not for steady state: a client syncs on join and
 * on reconnect, so several in a second is a flapping network (fine), while a
 * sustained stream is a flood (refused).
 *
 * SCOPE, stated honestly: the key is `_getIdentityKey`, so an AUTHENTICATED user
 * shares one allowance across all their sockets and tabs - a real global cap for
 * that user. An ANONYMOUS connection gets a per-socket guest key, so this bounds
 * a socket, not an attacker: N sockets buy N allowances. It removes the trivial
 * single-socket flood and raises the cost of the rest; it is not a substitute for
 * `live.rateLimit` or a connection cap on an app that allows anonymous smooth
 * topics. The work-per-byte asymmetry itself is inherent to answering a re-sync.
 */
const _SMOOTH_SYNC_MAX_PER_WINDOW = 5;

/**
 * Carry unexpired sync-rate windows briefly across empty-room teardown so
 * rapid join/leave cycles cannot bypass `_SMOOTH_SYNC_MAX_PER_WINDOW`.
 * Bounded and pruned lazily; closed sockets delete their rate before forget.
 * @type {Map<string, { windowStart: number, count: number }>}
 */
const _SMOOTH_CARRIED_SYNC_RATE_CAP = 4096;
const _smoothCarriedSyncRates = new Map();

function _smoothCarrySyncRates(rec) {
	if (!rec.syncRate || rec.syncRate.size === 0) return;
	const now = wallEpoch();
	let swept = false;
	for (const [identity, entry] of rec.syncRate) {
		const elapsed = now - entry.windowStart;
		if (elapsed < 0 || elapsed >= _SMOOTH_RESYNC_WINDOW_MS) continue;
		const carriedKey = rec.name + '\u0000' + identity;
		if (!_smoothCarriedSyncRates.has(carriedKey) && _smoothCarriedSyncRates.size >= _SMOOTH_CARRIED_SYNC_RATE_CAP) {
			if (!swept) {
				swept = true;
				for (const [k, existing] of _smoothCarriedSyncRates) {
					const age = now - existing.windowStart;
					if (age >= _SMOOTH_RESYNC_WINDOW_MS || age < 0) _smoothCarriedSyncRates.delete(k);
				}
			}
			while (_smoothCarriedSyncRates.size >= _SMOOTH_CARRIED_SYNC_RATE_CAP) {
				_smoothCarriedSyncRates.delete(_smoothCarriedSyncRates.keys().next().value);
			}
		}
		_smoothCarriedSyncRates.set(carriedKey, entry);
	}
}

function _smoothPruneSyncRate(rec, key, force) {
	if (!rec.syncRate) return;
	if (force) {
		rec.syncRate.delete(key);
		return;
	}
	const entry = rec.syncRate.get(key);
	if (entry !== undefined) {
		const elapsed = wallEpoch() - entry.windowStart;
		if (elapsed >= _SMOOTH_RESYNC_WINDOW_MS || elapsed < 0) rec.syncRate.delete(key);
	}
}

/**
 * The reserved wire-topic prefix (`__smooth:`), captured from the loaded
 * runtime so the cluster relay handlers - which receive the wire topic, not the
 * bare name - can resolve a record back through `_smoothTopics` by stripping it.
 * Resolving through the single topics map (rather than a second index) keeps the
 * relay path correct across HMR, which clears and rebuilds `_smoothTopics`.
 * @type {string | null}
 */
let _smoothPrefix = null;

/** Resolve the live record for a reserved wire topic, or undefined. */
function _smoothRecByWire(wireTopic) {
	if (_smoothPrefix !== null && wireTopic.startsWith(_smoothPrefix)) {
		return _smoothTopics.get(wireTopic.slice(_smoothPrefix.length));
	}
	return undefined;
}

/**
 * The reserved cell-topic prefix (`__smoothcell:`), captured beside
 * `_smoothPrefix` so the cluster relay handler can resolve an inbound CELL
 * frame back to its record. Cell topics are `<prefix><name>#<cellKey>`.
 * @type {string | null}
 */
let _smoothCellPrefix = null;

/**
 * Resolve a relayed cell wire topic to its live record, or null.
 * The cell key follows the LAST '#' (a cell key is `<cx>,<cy>` or `all`, never
 * containing '#', while a topic name may).
 */
function _smoothCellRecByWire(wireTopic) {
	if (_smoothCellPrefix === null || !wireTopic.startsWith(_smoothCellPrefix)) return null;
	const hash = wireTopic.lastIndexOf('#');
	if (hash <= _smoothCellPrefix.length || hash === wireTopic.length - 1) return null;
	const rec = _smoothTopics.get(wireTopic.slice(_smoothCellPrefix.length, hash));
	if (rec === undefined || rec.cells === null || !wireTopic.startsWith(rec.cells.prefix)) return null;
	return rec;
}

/**
 * Cluster coordinators (`platform.smooth`) whose inbound relay handlers have
 * been wired. One registration per coordinator for the process lifetime: the
 * handlers dispatch by wireTopic to the live record. WeakSet so a replaced
 * coordinator is collectable.
 */
const _smoothClustersWired = new WeakSet();

// Client ingress never forwards an empty batch. Reserve that shape with a
// distinct identity for a server wake, without creating a player or an ack.
const _SMOOTH_WAKE = '\0wake';

/** How long an entity waits without an owner for an older tab to rejoin. */
const _SMOOTH_HANDOVER_MS = 5000;

/** How often the older tabs are prompted again meanwhile. */
const _SMOOTH_HANDOVER_PROMPT_MS = 1000;

/** Check ownership again after each missed reply, through the default 10 s lease. */
const _SMOOTH_SYNC_TIMEOUT_MS = 2000;
const _SMOOTH_SYNC_WINDOW_MS = 12000;

/**
 * How often the owner refreshes its ownership lease from the tick. Comfortably
 * inside the coordinator's default 10s lease TTL so a renew survives a GC pause
 * plus a Redis blip; an app on a shorter lease should keep its tick active.
 */
const _SMOOTH_RENEW_MS = 3000;

/**
 * A coordinator that does not declare `ownershipVersion` speaks the pre-v1
 * contract: boolean lease results, no epochs, no lease duration. Its tenure
 * lasts until a renewal answers false, so it gets a duration no tick outlives.
 */
const _SMOOTH_PRE_V1_LEASE_MS = 2 ** 31 - 1;

/** Pre-v1 coordinators already warned about, once each. */
const _smoothPreV1Warned = new WeakSet();

/** Lease methods of each pre-v1 coordinator already reported for an answer that is not a boolean. */
const _smoothPreV1Refused = new WeakMap();

/**
 * The relay sequence a new record starts from. Neither v1 nor pre-v1 records
 * ever reuse a sequence another record of this process already relayed for a
 * topic: every tenure continues past this floor, and dropped or forgotten
 * records raise it for the next.
 */
let _smoothSeqFloor = 0;
let _smoothReloadGeneration = 0;

/** Sentinel resolving pending sync waiters dropped during a hot reload. */
const _SMOOTH_SYNC_DROPPED = Symbol('smooth.syncDropped');

/**
 * Default debounce for the owner's warm-handoff snapshot write (ms). At most
 * this much entity state is lost on an owner crash; one Redis write per topic
 * per interval while the topic is owned and non-empty. Overridable per topic
 * via `snapshotDebounceMs`.
 */
const _SMOOTH_SNAPSHOT_MS = 1000;

/**
 * How long a recovered-but-not-yet-rebound entity state is held (and re-persisted)
 * after a warm-handoff acquire. Past this window a still-absent client is treated
 * as departed: its pending state is dropped so the cache stays bounded and the
 * snapshot tracks the live roster.
 */
const _SMOOTH_PENDING_GRACE_MS = 30000;

/**
 * The outbound-queue window that scales a subscriber's `interest.budget` down.
 * Below LOW (the adapter pressure sampler's "notable queue" bar) the full budget
 * applies; at HIGH (the uWS default `maxBackpressure`, where the adapter starts
 * shedding frames outright) the budget floors at 1 - the innermost entity still
 * flows, and a socket this wedged is about to be degraded by the transport
 * anyway. Linear in between: congestion sheds the fringe first, smoothly,
 * instead of letting the transport drop arbitrary frames at the cliff.
 */
const _SMOOTH_BUDGET_BUFFERED_LOW = 65536;
const _SMOOTH_BUDGET_BUFFERED_HIGH = 1048576;

/**
 * Build the per-tick effective-budget reader for a topic with `interest.budget`
 * set: the configured ceiling, scaled by the subscriber socket's CURRENT
 * outbound queue depth. The read is per subscriber per tick (one native
 * `getBufferedAmount` getter - the same accessor the adapter's pressure sampler
 * walks); a platform whose sockets do not expose it (the deterministic sim, a
 * bare test double) reads as unbuffered and keeps the full budget, so the pure
 * relevancy pass stays deterministic wherever the transport is.
 * @param {any} rec @param {number} budget
 * @returns {(identity: string) => number | undefined}
 */
function _smoothBudgetOf(rec, budget) {
	return (identity) => {
		const ws = rec.registry.get(identity);
		if (ws === undefined) return budget;
		let buffered = 0;
		if (typeof ws.getBufferedAmount === 'function') {
			try { buffered = ws.getBufferedAmount(); } catch { buffered = 0; }
		}
		if (!(typeof buffered === 'number' && Number.isFinite(buffered)) || buffered <= _SMOOTH_BUDGET_BUFFERED_LOW) return budget;
		if (buffered >= _SMOOTH_BUDGET_BUFFERED_HIGH) return 1;
		const scale = 1 - (buffered - _SMOOTH_BUDGET_BUFFERED_LOW) / (_SMOOTH_BUDGET_BUFFERED_HIGH - _SMOOTH_BUDGET_BUFFERED_LOW);
		const b = Math.floor(budget * scale);
		return b >= 1 ? b : 1;
	};
}

/**
 * One-shot dev guard. When live.smooth() runs on a platform that does not
 * implement the binary wire (`publishWire`/`sendWire`), the tick degrades to
 * plain JSON frames: peers still see each other and per-subscriber interest
 * culling still applies (the relevancy walk is independent of the wire), but the
 * author is no longer excluded from its own echo on the shared broadcast path
 * (harmless - the client skips its own key) and frames are uncompacted JSON
 * instead of the binary encoding. Every published svelte-adapter-uws that carries
 * the smooth plugin also carries `publishWire`, so this only trips on a custom
 * transport that omits it or a bare test double - exactly where the silent
 * degrade is surprising. Fired once per process; the `_IS_DEV` gate short-circuits
 * the whole check in production (a single boolean read; a bundler that inlines
 * NODE_ENV drops it entirely), so the per-command path pays nothing.
 */
/** How many ticks pass between two broadcasts. @param {{ tickMs: number, broadcastHz?: number }} cfg */
function _broadcastEvery(cfg) {
	return cfg.broadcastHz
		? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(1000 / cfg.tickMs / cfg.broadcastHz)))
		: 1;
}

let _warnedLegacyFanout = false;

/** Test seam: re-arm the legacy-fan-out dev warning. @internal */
export function _resetSmoothFanoutWarning() {
	_warnedLegacyFanout = false;
}

function _warnLegacyFanout() {
	if (_warnedLegacyFanout) return;
	_warnedLegacyFanout = true;
	console.warn(
		'[svelte-realtime] live.smooth() is running on a platform without the binary wire (publishWire/sendWire). ' +
		'Smooth updates fall back to plain JSON frames: peers still see each other (interest culling still applies), but the ' +
		'author is not excluded from its own echo on the broadcast path and frames are uncompacted JSON. Use svelte-adapter-uws ' +
		'(or a platform that declares and implements publishWire/sendWire) for the binary smooth wire.\n  See: https://svti.me/smooth'
	);
}

/**
 * Right-to-erasure purge: drop every identity-keyed trace one user holds
 * across ALL smooth topics - the subscriber registry entry (identity -> ws;
 * its socket's RTT tracker rides along via the WeakMap, reachable only while
 * the registry still holds the ws), cross-instance surrogates for the
 * identity, the interest state (reported center = a literal user location,
 * LOD memory, send cadence, last relevancy), and the lag-comp movement-history
 * ring when the entity key IS the identity. Entities the app made are app data
 * the app removes through its own ops.
 *
 * The person's own entity leaves with their connection. On the server that
 * runs the room that connection may be a surrogate, which this purge drops, so
 * the entity goes with it. The person's own server sends a leave as well: a
 * command that reached the room between the two purges made the entity again,
 * and the leave follows it on the same channel.
 *
 * The tenant is part of the world name in tenant worlds and part of the
 * participant key in shared worlds. Equal IDs from other tenants survive.
 *
 * Returns the number of entries removed, for the forget cascade's per-surface
 * count. Called from the forget descriptor table.
 * @param {string | null} tenantId
 * @param {string} identity
 * @returns {number}
 */
export function _purgeSmoothUser(tenantId, identity) {
	let count = 0;
	const sharedIdentity = _sharedParticipantKeyFromAuthKey(tenantId, identity);
	if (_smoothCarriedSyncRates.size > 0) {
		for (const carriedKey of [..._smoothCarriedSyncRates.keys()]) {
			const sep = carriedKey.indexOf('\u0000');
			if (sep <= 0) continue;
			const topicName = carriedKey.slice(0, sep);
			const idKey = carriedKey.slice(sep + 1);
			if ((_isSharedTopic(topicName) && idKey === sharedIdentity)
				|| (_topicInTenant(tenantId, topicName) && idKey === identity)) {
				_smoothCarriedSyncRates.delete(carriedKey);
				count++;
			}
		}
	}
	for (const [name, rec] of _smoothTopics) {
		let targetKey;
		if (_isSharedTopic(name)) targetKey = sharedIdentity;
		else if (_topicInTenant(tenantId, name)) targetKey = identity;
		else continue;
		const surrogateSuffix = '\u0000' + targetKey;
		count += _smoothCancelHeldSync(rec, targetKey);
		if (rec.pendingJoins?.delete(targetKey)) count++;
		if (rec.entityPhase && !rec.authority.get(targetKey)) _releasePhase(rec, targetKey);
		if (!rec.authority?.get(targetKey) && rec.motion) _cancelSmoothMotion(rec, targetKey);
		// A live entity keeps its marker until it leaves, so its departure
		// still reaches viewers that only know it from a snapshot.
		if (rec.sleeping && !rec.authority?.get(targetKey) && rec.sleeping.delete(targetKey)) {
			rec.cells?.sleepers?.delete(targetKey);
			count++;
		}
		if (rec.pendingAcks?.delete(targetKey)) count++;
		if (rec.drainHolds && rec.drainHolds.delete(targetKey)) {
			count++;
			if (rec.drainHolds.size === 0) rec.drainHolds = null;
		}
		const cluster = rec.platform?.smooth;
		const handover = rec.handovers?.get(targetKey);
		const existingEntity = rec.authority?.get(targetKey);
		const orphan = existingEntity?.ws?.__smoothHandover || _isSmoothSurrogate(existingEntity?.ws);
		if (handover || orphan || rec.standby?.has(targetKey)) count++;
		_smoothCancelHandover(rec, targetKey);
		if (orphan) _smoothRemoveEntity(rec, targetKey, existingEntity.ws);
		_smoothClearStandby(rec, targetKey, true);
		if (orphan) {
			try { _smoothRelayRemove(rec, targetKey); } catch { /* publish failure */ }
		}
		rec.displaced?.delete(targetKey);
		if (rec.displaced?.size === 0) rec.displaced = null;
		const ws = rec.registry.get(targetKey);
		// Defensive like the interest/lagComp purges below: a record shape
		// missing the throttle map must not abort the rest of the erasure.
		const hadSyncRate = rec.syncRate ? rec.syncRate.delete(targetKey) : false;
		if (ws !== undefined) {
			_smoothUnregisterSocket(rec, targetKey);
			count++;
		} else if (hadSyncRate && !rec.authority?.get(targetKey)) {
			count++;
		}
		// A tab that is still joining sends the leave when it closes.
		if (cluster && (ws !== undefined || handover?.localEdge) && !_smoothOwnerValid(rec)
			&& !_smoothJoinPending(rec, targetKey) && typeof cluster.relayLeave === 'function') {
			try { cluster.relayLeave(rec.wireTopic, targetKey, cluster.instanceId, true); } catch { /* coordinator failure */ }
		}
		for (const key of rec.surrogates.keys()) {
			if (key.endsWith(surrogateSuffix)) {
				rec.surrogates.delete(key);
				count++;
			}
		}
		if (rec.interest) count += rec.interest.purgeIdentity(targetKey);
		if (rec.cells) {
			const c = rec.cells;
			const tabs = c.tabs.get(targetKey);
			if (tabs) for (const tab of tabs.values()) {
				// Count the bounds, subscription map and optional camera separately.
				count += tab.bounds ? 2 : 1;
				if (tab.center !== undefined) count++;
				_releaseCellTab(rec, tab);
			}
			if (c.lastPos.delete(targetKey)) count++;
			if (!rec.authority || rec.authority.get(targetKey) === undefined) {
				c.unplaced.delete(targetKey);
				c.currentCells.delete(targetKey);
				c.ids?.release(targetKey);
				if (c.groups) for (const group of c.groups.values()) {
					if (group.key === targetKey) { group.key = undefined; group.id = undefined; }
				}
				if (c.announced) {
					for (const [topic, keys] of c.announced) {
						keys.delete(targetKey);
						if (!keys.size) c.announced.delete(topic);
					}
				}
				const removedCell = c.entityCell.delete(targetKey);
				const removedEntry = c.entityEntry.delete(targetKey);
				if (removedCell || removedEntry) count++;
			}
		}
		if (rec.lagComp) {
			const held = rec.lagComp.size;
			rec.lagComp.remove(targetKey);
			count += held - rec.lagComp.size;
		}
		if (rec.lcState?.delete(targetKey)) count++;
		if (rec.lcDeparted?.delete(targetKey)) count++;
		if (rec.cfg?.snapshot && cluster) {
			// A snapshot that is still being read must not bring the state back.
			const operation = _smoothAcquisitions.get(cluster)?.get(rec.wireTopic);
			if (operation?.record === rec) (operation.erased ??= new Set()).add(targetKey);
			const recovered = rec.pendingSnapshot?.delete(targetKey) === true;
			if (recovered) count++;
			if ((recovered || (existingEntity !== undefined && rec.authority.get(targetKey) === undefined))
				&& _smoothOwnerValid(rec)) _smoothWriteSnapshot(rec, cluster);
		}
		// Without a handover the next tick or the closing page drops an empty room.
		if (handover && _smoothTopics.get(name) === rec && _smoothCanForget(rec, cluster)) _smoothForget(rec);
	}
	return count;
}

/** Test seam: clear every smooth record, pending sync, and armed tick. */
export function _resetSmooth() {
	for (const rec of _smoothTopics.values()) {
		_smoothClearHandovers(rec);
		rec.standby = null;
		rec.displaced = null;
		_clearCellTabs(rec);
		_smoothDetachSockets(rec);
		if (rec.timer !== null) clearTimer(rec.timer);
		if (rec.pendingSync) {
			// Settle any suspended sync so its handler resumes (and does not orphan
			// the async frame) instead of merely dropping the timer.
			for (const p of rec.pendingSync.values()) {
				if (p.timer !== null) clearTimer(p.timer);
				p.resolve(null);
			}
			rec.pendingSync.clear();
		}
		rec.joiningSockets = null;
	}
	for (const complete of [..._smoothActiveReleases]) complete();
	_smoothActiveReleases.clear();
	_smoothReleases = new WeakMap();
	_smoothAcquisitions = new WeakMap();
	_smoothTopics.clear();
	_smoothLiteralTopics.clear();
	_smoothCarriedSyncRates.clear();
	_smoothSeqFloor = 0;
	_refusedByReason.clear();
	_smoothFailureReports = new WeakMap();
}

/**
 * Drop every record for a hot reload: cancel armed ticks, raise the sequence
 * floor so later records (on both v1 and pre-v1) never reuse a relayed
 * sequence, settle pending sync waiters immediately, and demote and release
 * leases of owned records it drops.
 */
export function _smoothDropForReload() {
	_smoothReloadGeneration++;
	const dropped = [..._smoothTopics.values()];
	_smoothTopics.clear();
	for (let i = 0; i < dropped.length; i++) {
		const rec = dropped[i];
		rec.rearm = false;
		_smoothClearHandovers(rec);
		_clearCellTabs(rec, true);
		_smoothDetachSockets(rec);
		if (rec.timer !== null) { clearTimer(rec.timer); rec.timer = null; }
		if (rec.eventSeq > _smoothSeqFloor) _smoothSeqFloor = rec.eventSeq;
		for (const p of rec.pendingSync.values()) {
			if (p.timer !== null) clearTimer(p.timer);
			p.resolve(_SMOOTH_SYNC_DROPPED);
		}
		rec.pendingSync.clear();
		// Keep the identity reservations until all settled joins finish rollback.
		const cluster = rec.platform && rec.platform.smooth;
		const acquiring = Boolean(cluster && _smoothAcquisitions.get(cluster)?.get(rec.wireTopic)?.record === rec);
		if ((rec.owned || acquiring) && cluster) {
			rec._reloadOwned = true;
			if (rec.owned) {
				const epoch = rec.ownerEpoch;
				_smoothDemote(rec);
				if (typeof cluster.releaseOwner === 'function') _smoothReleaseOwner(rec, cluster, epoch);
			}
		}
	}
}

/**
 * Put records back after a failed hot reload. Prune sockets that closed while
 * records were detached, drop empty cluster records instead of stranding them,
 * advance every restored record (both v1 and pre-v1) past the sequence floor,
 * reset any stale renewal flag left behind while the record was out of the
 * map, and positively reacquire ownership before ticking for records that
 * owned their topic before reload.
 * @param {Iterable<[string, any]>} entries
 */
export function _smoothRestoreForReload(entries) {
	const now = monotonicNow();
	for (const [name, rec] of entries) {
		const wasOwned = rec._reloadOwned === true;
		rec._reloadOwned = false;
		const cluster = rec.platform && rec.platform.smooth;
		// Sockets that closed while this record was out of `_smoothTopics`
		// missed `_drainSmoothOnClose`; prune them before restoring.
		const standbyOnly = cluster && !wasOwned && rec.standby ? new Set() : null;
		if (standbyOnly) {
			for (const key of rec.standby.keys()) {
				if (!rec.registry.has(key)) standbyOnly.add(key);
			}
		}
		if (rec.standby) {
			for (const [key, set] of [...rec.standby]) {
				for (const ws of [...set]) {
					if (!_isSmoothSurrogate(ws) && _smoothClosedWs.has(ws)) set.delete(ws);
				}
				if (set.size === 0) rec.standby.delete(key);
			}
			if (rec.standby.size === 0) rec.standby = null;
		}
		const pendingEdgeHandovers = [];
		if (standbyOnly) {
			for (const key of standbyOnly) {
				if (_smoothHasLiveStandby(rec, key, null)) {
					if (!rec.displaced?.has(key)) pendingEdgeHandovers.push(key);
				} else {
					if (rec.displaced?.delete(key) && rec.displaced.size === 0) rec.displaced = null;
					if (typeof cluster.relayLeave === 'function') cluster.relayLeave(rec.wireTopic, key, cluster.instanceId);
				}
			}
		}
		for (const [key, ws] of [...rec.registry]) {
			if (!_smoothClosedWs.has(ws)) continue;
			_smoothUnregisterSocket(rec, key);
			if (rec.syncRate) rec.syncRate.delete(key);
			if (rec.interest) rec.interest.releaseSubscriber(key);
			if (rec.cells) _releaseCellSubs(rec, key);
			if (cluster && !wasOwned) {
				if (_smoothHasLiveStandby(rec, key, ws)) {
					if (!rec.displaced?.has(key)) pendingEdgeHandovers.push(key);
				} else {
					if (rec.displaced?.delete(key) && rec.displaced.size === 0) rec.displaced = null;
					if (typeof cluster.relayLeave === 'function') cluster.relayLeave(rec.wireTopic, key, cluster.instanceId);
				}
			}
		}
		if (rec.closeMembers) {
			for (const [ws, member] of rec.closeMembers) {
				if (_smoothClosedWs.has(ws)) {
					member.wire = false;
					for (const key of member.keys) {
						if (rec.cells) _releaseSpectator(rec, ws, key);
						const existing = rec.authority.get(key);
						if (existing?.ws === ws) {
							if (_smoothHasLiveStandby(rec, key, ws)) {
								rec.authority.ensure(key, { __smoothHandover: true }, existing.state);
								rec.pendingAcks.delete(key);
							} else {
								_smoothRemoveEntity(rec, key, ws);
								if (rec.syncRate) rec.syncRate.delete(key);
								if (!cluster) _smoothRelayRemove(rec, key);
							}
						}
					}
					member.keys.clear();
					member.joins = null;
					member.openViews = null;
					member.legacyJoined = false;
					member.pendingLeave = false;
					_smoothUntrack(rec, ws, member);
				} else {
					_smoothAttachSocket(rec, ws);
				}
			}
		}
		const pendingReloadHandovers = [];
		for (const { key } of rec.authority.catalog()) {
			const entity = rec.authority.get(key);
			if (!entity?.ws?.__smoothHandover) continue;
			if (_smoothHasLiveStandby(rec, key, null)) {
				const savedStandby = [...(rec.standby?.get(key) ?? [])];
				pendingReloadHandovers.push({ key, ws: entity.ws, state: entity.state, standby: savedStandby });
			} else {
				_smoothRemoveEntity(rec, key, entity.ws);
				if (rec.syncRate) rec.syncRate.delete(key);
				if (!cluster) _smoothRelayRemove(rec, key);
			}
		}
		if (_smoothCanForget(rec, cluster)) {
			_smoothDetachSockets(rec);
			continue;
		}
		rec.timer = null;
		rec.ownerRenewing = false;
		rec.lastRenew = now - _SMOOTH_RENEW_MS;
		rec.ownerGeneration++;
		if (rec.eventSeq < _smoothSeqFloor) rec.eventSeq = _smoothSeqFloor;
		_smoothTopics.set(name, rec);
		if (!cluster) {
			for (const h of pendingReloadHandovers) _smoothStartHandover(rec, h.key, h.ws, false, true);
			if (rec.pendingAcks.size) _flushSmoothAcks(rec);
			// Its timer went with the drop. One tick asks onTick again.
			if (rec.authority.size > 0) _armSmoothTick(rec);
		} else if (!wasOwned) {
			for (const key of pendingEdgeHandovers) {
				if (!rec.registry.has(key) && _smoothHasLiveStandby(rec, key, null) && !rec.displaced?.has(key)) {
					_smoothStartHandover(rec, key, null, true, true);
				}
			}
		}
		if (wasOwned && cluster && (rec.registry.size > 0 || rec.syncPending > 0 || pendingReloadHandovers.length > 0)) {
			_smoothAcquire(rec, cluster, true).then(ok => {
				if (_smoothTopics.get(name) !== rec) return;
				if (!ok || !_smoothOwnerValid(rec)) {
					for (const h of pendingReloadHandovers) _smoothClearStandby(rec, h.key, true);
					if (_smoothCanForget(rec, cluster)) _smoothForget(rec);
					return;
				}
				for (const h of pendingReloadHandovers) {
					if (rec.authority.get(h.key) !== undefined) continue;
					const liveStandby = h.standby.filter(ws => _isSmoothSurrogate(ws) || !_smoothClosedWs.has(ws));
					if (liveStandby.length === 0) continue;
					for (const ws of liveStandby) _smoothAddStandby(rec, h.key, ws);
					const sentinel = { __smoothHandover: true };
					rec.authority.ensure(h.key, sentinel, h.state);
					if (rec.cells) _trackCellEntity(rec.cells, h.key);
					rec.pendingJoins.add(h.key);
					_smoothStartHandover(rec, h.key, sentinel, false, true);
				}
				for (const [key, ws] of [...rec.registry]) {
					if (_smoothClosedWs.has(ws)) {
						_smoothUnregisterSocket(rec, key);
						if (rec.syncRate) rec.syncRate.delete(key);
						if (rec.interest) rec.interest.releaseSubscriber(key);
						if (rec.cells) _releaseCellSubs(rec, key);
						continue;
					}
					const observer = _smoothObserver(rec.cfg, key, name);
					if (observer === null || !_smoothOwnerValid(rec)) continue;
					if (observer || rec.authority.get(key) === undefined) {
						try {
							if (observer) _smoothRetirePlayer(rec, key);
							else _smoothEnsureJoined(rec, key, ws, _smoothSeed(rec, key, false));
							if (rec.pendingSnapshot !== null) rec.pendingSnapshot.delete(key);
							if (rec.cells && ws) _placeCellSubscriber(rec, key, ws, () => _smoothOwnerValid(rec));
						} catch { /* keep restoring remaining live subscribers */ }
					}
				}
				if (!_smoothOwnerValid(rec)) return;
				if (rec.authority.size > 0) _armSmoothTick(rec);
				else if (_smoothCanForget(rec, cluster)) _smoothForget(rec);
			}, () => {});
		}
	}
}

// Older adapters silently ignore unknown authority options. Check the requested
// behavior once per factory before accepting an explicit command budget.
const _smoothBudgetSupport = new WeakMap();
function _requireSmoothBudget(rt) {
	const factory = rt.createSmoothAuthority;
	let supported = _smoothBudgetSupport.get(factory);
	if (supported === undefined) {
		supported = false;
		try {
			const probe = factory({ apply: (state, command) => state + command, maxCommandsPerTick: 1 });
			probe.ensure('budget', {}, 0);
			probe.enqueue('budget', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
			const first = probe.drain().acks;
			const firstApplied = first.length === 1 && first[0].id === 1 && first[0].state === 1;
			const second = probe.drain().acks;
			supported = firstApplied && second.length === 1 && second[0].id === 2 && second[0].state === 2;
		} catch { /* unsupported authority contract */ }
		_smoothBudgetSupport.set(factory, supported);
	}
	if (!supported) {
		throw reportDeploymentFault('smooth-command-drain', new LiveError('INTERNAL_ERROR', 'live.smooth() maxCommandsPerTick requires an adapter with command drain limits; upgrade svelte-adapter-uws before enabling this option'));
	}
}

export function _smoothRecord(name, cfg, platform, rt, source = platform) {
	let rec = _smoothTopics.get(name);
	if (rec && rec.cfg !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
	if (rec === undefined) {
		if (cfg.maxCommandsPerTick !== undefined) _requireSmoothBudget(rt);
		const stampEventEntity = Boolean(cfg.interest && cfg.interest.cells);
		// Encode at the client edge, after wire.state.pack. A broken optional
		// encoder must leave the regular representation usable for this frame.
		const encode = cfg.encodeBinary;
		const codecOptions = encode === undefined ? undefined : {
			encodeBinary(state) {
				try {
					const bytes = encode(state);
					if (bytes === null || bytes instanceof Uint8Array) return bytes;
					if (typeof bytes?.then === 'function') Promise.resolve(bytes).catch(() => {});
					throw new TypeError('live.smooth() encodeBinary must return Uint8Array or null');
				} catch (error) {
					_smoothReportFailure(rec, error, false, 'encodeBinary');
					return null;
				}
			}
		};
		const useNumericCellIds = typeof rt.createEntityIdRegistry === 'function';
		const cellCodecOptions = useNumericCellIds
			? (codecOptions ? { ...codecOptions, numericIds: true } : { numericIds: true })
			: codecOptions;
		const broadcastEvery = _broadcastEvery(cfg);
		// Personal interest uses a single catalog and cadence for all viewers.
		const sharedCells = cfg.interest?.cells && !cfg.interest.perViewer;
		const phased = cfg.stagger && broadcastEvery > 1 && (!cfg.interest || sharedCells);
		const dense = phased && broadcastEvery <= 64;
		rec = {
			name,
			views: new WeakMap(),
			_cullCatalog: null,
			wireTopic: rt.SMOOTH_TOPIC_PREFIX + name,
			authority: rt.createSmoothAuthority({
				apply: _smoothApply(cfg.apply, stampEventEntity),
				onMissing: cfg.onMissing,
				queueCap: cfg.queueCap,
				maxCommandsPerTick: cfg.maxCommandsPerTick
			}),
			codec: rt.createSmoothWireCodec(codecOptions),
			platform,
			tickMs: cfg.tickMs,
			// Broadcast cadence gate (broadcastHz): entity updates go on the wire
			// every Nth tick instead of every tick, the client interpolation covering
			// the widened gap. 1 (the default) is the byte-identical every-tick path.
			// `pendingWire` accumulates the movers of skipped ticks (key -> the LAST
			// tick's commanded flag, which decides the owner-echo exclusion at flush);
			// the send tick re-reads each mover's CURRENT authoritative state, so
			// skipped motion is coalesced, never lost.
			broadcastEvery,
			entityPhase: phased ? new Map() : null,
			phaseCounts: dense ? new Uint32Array(broadcastEvery) : null,
			phaseNext: 0,
			pendingBuckets: phased ? (dense ? Array.from({ length: broadcastEvery }, () => new Set()) : new Map()) : null,
			tickNo: 0,
			ackEvery: cfg.ackHz ? Math.max(1, Math.round(1000 / cfg.tickMs / cfg.ackHz)) : 1,
			ackTicks: 0,
			ackDue: false,
			pendingAcks: new Map(),
			sentRegularAcks: false,
			rearm: false,
			pendingWire: new Map(),
			pendingJoins: new Set(),
			// Publication history per entity, and those whose stop the viewers
			// have not been told yet (see _smoothNoteMotion).
			motion: new Map(),
			moving: [],
			tickTime: 0,
			noEcho: cfg.noEcho,
			timer: null,
			tickDue: 0,
			ticking: false,
			overrunBursts: 0,
			tickHealth: null,
			// When a room that rests otherwise wants its next tick, because onTick
			// said so or a stop has to be published. `waiting`: the timer is that one.
			wakeAt: null,
			waiting: false,
			// Entities held off after a callback threw inside their drain
			// (key -> { streak, at, commandsUntil, coastUntil, injectionsUntil, stash });
			// null until the first failure.
			drainHolds: null,
			// Cluster bookkeeping (unused on the single-instance path). `cfg` is
			// stashed so the module-level relay handlers can resolve a topic's
			// initial-state factory; `registry` maps a local subscriber's identity
			// to its socket (ack routing + author exclusion); `surrogates` caches
			// the owner-side stand-in socket per remote (instance, identity) so the
			// authority's by-reference ownership check holds across ticks;
			// `pendingSync` correlates a non-owner's in-flight sync request;
			// `eventSeq` is the owner's outbound broadcast counter. Receivers share
			// an epoch/sequence watermark across the base and all cell topics.
			// Ownership additionally requires a live monotonic duration deadline.
			cfg,
			registry: new Map(),
			standby: null,
			handovers: null,
			displaced: null,
			// In-flight joins share a wire reservation until every attempt settles.
			syncJoins: new Map(),
			syncPending: 0,
			surrogates: new Map(),
			pendingSync: new Map(),
			joiningRosters: null, // owner replies still waiting for the local sync to resume
			joiningSockets: null, // identity -> sockets awaiting the remote sync outcome
			eventSeq: _smoothSeqFloor,
			// Outbound correlation id for events emitted by the shoot RPC's onHit (a
			// hit has no commanded apply, so it cannot borrow a command id). Distinct
			// from `eventSeq` (the cluster relay dedup counter); client-facing.
			shootEventSeq: 0,
			lastSeenSeq: -1,
			lastSeenOwner: null,
			lastSeenEpoch: null,
			ownerEpoch: null,
			ownerDeadline: 0,
			ownerGeneration: 0,
			// An acquisition is loading the snapshot of a granted tenure.
			ownerLoading: false,
			ownerRenewing: false,
			ownerRenewMs: _SMOOTH_RENEW_MS,
			runtime: rt,
			lastRenew: 0,
			owned: false,
			// Owner wall-clock basis captured at a non-owner from inbound acks (which
			// carry the owner's `t`): a forwarding edge reconstructs the owner's clock
			// from this to measure a shot's latency on the owner's axis. Null until the
			// first ack with a `t` lands; read only on the forwarded-shoot path.
			lastOwnerT: null,
			lastOwnerWall: 0,
			// Warm-handoff snapshot state (opt-in; null/0 on the default path).
			// `lastSnap` throttles the owner's debounced write; `pendingSnapshot`
			// holds states recovered on acquire until each entity's real client
			// re-binds (consumed by `_smoothSeed`) - bounded per tenure and
			// grace-dropped via `pendingSnapshotAt`; `snapshotReady` is the
			// per-tenure once-and-barrier read promise (a concurrent sync awaits it
			// rather than seeding from initial mid-read).
			lastSnap: 0,
			pendingSnapshot: null,
			pendingSnapshotAt: 0,
			snapshotReady: null,
			// Area-of-interest relevancy (opt-in; null on the default path). When
			// set, the tick runs a per-subscriber relevancy pass before publishing
			// and delivers each subscriber only the entities in its area of interest.
			// `interestTick` is the monotonic counter that drives the LOD send
			// cadence (a tick count, not a clock - determinism seam). `interestDirty`
			// forces the next tick to run the relevancy pass even with no entity
			// motion, so a reported area-of-interest center (the `smooth-center`
			// frame) takes effect on a still board (a spectator panning the camera).
			interest: cfg.interest && !sharedCells
				? createInterestState(cfg.interest, cfg.interest.observer ? key => _smoothObserver(cfg, key, name) !== false : undefined)
				: null,
			sleeping: cfg.interest?.sleepKey ? new Map() : null,
			interestTick: 0,
			interestDirty: false,
			quietTicks: 0,
			// When relayed changes were last delivered and the counter above last
			// moved on, and whether the pending timer comes in time for new ones.
			culledAt: -Infinity,
			interestTickAt: null,
			cullSoon: false,
			// Per-identity re-sync allowance (see _smoothSyncAdmit). Entries follow
			// the registry's lifecycle (dropped on close / purge).
			syncRate: new Map(),
			// Spatial cell-topic interest (opt-in via interest.cells; null on the
			// per-client-interest path and the OFF path, so both stay byte-identical).
			// In cells mode area-of-interest is SUBSCRIPTION to grid-cell topics, not a
			// per-subscriber server-side cull: each changed entity is published to its
			// cell's topic via the stateless shared codec (one encode, native fan-out),
			// and each subscriber is server-subscribed to the cell block covering its
			// view. `intern` caches `{ cx, cy, key, topic }` descriptors in bounded slots;
			// `entityCell` and `entityEntry` track an entity's current cell key and
			// descriptor (for transition removes and broadphase); `subs` maps a
			// subscriber identity to `Map<cellKey, descriptor | null>` (null for `all`);
			// `bounds` caches each subscriber's active socket and integer want/keep
			// bounds for O(1) zero-allocation steady-state checks; `wsIdentity` maps a
			// socket back to its cell identity so pre-sync spectators clean up on close;
			// `centers` holds an explicit reported center override (else the
			// subscriber's own entity position drives its block). `all` is the reserved
			// cell key for always-visible (null-position) entities every subscriber sees.
			cells: sharedCells
				? {
					size: cfg.interest.cell || 256,
					radius: cfg.interest.radius,
					position: cfg.interest.position,
					codec: typeof rt.createCellWireCodec === 'function' ? rt.createCellWireCodec(cellCodecOptions) : null,
					// The provider owns the maximum number of entries in one cell frame.
					groupLimit: Math.min(rt.CELL_BATCH_MAX || 0, 256),
					groups: rt.CELL_BATCH_MAX ? new Map() : null,
					active: [],
					flushing: false,
					departures: null,
					collecting: false,
					// Published changes while a sync waits for its cell grants.
					syncing: null,
					// Resting states replaced in the current tick, kept only for
					// clients that need them before a cell removal.
					woken: null,
					ids: rt.createEntityIdRegistry?.(),
					announced: rt.createEntityIdRegistry ? new Map() : null,
					lastStamp: 0,
					prefix: (rt.CELL_TOPIC_PREFIX || '__smoothcell:') + name + '#',
					allTopic: (rt.CELL_TOPIC_PREFIX || '__smoothcell:') + name + '#all',
					intern: new Map(),
					// Joins need simulation positions, while hit tests use the last
					// published positions, potentially several ticks behind.
					currentCells: new CellMembers(),
					sleepers: cfg.interest.sleepKey ? new CellMembers() : null,
					unplaced: new Set(),
					previewTick: null,
					entityCell: cfg.hitTest ? new CellMembers() : new Map(),
					entityEntry: new Map(),
					subs: new Map(),
					bounds: new Map(),
					wsIdentity: new WeakMap(),
					tabs: new Map(),
					tenantScoped: name.startsWith(_TENANT_TOPIC_NS) || (_isSharedTopic(name) && _isTenancyEnabled()),
					centers: new Map(),
					// Under centerPolicy 'own-entity' the precedence at every consumption
					// site flips: a positioned own entity beats a stored center override,
					// so an override accepted while the connection was a spectator turns
					// inert the moment it owns an entity (no report-time race to exploit).
					ownFirst: cfg.interest.centerPolicy === 'own-entity',
					keepRange: { x: 0, y: 0, width: 0, height: 0 },
					wantRange: { x: 0, y: 0, width: 0, height: 0 },
					// A local subscriber's last-known own-entity position, maintained by
					// the sync placement and the ack / relayed-update follow legs. The
					// placement fallback for a node whose local authority holds no entity
					// (a cluster non-owner). Bounded by the local registry; released with
					// the subscriber.
					lastPos: new Map(),
					wsKey: new WeakMap(),
					recordRemoved: false,
					tickRemovedCells: null,
					registered: false
				}
				: null,
			// Receive-side cull state (a cluster non-owner with interest on; empty and
			// untouched otherwise, so the OFF path and the owner path are byte-identical).
			// `shadow` is this instance's running view of every entity's last-known state -
			// seeded from the cold-join sync snapshot and updated from inbound relay frames -
			// so a non-owner can run the SAME relevancy cull the owner runs, delivering each
			// local subscriber only the relayed updates inside its area of interest while
			// never dropping a stationary in-range entity (the seed is what guarantees that).
			// `pendingRelay` holds the relay frames buffered since the last cull tick
			// (key -> { state, exclude }, where `exclude` is the author identity the owner
			// named for that frame); `shadowDirty` demand-arms the cull tick.
			shadow: new Map(),
			pendingRelay: new Map(),
			shadowDirty: false,
			// The shoot path's mode-agnostic area-of-interest view (per-client
			// relevancy or cell subscription), assigned right below when hitTest is
			// on - it closes over the record, so it cannot be built inside this
			// literal. Null otherwise (the OFF-path shape is unchanged).
			aoi: null,
			// The per-subscriber effective-budget reader (interest.budget), assigned
			// right below when the budget is set - same closes-over-the-record
			// reason as aoi. Null otherwise (uncapped, byte-identical).
			budgetOf: null,
			// The server world view for the onTick hook (server game logic: forces,
			// respawns, NPC drivers), assigned right below when onTick is configured.
			// Null otherwise - the tick pays one null check. The warn latches keep a
			// throwing hook and a development key-collision warning to once per record.
			world: null,
			worldThrowWarned: false,
			worldEnsureWarned: false,
			// Lag-compensation history ring (opt-in; null on the default path). When
			// set, the tick records the post-drain catalog here and the __smoothShoot
			// RPC rewinds against it. Gated entirely on cfg.hitTest so the OFF path is
			// byte-identical and zero-cost. The RING (record/rewind) is written
			// and read only on the owner; on a non-owner the object still exists (created
			// from cfg.hitTest) and the receive-side cull reads it as a `!== null` gate to
			// decide whether to run the send-cadence estimator.
			lagComp: cfg.hitTest
				? createLagComp({
						position: cfg.hitTest.position,
						tickMs: cfg.tickMs,
						maxRewindMs: cfg.hitTest.maxRewindMs,
						teleportThreshold: cfg.hitTest.teleportThreshold
					})
				: null,
			// Monotonic clock for the ring axis: the tick records and the shot handler
			// rewinds through this, so a server wall-clock backstep (NTP / live-migration)
			// can never feed the ring a timestamp older than its newest. Zero offset in
			// normal operation (the ring axis is the wall clock), so the OFF and the
			// common path stay byte-identical. Paired with lagComp (same hitTest gate).
			monoClock: cfg.hitTest ? createMonotonicClock() : null,
			// Per-identity lag-comp RTT tracker & monotonic replay latch. Keyed by
			// shooter identity (not ws) so a secondary socket or rapid reconnect
			// cannot reset `lastRt` or erase RTT history; pruned once outside
			// maxRewindMs and purged on live.forget. Null when hitTest is off.
			lcState: cfg.hitTest ? new Map() : null,
			lcDeparted: cfg.hitTest ? new Map() : null,
			// The last tick this topic had live motion. A hitTest topic keeps ticking
			// (recording the still board) for one rewind window past this, so the
			// demand-armed idle never leaves a gap in the ring a rewind could span.
			lagCompLastActive: 0
		};
		// Application callbacks are contained inside the tick. What still gets here
		// is the platform refusing the tick's output, a state with no JSON form
		// for one: report it and keep the topic ticking.
		rec.onTimer = () => {
			try { _runSmoothTicks(rec); }
			catch (err) {
				_smoothReportFailure(rec, err, false, 'publish');
				if (_smoothTopics.get(rec.name) === rec && rec.authority.size > 0) _armSmoothTick(rec);
			}
		};
		// hitTest reads candidates / radius / interp-delay through one accessor so
		// the shot handlers never branch on the interest mode (per-client vs cells).
		if (cfg.hitTest) rec.aoi = _smoothAoi(rec);
		// Per-subscriber delivery ceiling (interest.budget): the effective-budget
		// reader the relevancy pass consults, scaled live by each subscriber
		// socket's outbound queue. Null (the default) keeps the pass uncapped and
		// byte-identical. Closes over the record (it reads the live registry), so
		// it cannot be built inside the literal - the aoi precedent above.
		if (rec.interest !== null && cfg.interest && cfg.interest.budget) {
			rec.budgetOf = _smoothBudgetOf(rec, cfg.interest.budget);
		}
		if (cfg.onTick) rec.world = _smoothWorld(rec);
		_smoothTopics.set(name, rec);
	}
	// Capture the reserved prefixes once so the cluster relay handlers can resolve
	// a wire topic back to its record through `_smoothTopics` (no second index to
	// drift across HMR).
	_smoothPrefix = rt.SMOOTH_TOPIC_PREFIX;
	_smoothCellPrefix = rt.CELL_TOPIC_PREFIX || '__smoothcell:';
	// The record follows the caller's live platform: dev-server restarts and
	// multi-platform test processes otherwise publish into a dead instance.
	if (rec.platform !== platform || !rec.caps) {
		rec.platform = platform;
		rec.caps = getPlatformCapabilities(source);
	}
	// A codec topic on a platform that cannot do the binary wire silently degrades
	// to JSON (and loses author-exclusion on the broadcast path) - warn once in dev
	// so a partial or custom platform surfaces it. `_IS_DEV` gates the whole check
	// so production short-circuits on the first term.
	if (_IS_DEV && rec.codec && !rec.caps.publishWire) _warnLegacyFanout();
	return rec;
}

function _smoothResolveInitial(cfg, key) {
	return typeof cfg.initial === 'function' ? cfg.initial(key) : cfg.initial;
}

/** Use a callback's result in the current turn, never a pending promise.
 * @param {Function} fn @param {string} option
 */
function _smoothPlain(fn, option) {
	const label = 'live.smooth: ' + option;
	// Runs for every entity of every tick. None of these takes more than two arguments.
	/** @this {any} @param {any} a @param {any} b */
	function plain(a, b) { return _plainValue(fn.call(this, a, b), label); }
	return plain;
}

/**
 * The seed state for a first-`ensure` of `key`: a state recovered from the
 * warm-handoff snapshot when one is pending for this key (consumed so each
 * recovered entity seeds exactly once, the moment its real client re-binds),
 * otherwise the declared `initial`. With no pending snapshot - the default
 * path - this is exactly `_smoothResolveInitial(rec.cfg, key)`.
 * @param {any} rec @param {string} key
 */
function _smoothSeed(rec, key, consume = true) {
	if (rec.pendingSnapshot !== null && rec.pendingSnapshot.has(key)) {
		const state = rec.pendingSnapshot.get(key);
		if (consume) rec.pendingSnapshot.delete(key);
		return state;
	}
	return _smoothResolveInitial(rec.cfg, key);
}

/** Clear a record's warm-handoff state so a re-acquire reads the snapshot fresh. */
function _smoothClearSnapshotState(rec) {
	rec.snapshotReady = null;
	rec.pendingSnapshot = null;
	rec.pendingSnapshotAt = 0;
	rec.lastSnap = 0;
}

/**
 * Load this tenure's snapshot into `rec.pendingSnapshot` exactly once, returning
 * a promise that resolves when it is ready. The first caller performs the read;
 * a concurrent caller (a second sync, or a relay handler once ownership is
 * published) gets the SAME in-flight promise, so none seeds an entity from
 * `initial` while the read is still in flight. Caller gates on `rec.cfg.snapshot`;
 * a coordinator without `readSnapshot` resolves immediately (inert).
 * Players erased while `operation` acquires the room are left out.
 * @param {any} rec @param {any} cluster @param {{ erased?: Set<string> }} operation @returns {Promise<void>}
 */
function _smoothLoadSnapshot(rec, cluster, operation) {
	if (rec.snapshotReady !== null) return rec.snapshotReady;
	if (typeof cluster.readSnapshot !== 'function') {
		rec.snapshotReady = Promise.resolve();
		return rec.snapshotReady;
	}
	const generation = rec.ownerGeneration;
	rec.snapshotReady = (async () => {
		let snap = null;
		try { snap = await _smoothRaceTimeout(cluster.readSnapshot(rec.wireTopic)); } catch { snap = null; }
		if (rec.ownerGeneration !== generation || _smoothTopics.get(rec.name) !== rec) return;
		if (snap === _SMOOTH_TIMED_OUT) {
			// A stalled read is not an empty snapshot. Do not start a fresh
			// world that could overwrite an existing one on a long lease.
			_smoothDemote(rec);
			return;
		}
		if (Array.isArray(snap) && snap.length > 0) {
			const pending = new Map();
			let erased = false;
			for (let i = 0; i < snap.length; i++) {
				const entry = snap[i];
				if (!entry || typeof entry.key !== 'string') continue;
				if (operation.erased?.has(entry.key)) erased = true;
				else pending.set(entry.key, entry.state);
			}
			if (pending.size > 0) {
				rec.pendingSnapshot = pending;
				rec.pendingSnapshotAt = wallEpoch();
			}
			if (erased) _smoothWriteSnapshot(rec, cluster);
		}
	})();
	return rec.snapshotReady;
}

/**
 * The owner's snapshot payload: the live catalog plus any recovered states whose
 * client has not re-bound yet, so a second failover before they reconnect still
 * recovers them (the catalog holds only entities ensured into the authority; a
 * pending entry is consumed - removed - the instant its client re-binds, so the
 * two sets are disjoint).
 * @param {any} rec @returns {Array<{ key: string, state: any }>}
 */
function _smoothSnapshotPayload(rec) {
	const catalog = rec.authority.catalog();
	if (rec.pendingSnapshot === null || rec.pendingSnapshot.size === 0) return catalog;
	const out = catalog.slice();
	for (const [key, state] of rec.pendingSnapshot) out.push({ key, state });
	return out;
}

/** Persist the room under its current tenure, without `erased`. The coordinator refuses a replaced owner. */
function _smoothWriteSnapshot(rec, cluster, erased = undefined) {
	if (typeof cluster.writeSnapshot !== 'function') return;
	let states = _smoothSnapshotPayload(rec);
	if (erased !== undefined) states = states.filter(entry => entry.key !== erased);
	try { cluster.writeSnapshot(rec.wireTopic, states, rec.ownerEpoch)?.catch(() => {}); } catch { /* coordinator failure */ }
}

// --- The wire view (config `wire`) -----------------------------------------
// An app-owned codec pair applied at the CLIENT wire boundary and nowhere
// else: states pack in `_smoothPublish` / `_smoothSendTo` / `_smoothPublishCell`
// and the sync-reply roster; commands unpack at the command and shoot RPC
// entries. Everything internal - the authority, the lag-compensation ring,
// interest culling, the cluster relay, the shadow catalog, the warm-handoff
// snapshot - runs on the full state, so every instance culls and rewinds
// against real coordinates and packs independently at its own client edge.

/** Pack one state for the client wire (identity without a `wire.state` codec). */
function _smoothWireState(rec, state) {
	const w = rec.cfg.wire;
	return w !== undefined && w.state !== undefined ? w.state.pack(state) : state;
}

/** Pack a sync-reply roster, omitting peers whose codec fails. */
function _smoothWireStates(rec, identity, states) {
	const codec = rec.cfg.wire?.state;
	if (codec === undefined || !Array.isArray(states)) return states;
	const out = new Array(states.length);
	let count = 0;
	for (let i = 0; i < states.length; i++) {
		const { key, state } = states[i];
		try {
			out[count] = { ...states[i], state: codec.pack(state) };
			count++;
		} catch (err) {
			// The joiner needs its own state to reconcile. The caller rolls back
			// an unaccepted sync before a new socket can take entity ownership.
			if (key === identity) throw err;
			_smoothReportFailure(rec, err, false, 'pack');
		}
	}
	out.length = count;
	return out;
}

/** Sentinel returned by `_smoothWireFrame` when `wire.state.pack` threw. */
const _SMOOTH_PACK_FAILED = Symbol('smooth.packFailed');
/** Distinct map key so `-0` and `+0` never alias inside a per-tick pack cache. */
const _SMOOTH_NEG_ZERO = Symbol('smooth.negZero');
/** Non-enumerable entity-key stamp attached to `emitEvent` options in cells mode. */
const _SMOOTH_EVENT_ENTITY = Symbol('smooth.eventEntity');

/**
 * The pack cache of one tick. Do not keep one Map and clear it: V8 links the
 * table a clear() drops, still filled, to the next one, and does the same when
 * deletes shrink a table. Once a dropped table is in the old generation, the
 * states of every later tick follow it there and wait for a major collection.
 * The relayed states also get a new Map for that reason, and an acknowledgement
 * drops its state once it is sent.
 */
function _createPackCache(rec) {
	return rec.cfg.wire === undefined || rec.cfg.wire.state === undefined ? null : new Map();
}

function _smoothPackKey(state) {
	return state === 0 && 1 / state < 0 ? _SMOOTH_NEG_ZERO : state;
}

/**
 * Pack one entity state for the client wire, reusing a per-tick cache when
 * supplied so updates, culled deliveries and acknowledgements share one
 * `wire.state.pack(state)` invocation per distinct state reference per tick.
 * A throwing `pack` is reported once and cached as failed for the same tick.
 * @param {any} rec @param {any} state @param {Map<any, any> | null} [packCache]
 */
function _smoothPackState(rec, state, packCache = null) {
	const w = rec.cfg.wire;
	if (w === undefined || w.state === undefined) return state;
	const cacheKey = _smoothPackKey(state);
	if (packCache !== null) {
		const cached = packCache.get(cacheKey);
		if (cached !== undefined || packCache.has(cacheKey)) return cached;
	}
	let packed;
	try { packed = w.state.pack(state); }
	catch (err) {
		_smoothReportFailure(rec, err, false, 'pack');
		if (packCache !== null) packCache.set(cacheKey, _SMOOTH_PACK_FAILED);
		return _SMOOTH_PACK_FAILED;
	}
	if (packCache !== null) packCache.set(cacheKey, packed);
	return packed;
}

/** Rebuild a frame payload with its state packed, for the frames that carry
 * one: an update's `data`, an ack's `state`. Every other event passes through.
 * A throwing `pack` is reported and drops only that frame so the tick and
 * other entities keep publishing. */
function _smoothWireFrame(rec, event, data, packCache = null) {
	const w = rec.cfg.wire;
	if (w === undefined || w.state === undefined || data === null || typeof data !== 'object') return data;
	if (event === 'update') {
		const packed = _smoothPackState(rec, data.data, packCache);
		if (packed === _SMOOTH_PACK_FAILED) return _SMOOTH_PACK_FAILED;
		return { ...data, data: packed };
	}
	if (event === 'ack') {
		const packed = _smoothPackState(rec, data.state, packCache);
		if (packed === _SMOOTH_PACK_FAILED) return _SMOOTH_PACK_FAILED;
		return { ...data, state: packed };
	}
	if (event === 'cell-batch') {
		const entries = [];
		for (const entry of data.entries) {
			if (entry.remove) entries.push(entry);
			else {
				const packed = _smoothPackState(rec, entry.data, packCache);
				if (packed !== _SMOOTH_PACK_FAILED) entries.push({ ...entry, data: packed });
			}
		}
		return entries.length ? { ...data, entries } : _SMOOTH_PACK_FAILED;
	}
	return data;
}

function _smoothPublish(rec, event, data, excludeWs, received = false, packCache = null) {
	const platform = rec.platform;
	data = _smoothWireFrame(rec, event, data, packCache);
	if (data === _SMOOTH_PACK_FAILED) return;
	if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	if (rec.codec && rec.caps.publishWire) {
		platform.publishWire(rec.wireTopic, event, data, rec.codec, excludeWs !== undefined ? { excludeWs, seq: false } : UNSEQUENCED);
	} else {
		// Without binary fan-out there is no per-subscriber walk, so no exclusion - the
		// echoed frame is harmless because owners skip their own key.
		_platformPublish(platform, rec.wireTopic, event, data, { compress: false, seq: false });
	}
}

/**
 * Deliver a relayed broadcast when an identity maps to two or more distinct live
 * local sockets (for example, two sockets of one identity syncing together, or a
 * committed socket plus a fresh joiner after an owner change). `publishWire`
 * excludes only one socket, so this slow path fans out once per non-excluded
 * local subscriber with the state already wire-packed once.
 * @param {any} rec @param {string} event @param {any} data @param {Set<any>} excluded @param {any} [received]
 */
function _smoothPublishExcluding(rec, event, data, excluded, received = false) {
	const platform = rec.platform;
	const caps = rec.caps;
	data = _smoothWireFrame(rec, event, data);
	if (data === _SMOOTH_PACK_FAILED) return;
	if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	const canSendWire = Boolean(rec.codec && caps.sendWire);
	const hasForEach = caps.forEachSubscriber;
	const canFanOut = canSendWire || ((hasForEach || caps.publishWire) && caps.send);
	if (!canFanOut) {
		// Platform without per-subscriber wire fan-out: match _smoothPublish fallback.
		_platformPublish(platform, rec.wireTopic, event, data, { compress: false, seq: false });
		return;
	}
	const delivered = new Set();
	let fenced = false;
	const sendIfEligible = (ws) => {
		if (fenced || !ws || excluded.has(ws) || delivered.has(ws) || _smoothClosedWs.has(ws)) return;
		if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) {
			fenced = true;
			return;
		}
		if (!hasForEach && typeof ws.isSubscribed === 'function') {
			try { if (!ws.isSubscribed(rec.wireTopic)) return; } catch { return; }
		}
		delivered.add(ws);
		if (canSendWire) platform.sendWire(ws, rec.wireTopic, event, data, rec.codec);
		else platform.send(ws, rec.wireTopic, event, data, { compress: false });
	};
	if (hasForEach) {
		platform.forEachSubscriber(rec.wireTopic, sendIfEligible);
		return;
	}
	if (rec.closeMembers) for (const [ws, member] of rec.closeMembers) {
		if (member.wire) sendIfEligible(ws);
	}
	for (const ws of rec.registry.values()) sendIfEligible(ws);
	for (const ws of rec.syncJoins.keys()) sendIfEligible(ws);
	if (rec.joiningSockets !== null) {
		for (const list of rec.joiningSockets.values()) {
			for (let i = 0; i < list.length; i++) sendIfEligible(list[i]);
		}
	}
}

function _smoothSendTo(rec, ws, event, data, received = false, packCache = null) {
	data = _smoothWireFrame(rec, event, data, packCache);
	if (data === _SMOOTH_PACK_FAILED) return;
	_smoothSendPackedTo(rec, ws, event, data, received);
}

function _smoothSendPackedTo(rec, ws, event, data, received) {
	const platform = rec.platform;
	if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	if (rec.codec && rec.caps.sendWire) {
		platform.sendWire(ws, rec.wireTopic, event, data, rec.codec);
	} else if (rec.caps.send) {
		platform.send(ws, rec.wireTopic, event, data, { compress: false });
	}
}

/**
 * Broadcast one tick's update frames. On a platform with the batched wire
 * fan-out, every update travels in ONE frame per capable viewer (per-entry
 * author exclusion and the per-entry JSON envelopes handled inside the
 * platform walk); a platform without batch support, a single update, or a codec-less record
 * take the per-entity path unchanged. Entries: { key, state, excludeWs? }.
 */
function _smoothPublishUpdates(rec, list, packCache, local) {
	if (list.length === 0) return;
	const platform = rec.platform;
	if (rec.codec && list.length > 1 && rec.caps.publishWireBatch) {
		const entries = [];
		for (let i = 0; i < list.length; i++) {
			const frame = _smoothWireFrame(rec, 'update', { key: list[i].key, data: list[i].state }, packCache);
			if (frame === _SMOOTH_PACK_FAILED) continue;
			const rawWs = local ? (rec.noEcho && list[i].commanded ? list[i].ws : undefined) : list[i].excludeWs;
			const excludeWs = rawWs && !rawWs.__smoothHandover && !rawWs.__smoothServer ? rawWs : undefined;
			entries.push({ data: frame, excludeWs });
		}
		if (entries.length === 0 || (platform.smooth && !_smoothOwnerValid(rec))) return;
		platform.publishWireBatch(rec.wireTopic, 'update', entries, rec.codec, UNSEQUENCED);
		return;
	}
	for (let i = 0; i < list.length; i++) {
		const rawWs = local ? (rec.noEcho && list[i].commanded ? list[i].ws : undefined) : list[i].excludeWs;
		const excludeWs = rawWs && !rawWs.__smoothHandover && !rawWs.__smoothServer ? rawWs : undefined;
		_smoothPublish(rec, 'update', { key: list[i].key, data: list[i].state }, excludeWs, false, packCache);
	}
}

/**
 * Deliver one subscriber's culled update set. On a platform with the batched
 * single-target wire send, the whole set is one frame; otherwise the
 * per-entity sends this call replaces. Entries: { key, state }.
 */
function _smoothSendUpdatesTo(rec, ws, list, received = false, packCache = null) {
	if (list.length === 0) return;
	const platform = rec.platform;
	if (rec.codec && list.length > 1 && rec.caps.sendWireBatch) {
		const entries = [];
		for (let i = 0; i < list.length; i++) {
			const frame = _smoothWireFrame(rec, 'update', { key: list[i].key, data: list[i].state }, packCache);
			if (frame === _SMOOTH_PACK_FAILED) continue;
			entries.push({ data: frame });
		}
		if (entries.length === 0 || (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec)))) return;
		platform.sendWireBatch(ws, rec.wireTopic, 'update', entries, rec.codec);
		return;
	}
	for (let i = 0; i < list.length; i++) {
		_smoothSendTo(rec, ws, 'update', { key: list[i].key, data: list[i].state }, received, packCache);
	}
}

/** Owed tick time a room still catches up; older debt is dropped. */
const SMOOTH_MAX_TICK_DEBT_MS = 2000;
/** Owed ticks a room still catches up, so a short tickMs stays bounded too. */
const SMOOTH_MAX_TICK_DEBT_TICKS = 120;
/** Owed ticks run back to back before the loop yields to other work. */
const SMOOTH_TICKS_PER_CALLBACK = 8;
/** Minimum duration of an achieved-rate sample. */
const SMOOTH_RATE_SAMPLE_MS = 1000;
/** The longest delay a timer takes, about 24.8 days. */
const SMOOTH_MAX_TIMER_MS = 2147483647;
const SMOOTH_METRIC_LABELS = Object.freeze({});
const BORROW_DRAIN = Object.freeze({ reuse: true });

function _observeSmoothTick(rec, startedAt, lagMs) {
	const late = lagMs >= rec.tickMs;
	const health = rec.tickHealth;
	if (health !== null) {
		health.lagMs = Math.max(0, lagMs);
		if (lagMs > health.peakLagMs) health.peakLagMs = lagMs;
		if (late) health.lateTicks++;
		health.windowStart ??= startedAt - rec.tickMs;
		health.windowTicks++;
		const elapsed = startedAt - health.windowStart;
		if (elapsed >= SMOOTH_RATE_SAMPLE_MS) {
			health.achievedHz = 1000 * health.windowTicks / elapsed;
			health.windowStart = startedAt;
			health.windowTicks = 0;
		}
	}
	if (late) {
		try { _serverState.metricsInstruments?.smoothLateTicks?.inc(); } catch { /* Metrics cannot interrupt simulation. */ }
	}
}

function _observeSmoothDrop(rec, count, backoff = false) {
	const droppedTicks = Math.min(Number.MAX_SAFE_INTEGER, count);
	const health = rec.tickHealth;
	if (health !== null) {
		health.droppedTicks = Math.min(Number.MAX_SAFE_INTEGER, health.droppedTicks + droppedTicks);
		if (backoff) health.overrunBackoffs++;
	}
	const metrics = _serverState.metricsInstruments;
	if (metrics) {
		try {
			metrics.smoothDroppedDebt?.observe(SMOOTH_METRIC_LABELS, droppedTicks);
			if (backoff) metrics.smoothOverrunBackoffs?.inc();
		} catch { /* Metrics cannot interrupt simulation. */ }
	}
}

/** Start a new sample of the achieved rate. `start` null: one tick before the next one. */
function _resetSmoothRate(rec, start) {
	const health = rec.tickHealth;
	if (health === null) return;
	health.windowStart = start;
	health.windowTicks = 0;
	health.achievedHz = null;
}

function _scheduleSmoothTick(rec) {
	rec.cullSoon = false;
	rec.timer = setTimer(rec.onTimer, Math.max(0, Math.round(rec.tickDue - monotonicNow())));
}

/** @param {any} rec @param {number} [due] a full tick from now without it */
function _armSmoothTick(rec, due) {
	if (rec.ticking) {
		// During a callback reserve the next deadline once. The burst schedules
		// one physical timer when it yields back to I/O.
		if (!rec.rearm) { rec.rearm = true; rec.tickDue += rec.tickMs; }
		return;
	}
	// Input can interrupt a delayed hook even if a lease timer is already armed.
	if (rec.world !== null) rec.world.waitUntil = null;
	if (rec.timer !== null && !rec.waiting) return;
	const now = monotonicNow();
	if (rec.timer !== null) {
		// The room rests until a deadline. Keep it when it is the earlier one.
		if (rec.tickDue <= now + rec.tickMs) return;
		clearTimer(rec.timer);
	}
	rec.waiting = false;
	rec.overrunBursts = 0;
	_resetSmoothRate(rec, now);
	rec.tickDue = due ?? now + rec.tickMs;
	_scheduleSmoothTick(rec);
}

/**
 * Nothing to do before `rec.wakeAt`: the room rests until then. The time in
 * between is no debt, and the tick at its end counts like the first one of a
 * room that wakes up.
 */
function _waitSmoothTick(rec) {
	rec.overrunBursts = 0;
	_resetSmoothRate(rec, null);
	rec.tickDue = rec.wakeAt;
	rec.wakeAt = null;
	rec.waiting = true;
	_setSmoothWait(rec);
}

function _setSmoothWait(rec) {
	rec.timer = setTimer(_endSmoothWait, Math.min(Math.ceil(rec.tickDue - monotonicNow()), SMOOTH_MAX_TIMER_MS), rec);
	// A room at rest does not hold a stopping process either.
	rec.timer?.unref?.();
}

/**
 * A timer can fire up to 1 ms early. onTick would then ask for what is left,
 * and the room would act a whole tick late.
 */
function _endSmoothWait(rec) {
	if (monotonicNow() < rec.tickDue) return _setSmoothWait(rec);
	rec.waiting = false;
	rec.onTimer();
}

/** The relayed changes of one tick arrive within a few milliseconds. */
const SMOOTH_RELAY_GATHER_MS = 4;

/**
 * Deliver relayed changes soon after the first one of a tick. A wait of a whole
 * tick ends when the next one arrives, which then replaces a change that nobody
 * has seen. Deliveries stay half a tick apart, so a tick that arrives in parts
 * causes two of them at most. Called for every relayed change.
 * @param {any} rec
 */
function _armSmoothCull(rec) {
	if (rec.cullSoon && rec.timer !== null) return;
	if (rec.ticking) return _armSmoothTick(rec);
	const half = rec.tickMs / 2;
	const due = Math.max(monotonicNow() + Math.min(SMOOTH_RELAY_GATHER_MS, half), rec.culledAt + half);
	if (rec.timer === null) _armSmoothTick(rec, due);
	else if (rec.tickDue > due) {
		clearTimer(rec.timer);
		rec.tickDue = due;
		_scheduleSmoothTick(rec);
	}
	rec.cullSoon = true;
}

function _runSmoothTicks(rec) {
	rec.timer = null;
	rec.ticking = true;
	const maxDebt = Math.min(SMOOTH_MAX_TICK_DEBT_MS, SMOOTH_MAX_TICK_DEBT_TICKS * rec.tickMs);
	let now = monotonicNow();
	const debtAtStart = now - rec.tickDue;
	try {
		for (let count = 1; ; count++) {
			rec.rearm = false;
			rec.sentRegularAcks = false;
			const authoritative = _smoothTick(rec, now);
			// The tick owns rearming: idle, removal, and lost ownership stop here.
			if (!rec.rearm || _smoothTopics.get(rec.name) !== rec) return;
			now = monotonicNow();
			if (now < rec.tickDue) {
				// Caught up: any earlier overrun was a hitch.
				rec.overrunBursts = 0;
				return;
			}
			// Owed ticks run until the debt is paid. Debt beyond the bound is
			// dropped, so a long stall cannot turn into an unbounded burst of
			// catch-up work; a room that keeps overrunning drops it all below.
			const debt = now - rec.tickDue;
			if (authoritative && rec.tickHealth !== null && debt > rec.tickHealth.peakLagMs) rec.tickHealth.peakLagMs = debt;
			if (debt > maxDebt) {
				const dropped = Math.floor((debt - maxDebt) / rec.tickMs);
				if (dropped > 0) {
					if (authoritative) _observeSmoothDrop(rec, dropped);
					rec.tickDue = Number.isFinite(dropped) && dropped < Number.MAX_SAFE_INTEGER
						? rec.tickDue + dropped * rec.tickMs
						: now - maxDebt;
				}
			}
			// If sending the regular acknowledgements itself consumed the
			// remaining budget, continue on a new callback after yielding to I/O.
			if (count === SMOOTH_TICKS_PER_CALLBACK || rec.sentRegularAcks) {
				// A burst that ends owing more than it started lost ground. One
				// such burst is a hitch (a GC pause, a slow tick) and keeps its
				// debt. Two in a row mean ticks cost more than tickMs: drop the
				// debt and wait a full period, so the room does not run back to
				// back forever. A burst that gains ground clears the count.
				if (now - rec.tickDue > debtAtStart) {
					if (++rec.overrunBursts >= 2) {
						if (authoritative) _observeSmoothDrop(rec, Math.floor((now - rec.tickDue) / rec.tickMs) + 1, true);
						rec.tickDue = now + rec.tickMs;
					}
				} else {
					rec.overrunBursts = 0;
				}
				// Keep remaining debt due now for the next turn after I/O.
				return;
			}
		}
	} finally {
		try {
			if ((rec.ackDue || !rec.rearm) && _smoothTopics.get(rec.name) === rec) _flushSmoothAcks(rec);
		} finally {
			rec.ticking = false;
			if (_smoothTopics.get(rec.name) === rec) {
				if (rec.rearm) _scheduleSmoothTick(rec);
				else if (rec.wakeAt !== null) _waitSmoothTick(rec);
			}
		}
	}
}

// Native sockets may hold an authority entity, a local subscription, or a
// remote join awaiting its continuation. Close visits only those memberships.
// The room-side map lets reload detach and restore an entire record, including
// broadcast-only entities that have no subscriber registry entry.
const _smoothSocketRooms = new WeakMap();

function _smoothAttachSocket(rec, ws) {
	let rooms = _smoothSocketRooms.get(ws);
	if (!rooms) _smoothSocketRooms.set(ws, rooms = new Set());
	rooms.add(rec);
}

function _smoothTrack(rec, ws) {
	if (!ws || _isSmoothSurrogate(ws) || ws.__smoothServer || ws.__smoothHandover) return;
	const members = rec.closeMembers ??= new Map();
	let member = members.get(ws);
	if (!member) {
		member = { keys: new Set(), joins: null, wire: false, openViews: null, legacyJoined: false, pendingLeave: false };
		members.set(ws, member);
		_smoothAttachSocket(rec, ws);
	}
	return member;
}

function _smoothUntrack(rec, ws, member) {
	if (member.wire || member.keys.size || member.joins?.size || member.openViews?.size || member.legacyJoined || member.pendingLeave || rec.closeMembers.get(ws) !== member) return;
	rec.closeMembers.delete(ws);
	const rooms = _smoothSocketRooms.get(ws);
	if (rooms && rooms.delete(rec) && !rooms.size) _smoothSocketRooms.delete(ws);
}

function _smoothUnsubscribeTopic(rec, ws, topic) {
	if (!ws || _smoothClosedWs.has(ws)) return;
	_forgetGuardedTopic(ws, topic);
	if (rec.caps.unsubscribe) {
		try { rec.platform.unsubscribe(ws, topic); return; } catch { /* closing socket */ }
	}
	try { if (releaseSubscription(ws, topic)) return; } catch { /* freed handle */ }
	try { ws.unsubscribe(topic); } catch { /* freed handle */ }
}

function _smoothPruneKey(rec, key, ws) {
	const member = rec.closeMembers?.get(ws);
	if (!member || rec.registry.get(key) === ws || rec.authority.get(key)?.ws === ws || rec.cells?.tabs.get(key)?.has(ws) || rec.standby?.get(key)?.has(ws)) return;
	member.keys.delete(key);
	_smoothUntrack(rec, ws, member);
}

function _smoothCanForget(rec, cluster = rec.platform && rec.platform.smooth) {
	if (rec.syncPending > 0) return false;
	if (rec.registry.size > 0) return false;
	if (rec.standby?.size) return false;
	if (rec.handovers?.size) return false;
	if (cluster && !rec.owned) return true;
	return rec.authority.size === 0;
}

function _smoothAddStandby(rec, key, ws) {
	if (!ws || ws.__smoothServer || ws.__smoothHandover) return;
	if (!_isSmoothSurrogate(ws) && _smoothClosedWs.has(ws)) return;
	const map = rec.standby ??= new Map();
	let set = map.get(key);
	if (!set) map.set(key, set = new Set());
	set.add(ws);
	if (!_isSmoothSurrogate(ws)) _smoothTrack(rec, ws)?.keys.add(key);
}

function _smoothRemoveStandby(rec, key, ws) {
	const set = rec.standby?.get(key);
	if (!set || !set.delete(ws)) return false;
	if (set.size === 0) {
		rec.standby.delete(key);
		if (rec.standby.size === 0) rec.standby = null;
	}
	if (!_isSmoothSurrogate(ws)) _smoothPruneKey(rec, key, ws);
	return true;
}

function _smoothClearStandby(rec, key, dropSurrogates = false) {
	const set = rec.standby?.get(key);
	if (!set) return;
	rec.standby.delete(key);
	if (rec.standby.size === 0) rec.standby = null;
	for (const ws of set) {
		if (_isSmoothSurrogate(ws)) {
			if (dropSurrogates && rec.authority.get(key)?.ws !== ws) {
				rec.surrogates.delete(ws.originInstance + '\u0000' + key);
			}
		} else {
			_smoothPruneKey(rec, key, ws);
		}
	}
}

function _smoothHasLiveStandby(rec, key, excludeWs) {
	const set = rec.standby?.get(key);
	if (!set) return false;
	for (const ws of [...set]) {
		if (ws === excludeWs || (!_isSmoothSurrogate(ws) && _smoothClosedWs.has(ws))) {
			set.delete(ws);
			if (!_isSmoothSurrogate(ws)) _smoothPruneKey(rec, key, ws);
		}
	}
	if (set.size === 0) {
		rec.standby.delete(key);
		if (rec.standby.size === 0) rec.standby = null;
		return false;
	}
	return true;
}

function _smoothSendResyncTo(rec, ws, received = false, localEdge = false) {
	if (!ws || _isSmoothSurrogate(ws) || ws.__smoothServer || ws.__smoothHandover || _smoothClosedWs.has(ws)) return;
	const platform = rec.platform;
	if (!localEdge && platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	try {
		if (rec.codec && rec.caps.sendWire) {
			platform.sendWire(ws, rec.wireTopic, 'resync', {}, rec.codec);
		} else if (rec.caps.send) {
			platform.send(ws, rec.wireTopic, 'resync', {}, { compress: false });
		}
	} catch { /* closing socket */ }
}

function _smoothSendResync(rec, key, received) {
	const active = rec.registry.get(key);
	_smoothSendResyncTo(rec, active, received);
	for (const ws of rec.standby?.get(key) ?? []) {
		if (ws !== active) _smoothSendResyncTo(rec, ws, received);
	}
}

function _smoothNotifyStandby(rec, key, localEdge) {
	const set = rec.standby?.get(key);
	if (!set) return;
	let hasSurrogate = false;
	for (const ws of [...set]) {
		if (_isSmoothSurrogate(ws)) {
			hasSurrogate = true;
		} else {
			_smoothSendResyncTo(rec, ws, false, localEdge);
		}
	}
	if (hasSurrogate && !localEdge) {
		const cluster = rec.platform && rec.platform.smooth;
		if (cluster && _smoothOwnerValid(rec) && typeof cluster.relayBroadcast === 'function') {
			_smoothSendSyncFrame(rec, () => cluster.relayBroadcast(rec.wireTopic, 'resync', { key }, undefined, rec.eventSeq++, rec.ownerEpoch));
		}
	}
}

function _smoothCancelHandover(rec, key) {
	const handover = rec.handovers?.get(key);
	if (!handover) return;
	if (handover.timer !== null) clearTimer(handover.timer);
	handover.timer = null;
	rec.handovers.delete(key);
	if (rec.handovers.size === 0) rec.handovers = null;
}

function _smoothClearHandovers(rec) {
	if (!rec.handovers) return;
	for (const handover of rec.handovers.values()) {
		if (handover.timer !== null) clearTimer(handover.timer);
		handover.timer = null;
	}
	rec.handovers.clear();
	rec.handovers = null;
}

function _smoothFinishHandover(rec, key, handover) {
	if (rec.handovers?.get(key) !== handover) return;
	_smoothCancelHandover(rec, key);
	if (_smoothTopics.get(rec.name) !== rec) return;
	const cluster = rec.platform && rec.platform.smooth;
	_smoothClearStandby(rec, key, !handover.localEdge);
	if (rec.displaced?.delete(key) && rec.displaced.size === 0) rec.displaced = null;
	if (handover.localEdge) {
		if (cluster && !_smoothOwnerValid(rec) && !rec.registry.has(key) && !_smoothJoinPending(rec, key) && typeof cluster.relayLeave === 'function') {
			try { cluster.relayLeave(rec.wireTopic, key, cluster.instanceId); } catch { /* coordinator failure */ }
		}
	} else if (handover.ws !== null && rec.authority.get(key)?.ws === handover.ws) {
		_smoothRemoveEntity(rec, key, handover.ws);
		_wakeSmoothWorld(rec);
		_smoothPruneSyncRate(rec, key, handover.closing);
		try { _smoothRelayRemove(rec, key); } catch { /* publish failure */ }
	}
	if (_smoothCanForget(rec, cluster)) _smoothForget(rec);
}

function _smoothStartHandover(rec, key, sentinelWs, localEdge, closing) {
	_smoothCancelHandover(rec, key);
	const map = rec.handovers ??= new Map();
	const handover = { timer: null, ws: sentinelWs, localEdge, closing };
	map.set(key, handover);
	// A tab whose own join is still running misses the first prompt.
	let left = _SMOOTH_HANDOVER_MS;
	const wait = () => {
		handover.timer = setTimer(() => {
			left -= _SMOOTH_HANDOVER_PROMPT_MS;
			if (left <= 0) { _smoothFinishHandover(rec, key, handover); return; }
			wait();
			_smoothNotifyStandby(rec, key, localEdge);
		}, _SMOOTH_HANDOVER_PROMPT_MS);
	};
	wait();
	_smoothNotifyStandby(rec, key, localEdge);
}

export function _smoothRegisterSocket(rec, key, ws, order = 0) {
	const previous = rec.registry.get(key);
	if (previous && previous !== ws) _smoothAddStandby(rec, key, previous);
	_smoothRemoveStandby(rec, key, ws);
	const handover = rec.handovers?.get(key);
	if (handover && (handover.localEdge || handover.ws === null)) _smoothCancelHandover(rec, key);
	rec.registry.set(key, ws);
	if (rec.lcDeparted?.size) _smoothRejoinLc(rec, key);
	if (rec.cells) {
		rec.cells.wsKey.set(ws, key);
		// A replacement with no resolvable position may have no block yet.
		if (previous && previous !== ws) _releaseSpectator(rec, previous, key);
	}
	const member = _smoothTrack(rec, ws);
	if (member) {
		if (order > (member.syncOrder ?? 0)) member.syncOrder = order;
		member.keys.add(key);
		// Taking over control does not end a previous tab's wire subscription.
		if (!rec.caps.forEachSubscriber && !rec.cells && !rec.interest) member.wire = true;
	}
	if (previous !== ws) _smoothPruneKey(rec, key, previous);
}

function _smoothUnregisterSocket(rec, key) {
	const previous = rec.registry.get(key);
	rec.registry.delete(key);
	if (rec.lcState) _smoothDepartLc(rec, key);
	_smoothPruneKey(rec, key, previous);
}

function _smoothRemoveEntity(rec, key, ws) {
	rec.authority.remove(key);
	if (rec.lcState) _smoothDepartLc(rec, key);
	_smoothPruneKey(rec, key, ws);
}

// A round can end when one player remains. A tab handing its entity to
// another tab hasn't left, and an empty room goes straight to onEmpty.
function _wakeSmoothWorld(rec) {
	if (rec.world !== null && rec.authority.size > 0) _armSmoothTick(rec);
}

function _smoothDetachSockets(rec) {
	if (!rec.closeMembers) return;
	for (const ws of rec.closeMembers.keys()) {
		const rooms = _smoothSocketRooms.get(ws);
		if (rooms && rooms.delete(rec) && !rooms.size) _smoothSocketRooms.delete(ws);
	}
}

// The echo-exclusion array survives until each sync continuation runs. A
// close may already have drained its reservation in the same event turn.
function _smoothJoinPending(rec, key) {
	return rec.joiningSockets?.get(key)?.some(ws => rec.closeMembers?.get(ws)?.joins?.size);
}

// An older sync may resume after a newer view has already joined. Never
// let its delayed guard, subscription or remote reply steal ownership back.
function _staleSmoothView(rec, ws, view, order) {
	const current = rec.views.get(ws);
	return current && current.order > order && current.id !== view;
}

// Only server code chooses the role. The edge and owner use the same room and
// normalized identity, including on command-first and warm-rebind paths.
const _SMOOTH_OBSERVER = Symbol('smooth.observer');

function _smoothObserver(cfg, key, name) {
	const observer = cfg.interest?.observer;
	if (!observer) return false;
	try {
		const role = observer(key, name);
		if (typeof role === 'boolean') return role;
		if (role && typeof role.then === 'function') Promise.resolve(role).catch(() => {});
		throw new TypeError('interest.observer must return a boolean synchronously');
	} catch (error) {
		_smoothReportFailure({ cfg, name }, error, false, 'observer');
		return null;
	}
}

function _smoothJoinRole(cfg, key, name) {
	const role = _smoothObserver(cfg, key, name);
	if (role === null) throw new LiveError('UNAVAILABLE', 'Smooth participant role unavailable; retry');
	return role;
}

// A role change takes effect at an admitted sync. Retire the prior player
// while preserving its camera center and any local viewer registration.
function _smoothRetirePlayer(rec, key) {
	rec.pendingSnapshot?.delete(key);
	rec.cells?.lastPos.delete(key);
	const entity = rec.authority.get(key);
	if (entity === undefined || entity.ws?.__smoothServer) return 0;
	_smoothCancelHandover(rec, key);
	_smoothClearStandby(rec, key, true);
	const ws = entity.ws;
	_smoothRemoveEntity(rec, key, ws);
	if (_isSmoothSurrogate(ws)) rec.surrogates.delete(ws.originInstance + '\u0000' + key);
	rec.pendingJoins.delete(key);
	rec.pendingWire.delete(key);
	rec.drainHolds?.delete(key);
	_smoothRelayRemove(rec, key);
	return 0;
}

// A failed subscription must leave the previous player's queue, view and
// socket intact. Place using the proposed seed before transferring ownership.
function _smoothCommitParticipant(rec, key, ws, initial, view, order) {
	const observer = initial === _SMOOTH_OBSERVER;
	if (!observer) return _smoothEnsureJoined(rec, key, ws, initial, view, order).lastAckedId;
	const ack = _smoothRetirePlayer(rec, key);
	if (ws && view && order >= (rec.views.get(ws)?.order ?? 0)) rec.views.set(ws, { id: view, order });
	return ack;
}

/** A new entity owes peers one update even if its first drain stays idle. */
function _smoothEnsureJoined(rec, key, ws, initial, view = undefined, order = 0) {
	const existing = rec.authority.get(key);
	const previousWs = existing?.ws;
	if (previousWs && previousWs !== ws && !previousWs.__smoothServer && !previousWs.__smoothHandover) {
		_smoothAddStandby(rec, key, previousWs);
		if (_isSmoothSurrogate(previousWs)) {
			const cluster = rec.platform && rec.platform.smooth;
			if (cluster && _smoothOwnerValid(rec) && typeof cluster.relayBroadcast === 'function') {
				_smoothSendSyncFrame(rec, () => cluster.relayBroadcast(rec.wireTopic, '__displaced', { key, origin: previousWs.originInstance }, undefined, rec.eventSeq++, rec.ownerEpoch));
			}
		}
	}
	_smoothRemoveStandby(rec, key, ws);
	_smoothCancelHandover(rec, key);
	if (ws && view !== undefined && order >= (rec.views.get(ws)?.order ?? 0)) {
		// A newly mounted predictor starts its ids at one, even if its socket
		// survives. Rebind through the authority's public ownership boundary
		// to discard the old input queue and watermark while keeping state.
		if (existing?.ws === ws && rec.views.get(ws)?.id !== view) {
			rec.pendingAcks.delete(key);
			rec.authority.ensure(key, {}, initial);
		}
		rec.views.set(ws, { id: view, order });
	}
	const ensured = rec.authority.ensure(key, ws, initial);
	if (rec.lcDeparted?.size) _smoothRejoinLc(rec, key);
	_smoothTrack(rec, ws)?.keys.add(key);
	if (previousWs !== ws) {
		rec.pendingAcks.delete(key);
		_smoothPruneKey(rec, key, previousWs);
	}
	if (existing === undefined) {
		if (rec.cells) _trackCellEntity(rec.cells, key);
		rec.pendingJoins.add(key);
		_armSmoothTick(rec);
	}
	return ensured;
}

// --- Spatial cell-topic interest helpers (cells mode) ---------------------
// Reached only when a topic opted into `interest: { cells: true }`. On every
// other path `rec.cells` is null and none of this runs, so the per-client
// interest path and the OFF path stay byte-identical.

/** @typedef {{ key: string, cell: string | undefined, order: number }} CellMembership */

/** Reverse membership. Keep insertion order even across cell changes:
 * it determines both roster order and the winner of a hit-test tie. */
class CellMembers {
	entries = new Map();
	buckets = new Map();
	nextOrder = 0;

	/** @param {string} key */
	get(key) {
		return this.entries.get(key)?.cell;
	}

	/** @param {string} key @param {string | undefined} cell */
	set(key, cell) {
		let entry = this.entries.get(key);
		if (entry) {
			if (entry.cell === cell) return;
			this.unlink(entry);
			entry.cell = cell;
		} else {
			entry = { key, cell, order: this.nextOrder++ };
			this.entries.set(key, entry);
		}
		// Unplaced entities have an insertion order before their first tick.
		if (cell === undefined) return;
		let bucket = this.buckets.get(cell);
		if (!bucket) this.buckets.set(cell, bucket = new Set());
		bucket.add(entry);
	}

	/** @param {CellMembership} entry */
	unlink(entry) {
		if (entry.cell === undefined) return;
		const bucket = this.buckets.get(entry.cell);
		bucket.delete(entry);
		if (!bucket.size) this.buckets.delete(entry.cell);
	}

	/** @param {string} key */
	delete(key) {
		const entry = this.entries.get(key);
		if (!entry) return false;
		this.unlink(entry);
		return this.entries.delete(key);
	}

	clear() {
		this.entries.clear();
		this.buckets.clear();
		this.nextOrder = 0;
	}

	/** @param {CellMembership[]} found @param {string} cell */
	collect(found, cell) {
		const bucket = this.buckets.get(cell);
		if (bucket) for (const entry of bucket) found.push(entry);
	}

	/** @param {CellMembership[]} found @returns {string[]} */
	ordered(found) {
		found.sort((a, b) => a.order - b.order);
		return found.map(entry => entry.key);
	}

	/** @param {Map<string, unknown>} subs */
	keysIn(subs) {
		/** @type {CellMembership[]} */
		const found = [];
		for (const key of subs.keys()) this.collect(found, key);
		return this.ordered(found);
	}

	/** @param {any} cells @param {{x:number,y:number,width:number,height:number} | null} range @param {string} [own] */
	keysInRange(cells, range, own) {
		if (range === null) {
			const found = [];
			// Outside the grid a shot may target any positioned entity.
			for (const entry of this.entries.values()) if (entry.cell !== 'all') found.push(entry.key);
			return found;
		}
		/** @type {CellMembership[]} */
		const found = [];
		for (let dx = 0; dx < range.width; dx++) {
			for (let dy = 0; dy < range.height; dy++) {
				this.collect(found, _internCell(cells, range.x + dx, range.y + dy).key);
			}
		}
		if (own !== undefined) {
			this.collect(found, 'all');
			const entry = this.entries.get(own);
			if (entry && !found.includes(entry)) found.push(entry);
		}
		return this.ordered(found);
	}
}

/** @param {any} cells @param {string} key */
function _trackCellEntity(cells, key) {
	cells.currentCells.set(key, undefined);
	cells.unplaced.add(key);
}

/** @param {any} cells */
function _clearCellEntities(cells) {
	if (cells.ids) {
		for (const key of cells.currentCells.entries.keys()) cells.ids.release(key);
		cells.announced.clear();
	}
	cells.currentCells.clear();
	cells.unplaced.clear();
	cells.previewTick = null;
	cells.entityCell.clear();
	cells.entityEntry.clear();
	if (cells.groups) {
		for (const group of cells.groups.values()) if (group.descriptor) group.descriptor.group = null;
		cells.groups.clear();
	}
}

/** Resolve only changes that have not yet reached a broadcast.
 * @param {any} rec @param {string} identity @param {any} initial */
function _localCellSnapshot(rec, identity, initial, ws) {
	const { cells, authority } = rec;
	const own = authority.get(identity);
	const override = _cellCenter(cells, identity, ws);
	const observer = initial === _SMOOTH_OBSERVER;
	const center = (!observer && (cells.ownFirst || !override) ? _smoothCellPosition(rec, own ? own.state : initial) : null) ?? override;
	const range = { x: 0, y: 0, width: 0, height: 0 };
	let out;
	if (!center || !cellRange(center.x, center.y, cells.radius, cells.size, MAX_CELL_BLOCK, range)) {
		out = authority.catalog();
	} else {
		// Coalesced changes already live in pendingWire. Only a join between
		// broadcasts needs to resolve these positions ahead of publication.
		if (rec.pendingWire.size && cells.previewTick !== rec.tickNo) {
			for (const key of rec.pendingWire.keys()) cells.unplaced.add(key);
			cells.previewTick = rec.tickNo;
		}
		for (const key of cells.unplaced) {
			const entity = authority.get(key);
			if (!entity) continue;
			const state = entity.state;
			const p = _smoothCellPosition(rec, state);
			// A user callback may close, move or replace this entity.
			if (authority !== rec.authority || authority.get(key) !== entity || !Object.is(entity.state, state)) continue;
			const entry = p && _cellEntryAt(cells, p.x, p.y);
			cells.currentCells.set(key, entry ? entry.key : 'all');
			cells.unplaced.delete(key);
		}
		out = [];
		// Passing a join identity includes the always-visible bucket. A
		// demoted player's old entry is removed from the roster below.
		for (const key of cells.currentCells.keysInRange(cells, range, identity)) {
			const entity = authority.get(key);
			if (entity) out.push({ key, state: entity.state });
		}
	}
	if (observer && own !== undefined && !own.ws?.__smoothServer) return out.filter(e => e.key !== identity);
	if (!observer && own === undefined) out.push({ key: identity, state: initial });
	return out;
}

/**
 * Keep a bounded, direct-mapped cache per topic. Replacing a slot avoids a
 * scan over deleted Map entries when a spectator continuously visits new
 * cells. The hash selects a slot only: both coordinates must match exactly.
 * Existing subscriptions retain their descriptor even if its slot changes.
 */
function _internCell(cells, cx, cy) {
	if (cx >= -32768 && cx <= 32767 && cy >= -32768 && cy <= 32767) {
		const packed = ((cx + 0x8000) << 16) | (cy + 0x8000);
		const slot = Math.imul(packed, 0x9e3779b1) >>> 18; // 14 bits, at most 16384 slots
		const cached = cells.intern.get(slot);
		if (cached !== undefined && cached.cx === cx && cached.cy === cy) return cached;
		const key = cx + ',' + cy;
		const entry = { cx, cy, key, topic: cells.prefix + key };
		cells.intern.set(slot, entry);
		return entry;
	}
	const key = cx + ',' + cy;
	return { cx, cy, key, topic: cells.prefix + key };
}

/** The cell descriptor for a position under the topic's cell size, or null outside safe integers. */
function _cellEntryAt(cells, x, y) {
	const cx = Math.floor(x / cells.size), cy = Math.floor(y / cells.size);
	return Number.isSafeInteger(cx) && Number.isSafeInteger(cy) ? _internCell(cells, cx, cy) : null;
}

// A numeric id is shared across the room, but an assignment is visible
// only on a cell where the recipient is entitled to see the entity.
function _announceCellKeys(rec, topic, event, data) {
	const known = rec.cells.announced;
	if (!known || (event !== 'cell-batch' && data?.entityId === undefined)) return;
	let published = known.get(topic);
	let keys;
	const entries = event === 'cell-batch' ? data.entries : null;
	for (let i = 0; i < (entries ? entries.length : 1); i++) {
		const entry = entries ? entries[i] : data;
		if (!Number.isSafeInteger(entry.entityId)) continue;
		if (published?.get(entry.key) !== entry.entityId) {
			(keys ??= []).push([entry.entityId, entry.key]);
			if (!published) known.set(topic, published = new Map());
			published.set(entry.key, entry.entityId);
		}
		if (entry.remove || event === 'remove') published.delete(entry.key);
	}
	if (published && !published.size) known.delete(topic);
	if (keys) {
		try {
			const sent = rec.caps.publish
				? _platformPublish(rec.platform, topic, 'entity-keys', { keys }, UNSEQUENCED)
				: rec.platform.publishWire(topic, 'entity-keys', { keys }, rec.cells.codec, UNSEQUENCED);
			if (sent === false) {
				known.delete(topic);
				return false;
			}
		} catch (error) {
			known.delete(topic);
			throw error;
		}
	}
}

/** Publish a cell-scoped frame (update / remove / event) via the stateless shared codec. */
function _smoothPublishCell(rec, topic, event, data, received = false, excludeWs = undefined, packCache = null) {
	const cells = rec.cells;
	const platform = rec.platform;
	if (cells.sleepers && (received || rec.sleeping.size)) _recordCellSleepers(rec, topic, event, data, received);
	if (cells.syncing !== null) _recordCellMoves(cells, topic, event, data);
	const canPublishWire = Boolean(cells.codec && rec.caps.publishWire);
	if (excludeWs != null && !canPublishWire) {
		_smoothPublishCellExcluding(rec, topic, event, data, new Set([excludeWs]), received, packCache);
		return;
	}
	data = _smoothWireFrame(rec, event, data, packCache);
	if (data === _SMOOTH_PACK_FAILED) return;
	if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	if (canPublishWire) {
		if (_announceCellKeys(rec, topic, event, data) === false) {
			// A refused mapping must never send an ambiguous id. Keep the
			// full keys for this delivery and retry the mapping next time.
			data = event === 'cell-batch'
				? { ...data, entries: data.entries.map(e => ({ ...e, entityId: undefined })) }
				: { ...data, entityId: undefined };
		}
		if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
		if (!cells.registered && rec.caps.registerWireCodec) {
			platform.registerWireCodec(cells.codec);
			cells.registered = true;
		}
		platform.publishWire(topic, event, data, cells.codec, excludeWs != null ? { excludeWs, seq: false } : UNSEQUENCED);
	} else if (rec.caps.publish) {
		_platformPublish(platform, topic, event, data, { compress: false, seq: false });
	}
}

/**
 * Resolve the local socket(s) belonging to `excludeIdentity` on a relay
 * receiver, accounting for concurrent forwarded joins alongside a committed
 * socket.
 */
function _smoothExcludeSockets(rec, excludeIdentity) {
	const committedWs = rec.registry.get(excludeIdentity);
	if (rec.joiningSockets === null) return { singleExclude: committedWs, excluded: null };
	const joining = rec.joiningSockets.get(excludeIdentity);
	if (joining === undefined) return { singleExclude: committedWs, excluded: null };
	let singleExclude = committedWs !== undefined && !_smoothClosedWs.has(committedWs) ? committedWs : undefined;
	/** @type {Set<any> | null} */
	let excluded = null;
	for (let i = 0; i < joining.length; i++) {
		const ws = joining[i];
		if (_smoothClosedWs.has(ws)) continue;
		if (singleExclude === undefined) {
			singleExclude = ws;
		} else if (ws !== singleExclude) {
			if (excluded === null) {
				excluded = new Set();
				excluded.add(singleExclude);
			}
			excluded.add(ws);
		}
	}
	return { singleExclude, excluded };
}

/**
 * Deliver a relayed cell-scoped broadcast when an identity maps to two or more
 * live local sockets on this worker (mirroring `_smoothPublishExcluding`).
 */
function _smoothPublishCellExcluding(rec, topic, event, data, excluded, received = false, packCache = null) {
	const cells = rec.cells;
	const platform = rec.platform;
	data = _smoothWireFrame(rec, event, data, packCache);
	if (data === _SMOOTH_PACK_FAILED) return;
	if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) return;
	const canSendWire = Boolean(cells.codec && rec.caps.sendWire);
	if (canSendWire && !cells.registered && rec.caps.registerWireCodec) {
		platform.registerWireCodec(cells.codec);
		cells.registered = true;
	}
	const hasForEach = rec.caps.forEachSubscriber;
	const canFanOut = canSendWire || ((hasForEach || rec.caps.publishWire) && rec.caps.send);
	if (!canFanOut) {
		if (rec.caps.publish) _platformPublish(platform, topic, event, data, { compress: false, seq: false });
		return;
	}
	const delivered = new Set();
	let fenced = false;
	const sendIfEligible = (ws) => {
		if (fenced || !ws || excluded.has(ws) || delivered.has(ws) || _smoothClosedWs.has(ws)) return;
		if (platform.smooth && (received ? received !== rec.lastSeenEpoch : !_smoothOwnerValid(rec))) {
			fenced = true;
			return;
		}
		if (!hasForEach && typeof ws.isSubscribed === 'function') {
			try { if (!ws.isSubscribed(topic)) return; } catch { return; }
		}
		delivered.add(ws);
		if (canSendWire) platform.sendWire(ws, topic, event, data, cells.codec);
		else platform.send(ws, topic, event, data, { compress: false });
	};
	if (hasForEach) {
		platform.forEachSubscriber(topic, sendIfEligible);
		return;
	}
	const cellKey = topic.slice(cells.prefix.length);
	for (const tabs of cells.tabs.values()) for (const tab of tabs.values()) {
		if (tab.subs.has(cellKey)) sendIfEligible(tab.ws);
	}
	if (rec.joiningSockets !== null) {
		for (const list of rec.joiningSockets.values()) {
			for (let i = 0; i < list.length; i++) {
				const ws = list[i];
				if (ws && typeof ws.isSubscribed === 'function') sendIfEligible(ws);
			}
		}
	}
}

/** Remember an entity's last spatial cell before same-tick removal so its drained events still route locally. */
function _smoothRecordRemovedCell(rec, key, state) {
	const cells = rec.cells;
	let entry;
	if (state !== undefined) {
		const p = _smoothCellPosition(rec, state);
		entry = p !== null ? _cellEntryAt(cells, p.x, p.y) : null;
	} else {
		entry = cells.entityEntry.get(key);
	}
	if (entry !== undefined) {
		if (cells.tickRemovedCells === null) cells.tickRemovedCells = new Map();
		cells.tickRemovedCells.set(key, entry);
	}
}

/** Resolve the emitting entity key for a drained event in cells mode. */
function _smoothEventEntityKey(rec, e) {
	if (e.opts && typeof e.opts[_SMOOTH_EVENT_ENTITY] === 'string') return e.opts[_SMOOTH_EVENT_ENTITY];
	if (e.ws) {
		if (_isSmoothSurrogate(e.ws)) return e.ws.identity;
		return rec.cells.wsKey.get(e.ws);
	}
	return undefined;
}

/**
 * Resolve the target spatial cell descriptor (null for 'all') for a discrete event in cells mode.
 * Precedence: explicit `opts.pos` (`null` or invalid routes to `'all'`),
 * explicit `opts.entity`, then the emitting entity's current cell, falling
 * back to `'all'` when no finite position resolves.
 */
function _smoothResolveEventCell(rec, fallbackEntityKey, opts) {
	const cells = rec.cells;
	if (opts && opts.pos !== undefined) {
		const pos = opts.pos;
		if (pos !== null && typeof pos === 'object' && typeof pos.x === 'number' && typeof pos.y === 'number' && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
			return _cellEntryAt(cells, pos.x, pos.y);
		}
		return null;
	}
	const entityKey = opts && typeof opts.entity === 'string' ? opts.entity : fallbackEntityKey;
	if (typeof entityKey === 'string') {
		if (!(rec.broadcastEvery > 1 && rec.pendingWire.has(entityKey))) {
			const known = cells.entityEntry.get(entityKey);
			if (known !== undefined) return known;
		}
		const ent = rec.authority.get(entityKey);
		if (ent !== undefined) {
			const p = _smoothCellPosition(rec, ent.state);
			return p !== null ? _cellEntryAt(cells, p.x, p.y) : null;
		}
		if (cells.tickRemovedCells !== null) {
			const removedCell = cells.tickRemovedCells.get(entityKey);
			if (removedCell !== undefined) return removedCell;
		}
	}
	return null;
}

/**
 * Publish one discrete event (from `apply` drain or `hitTest` resolution),
 * routing to the event's spatial cell topic when `interest.cells` is enabled
 * unless `opts.global` requests a room-wide base-topic broadcast.
 */
function _smoothPublishEvent(rec, cluster, epoch, wire, opts, authorWs, authorKey, commanded, valid, packCache = null) {
	const isGlobal = !!(opts && opts.global);
	const toAuthor = !!(opts && opts.toAuthor);
	const authorIncluded = toAuthor || isGlobal;
	const isSurrogate = authorWs ? _isSmoothSurrogate(authorWs) : false;
	// A discrete event can also originate between ticks. Flush the author
	// before publishing, even when the event key identifies something else.
	if (rec.pendingAcks.size && authorWs) {
		if (valid && !valid()) return;
		if (isSurrogate) _flushSmoothAck(rec, authorWs.identity, packCache);
		else {
			const member = rec.closeMembers?.get(authorWs);
			if (member) for (const key of member.keys) _flushSmoothAck(rec, key, packCache);
		}
		if (valid && !valid()) return;
	}
	const isServer = !!(authorWs && (authorWs.__smoothServer || authorWs.__smoothHandover));
	const isLiveLocal = Boolean(authorWs && !isSurrogate && !isServer && !_smoothClosedWs.has(authorWs));
	if (rec.cells !== null && !isGlobal) {
		const entry = _smoothResolveEventCell(rec, authorKey, opts);
		const cellKey = entry === null ? 'all' : entry.key;
		const topic = entry === null ? rec.cells.allTopic : entry.topic;
		if (valid && !valid()) return;
		const localExclude = !authorIncluded && rec.noEcho && commanded && isLiveLocal ? authorWs : undefined;
		_smoothPublishCell(rec, topic, 'event', wire, false, localExclude);
		// Ensure `toAuthor: true` still reaches a live registered local author
		// whose camera or cell block does not include the event's cell (for
		// example a distant `opts.pos` impact or a free-cam override) without
		// double-delivering when the author is already subscribed to that cell.
		if (toAuthor && isLiveLocal && typeof authorKey === 'string' && rec.registry.get(authorKey) === authorWs) {
			const authorSubs = rec.cells.subs.get(authorKey);
			if (!authorSubs || !authorSubs.has(cellKey)) {
				_smoothSendTo(rec, authorWs, 'event', wire);
			}
		}
		if (cluster) {
			const relayExclude = !authorIncluded && rec.noEcho && commanded && isSurrogate ? authorWs.identity : undefined;
			if (!valid || valid()) _smoothRelayCell(rec, topic, 'event', wire, relayExclude);
			// Mirror the local `toAuthor` fallback for remote cluster authors over
			// the cell topic (preserving v1 coordinator lease-key mapping): the home
			// worker delivers directly only if the author is local and not already
			// subscribed to `cellKey`.
			if (toAuthor && isSurrogate && typeof authorWs.identity === 'string') {
				if (!valid || valid()) {
					_smoothRelayCell(rec, topic, '__author-event', wire, authorWs.identity);
				}
			}
		}
		return;
	}
	if (cluster) {
		// Local author excluded only when its socket is on THIS instance.
		const localExclude = !authorIncluded && rec.noEcho && commanded && isLiveLocal ? authorWs : undefined;
		_smoothPublish(rec, 'event', wire, localExclude);
		// A remote author is excluded on its own instance via the relay
		// (the surrogate carries the author's identity).
		const relayExclude = !authorIncluded && rec.noEcho && commanded && isSurrogate ? authorWs.identity : undefined;
		if (typeof cluster.relayBroadcast === 'function') {
			if (!valid || valid()) cluster.relayBroadcast(rec.wireTopic, 'event', wire, relayExclude, rec.eventSeq++, epoch);
		}
	} else {
		const excludeWs = !authorIncluded && rec.noEcho && commanded && isLiveLocal ? authorWs : undefined;
		_smoothPublish(rec, 'event', wire, excludeWs);
	}
}

/**
 * Safely read an entity's cell position from `cells.position(state)`. A throw
 * is reported and treated as no position (so the entity routes to the `all`
 * cell and other entities keep publishing on the same tick).
 * @param {any} rec @param {any} state
 * @returns {{ x: number, y: number } | null}
 */
function _smoothCellPosition(rec, state) {
	let p;
	try {
		p = rec.cells.position(state);
	} catch (err) {
		_smoothReportFailure(rec, err, false, 'position');
		return null;
	}
	return p && typeof p.x === 'number' && typeof p.y === 'number' && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
}

/**
 * Cross-node leg of a cell publish: a cluster OWNER relays the frame (with its
 * cell topic) over the smooth coordinator so every other instance can republish
 * it to ITS local cell subscribers. Rides the same relay - and the same
 * `rec.eventSeq` counter - as the base-topic broadcasts, so the receiver's
 * per-owner seq watermark covers base and cell frames alike, in channel order.
 * A no-op single-instance and on a non-owner (byte-identical to before).
 */
function _smoothRelayCell(rec, topic, event, data, excludeIdentity = undefined) {
	const cluster = rec.platform && rec.platform.smooth;
	if (cluster && _smoothOwnerValid(rec) && typeof cluster.relayBroadcast === 'function') {
		cluster.relayBroadcast(topic, event, data, excludeIdentity, rec.eventSeq++, rec.ownerEpoch);
	}
}

// Keep the full simulation state until each worker packs its own client
// frames. The coordinator and the platform may retain the published arrays.
function _cellChange(rec, topic, entry, t, cache, descriptor) {
	const cells = rec.cells;
	// A short key is already as small as a mapped id plus its assignment
	// amortized across a few frames. Avoid a control frame for a lone byte.
	if (cells.ids && entry.key.length > 2 && entry.entityId === undefined) entry.entityId = cells.ids.getOrAssign(entry.key);
	if (cells.flushing && entry.remove) {
		// A publish hook may close a socket synchronously. Its removal
		// must follow any update already staged for this tick.
		const group = cells.groups.get(topic);
		if (group?.entries) group.leaving = true;
		else if (group) {
			if (group.descriptor) group.descriptor.group = null;
			cells.groups.delete(topic);
		}
		(cells.departures ??= []).push({ topic, entry });
		return;
	}
	if (cells.collecting) {
		let group = descriptor?.group ?? cells.groups.get(topic);
		if (!group) {
			group = { topic, entries: null, leaving: false, descriptor, key: entry.key, id: entry.entityId };
			if (descriptor) descriptor.group = group;
			cells.groups.set(topic, group);
		}
		const previous = group.entries;
		if (!previous) {
			cells.active.push(group);
			group.entries = entry;
		} else if (Array.isArray(previous)) previous.push(entry);
		else {
			// A singleton has its own stamp. A group carries one shared stamp.
			if (previous.t !== undefined) previous.t = undefined;
			group.entries = [previous, entry];
		}
		if (entry.remove) group.leaving = true;
		return;
	}
	if (entry.remove && cells.groups) {
		const previous = cells.groups.get(topic);
		if (previous?.descriptor) previous.descriptor.group = null;
		cells.groups.delete(topic);
	}
	_singleCellChange(rec, topic, entry, t, cache);
}

function _resetCellGroups(cells) {
	for (const group of cells.active) {
		group.entries = null;
		if (group.leaving) {
			if (group.descriptor) group.descriptor.group = null;
			cells.groups.delete(group.topic);
		}
	}
	cells.active.length = 0;
	cells.collecting = false;
}

function _singleCellChange(rec, topic, entry, t, cache) {
	const event = entry.remove ? 'remove' : 'update';
	if (!entry.remove) {
		entry.t = t;
		if (rec.cells.fullT) entry.fullT = true;
	}
	_smoothPublishCell(rec, topic, event, entry, false, undefined, cache);
	if (rec.platform.smooth) _smoothRelayCell(rec, topic, event, entry);
}

function _flushCells(rec, t, cache, epoch) {
	const cells = rec.cells;
	cells.collecting = false;
	cells.flushing = true;
	try {
		for (let index = 0; index < cells.active.length; index++) {
			const group = cells.active[index];
			const { topic, entries } = group;
			if (!Array.isArray(entries)) {
				if (entries.t === t && !cells.fullT && !rec.platform.smooth) {
					_smoothPublishCell(rec, topic, 'update', entries, false, undefined, cache);
					continue;
				}
				_singleCellChange(rec, topic, entries, t, cache);
				continue;
			}
			for (let i = 0; i < entries.length; i += cells.groupLimit) {
				if (rec.platform.smooth && !_smoothOwnerValid(rec, epoch)) return;
				const chunk = entries.length <= cells.groupLimit ? entries : entries.slice(i, i + cells.groupLimit);
				const data = { t, entries: chunk, ...(cells.fullT && { fullT: true }) };
				_smoothPublishCell(rec, topic, 'cell-batch', data, false, undefined, cache);
				if (rec.platform.smooth && !_smoothOwnerValid(rec, epoch)) return;
				_smoothRelayCell(rec, topic, 'cell-batch', data);
			}
		}
	} finally {
		_resetCellGroups(cells);
		cells.flushing = false;
		const departures = cells.departures;
		if (departures) {
			cells.departures = null;
			for (const { topic, entry } of departures) {
				if (rec.platform.smooth && !_smoothOwnerValid(rec, epoch)) break;
				_singleCellChange(rec, topic, entry, t, cache);
			}
		}
	}
}

/**
 * Route one entity update to its cell topic. On a cell transition, first tell the
 * old cell's subscribers to drop the entity (a subscriber of only the old cell
 * would otherwise keep a stale copy). A subscriber of BOTH cells resolves the
 * remove/update pair by its own per-cell bookkeeping (a remove only drops the
 * entity if it has not since been re-placed in another cell - client side).
 * Returns the resolved finite position (or null) so the caller can drive
 * own-entity follow without invoking `cells.position` a second time.
 */
function _smoothCellUpdate(rec, key, state, t, packCache = null, position = undefined) {
	const cells = rec.cells;
	const p = position === undefined ? _smoothCellPosition(rec, state) : position;
	const entry = p !== null ? _cellEntryAt(cells, p.x, p.y) : null;
	const cellKey = entry !== null ? entry.key : 'all';
	const topic = entry !== null ? entry.topic : cells.allTopic;
	const prev = cells.entityCell.get(key);
	// A join may have previewed a move that was reversed before broadcast.
	if (prev !== cellKey || cells.previewTick !== null) {
		// The position callback can synchronously close a socket.
		if (!cells.currentCells.entries.has(key)) return null;
		cells.currentCells.set(key, cellKey);
		if (cells.unplaced.size) cells.unplaced.delete(key);
	}
	let restedTopic;
	if (prev !== undefined && prev !== cellKey) {
		const prevEntry = cells.entityEntry.get(key);
		const prevTopic = prevEntry ? prevEntry.topic : cells.allTopic;
		const rested = cells.woken?.get(key);
		if (rested === undefined) _cellChange(rec, prevTopic, { key, remove: true }, t, packCache);
		else {
			// See _smoothCellRemove. The removal follows the new position here,
			// so a viewer of both cells keeps the entity and its motion.
			restedTopic = prevTopic;
			_cellChange(rec, prevTopic, { key, data: rested }, Math.max(0, t - rec.tickMs * rec.broadcastEvery), packCache);
		}
	}
	if (prev !== cellKey) {
		cells.entityCell.set(key, cellKey);
		cells.entityEntry.set(key, entry);
	}
	const group = entry?.group;
	if (group && cells.collecting && !group.entries) {
		const entityId = group.key === key ? group.id : cells.ids && key.length > 2 ? cells.ids.getOrAssign(key) : undefined;
		group.entries = { key, data: state, entityId, t };
		cells.active.push(group);
	} else {
		_cellChange(rec, topic, { key, data: state }, t, packCache, entry);
	}
	if (restedTopic !== undefined) _cellChange(rec, restedTopic, { key, remove: true }, t, packCache);
	return p;
}

// Index the published position, which may lag the simulation. An edge
// receives the full state and applies the same sleep policy locally.
function _recordCellSleepers(rec, topic, event, data, received) {
	const cell = topic.slice(rec.cells.prefix.length);
	if (received && Number.isFinite(data?.t)) rec.cells.ownerOffset = data.t - wallEpoch();
	if (event === 'cell-batch') {
		for (const item of data.entries) _recordCellSleeper(rec, cell, item, item.remove, received);
	} else if (event === 'update' || event === 'remove') {
		_recordCellSleeper(rec, cell, data, event === 'remove', received);
	}
}

function _recordCellSleeper(rec, cell, item, remove, received) {
	const { sleepers } = rec.cells;
	if (remove) {
		// A move's old-cell removal can follow the new-cell update.
		if (received && sleepers.get(item.key) === cell) {
			sleepers.delete(item.key);
			rec.sleeping.delete(item.key);
		}
		return;
	}
	if (received) _smoothWakeOrChange(rec, item.key, item.data);
	if (rec.sleeping.has(item.key)) sleepers.set(item.key, cell);
}

// Synchronous grants append to the current block. A camera change can
// also append grants that were pending until the entire view was ready.
function _sendNewCellSleepers(rec, tab, count, limits) {
	let retained = tab.subs.size - count;
	for (const entry of tab.subs.values()) {
		if (retained-- > 0) continue;
		_sendCellSleepers(rec, tab, entry, limits?.get(entry?.key ?? 'all'));
		if (--count === 0) break;
	}
}

/** Entries in one first-sight frame. */
const SLEEPER_FRAME_MAX = 256;

// The transition already went to the old subscribers. Only the newly
// admitted socket needs this copy. A full key needs no id announcement.
function _sendCellSleepers(rec, tab, entry, limit = Infinity) {
	const { cells, platform } = rec;
	const cell = entry?.key ?? 'all';
	const since = tab.left?.get(cell) ?? 0;
	if (since > 0) tab.left.delete(cell);
	const bucket = cells.sleepers.buckets.get(cell);
	if (!bucket) return;
	const { ws } = tab;
	const topic = entry?.topic ?? cells.allTopic;
	// Match the owner's timeline when a later wake follows an edge catch-up.
	const t = Math.max(0, wallEpoch() + (rec.owned ? 0 : cells.ownerOffset ?? 0));
	const epoch = rec.lastSeenEpoch;
	// A cell frame carries one entity unless the adapter declares a group
	// limit. Every client reads a batch on the room topic. It has no stamp
	// there, which places it on the estimated owner clock.
	const grouped = cells.codec && rec.caps.sendWire ? cells.groupLimit : 0;
	const capacity = grouped || (rec.caps.send ? SLEEPER_FRAME_MAX : 1);
	let entries = [];
	function send() {
		if (tab.closed || !tab.subs.has(cell) || _smoothClosedWs.has(ws) || _smoothTopics.get(rec.name) !== rec) return false;
		if (typeof ws.isSubscribed === 'function') {
			try { if (!ws.isSubscribed(topic)) return false; } catch { return false; }
		}
		if (platform.smooth && (rec.owned ? !_smoothOwnerValid(rec) : rec.lastSeenEpoch !== epoch)) return false;
		if (entries.length > 1 && !grouped) {
			platform.send(ws, rec.wireTopic, 'update-batch', { updates: entries }, { compress: false });
			return true;
		}
		const single = entries.length === 1;
		const event = single ? 'update' : 'cell-batch';
		const data = single ? { ...entries[0], t, fullT: true } : { t, fullT: true, entries };
		if (cells.codec && rec.caps.sendWire) {
			if (!cells.registered && rec.caps.registerWireCodec) {
				platform.registerWireCodec(cells.codec);
				cells.registered = true;
			}
			platform.sendWire(ws, topic, event, data, cells.codec);
		} else if (rec.caps.send) platform.send(ws, topic, event, data, { compress: false });
		return true;
	}
	for (const { key, order } of bucket) {
		if (order < since || order >= limit) continue;
		const marker = rec.sleeping.get(key);
		if (!marker || key === tab.identity) continue;
		const data = _smoothPackState(rec, marker.state);
		if (data === _SMOOTH_PACK_FAILED || rec.sleeping.get(key) !== marker) continue;
		entries.push({ key, data });
		if (entries.length === capacity) {
			if (!send()) return;
			entries = [];
		}
	}
	if (entries.length) send();
}

/** Cells per socket that remember which resting states it already has. */
const LEFT_CELLS_MAX = 1024;

// A client keeps the peers of a cell it left. On its return it only needs
// those that came to rest in the meantime, however often a camera moves
// back and forth. A sync replaces the client's peers and starts over.
function _leaveCell(cells, tab, key) {
	tab.subs.delete(key);
	if (!cells.sleepers?.buckets.has(key)) return;
	const left = tab.left ??= new Map();
	left.delete(key);
	if (left.size >= LEFT_CELLS_MAX) left.delete(left.keys().next().value);
	left.set(key, cells.sleepers.nextOrder);
}

/**
 * Publish an entity removal to its last-known cell and forget it. A viewer can
 * know a resting entity only from its sync reply or a first-sight batch. Clients
 * without grouped cell frames ignore a cell removal until that cell has sent
 * them the entity, so its resting state goes out once more ahead of the removal.
 */
function _smoothCellRemove(rec, key, rested) {
	const cells = rec.cells;
	rec.pendingWire.delete(key);
	rec.pendingJoins.delete(key);
	cells.unplaced.delete(key);
	cells.currentCells.delete(key);
	cells.sleepers?.delete(key);
	const prev = cells.entityCell.get(key);
	if (prev !== undefined) {
		const prevEntry = cells.entityEntry.get(key);
		const prevTopic = prevEntry ? prevEntry.topic : cells.allTopic;
		try {
			if (rested && !cells.groupLimit) _cellChange(rec, prevTopic, { key, data: rested.state }, wallEpoch());
			_cellChange(rec, prevTopic, { key, remove: true });
		} finally {
			cells.entityCell.delete(key);
			cells.entityEntry.delete(key);
			cells.ids?.release(key);
		}
	} else cells.ids?.release(key);
}

// The registry tracks a single player. Spectator cameras belong to individual
// sockets, including two tabs with the same identity and an in-flight takeover.
function _cellTab(rec, identity, ws) {
	const cells = rec.cells;
	let tabs = cells.tabs.get(identity);
	if (!tabs) cells.tabs.set(identity, tabs = new Map());
	let tab = tabs.get(ws);
	if (!tab) {
		tab = { ws, identity, subs: new Map(), pending: new Map(), bounds: null, request: null, center: undefined, closed: false, syncOrder: 0, left: null };
		tabs.set(ws, tab);
		_smoothTrack(rec, ws)?.keys.add(identity);
	}
	return tab;
}

function _selectCellTab(cells, tab) {
	const { identity, ws } = tab;
	cells.subs.set(identity, tab.subs);
	cells.bounds.set(identity, tab.bounds);
	cells.wsIdentity.set(ws, identity);
	if (tab.center === undefined) cells.centers.delete(identity);
	else cells.centers.set(identity, tab.center);
}

function _setCellCenter(cells, tab, applied) {
	tab.center = applied;
	if (cells.bounds.get(tab.identity) === tab.bounds) {
		if (applied) cells.centers.set(tab.identity, applied);
		else cells.centers.delete(tab.identity);
	}
}

function _commitCellCenter(rec, placement, view, applied) {
	const { tab, follow } = placement;
	const { ws, identity } = tab;
	// Committing trims old entries and appends the pending grants. Only
	// the new suffix needs a first sight. Sync has its own scoped roster.
	const added = rec.sleeping && tab.subs.size + tab.pending.size - placement.before;
	if (_finishCellRequest(rec, placement, view === undefined || rec.views.get(ws)?.id === view)) {
		_setCellCenter(rec.cells, tab, applied);
		if (added && rec.sleeping.size) _sendNewCellSleepers(rec, tab, added, placement.sleepLimits);
	} else if (follow && rec.registry.get(identity) === ws && !rec.cells.centers.has(identity)) {
		_updateCellSubs(rec, identity, ws, follow.x, follow.y);
	}
}

async function _awaitCellCenter(rec, placement, view, applied) {
	await placement.ready;
	_commitCellCenter(rec, placement, view, applied);
}

function _cellCenter(cells, identity, ws) {
	if (!ws || cells.bounds.get(identity)?.ws === ws) return cells.centers.get(identity);
	return cells.tabs.get(identity)?.get(ws)?.center ?? cells.centers.get(identity);
}

function _unsubscribeCell(rec, ws, key, entry, late = false) {
	// A late grant may overlap another pan or another identity on this socket.
	const current = late ? (_smoothTopics.get(rec.name) ?? rec) : rec;
	const keys = current.closeMembers?.get(ws)?.keys;
	if (keys && (late || keys.size > 1) && current.cells) for (const id of keys) {
		const tab = current.cells.tabs.get(id)?.get(ws);
		if (tab && (tab.subs.has(key) || tab.pending.has(key))) return;
	}
	const topic = entry?.topic ?? rec.cells.allTopic;
	_forgetGuardedTopic(ws, topic);
	if (rec.caps.unsubscribe) {
		try { rec.platform.unsubscribe(ws, topic); return; } catch { /* closing socket */ }
	}
	try { if (releaseSubscription(ws, topic)) return; } catch { /* freed handle */ }
	try { ws.unsubscribe(topic); } catch { /* freed handle */ }
}

// Synchronous grants are appended to the existing Map. If a placement
// aborts or has to yield, detach precisely that new suffix before any
// suspension. No per-grant staging array is needed on synchronous pans.
function _detachCellGrants(rec, tab, request, pending) {
	if (tab.subs.size === request.before) return;
	let left = request.before;
	for (const entry of tab.subs.values()) {
		if (left-- > 0) continue;
		const key = entry?.key ?? 'all';
		tab.subs.delete(key);
		if (pending) {
			tab.pending.set(key, { entry, topic: entry?.topic ?? rec.cells.allTopic });
			if (rec.cells.sleepers) (request.sleepLimits ??= new Map()).set(key, rec.cells.sleepers.nextOrder);
		} else _unsubscribeCell(rec, tab.ws, key, entry);
	}
}

function _cancelCellGrants(rec, tab) {
	const request = tab.request;
	tab.request = null;
	if (request) {
		if (request.restoreValid) tab.bounds.valid = true;
		_detachCellGrants(rec, tab, request, false);
		request.follow = undefined;
		request.resolve?.();
	}
	for (const [key, grant] of tab.pending) {
		tab.pending.delete(key);
		if (grant.token) _cancelGuardedSubscribe(tab.ws, grant.topic, grant.token);
		_unsubscribeCell(rec, tab.ws, key, grant.entry);
	}
}

function _releaseCellTab(rec, tab) {
	const { ws, identity } = tab;
	const cells = rec.cells;
	const tabs = cells.tabs.get(identity);
	if (tabs?.get(ws) !== tab) return;
	tabs.delete(ws);
	tab.closed = true;
	if (!tabs.size) cells.tabs.delete(identity);
	_cancelCellGrants(rec, tab);
	if (!_smoothClosedWs.has(ws)) {
		for (const [key, entry] of tab.subs) _unsubscribeCell(rec, ws, key, entry);
	}
	if (cells.wsIdentity.get(ws) === identity) cells.wsIdentity.delete(ws);
	if (cells.bounds.get(identity)?.ws === ws) {
		cells.subs.delete(identity);
		cells.bounds.delete(identity);
		cells.centers.delete(identity);
		const owner = rec.registry.get(identity);
		for (const other of tabs.values()) {
			if (other.bounds && (!owner || owner === other.ws)) { _selectCellTab(cells, other); break; }
		}
	}
	_smoothPruneKey(rec, identity, ws);
}

function _clearCellTabs(rec, reload = false) {
	if (!rec.cells) return;
	for (const tabs of rec.cells.tabs.values()) for (const tab of tabs.values()) {
		if (reload && tab.bounds) {
			if (tab.pending.size && !tab.request) tab.bounds.valid = false;
			_cancelCellGrants(rec, tab);
		} else _releaseCellTab(rec, tab);
	}
}

// A follow commits each admitted cell independently. Sync and explicit camera
// changes reserve the new grants until the caller can commit the entire view.
function _settleCellGrant(rec, tab, key, grant, denial, error, deferred = false) {
	const { ws } = tab;
	const { topic, entry, token } = grant;
	if (tab.pending.get(key) !== grant) {
		if (!denial) _unsubscribeCell(rec, ws, key, entry, true);
		return;
	}
	if (token) {
		if (error) _cancelGuardedSubscribe(ws, topic, token);
		else if (_endGuardedSubscribe(ws, topic, token, denial) !== null) {
			error = new LiveError('TENANT_GUARD_REQUIRED', 'Smooth cell subscribe requires tenant hooks');
		}
		grant.token = null;
	}
	if (denial) error = new LiveError(_denialCode(denial), 'Smooth cell subscribe denied');
	if (_smoothClosedWs.has(ws) || _smoothTopics.get(rec.name) !== rec) {
		_releaseCellTab(rec, tab);
		return;
	}
	if (!error) rec.cells.announced?.delete(topic);
	const request = tab.request;
	if (request) {
		if (error) request.error ??= error;
		else if (rec.cells.sleepers) (request.sleepLimits ??= new Map()).set(key, grant.sleepLimit ?? rec.cells.sleepers.nextOrder);
		if (--request.waiting === 0 || error) request.resolve?.();
	} else {
		tab.pending.delete(key);
		if (!error) {
			tab.subs.set(key, entry);
			// Immediate grants are covered by the placement's new suffix.
			if (deferred && rec.sleeping?.size) _sendCellSleepers(rec, tab, entry, grant.sleepLimit);
		} else {
			tab.bounds.valid = false;
			if (!denial) _unsubscribeCell(rec, ws, key, entry);
		}
	}
}

function _reserveCellGrant(rec, tab, request, key, entry, topic, token, result, failure) {
	const { ws } = tab;
	const grant = { topic, entry, token };
	if (!tab.closed && tab.request === request) {
		tab.pending.set(key, grant);
		if (request) request.waiting++;
	} else if (token) _cancelGuardedSubscribe(ws, topic, token);
	if (result && typeof result.then === 'function') {
		// Native membership can precede promise settlement. Every sleep
		// transition from that point already reaches this socket by publish.
		if (rec.cells.sleepers && typeof ws.isSubscribed === 'function') {
			try { if (ws.isSubscribed(topic)) grant.sleepLimit = rec.cells.sleepers.nextOrder; }
			catch { /* the socket may have closed during subscription */ }
		}
		Promise.resolve(result).then(
			reason => _settleCellGrant(rec, tab, key, grant, _subscribeAnswer(reason), undefined, true),
			err => _settleCellGrant(rec, tab, key, grant, null, err || new LiveError('FORBIDDEN', 'Smooth cell subscribe denied'))
		);
	} else _settleCellGrant(rec, tab, key, grant, result, failure);
}

function _subscribeCell(rec, tab, key, entry) {
	const { ws, request } = tab;
	const topic = entry?.topic ?? rec.cells.allTopic;
	const token = rec.cells.tenantScoped ? _beginGuardedSubscribe(ws, topic) : null;
	let result;
	try { result = _subscribeAnswer(rec.platform.subscribe(ws, topic)); }
	catch (err) {
		_reserveCellGrant(rec, tab, request, key, entry, topic, token, null,
			err || new LiveError('FORBIDDEN', 'Smooth cell subscribe denied'));
		return;
	}
	if (!result && !token && !tab.closed && tab.request === request) {
		// A synchronous grant needs no reservation or promise handlers.
		if (rec.cells.announced?.size) rec.cells.announced.delete(topic);
		tab.subs.set(key, entry);
	} else _reserveCellGrant(rec, tab, request, key, entry, topic, token, result);
}

// After a full block of consecutive single-axis moves every remaining
// spatial key was appended as part of a leading edge, in travel order.
// Only a prefix can then leave the block. Any jump, reversal, asynchronous
// admission or camera change resets the proof and falls back to a full scan.
function _orderedCellExit(old, x, y, x1, y1, kx0, kx1, ky0, ky1) {
	const dx = x - old.wx0, dy = y - old.wy0;
	if (Math.abs(dx) + Math.abs(dy) !== 1 || x1 - old.wx1 !== dx || y1 - old.wy1 !== dy
		|| kx0 - old.kx0 !== dx || kx1 - old.kx1 !== dx || ky0 - old.ky0 !== dy || ky1 - old.ky1 !== dy) {
		old.run = 0;
		return false;
	}
	const direction = dx || dy * 2;
	old.run = old.direction === direction ? old.run + 1 : 1;
	old.direction = direction;
	return old.run > (dx ? old.kx1 - old.kx0 + 1 : old.ky1 - old.ky0 + 1);
}

function _trimCellBlock(rec, tab, ordered = false, remaining = Infinity, bounds = tab.bounds) {
	const { kx0, kx1, ky0, ky1 } = bounds;
	const ws = tab.ws;
	const direct = rec.caps.unsubscribe && rec.closeMembers?.get(ws)?.keys.size === 1;
	for (const entry of tab.subs.values()) {
		if (!remaining--) break;
		if (entry && (entry.cx < kx0 || entry.cx > kx1 || entry.cy < ky0 || entry.cy > ky1)) {
			if (rec.cells.sleepers) _leaveCell(rec.cells, tab, entry.key);
			else tab.subs.delete(entry.key);
			if (direct) {
				if (rec.cells.tenantScoped) _forgetGuardedTopic(ws, entry.topic);
				try { rec.platform.unsubscribe(ws, entry.topic); } catch { _unsubscribeCell(rec, ws, entry.key, entry); }
			} else _unsubscribeCell(rec, ws, entry.key, entry);
		} else if (ordered && entry) break;
	}
}

function _finishCellRequest(rec, request, valid = true) {
	const { tab, bounds } = request;
	if (tab.request !== request) return false;
	if (!valid || request.error || _smoothClosedWs.has(tab.ws) || _smoothTopics.get(rec.name) !== rec) {
		_cancelCellGrants(rec, tab);
		if (!tab.bounds) _releaseCellTab(rec, tab);
		return false;
	}
	tab.request = null;
	tab.bounds = bounds;
	_trimCellBlock(rec, tab, false, request.before);
	if (tab.pending.size) {
		for (const [key, grant] of tab.pending) {
			tab.subs.set(key, grant.entry);
			rec.cells.announced?.delete(grant.topic);
		}
		tab.pending.clear();
	}
	const active = rec.registry.get(tab.identity) ?? rec.cells.bounds.get(tab.identity)?.ws;
	if (!active || active === tab.ws) _selectCellTab(rec.cells, tab);
	else rec.cells.wsIdentity.set(tab.ws, tab.identity);
	return true;
}

// Sync replaces the client's id table. Retained subscriptions can extend
// outside the new roster because of the one-cell hysteresis margin.
function _resetCellAssignments(cells, identity) {
	if (!cells.announced?.size) return;
	const subs = cells.subs.get(identity);
	if (subs) for (const cell of subs.values()) cells.announced.delete(cell?.topic ?? cells.allTopic);
}

function _sameCellBlock(cells, bounds, x, y) {
	// A match to already validated integer endpoints also proves both
	// rectangles valid. Use identical arithmetic at fractional boundaries.
	const { radius, size } = cells;
	const margin = radius + size;
	return Math.floor((x - radius) / size) === bounds.wx0 && Math.floor((x + radius) / size) === bounds.wx1
		&& Math.floor((y - radius) / size) === bounds.wy0 && Math.floor((y + radius) / size) === bounds.wy1
		&& Math.floor((x - margin) / size) === bounds.kx0 && Math.floor((x + margin) / size) === bounds.kx1
		&& Math.floor((y - margin) / size) === bounds.ky0 && Math.floor((y + margin) / size) === bounds.ky1;
}

/**
 * Server-driven cell subscription: subscribe `ws` to the cell block covering
 * (x, y) plus the always-visible `all` cell, and unsubscribe cells it left
 * (outside the hysteresis keep-block). When the integer want/keep bounds match
 * the cached bounds for `(identity, ws)`, returns in O(1) with zero allocations.
 * On boundary crossings, iterates integer coordinates and tests keep-membership
 * arithmetically without allocating temporary Sets or re-concatenating topics.
 */
function _updateCellSubs(rec, identity, ws, x, y, tentative = false, globalOnly = false, existing) {
	if (!ws || !rec.caps.subscribe) return false;
	const cells = rec.cells;
	const camera = tentative && (existing || cells.tabs.get(identity)?.get(ws));
	const bounds = tentative ? camera?.bounds : cells.bounds.get(identity);
	const same = bounds != null && bounds.valid && bounds.ws === ws && (!camera || (!camera.pending.size && !camera.request));
	if (same && !globalOnly && _sameCellBlock(cells, bounds, x, y)) return true;
	// Evaluate the wider hysteresis block first so an out-of-range margin
	// rejects in O(1) without touching subscriptions or bounds.
	const keepRange = cells.keepRange;
	if (!cellRange(x, y, cells.radius + cells.size, cells.size, MAX_CELL_BLOCK, keepRange)) return false;
	const wantRange = cells.wantRange;
	if (!cellRange(x, y, cells.radius, cells.size, MAX_CELL_BLOCK, wantRange)) return false;
	const kx0 = keepRange.x, ky0 = keepRange.y;
	// An observer without a camera has an empty spatial block. Keep only
	// the global subscription and reuse the normal transfer and rollback.
	const kx1 = globalOnly ? kx0 - 1 : kx0 + keepRange.width - 1, ky1 = ky0 + keepRange.height - 1;
	const wx0 = wantRange.x, wy0 = wantRange.y;
	const wx1 = wx0 + wantRange.width - 1, wy1 = globalOnly ? wy0 - 1 : wy0 + wantRange.height - 1;
	if (_smoothClosedWs.has(ws) || _smoothTopics.get(rec.name) !== rec) return false;
	const tab = camera || _cellTab(rec, identity, ws);
	if (tab.request || (tentative && tab.pending.size)) {
		if (!tentative) {
			// A camera change takes precedence. Remember just the newest move
			// so a refused camera cannot strand a player at an older position.
			tab.request.follow = { x, y };
			return false;
		}
		if (tab.bounds && !tab.request) tab.bounds.valid = false;
		_cancelCellGrants(rec, tab);
	}
	const cur = tab.subs;
	const before = cur.size;
	const pending = tab.pending.size ? tab.pending : null;
	const target = (!tentative && tab.bounds) || { ws, valid: true, wx0, wx1, wy0, wy1, kx0, kx1, ky0, ky1, direction: 0, run: 0 };
	const request = tentative ? { tab, bounds: target, waiting: 0, before } : null;
	if (request) tab.request = request;
	else {
		target.valid = true;
		if (bounds !== target) {
			tab.bounds = target;
			_selectCellTab(cells, tab);
		}
		// Moving while a hook is pending must not reissue it every tick.
		// Keep admissions still in the latest hysteresis block alive.
		if (pending) for (const [key, grant] of pending) {
			const e = grant.entry;
			if (e && (e.cx < kx0 || e.cx > kx1 || e.cy < ky0 || e.cy > ky1)) {
				tab.pending.delete(key);
				if (grant.token) _cancelGuardedSubscribe(ws, grant.topic, grant.token);
				_unsubscribeCell(rec, ws, key, e);
			}
		}
	}
	outer: for (let cy = wy0; cy <= wy1; cy++) {
		const overlap = same && cy >= bounds.wy0 && cy <= bounds.wy1;
		for (let cx = wx0; cx <= wx1; cx++) {
			if (overlap && cx >= bounds.wx0 && cx <= bounds.wx1) {
				cx = bounds.wx1;
				continue;
			}
			const entry = _internCell(cells, cx, cy);
			if (!cur.has(entry.key) && (!pending || !pending.has(entry.key))) {
				_subscribeCell(rec, tab, entry.key, entry);
				if (tab.closed || tab.request !== request || (request && request.error)) break outer;
			}
		}
	}
	if (!cur.has('all') && (!pending || !pending.has('all')) && !request?.error && tab.request === request && !tab.closed) {
		_subscribeCell(rec, tab, 'all', null);
	}
	if (request) {
		if (!request.error && request.waiting && tab.request === request) {
			// Mixed synchronous and asynchronous grants share the same ownership
			// index while suspended, including during late cancellation cleanup.
			_detachCellGrants(rec, tab, request, true);
			// While the old block stays visible, collect even a return to
			// those same bounds as the latest follow position.
			if (tab.bounds?.valid) {
				request.restoreValid = true;
				tab.bounds.valid = false;
			}
			request.ready = new Promise(resolve => { request.resolve = resolve; });
		}
		return request;
	}
	if (tab.closed || tab.request) return false;
	const sequential = same && !pending && !tab.pending.size && target.valid;
	if (!sequential) target.run = 0;
	const ordered = sequential && _orderedCellExit(target, wx0, wy0, wx1, wy1, kx0, kx1, ky0, ky1);
	target.wx0 = wx0; target.wx1 = wx1;
	target.wy0 = wy0; target.wy1 = wy1;
	target.kx0 = kx0; target.kx1 = kx1;
	target.ky0 = ky0; target.ky1 = ky1;
	const added = cur.size - before;
	_trimCellBlock(rec, tab, ordered);
	if (added && rec.sleeping?.size) _sendNewCellSleepers(rec, tab, added);
	return true;
}

/**
 * Place a subscriber's cell block from its explicit reported center if it has one,
 * else from its own entity's current position, else from its last-known own
 * position (`cells.lastPos` - the fallback for a cluster non-owner, whose local
 * authority holds no entity). Called on join, on center report, and (for
 * own-entity followers) as the entity moves. Under centerPolicy 'own-entity' the
 * precedence flips: a positioned own entity (or lastPos) beats the override, so
 * only a connection with no entity anywhere resolves through its report.
 */
function _placeCellSubscriber(rec, identity, ws, valid, tentative = false, role, initial, clear = false) {
	if (!ws || (valid && !valid())) return false;
	const cells = rec.cells;
	const center = clear ? undefined : _cellCenter(cells, identity, ws);
	const observer = role === undefined ? _smoothObserver(rec.cfg, identity, rec.name) : role;
	if (observer === true) {
		if (center !== undefined) return _updateCellSubs(rec, identity, ws, center.x, center.y, tentative);
		return _updateCellSubs(rec, identity, ws, 0, 0, tentative, true);
	}
	if (center !== undefined && !cells.ownFirst) {
		return _updateCellSubs(rec, identity, ws, center.x, center.y, tentative);
	}
	const own = rec.authority.get(identity);
	if (own !== undefined || initial !== undefined) {
		const p = _smoothCellPosition(rec, own ? own.state : initial);
		if (valid && !valid()) return false;
		if (p !== null) {
			return _updateCellSubs(rec, identity, ws, p.x, p.y, tentative);
		}
	}
	const last = cells.lastPos.get(identity);
	if (last !== undefined) {
		return _updateCellSubs(rec, identity, ws, last.x, last.y, tentative);
	}
	if (center !== undefined) return _updateCellSubs(rec, identity, ws, center.x, center.y, tentative);
	if (observer === null && rec.registry.get(identity) === ws) {
		return _updateCellSubs(rec, identity, ws, 0, 0, tentative, true);
	}
	return false;
}

/**
 * Own-entity follow from an authoritative state that arrived OFF the local tick
 * (a cluster non-owner's ack, or a relayed cell update for a local identity):
 * record the position and, unless a reported center overrides it, re-place the
 * subscriber's cell block from it. The non-owner counterpart of the tick's
 * own-entity follow.
 */
function _smoothCellFollow(rec, identity, ws, state, epoch) {
	if (!ws || (epoch !== undefined && epoch !== rec.lastSeenEpoch)) return false;
	if (_smoothObserver(rec.cfg, identity, rec.name) === true) return false;
	const cells = rec.cells;
	const p = _smoothCellPosition(rec, state);
	if (epoch !== undefined && epoch !== rec.lastSeenEpoch) return false;
	if (p === null) return false;
	let last = cells.lastPos.get(identity);
	if (last === undefined) { last = { x: p.x, y: p.y }; cells.lastPos.set(identity, last); }
	else { last.x = p.x; last.y = p.y; }
	// Under 'own-entity' the entity always drives the block (a stored override is
	// inert for an entity owner); otherwise a reported center wins. _updateCellSubs
	// validates the safe grid domain before mutating subscriptions.
	if (cells.ownFirst || !cells.centers.has(identity)) _updateCellSubs(rec, identity, ws, p.x, p.y);
	return true;
}

function _releaseSpectator(rec, ws, identity) {
	const tab = rec.cells.tabs.get(identity)?.get(ws);
	if (tab) _releaseCellTab(rec, tab);
}

function _releaseCellSubs(rec, identity) {
	const cells = rec.cells;
	const ws = cells.bounds.get(identity)?.ws;
	if (ws) _releaseSpectator(rec, ws, identity);
	cells.lastPos.delete(identity);
}

// An existing player may finish a command while a new socket waits for
// admission. Keep the newly acknowledged state and its camera in step. A
// failing application pack still happens before the ownership transfer.
function _refreshCellPlayer(rec, key, initial, states, placement, before) {
	if (initial === _SMOOTH_OBSERVER || placement.tab.request !== placement || placement.error) return;
	const own = rec.authority.get(key);
	const state = own ? own.state : initial;
	if (Object.is(state, before)) return;
	try {
		const entry = states.find(item => item.key === key);
		const codec = rec.cfg.wire?.state;
		if (entry) entry.state = codec ? codec.pack(state) : state;
		if (rec.cells.ownFirst || !_cellCenter(rec.cells, key, placement.tab.ws)) {
			placement.follow = _smoothCellPosition(rec, state);
		}
	} catch (error) {
		_finishCellRequest(rec, placement, false);
		throw error;
	}
}

// A subscription hook can suspend after the roster was read. The decoder
// installs its cell listener only after sync, so it misses what the cells
// publish until then. Collect those changes once for all waiting syncs.
async function _awaitCellSync(rec, placement, states) {
	const { cells } = rec;
	const syncing = cells.syncing ??= { waiting: 0, order: 0, moves: new Map() };
	const start = syncing.order;
	syncing.waiting++;
	try { await placement.ready; }
	finally { if (--syncing.waiting === 0 && cells.syncing === syncing) cells.syncing = null; }
	if (syncing.order !== start) _refreshCellRoster(rec, placement, states, syncing.moves, start);
}

function _recordCellMoves(cells, topic, event, data) {
	const { syncing } = cells;
	const cell = topic.slice(cells.prefix.length);
	const entries = event === 'cell-batch' ? data.entries : event === 'update' || event === 'remove' ? [data] : [];
	for (const item of entries) {
		const { key } = item;
		const gone = item.remove || event === 'remove';
		// A move's old-cell removal can follow the new-cell update.
		if (gone && (syncing.moves.get(key)?.cell ?? cell) !== cell) continue;
		syncing.moves.set(key, { cell: gone ? null : cell, state: item.data, order: syncing.order++ });
	}
}

function _refreshCellRoster(rec, placement, states, moves, start) {
	const { tab, bounds } = placement;
	if (placement.error || tab.request !== placement) return;
	const { ids } = rec.cells;
	const positions = new Map(states.map((row, i) => [row.key, i]));
	let removed = false;
	for (const [key, move] of moves) {
		if (move.order < start || key === tab.identity) continue;
		const at = positions.get(key);
		// Without a block the roster was the whole board. Keep its rows.
		const visible = move.cell !== null && (tab.pending.has(move.cell) ||
			(tab.subs.has(move.cell) && _cellInBlock(tab.subs.get(move.cell), bounds)) ||
			(bounds.wy1 < bounds.wy0 && at !== undefined));
		if (!visible) {
			if (at !== undefined) { states[at] = null; removed = true; }
			continue;
		}
		const state = _smoothPackState(rec, move.state, null);
		if (state === _SMOOTH_PACK_FAILED) continue;
		if (at !== undefined) states[at] = { ...states[at], state };
		else {
			const entityId = ids && (!rec.platform.smooth || rec.owned) ? ids.getOrAssign(key) : undefined;
			states.push(entityId === undefined ? { key, state } : { key, state, entityId });
		}
	}
	if (removed) {
		let n = 0;
		for (const row of states) if (row !== null) states[n++] = row;
		states.length = n;
	}
}

function _cellInBlock(entry, { wx0, wx1, wy0, wy1 }) {
	return !entry || (entry.cx >= wx0 && entry.cx <= wx1 && entry.cy >= wy0 && entry.cy <= wy1);
}

// Admission runs before the registry or authority changes. Resolve and commit
// in the sync handler's own continuation, with no await before the transfer.
function _commitCellSync(rec, identity, ws, placement, order, valid) {
	const cells = rec.cells;
	const tabs = cells.tabs.get(identity);
	const previous = rec.registry.get(identity) ?? cells.bounds.get(identity)?.ws;
	const current = _smoothTopics.get(rec.name) === rec && !_smoothClosedWs.has(ws) && valid
		&& (tabs?.get(previous)?.syncOrder ?? 0) <= order;
	if (placement && placement !== true && !_finishCellRequest(rec, placement, current)) {
		if (_smoothClosedWs.has(ws)) throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during smooth sync');
		if (placement.error) throw placement.error;
		throw new LiveError('UNAVAILABLE', 'Smooth owner or view changed during sync; retry');
	}
	if (!current) throw new LiveError('UNAVAILABLE', 'Smooth owner changed during sync; retry');
	const tab = tabs?.get(ws);
	if (tab) tab.syncOrder = order;
	if (tab && tab.center === undefined) tab.center = cells.centers.get(identity);
	if (tab?.bounds && previous && previous !== ws) _releaseSpectator(rec, previous, identity);
	if (tab?.bounds) _selectCellTab(cells, tab);
	// A fresh sync replaces the client roster with just the requested block.
	// Release the margin so re-entering it fetches stationary sleepers again.
	if (cells.sleepers && tab?.bounds && (placement === true || placement?.before)) {
		const { wx0, wx1, wy0, wy1 } = tab.bounds;
		_trimCellBlock(rec, tab, false, Infinity, { kx0: wx0, kx1: wx1, ky0: wy0, ky1: wy1 });
		tab.bounds.run = 0;
	}
	if (tab) tab.left = null;
	const follow = placement?.follow;
	if (follow && (cells.ownFirst || !tab.center)) _updateCellSubs(rec, identity, ws, follow.x, follow.y);
	_resetCellAssignments(cells, identity);
}

/**
 * The join snapshot for a cells-mode subscriber, scoped to its area of interest:
 * only entities in the cell block covering its view (plus always-visible ones),
 * not the whole roster. This is what keeps join O(block) instead of O(entities) -
 * a full-catalog snapshot to every joiner is the O(n^2) roster fanout at
 * population scale, and it matches exactly the cells the socket is subscribed to
 * (so a stationary in-block entity that sends no ongoing delta is still seen on
 * join). A subscriber with no resolvable center is delivered the whole board (the
 * same over-deliver polarity per-client interest holds for an unreported center),
 * and its OWN entity is always included - it is the client's reconciliation
 * basis, so a far reported center (a free-cam spectator whose entity waits
 * elsewhere) must never exclude it. `catalog` overrides the local authority as
 * the roster source - a cluster non-owner scopes the owner's sync-reply catalog
 * with it (its own authority is empty there).
 */
function _smoothCellSnapshot(rec, identity, catalog, ws) {
	const cells = rec.cells;
	const full = catalog !== undefined ? catalog : rec.authority.catalog();
	// Resolve the joiner's center: reported override, else its own entity in the
	// roster being scoped (not the local authority, which is empty on a cluster
	// non-owner scoping the owner's reply). Under centerPolicy 'own-entity' the
	// precedence flips - a positioned own entity beats the override.
	const override = _cellCenter(cells, identity, ws);
	let center = cells.ownFirst ? undefined : override;
	if (center === undefined) {
		for (let i = 0; i < full.length; i++) {
			if (full[i].key !== identity) continue;
			const p = _smoothCellPosition(rec, full[i].state);
			if (p !== null) center = { x: p.x, y: p.y };
			break;
		}
	}
	if (center === undefined && cells.ownFirst) center = override;
	if (center === undefined) return full; // no center -> whole board (safe over-deliver)
	const wantRange = cells.wantRange;
	if (!cellRange(center.x, center.y, cells.radius, cells.size, MAX_CELL_BLOCK, wantRange)) return full;
	const bx0 = wantRange.x, by0 = wantRange.y;
	const bx1 = bx0 + wantRange.width - 1, by1 = by0 + wantRange.height - 1;
	const out = [];
	for (let i = 0; i < full.length; i++) {
		const e = full[i];
		if (e.key === identity) {
			out.push(e); // the joiner's own entity: its reconciliation basis
			continue;
		}
		const p = _smoothCellPosition(rec, e.state);
		if (p === null) {
			out.push(e); // always-visible entity: everyone sees it (the `all` cell)
			continue;
		}
		const cx = Math.floor(p.x / cells.size), cy = Math.floor(p.y / cells.size);
		if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)
			|| (cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1)) {
			out.push(e);
		}
	}
	return out;
}

/**
 * The caller's own-entity position as THIS instance can resolve it: the local
 * authority (owner / single instance), else the receive-side view a cluster
 * non-owner maintains (the interest shadow, or the cells follow's lastPos).
 * Null when the identity owns no entity here or its position is unresolvable
 * (an always-visible entity cannot anchor a clamp).
 * @param {any} rec @param {string} key
 * @returns {{ x: number, y: number } | null}
 */
function _smoothOwnPos(rec, key) {
	if (_smoothObserver(rec.cfg, key, rec.name) === true) return null;
	const posFn = rec.cells ? rec.cells.position : rec.cfg.interest.position;
	const own = rec.authority.get(key);
	if (own !== undefined) {
		let p = null;
		try { p = posFn(own.state); } catch { p = null; }
		return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
	}
	if (rec.cells) {
		const last = rec.cells.lastPos.get(key);
		return last !== undefined ? { x: last.x, y: last.y } : null;
	}
	const shadowState = rec.shadow.get(key);
	if (shadowState !== undefined) {
		let p = null;
		try { p = posFn(shadowState); } catch { p = null; }
		if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return { x: p.x, y: p.y };
	}
	return null;
}

/**
 * Evaluate `interest.centerPolicy` for a shape-valid reported center. Returns
 * the point to apply, or null when the report is REJECTED. `'any'` (or unset)
 * accepts everything - today's behavior, byte-identical. `'own-entity'` rejects
 * a report from any connection whose identity resolves a positioned entity (the
 * radar gate for authoritative games); a connection with no entity - a
 * spectator / free-cam - reports freely. A callback decides per report:
 * `false` rejects, `true` accepts, a finite point substitutes (clamp instead of
 * reject). Anything else, including a throw, REJECTS - a broken policy must
 * never widen replication (fail-safe polarity). Evaluated on the instance that
 * received the report (centers are node-local; no relay path stores one).
 * @param {any} rec @param {any} ctx @param {string} key
 * @param {{ x: number, y: number }} center
 * @returns {{ x: number, y: number } | null}
 */
function _smoothCenterPolicy(rec, ctx, key, center) {
	const policy = rec.cfg.interest.centerPolicy;
	if (policy === undefined || policy === 'any') return center;
	const ownPos = _smoothOwnPos(rec, key);
	if (policy === 'own-entity') {
		return ownPos === null ? center : null;
	}
	let verdict;
	try {
		verdict = policy(ctx, { x: center.x, y: center.y }, ownPos);
	} catch {
		return null;
	}
	if (verdict === true) return center;
	if (
		verdict !== null && typeof verdict === 'object' &&
		typeof verdict.x === 'number' && typeof verdict.y === 'number' &&
		Number.isFinite(verdict.x) && Number.isFinite(verdict.y)
	) {
		return { x: verdict.x, y: verdict.y };
	}
	return null;
}

/**
 * The join-snapshot roster for a syncing subscriber: cell-block scoped in cells
 * mode, area-of-interest scoped under per-client interest, the whole catalog on
 * the broadcast path. Both scoped forms keep the whole-board fallback for an
 * unresolvable center and always include the joiner's own entity. Only for a
 * reply that goes straight to the joiner - the cluster owner's cross-instance
 * sync reply stays the full catalog (see onSync).
 */
function _smoothJoinSnapshot(rec, identity, catalog, ws) {
	if (rec.cells) return _smoothCellSnapshot(rec, identity, catalog, ws);
	if (rec.interest !== null) return rec.interest.snapshotFor(identity, catalog);
	return catalog;
}

/**
 * The sync reply's wire-packed roster, always built fresh.
 *
 * Deliberately NOT cached. A cached roster is a snapshot of `e.state` values,
 * and the authority REPLACES those objects on every command, so a reused roster
 * hands back stale positions. The deltas do not repair it either: a tick only
 * carries entities whose state changed THAT tick, so an entity that moved during
 * the cache window and then stopped is never re-sent and the client stays wrong
 * until it moves again. Limit sync requests at the RPC with
 * `_SMOOTH_SYNC_MAX_PER_WINDOW` to bound both snapshot work and reply
 * serialization while returning fresh state on reconnect.
 */
function _cellRoster(rec, states) {
	const ids = rec.cells?.ids;
	if (!ids) return states;
	return states.map(({ key, state }) => ({ key, state, entityId: ids.getOrAssign(key) }));
}

function _smoothSyncRoster(rec, identity, initial, ws) {
	if (rec.cells) return _cellRoster(rec, _smoothWireStates(rec, identity, _localCellSnapshot(rec, identity, initial, ws)));
	// Pack before ensure transfers ownership and clears another socket's
	// queued commands. A failed own entry must leave the current owner intact.
	let catalog = rec.authority.catalog();
	if (initial === _SMOOTH_OBSERVER) {
		const previous = rec.authority.get(identity);
		if (previous && !previous.ws?.__smoothServer) catalog = catalog.filter(e => e.key !== identity);
	} else if (rec.authority.get(identity) === undefined) catalog.push({ key: identity, state: initial });
	return _smoothWireStates(rec, identity, _smoothJoinSnapshot(rec, identity, catalog));
}

/**
 * Per-connection re-sync admission. Returns false when this identity has
 * already spent its allowance for the current window.
 *
 * A NEGATIVE elapsed (a backwards clock step) rolls the window over rather than
 * comparing against a future timestamp - otherwise a single step could pin the
 * window open and lock a legitimate client out for as long as the skew lasts.
 * Rolling over fails open for one window, which is the safe direction: the
 * attacker does not control the server clock, and a stuck-closed limiter would
 * break reconnects.
 *
 * A PINNED clock (the deterministic-simulation seams hold `wallEpoch` constant)
 * gives `elapsed === 0`, which never rolls the window over - so the allowance is
 * spent once and never refills. That is deliberate: a simulation replays a fixed
 * script rather than flooding, and silently disabling the limiter under the seam
 * would mean the property under test is not the one that ships.
 */
function _smoothSyncAdmit(rec, identity) {
	const now = wallEpoch();
	if (rec.syncRate.size >= 1024 && !rec.syncRate.has(identity)
		&& (rec.syncRateSweepAt === undefined || now - rec.syncRateSweepAt >= _SMOOTH_RESYNC_WINDOW_MS || now < rec.syncRateSweepAt)) {
		rec.syncRateSweepAt = now;
		for (const [k, existing] of rec.syncRate) {
			const age = now - existing.windowStart;
			if (age >= _SMOOTH_RESYNC_WINDOW_MS || age < 0) rec.syncRate.delete(k);
		}
	}
	let entry = rec.syncRate.get(identity);
	if (entry === undefined && _smoothCarriedSyncRates.size > 0) {
		const carriedKey = rec.name + '\u0000' + identity;
		const carried = _smoothCarriedSyncRates.get(carriedKey);
		if (carried !== undefined) {
			_smoothCarriedSyncRates.delete(carriedKey);
			entry = carried;
			rec.syncRate.set(identity, entry);
		}
	}
	const elapsed = entry === undefined ? Infinity : now - entry.windowStart;
	if (entry === undefined || elapsed >= _SMOOTH_RESYNC_WINDOW_MS || elapsed < 0) {
		entry = { windowStart: now, count: 0 };
		rec.syncRate.set(identity, entry);
	}
	entry.count++;
	return entry.count <= _SMOOTH_SYNC_MAX_PER_WINDOW;
}

/**
 * Per-subscriber relevancy delivery: send each local subscriber only the entities
 * inside its area of interest this tick. Shared by the owner tick (authoritative
 * catalog + drained updates) and the non-owner receive-side cull (shadow catalog +
 * relayed updates), so the area-of-interest cull has ONE implementation and cannot
 * drift between the two sides.
 *
 * `moved` carries the entities that changed this tick, each with the author identity
 * to suppress for that frame (echo suppression): on the owner that is the commanded
 * author under noEcho, on the non-owner it is the exclude identity the owner stamped
 * onto the relay. An entity in range that did NOT move is delivered via `lookup`
 * (first-sight catch-up: the owner reads the authority, the non-owner its shadow),
 * and a subscriber's own entity is never caught up to itself
 * under noEcho. Only a remote frame advances the send-cadence estimator (a client
 * discards its own entity frame before measuring its interpolation delay).
 * @param {any} rec
 * @param {Map<string, Set<string>>} relevancy identity -> entity keys to deliver
 * @param {(key: string) => any} lookup current per-entity state, for catch-up
 * @param {Map<string, { state: any, exclude: string | undefined }>} moved entities that changed this tick
 * @param {number} t wall stamp for the send-cadence estimator (hitTest only)
 */
function _smoothDeliverCulled(rec, relevancy, lookup, moved, t, received = false, packCache = null) {
	for (const [identity, ws] of rec.registry) {
		const relSet = relevancy.get(identity);
		if (relSet === undefined) continue;
		let delivered = false;
		// This subscriber's whole culled set collects and flushes as ONE
		// batched frame (per-entity on an older platform).
		const toSend = [];
		for (const key of relSet) {
			const m = moved.get(key);
			let state;
			let exclude;
			if (m !== undefined) {
				state = m.state;
				exclude = m.exclude;
			} else {
				// First-sight catch-up: in range, no update of its own this tick.
				state = lookup(key);
				exclude = rec.noEcho ? key : undefined;
			}
			if (exclude !== undefined && identity === exclude) continue;
			if (state !== undefined) {
				toSend.push({ key, state });
				if (key !== identity) delivered = true;
			}
		}
		_smoothSendUpdatesTo(rec, ws, toSend, received, packCache);
		if (received && received !== rec.lastSeenEpoch) return;
		// Release what left this subscriber's range. Without it the client holds an
		// out-of-range entity until its TTL sweep reaps it, so panning an interest
		// center across a board inflates the received set well past the radius
		// subset and only sheds it once movement stops.
		const exited = rec.interest.exitsFor(identity);
		if (exited !== undefined) {
			for (let i = 0; i < exited.length; i++) {
				// Never evict the subscriber's own entity - it is always relevant to
				// itself regardless of where the reported center is looking.
				if (exited[i] !== identity) _smoothSendTo(rec, ws, 'remove', { key: exited[i] }, received);
			}
		}
		// The cadence seed is the WIRE interval (tickMs widened by the broadcast
		// gate), not the sim interval - the estimator's cold-start guess must
		// match what a subscriber actually receives.
		if (delivered && rec.lagComp !== null) rec.interest.noteSend(identity, t, rec.tickMs * rec.broadcastEvery);
	}
}

/**
 * Non-owner receive-side cull tick. A non-owner does not tick the authority, so when
 * it has opted into interest it runs THIS instead of the owner tick: deliver each
 * local subscriber only the relayed updates inside its area of interest, computed
 * against the shadow catalog (seeded from the cold-join snapshot, updated from inbound
 * relays). Demand-armed - an inbound relay frame (`shadowDirty`) or a reported center
 * (`interestDirty`) arms it. A skipped change gets one last delivery pass
 * after a quiet broadcast interval. A no-op when there
 * is nothing to cull (still board, no subscribers, or an empty shadow). Reached only
 * for an interest topic on a non-owner; with interest off the broadcast path stays
 * immediate and this never runs.
 * @param {any} rec
 */
function _smoothCullTick(rec) {
	if (rec.interest === null) return;
	const epoch = rec.lastSeenEpoch;
	const waiting = rec.interest.owed && !rec.shadowDirty;
	if (!(rec.shadowDirty || rec.interestDirty || waiting) || rec.registry.size === 0 || rec.shadow.size === 0) {
		rec.shadowDirty = false;
		rec.interestDirty = false;
		rec.pendingRelay = new Map();
		return;
	}
	// No separate idle frame travels over the relay. Wait clearly longer than
	// until the next regular publication, bounding the wait at very low rates.
	if (rec.shadowDirty) rec.quietTicks = 0;
	const final = waiting && ++rec.quietTicks >= Math.min(rec.broadcastEvery, 60) * 1.5;
	if (waiting && !final && !rec.interestDirty) {
		_armSmoothTick(rec);
		return;
	}
	// The send-cadence stamp must be on the SAME clock axis the forwarded-shot path
	// reads it on. A non-owner resolves a forwarded shot against the owner's
	// reconstructed clock (_edgeOwnerNow), so stamp noteSend there too; fall back to
	// the local wall clock until the first ack establishes the owner-clock basis.
	// Only used when hitTest is on (noteSend is gated on rec.lagComp below).
	const t = rec.lagComp !== null ? (_edgeOwnerNow(rec) ?? wallEpoch()) : 0;
	const catalog = rec._cullCatalog ?? (rec._cullCatalog = []);
	let catalogLen = 0;
	for (const [key, state] of rec.shadow) {
		let slot = catalog[catalogLen];
		if (slot === undefined) {
			slot = { key, state };
			catalog[catalogLen] = slot;
		} else {
			slot.key = key;
			slot.state = state;
		}
		catalogLen++;
	}
	catalog.length = catalogLen;
	// The second part of a tick is no tick of its own for the far entities.
	const now = rec.culledAt = monotonicNow();
	if (rec.interestTickAt === null) rec.interestTickAt = now;
	else if (now - rec.interestTickAt >= rec.tickMs * 0.75) {
		rec.interestTickAt = now;
		rec.interestTick++;
	}
	let relevancy;
	try {
		relevancy = rec.interest.compute(catalog, rec.registry.keys(), rec.interestTick, rec.budgetOf ?? undefined, rec.sleeping, final, rec.noEcho ? rec.pendingRelay : undefined);
	} finally {
		for (let i = 0; i < catalogLen; i++) catalog[i].state = undefined;
	}
	if (epoch !== rec.lastSeenEpoch) {
		rec.interest.invalidateDelivery();
		if (rec.shadowDirty) _armSmoothTick(rec);
		return;
	}
	_smoothDeliverCulled(rec, relevancy, (key) => rec.shadow.get(key), rec.pendingRelay, t, epoch, _createPackCache(rec));
	if (epoch !== rec.lastSeenEpoch) {
		rec.interest.invalidateDelivery();
		if (rec.shadowDirty) _armSmoothTick(rec);
		return;
	}
	rec.pendingRelay = new Map();
	rec.shadowDirty = false;
	rec.interestDirty = false;
	if (rec.interest.owed) _armSmoothTick(rec);
}

function _smoothEpoch(value) {
	return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

function _smoothCompareEpoch(a, b) {
	return b === null ? 1 : a.length !== b.length ? a.length - b.length : a === b ? 0 : a < b ? -1 : 1;
}

function _smoothDemote(rec) {
	if (rec.world !== null) rec.world.waitUntil = null;
	_clearSmoothSleepers(rec);
	_smoothClearHandovers(rec);
	rec.displaced = null;
	if (rec.standby) {
		for (const [key, set] of [...rec.standby]) {
			for (const ws of [...set]) {
				if (_isSmoothSurrogate(ws)) {
					set.delete(ws);
					rec.surrogates.delete(ws.originInstance + '\u0000' + key);
				}
			}
			if (set.size === 0) rec.standby.delete(key);
		}
		if (rec.standby.size === 0) rec.standby = null;
	}
	rec.owned = false;
	rec.ownerDeadline = 0;
	rec.ownerGeneration++;
	rec.ownerRenewing = false;
	_resetPhases(rec);
	rec.pendingAcks = new Map();
	rec.ackTicks = 0;
	rec.ackDue = false;
	rec.pendingJoins.clear();
	_resetSmoothRate(rec, null);
	_smoothClearSnapshotState(rec);
	if (_smoothCanForget(rec) && _smoothTopics.get(rec.name) === rec) _smoothForget(rec);
}

function _smoothClockFenced(rec) {
	const fence = rec.platform.clockFence;
	try { return Boolean(fence && typeof fence.fenced === 'function' && fence.fenced() === true); } catch { /* duration lease still bounds this tenure */ return false; }
}

// Deadline checks use elapsed monotonic time, including every awaited operation.
// A late renewal cannot revive a tenure once any path has fenced it.
function _smoothOwnerValid(rec, epoch = rec.ownerEpoch) {
	if (!rec.owned || rec.ownerEpoch !== epoch) return false;
	if (_smoothClockFenced(rec)) {
		_smoothDemote(rec);
		_smoothReleaseOwner(rec, rec.platform.smooth, epoch);
		return false;
	}
	if (monotonicNow() < rec.ownerDeadline) return true;
	_smoothDemote(rec);
	return false;
}

function _smoothLeaseShape(grant) {
	return grant && _smoothEpoch(grant.epoch) && Number.isSafeInteger(grant.leaseMs) && grant.leaseMs > 0;
}

function _smoothLease(grant, started) {
	return _smoothLeaseShape(grant) && started + grant.leaseMs > monotonicNow();
}

function _smoothAcceptEpoch(rec, epoch, owner) {
	if (!_smoothEpoch(epoch)) return false;
	const order = _smoothCompareEpoch(epoch, rec.lastSeenEpoch);
	if (order < 0 || (order === 0 && owner !== undefined && rec.lastSeenOwner !== null && owner !== rec.lastSeenOwner)) return false;
	if (order > 0) {
		if (rec.ownerEpoch !== null && _smoothCompareEpoch(epoch, rec.ownerEpoch) > 0) _smoothDemote(rec);
		rec.lastSeenEpoch = epoch;
		rec.displaced = null;
		rec.cells?.announced?.clear();
		_clearSmoothSleepers(rec);
		rec.lastSeenOwner = owner ?? null;
		rec.lastSeenSeq = -1;
		rec.shadow.clear();
		rec.pendingRelay = new Map();
		rec.shadowDirty = false;
		if (rec.interest) rec.interest.invalidateDelivery();
	} else if (owner !== undefined) rec.lastSeenOwner = owner;
	return true;
}

/**
 * The lease a pre-v1 coordinator's boolean answer stands for. A tenure keeps
 * one local epoch while this instance holds it and a new tenure takes the
 * next one, so the ownership state machine is the same as for v1; nothing
 * fences another instance, as on the pre-v1 path. A coordinator failure keeps
 * a working local authority, the pre-v1 availability tradeoff: an acquire
 * that throws owns, a renewal that throws keeps the tenure. An answer other
 * than true or false fails closed (see _smoothPreV1Refuse).
 * @param {any} rec
 * @param {any} cluster
 * @param {'acquireOwner' | 'renewOwner'} method
 * @param {string | null} renewing The tenure's epoch for a renewal, null for an acquisition
 */
async function _smoothPreV1Grant(rec, cluster, method, renewing) {
	let held;
	try { held = await cluster[method](rec.wireTopic); } catch { held = true; }
	if (held !== true && held !== false) _smoothPreV1Refuse(cluster, method, held);
	if (!held) return null;
	const epoch = renewing ?? (rec.owned && rec.ownerEpoch !== null ? rec.ownerEpoch
		: rec.lastSeenEpoch === null ? '1' : String(BigInt(rec.lastSeenEpoch) + 1n));
	return { epoch, leaseMs: _SMOOTH_PRE_V1_LEASE_MS };
}

/**
 * Refuse a pre-v1 lease answer that is not a boolean. An object usually
 * comes from a v1 coordinator that does not declare ownershipVersion: 1;
 * running it unfenced, or treating it as never owning, would both hide that.
 * Printed once per coordinator and lease method, thrown on every such answer.
 * @param {any} cluster
 * @param {string} method
 * @param {unknown} answer
 * @returns {never}
 */
function _smoothPreV1Refuse(cluster, method, answer) {
	const detail = ': ' + method + ' resolved ' + (answer === null ? 'null' : typeof answer);
	let reported = _smoothPreV1Refused.get(cluster);
	if (reported === undefined) _smoothPreV1Refused.set(cluster, reported = new Set());
	if (!reported.has(method)) {
		reported.add(method);
		console.error(realtimeErrorMessage(REALTIME_ERROR_IDS.SMOOTH_LEASE_ANSWER, detail));
	}
	throw new LiveError(realtimeErrorCode(REALTIME_ERROR_IDS.SMOOTH_LEASE_ANSWER), realtimeErrorMessage(REALTIME_ERROR_IDS.SMOOTH_LEASE_ANSWER, detail));
}

/**
 * Accept a frame a pre-v1 coordinator relayed. It carries no epoch, so frames
 * are deduplicated per owner instance, as on the pre-v1 path: a new owner
 * starts a new sequence, and an owner continues its own across tenures. An
 * owner never republishes relayed broadcasts, and without an epoch it cannot
 * tell whether one comes from an owner it replaced, its own successor or a
 * second owner during a coordinator outage, so it drops them before they move
 * its watermark, also while a granted tenure loads its snapshot. The record's
 * current epoch marks the frame as received for delivery.
 * @param {any} rec
 * @param {string | undefined} owner The relaying owner, undefined for acks and sync replies
 * @returns {string | null}
 */
function _smoothPreV1Received(rec, owner) {
	if (owner !== undefined && (rec.owned || rec.ownerLoading)) return null;
	if (rec.lastSeenEpoch === null) rec.lastSeenEpoch = '1';
	if (owner !== undefined && owner !== rec.lastSeenOwner) {
		// The first broadcast identifies the owner of the seeded roster.
		if (rec.lastSeenOwner !== null) _clearSmoothSleepers(rec);
		rec.displaced = null;
		rec.lastSeenOwner = owner;
		rec.lastSeenSeq = -1;
	}
	return rec.lastSeenEpoch;
}

function _smoothRenew(rec, cluster) {
	const started = monotonicNow();
	if (rec.ownerRenewing || started - rec.lastRenew < rec.ownerRenewMs) return;
	rec.lastRenew = started;
	rec.ownerRenewing = true;
	const epoch = rec.ownerEpoch, generation = rec.ownerGeneration;
	Promise.resolve().then(() => {
		if (!_smoothOwnerValid(rec, epoch) || generation !== rec.ownerGeneration) return null;
		if (cluster.ownershipVersion !== 1) return _smoothPreV1Grant(rec, cluster, 'renewOwner', epoch);
		return cluster.renewOwner(rec.wireTopic, epoch);
	}).then(grant => {
		if (generation !== rec.ownerGeneration || _smoothTopics.get(rec.name) !== rec) return;
		rec.ownerRenewing = false;
		if (!_smoothOwnerValid(rec, epoch)) return;
		if (!_smoothLease(grant, started) || grant.epoch !== epoch) { _smoothDemote(rec); return; }
		rec.ownerDeadline = started + grant.leaseMs;
		rec.ownerRenewMs = Math.min(_SMOOTH_RENEW_MS, grant.leaseMs / 3);
	}, () => {
		if (generation === rec.ownerGeneration && _smoothTopics.get(rec.name) === rec) _smoothDemote(rec);
	});
}

// Safety bound on awaiting a coordinator release or acquisition promise so a
// custom coordinator whose releaseOwner / acquireOwner / readSnapshot never
// settles cannot permanently fence or wedge a topic on this instance.
const _SMOOTH_RELEASE_TIMEOUT_MS = 30000;
const _SMOOTH_ACQUIRE_TIMEOUT_MS = 30000;
const _SMOOTH_TIMED_OUT = Symbol('smooth-timed-out');
/** @type {Set<() => void>} */
const _smoothActiveReleases = new Set();

/**
 * Race a coordinator promise against a safety deadline tracked in
 * `_smoothActiveReleases` (unref'd so it never blocks shutdown and cleared on
 * `_resetSmooth`).
 * @template T
 * @param {Promise<T> | T} value
 * @returns {Promise<T | typeof _SMOOTH_TIMED_OUT>}
 */
function _smoothRaceTimeout(value) {
	if (!value || typeof (/** @type {any} */ (value)).then !== 'function') return Promise.resolve(value);
	return new Promise((resolve, reject) => {
		let done = false;
		let timer = null;
		const finish = (fn, arg) => {
			if (done) return;
			done = true;
			if (timer !== null) { clearTimer(timer); timer = null; }
			_smoothActiveReleases.delete(cancel);
			fn(arg);
		};
		const cancel = () => finish(resolve, _SMOOTH_TIMED_OUT);
		timer = setTimer(cancel, _SMOOTH_ACQUIRE_TIMEOUT_MS);
		if (timer && typeof timer.unref === 'function') timer.unref();
		_smoothActiveReleases.add(cancel);
		/** @type {Promise<T>} */ (value).then(
			(res) => finish(resolve, res),
			(err) => finish(reject, err)
		);
	});
}

// A clock fence or the last subscriber can also release a lease while a sync is
// waiting. Keep each release in order, even when the coordinator answers slowly.
let _smoothReleases = new WeakMap();
function _smoothReleaseOwner(rec, cluster, epoch) {
	let topics = _smoothReleases.get(cluster);
	if (!topics) _smoothReleases.set(cluster, topics = new Map());
	const topic = rec.wireTopic;
	const prior = topics.get(topic);
	const legacy = cluster.ownershipVersion !== 1;
	// A fenced deletion can only remove its epoch. A grant at a greater epoch
	// proves the older tenure has already ended.
	if (!legacy && prior && _smoothCompareEpoch(epoch, prior.epoch) <= 0) return prior.pending;
	let finish;
	const pending = new Promise(resolve => { finish = resolve; });
	const release = { epoch, pending, wait: null };
	topics.set(topic, release);
	let timer = null;
	let done = false;
	let timedOut = false;
	const complete = () => {
		if (done) return;
		done = true;
		if (timer !== null) { clearTimer(timer); timer = null; }
		_smoothActiveReleases.delete(complete);
		if (topics.get(topic) === release) topics.delete(topic);
		finish();
	};
	const onTimeout = () => {
		timedOut = true;
		complete();
	};
	_smoothActiveReleases.add(complete);
	async function run() {
		try {
			if (legacy && prior) {
				await prior.pending;
				if (done) return;
			}
			const call = legacy ? cluster.releaseOwner(topic) : cluster.releaseOwner(topic, epoch);
			if (call && typeof call.then === 'function') {
				if (!done) {
					timer = setTimer(onTimeout, _SMOOTH_RELEASE_TIMEOUT_MS);
					if (timer && typeof timer.unref === 'function') timer.unref();
				}
				await call;
				// If a pre-v1 instance-only release completed AFTER the safety
				// deadline unblocked a local reacquisition, it may have deleted
				// the newly acquired lease on the coordinator: demote immediately
				// so this worker stops ticking without a valid lease.
				if (legacy && timedOut) {
					const liveRec = _smoothRecByWire(topic);
					if (liveRec && liveRec.platform?.smooth === cluster) {
						const activeAcq = _smoothAcquisitions.get(cluster)?.get(topic);
						if (liveRec.owned || liveRec.ownerLoading || activeAcq?.record === liveRec) {
							_smoothDemote(liveRec);
						}
					}
				}
			}
		} catch { /* on coordinator failure its TTL still bounds the lease */ }
		finally {
			complete();
		}
	}
	void run();
	return pending;
}

// Share one wait budget for a retired record or an instance-only deletion.
// A timeout lets callers ask the remote owner while the operation stays fenced.
function _smoothWaitForOperation(operation) {
	return operation.wait ??= new Promise(resolve => {
		const timer = setTimer(() => resolve(false), _SMOOTH_SYNC_TIMEOUT_MS);
		const settled = () => { clearTimer(timer); resolve(true); };
		operation.pending.then(settled, settled);
	});
}

function _smoothReleaseLateGrant(rec, cluster, epoch, legacy, waited = false) {
	if (typeof cluster.releaseOwner !== 'function') return;
	const liveRec = _smoothRecByWire(rec.wireTopic);
	const sameTenure = Boolean(
		liveRec
		&& liveRec.platform?.smooth === cluster
		&& (liveRec.owned || liveRec.ownerLoading)
		&& (legacy || liveRec.ownerEpoch === epoch)
	);
	if (sameTenure) {
		if (monotonicNow() < liveRec.ownerDeadline) return;
		_smoothDemote(liveRec);
		_smoothReleaseOwner(rec, cluster, epoch);
		return;
	}
	// An acquisition already in flight can receive this same epoch. Wait
	// for its bounded outcome before deciding whether the grant is unused.
	const active = _smoothAcquisitions.get(cluster)?.get(rec.wireTopic);
	if (active) {
		if (!waited) {
			const retry = () => _smoothReleaseLateGrant(rec, cluster, epoch, legacy, true);
			active.pending.then(retry, retry);
		}
		return;
	}
	_smoothReleaseOwner(rec, cluster, epoch);
}

// A hot reload can replace a record while its coordinator still holds an acquisition.
// Serialize that wire topic through the release so a legacy compare-and-delete
// cannot remove a lease that the same instance has already acquired again.
let _smoothAcquisitions = new WeakMap();
function _smoothAcquire(rec, cluster, restoring = false) {
	let topics = _smoothAcquisitions.get(cluster);
	if (!topics) _smoothAcquisitions.set(cluster, topics = new Map());
	const previous = topics.get(rec.wireTopic);
	if (previous?.record === rec && previous.generation === rec.ownerGeneration) return previous.pending;
	if (previous) {
		// Serving a sync can fall back to a remote owner after a short wait.
		// Failed reload recovery has no caller to retry, so wait for the
		// retired operation's own deadline before attempting a fresh grant.
		const wait = restoring ? previous.pending.then(() => true, () => true) : _smoothWaitForOperation(previous);
		return wait.then(settled => {
			if (!settled || _smoothTopics.get(rec.name) !== rec) return false;
			return _smoothAcquire(rec, cluster, restoring);
		});
	}
	const operation = { record: rec, generation: rec.ownerGeneration, pending: null, wait: null };
	const pending = (async () => {
		// Register the shared promise before a coordinator callback can reenter.
		await Promise.resolve();
		const legacy = cluster.ownershipVersion !== 1;
		let releaseAtStart;
		if (legacy) {
			releaseAtStart = _smoothReleases.get(cluster)?.get(rec.wireTopic);
			if (releaseAtStart) {
				if (restoring) await releaseAtStart.pending;
				else if (!(await _smoothWaitForOperation(releaseAtStart))) return false;
				if (_smoothReleases.get(cluster)?.has(rec.wireTopic)) return false;
			}
		}
		if (_smoothTopics.get(rec.name) !== rec || rec.ownerGeneration !== operation.generation) return false;
		if (_smoothClockFenced(rec)) {
			if (rec.owned) {
				const epoch = rec.ownerEpoch;
				_smoothDemote(rec);
				_smoothReleaseOwner(rec, rec.platform.smooth, epoch);
			}
			return false;
		}
		let heldEpoch = null;
		if (!legacy) {
			if (rec.owned) {
				if (monotonicNow() < rec.ownerDeadline) heldEpoch = rec.ownerEpoch;
				else {
					_smoothDemote(rec);
					operation.generation = rec.ownerGeneration;
				}
			}
			if (_smoothTopics.get(rec.name) !== rec) return false;
			releaseAtStart = _smoothReleases.get(cluster)?.get(rec.wireTopic);
		}
		const started = monotonicNow();
		let generation = rec.ownerGeneration;
		let grant;
		try {
			const answer = legacy ? _smoothPreV1Grant(rec, cluster, 'acquireOwner', null)
				: cluster.acquireOwner(rec.wireTopic, heldEpoch);
			if (answer && typeof answer.then === 'function') {
				const raw = Promise.resolve(answer);
				grant = await _smoothRaceTimeout(raw);
				if (grant === _SMOOTH_TIMED_OUT) {
					raw.then(late => {
						if (_smoothEpoch(late?.epoch)) _smoothReleaseLateGrant(rec, cluster, late.epoch, legacy);
					}, () => {});
					grant = null;
				}
			} else grant = answer;
		} catch (error) {
			if (legacy) {
				if (_smoothTopics.get(rec.name) === rec && rec.ownerGeneration === generation) _smoothDemote(rec);
				throw error;
			}
			grant = null;
		}
		let adopted = false;
		try {
			if (!legacy && _smoothEpoch(grant?.epoch)) {
				const concurrentRelease = _smoothReleases.get(cluster)?.get(rec.wireTopic);
				if ((releaseAtStart && _smoothCompareEpoch(grant.epoch, releaseAtStart.epoch) <= 0)
						|| (concurrentRelease && _smoothCompareEpoch(grant.epoch, concurrentRelease.epoch) <= 0)) return false;
			}
			if (_smoothTopics.get(rec.name) !== rec || rec.ownerGeneration !== generation) return false;
			if (_smoothClockFenced(rec)) {
				if (rec.owned) {
					const epoch = rec.ownerEpoch;
					_smoothDemote(rec);
					const finallyReleasesSame = _smoothEpoch(grant?.epoch) && rec.platform.smooth === cluster && (legacy || grant.epoch === epoch);
					if (!finallyReleasesSame) _smoothReleaseOwner(rec, rec.platform.smooth, epoch);
				}
				return false;
			}
			if (rec.owned && monotonicNow() >= rec.ownerDeadline) { _smoothDemote(rec); return false; }
			const continuing = rec.owned && Boolean(grant) && grant.epoch === rec.ownerEpoch;
			if (!(continuing ? _smoothLeaseShape(grant) : _smoothLease(grant, started))
				|| _smoothCompareEpoch(grant.epoch, rec.lastSeenEpoch) < 0
				|| (!rec.owned && rec.ownerEpoch !== null && _smoothCompareEpoch(grant.epoch, rec.ownerEpoch) <= 0)) {
				_smoothDemote(rec);
				return false;
			}
			if (!continuing) {
				_clearSmoothSleepers(rec);
				rec.owned = false;
				generation = ++rec.ownerGeneration;
				operation.generation = generation;
				rec.ownerRenewing = false;
				_resetPhases(rec);
				rec.pendingAcks = new Map();
				rec.ackTicks = 0;
				rec.ackDue = false;
				rec.pendingJoins.clear();
				// A reacquisition starts with no queued commands or state from the old
				// tenure. Reconnecting clients rebind from the persisted snapshot.
				if (rec.ownerEpoch !== null) {
					_smoothClearHandovers(rec);
					rec.standby = null;
					rec.displaced = null;
					rec.drainHolds = null;
					rec.authority = rec.runtime.createSmoothAuthority({ apply: _smoothApply(rec.cfg.apply, Boolean(rec.cells)), onMissing: rec.cfg.onMissing,
						queueCap: rec.cfg.queueCap, maxCommandsPerTick: rec.cfg.maxCommandsPerTick });
					if (rec.closeMembers) {
						for (const [ws, member] of rec.closeMembers) {
							for (const key of member.keys) _smoothPruneKey(rec, key, ws);
						}
					}
					rec.surrogates.clear();
					if (rec.lagComp !== null) rec.lagComp.reset();
					rec.lcState?.clear();
					rec.lcDeparted?.clear();
					if (rec.cells) _clearCellEntities(rec.cells);
					if (rec.cfg.onTick) rec.world = _smoothWorld(rec);
				}
				_smoothClearSnapshotState(rec);
				rec.ownerEpoch = grant.epoch;
				// Keep eventSeq at or above the process sequence floor on v1 as well as
				// pre-v1 so a reload or reacquisition never reuses sequences receivers
				// already accepted under an epoch.
				if (rec.eventSeq < _smoothSeqFloor) rec.eventSeq = _smoothSeqFloor;
				rec.ownerDeadline = started + grant.leaseMs;
				rec.ownerRenewMs = Math.min(_SMOOTH_RENEW_MS, grant.leaseMs / 3);
				rec.lastRenew = started - _SMOOTH_RENEW_MS;
			} else {
				const nextDeadline = started + grant.leaseMs;
				if (nextDeadline > rec.ownerDeadline) {
					rec.ownerDeadline = nextDeadline;
					rec.ownerRenewMs = Math.min(_SMOOTH_RENEW_MS, grant.leaseMs / 3);
				}
			}
			if (!_smoothAcceptEpoch(rec, grant.epoch, cluster.instanceId)) { _smoothDemote(rec); return false; }
			if (!continuing && rec.cfg.snapshot) {
				// A new tenure is granted but not owned until its snapshot loads. A
				// pre-v1 relay arriving meanwhile comes from an owner it replaced.
				rec.ownerLoading = true;
				try { await _smoothLoadSnapshot(rec, cluster, operation); } finally { rec.ownerLoading = false; }
			}
			if (rec.ownerGeneration !== generation || _smoothTopics.get(rec.name) !== rec) return false;
			if ((!continuing && rec.cfg.snapshot && _smoothClockFenced(rec)) || monotonicNow() >= rec.ownerDeadline) { _smoothDemote(rec); return false; }
			rec.owned = true;
			adopted = true;
			return true;
		} finally {
			if (!adopted && _smoothEpoch(grant?.epoch)) {
				// A failed reload may have restored a record that still owns this tenure.
				const current = _smoothTopics.get(rec.name);
				const sameTenure = current && current !== rec && current.platform?.smooth === cluster
					&& (current.owned || current.ownerLoading) && (legacy || current.ownerEpoch === grant.epoch);
				if (!sameTenure || monotonicNow() >= current.ownerDeadline) {
					if (sameTenure) _smoothDemote(current);
					_smoothReleaseOwner(rec, cluster, grant.epoch);
				}
			}
		}
	})();
	operation.pending = pending;
	topics.set(rec.wireTopic, operation);
	const settled = () => { if (topics.get(rec.wireTopic) === operation) topics.delete(rec.wireTopic); };
	pending.then(settled, settled);
	return pending;
}

// Check closed sockets even if their acknowledgements would be deferred.
function _smoothDropAckGhost(rec, ack) {
	const { ws } = ack;
	const track = rec.cells?.recordRemoved;
	if (track && ack.key !== undefined) _smoothRecordRemovedCell(rec, ack.key, ack.state);
	for (const key of rec.authority.removeWs(ws)) {
		if (track && key !== ack.key) _smoothRecordRemovedCell(rec, key, undefined);
		_smoothPruneKey(rec, key, ws);
		if (!rec.registry.has(key) || rec.registry.get(key) === ws) {
			_smoothUnregisterSocket(rec, key);
			if (rec.syncRate) rec.syncRate.delete(key);
			if (rec.interest) rec.interest.releaseSubscriber(key);
			if (rec.cells) _releaseCellSubs(rec, key);
		}
		_smoothRelayRemove(rec, key);
	}
}

function _sendSmoothAck(rec, cluster, a, t, epoch, packCache) {
	if (cluster && _isSmoothSurrogate(a.ws)) {
		if (typeof cluster.relayAck === 'function' && _smoothOwnerValid(rec, epoch)) {
			const view = rec.views.get(a.ws)?.id;
			cluster.relayAck(rec.wireTopic, a.key ?? a.ws.identity, a.ws.originInstance,
				{ id: a.id, state: a.state, t, ...(view && { __smoothView: view }) }, epoch);
		}
	} else {
		_smoothSendTo(rec, a.ws, 'ack', { id: a.id, state: a.state, t }, false, packCache);
	}
}

function _flushSmoothAck(rec, key, packCache, t) {
	const a = rec.pendingAcks.get(key);
	if (!a) return;
	rec.pendingAcks.delete(key);
	_sendPendingAck(rec, key, a, packCache, t);
	// A record that waited through a few collections is old and would keep its
	// last state until a major one.
	a.state = a.packed = undefined;
}

function _sendPendingAck(rec, key, a, packCache, t) {
	if (a.ws && _smoothClosedWs.has(a.ws)) { _smoothDropAckGhost(rec, a); return; }
	if (rec.authority.get(key)?.ws !== a.ws) return;
	const cluster = rec.platform.smooth;
	if (cluster && !_smoothOwnerValid(rec, a.epoch)) return;
	// This is the latest committed state at flush time. An idle player's
	// earlier input time would move the receiving worker's clock backwards.
	if (a.packed !== _SMOOTH_PACK_FAILED && !(cluster && _isSmoothSurrogate(a.ws))) {
		_smoothSendPackedTo(rec, a.ws, 'ack', { id: a.id, state: a.packed, t: t ?? wallEpoch() }, false);
	} else _sendSmoothAck(rec, cluster, a, t ?? wallEpoch(), a.epoch, packCache);
}

function _flushSmoothAcks(rec, packCache = null, t = wallEpoch()) {
	rec.ackDue = false;
	for (const key of rec.pendingAcks.keys()) _flushSmoothAck(rec, key, packCache, t);
}

// Retain only the successful wire value for this commit. A newer commit
// replaces it even if the authority reuses the same state object. Unpublished
// states and failed packs take the normal packing path when the ack is due.
function _pendingAckPack(cache, state) {
	if (!cache?.size) return _SMOOTH_PACK_FAILED;
	const key = _smoothPackKey(state);
	const packed = cache.get(key);
	return packed !== undefined || cache.has(key) ? packed : _SMOOTH_PACK_FAILED;
}

// The authority can lend arrays and recycle their entries on the next drain.
// Store the latest committed values, never a borrowed acknowledgement object.
function _paceSmoothAcks(rec, cluster, epoch, t, updates, wireUpdates, acks, idle, catchingUp, packCache) {
	if (rec.pendingAcks.size) {
		for (const u of updates) {
			const pending = rec.pendingAcks.get(u.key);
			if (pending && pending.ws === u.ws) {
				pending.state = u.state;
				pending.packed = wireUpdates === updates ? _pendingAckPack(packCache, u.state) : _SMOOTH_PACK_FAILED;
			}
		}
		// A slower broadcast can publish an earlier commit after its owner
		// has stopped sending input. That key is absent from this drain.
		if (wireUpdates !== updates && packCache?.size) {
			for (const u of wireUpdates) {
				const pending = rec.pendingAcks.get(u.key);
				if (pending && pending.packed === _SMOOTH_PACK_FAILED && pending.ws === u.ws && Object.is(pending.state, u.state)) {
					pending.packed = _pendingAckPack(packCache, u.state);
				}
			}
		}
	}
	for (const a of acks) {
		if (a.ws && _smoothClosedWs.has(a.ws)) { _smoothDropAckGhost(rec, a); continue; }
		if (a.key === undefined) {
			// A custom authority without keys cannot safely defer across a rebind.
			if (!cluster || _smoothOwnerValid(rec, epoch)) _sendSmoothAck(rec, cluster, a, t, epoch, packCache);
			continue;
		}
		const pending = rec.pendingAcks.get(a.key);
		if (pending && pending.ws === a.ws) {
			pending.id = a.id;
			// A matching update already refreshed the packed value above.
			if (!Object.is(pending.state, a.state)) {
				pending.state = a.state;
				pending.packed = _pendingAckPack(packCache, a.state);
			}
		} else {
			const packed = _pendingAckPack(packCache, a.state);
			rec.pendingAcks.set(a.key, { key: a.key, id: a.id, ws: a.ws, state: a.state, epoch, packed });
		}
		if (a.worldSet) _flushSmoothAck(rec, a.key, packCache, t);
	}
	if (++rec.ackTicks >= rec.ackEvery) {
		rec.ackTicks = 0;
		rec.ackDue = rec.pendingAcks.size > 0;
	}
	if (idle || (rec.ackDue && !catchingUp)) {
		rec.sentRegularAcks = rec.pendingAcks.size > 0;
		_flushSmoothAcks(rec, packCache, t);
	}
}

function _smoothTick(rec, startedAt) {
	// Cluster owner: this instance ticks the topic's authority for clients across
	// the cluster. Local subscribers get the broadcast directly; remote ones get
	// it relayed (and their acks routed back). When falsy, the single-instance
	// path below runs unchanged.
	const cluster = rec.platform && rec.platform.smooth;
	if (cluster && rec.owned) _smoothOwnerValid(rec);
	// A non-owner does not tick the authority (a demoted owner that lost the lease is
	// no longer authoritative and must not drain or relay stale state). When it has
	// opted into interest it runs a receive-side relevancy cull instead - delivering
	// each local subscriber only the relayed updates inside its area of interest. With
	// interest off the cull tick is a no-op and the non-owner stays on the immediate
	// broadcast path (byte-identical). Its local subscribers reconcile by re-syncing to
	// the new owner after a handoff.
	if (cluster && !_smoothOwnerValid(rec)) {
		rec.pendingJoins.clear();
		_smoothCullTick(rec);
		return false;
	}
	const epoch = rec.ownerEpoch;
	rec.tickTime = rec.tickDue;
	if (cluster) _smoothRenew(rec, cluster);
	const lagMs = startedAt - rec.tickDue;
	if (rec.tickHealth !== null || lagMs >= rec.tickMs) _observeSmoothTick(rec, startedAt, lagMs);
	// Drain first, publish after: `apply` is pure state -> state, so nothing
	// can publish mid-drain, and subscribers observe each tick atomically -
	// every update and acknowledgement below reflects the same drained state.
	const stashed = rec.drainHolds !== null && _smoothPrepareHolds(rec);
	let drained;
	try {
		// Only the world hook edits updates and acknowledgements in place.
		// Otherwise borrow the adapter's read-only view for this tick.
		drained = rec.world === null
			? rec.authority.drain(BORROW_DRAIN)
			: rec.authority.drain();
	} catch (err) {
		_smoothTickFailed(rec, cluster, epoch, err);
		return true;
	}
	if (stashed && drained.idle) drained = { ...drained, idle: false };
	_smoothPublishTick(rec, cluster, epoch, drained);
	return true;
}

// Phase slots affect publication only. The authority still advances all
// entities on every tick. Keep the pending keys in one place so late joins,
// event routing and an idle flush see the exact same set of movers.
function _staggeredUpdates(rec, updates, flush) {
	const pending = rec.pendingWire;
	const counts = rec.phaseCounts;
	const buckets = rec.pendingBuckets;
	const phase = rec.tickNo % rec.broadcastEvery;
	const out = [];
	for (let i = 0; i < updates.length; i++) {
		const { key, commanded } = updates[i];
		let slot = rec.entityPhase.get(key);
		if (slot === undefined) {
			if (counts) {
				slot = 0;
				for (let j = 1; j < counts.length; j++) if (counts[j] < counts[slot]) slot = j;
				counts[slot]++;
			} else {
				slot = rec.phaseNext;
				rec.phaseNext = (slot + 1) % rec.broadcastEvery;
			}
			rec.entityPhase.set(key, slot);
		}
		// A snapshot can expose a new cell immediately. Move the subscription
		// and deliver the departure in the same tick, even off phase, so the
		// joiner cannot retain a ghost if this entity reverses or disappears.
		if (rec.cells && !flush && slot !== phase) {
			const state = updates[i].state;
			const p = _smoothCellPosition(rec, state);
			const prev = rec.cells.entityEntry.get(key);
			// A position callback can synchronously close the player.
			if (prev === undefined && !rec.entityPhase.has(key)) continue;
			const same = p && prev
				? prev.cx === Math.floor(p.x / rec.cells.size) && prev.cy === Math.floor(p.y / rec.cells.size)
				: !p && prev === null;
			if (!same) {
				if (pending.delete(key)) _unqueuePhase(rec, key, slot);
				out.push({ key, state, ws: updates[i].ws, commanded, position: p && { x: p.x, y: p.y } });
				continue;
			}
		}
		const size = pending.size;
		pending.set(key, commanded);
		if (size === pending.size) continue;
		if (counts) buckets[slot].add(key);
		else {
			let bucket = buckets.get(slot);
			if (!bucket) buckets.set(slot, bucket = new Set());
			bucket.add(key);
		}
	}
	if (!pending.size) return out;
	const due = flush ? pending.keys() : counts ? buckets[phase] : buckets.get(phase);
	if (!due) return out;
	for (const key of due) {
		const entity = rec.authority.get(key);
		if (entity) out.push({ key, state: entity.state, ws: entity.ws, commanded: pending.get(key) });
		else _releasePhase(rec, key);
		pending.delete(key);
	}
	if (counts) {
		if (flush) for (const bucket of buckets) bucket.clear();
		else buckets[phase].clear();
	} else if (flush) buckets.clear();
	else buckets.delete(phase);
	return out;
}

function _releasePhase(rec, key) {
	const phase = rec.entityPhase.get(key);
	if (phase === undefined) return;
	rec.entityPhase.delete(key);
	rec.pendingWire.delete(key);
	if (rec.phaseCounts) rec.phaseCounts[phase]--;
	_unqueuePhase(rec, key, phase);
}

function _unqueuePhase(rec, key, phase) {
	if (rec.phaseCounts) {
		rec.pendingBuckets[phase].delete(key);
	} else {
		const bucket = rec.pendingBuckets.get(phase);
		if (bucket && bucket.delete(key) && !bucket.size) rec.pendingBuckets.delete(phase);
	}
}

function _resetPhases(rec) {
	rec.pendingWire.clear();
	rec.motion.clear();
	rec.moving.length = 0;
	if (!rec.entityPhase) return;
	rec.entityPhase.clear();
	rec.phaseNext = 0;
	if (rec.phaseCounts) {
		rec.phaseCounts.fill(0);
		for (const bucket of rec.pendingBuckets) bucket.clear();
	} else rec.pendingBuckets.clear();
}

/**
 * A longer pause than this starts a new motion. Viewers do not extrapolate
 * across such a gap (the default `snapGapMs`).
 */
const SMOOTH_PAUSE_MAX_MS = 500;

// A removed entity can have changed in this tick. Drop it from the count
// below as well as from the next pass that compacts the moving list.
function _cancelSmoothMotion(rec, key) {
	const m = rec.motion.get(key);
	if (!m) return;
	m.waiting = false;
	rec.motion.delete(key);
}

/**
 * Only changes are published, and a viewer cannot tell an entity that stopped
 * from missing frames. So its last state goes out once more after two ticks
 * without a change, or later when the entity pauses between its changes:
 * commands can arrive less often than the room ticks. Times are tick deadlines,
 * so a late tick does not look like a pause.
 * @param {any} rec @param {any[]} updates the changes of this tick, with a sleep key only the published ones
 */
function _smoothNoteMotion(rec, updates) {
	const { moving } = rec;
	let changed = 0;
	// Reading the records again costs less than looking up every mover.
	if (!rec.sleeping) {
		for (let i = 0; i < moving.length; i++) {
			const m = moving[i];
			if (!m.waiting || m.entity.state === m.state || !_smoothPlaced(m.entity.state)) continue;
			_smoothMoved(m, rec.tickTime, m.entity.state);
			changed++;
		}
	}
	if (changed === updates.length) return;
	for (let i = 0; i < updates.length; i++) {
		const u = updates[i];
		if (!_smoothPlaced(u.state)) {
			// A published change without a position ends the previous motion.
			// With a sleep key, changes hidden from viewers never reach here.
			if (rec.motion.size) _cancelSmoothMotion(rec, u.key);
			continue;
		}
		let m = rec.motion.get(u.key);
		if (m === undefined) {
			// Nobody has seen it anywhere else.
			if (u.joined) continue;
			m = { key: u.key, entity: null, at: -Infinity, gap: 0, pause: 0, state: undefined, waiting: false };
			rec.motion.set(u.key, m);
		}
		if (m.at !== rec.tickTime) _smoothMoved(m, rec.tickTime, u.state);
		if (m.waiting) continue;
		m.entity = rec.authority.get(u.key);
		if (m.entity === undefined) continue;
		m.waiting = true;
		moving.push(m);
	}
}

/** Viewers interpolate a state with a numeric `x` and `y`. For any other one a repeat says nothing. */
function _smoothPlaced(state) {
	return typeof state?.x === 'number' && typeof state.y === 'number';
}

function _smoothMoved(m, now, state) {
	const gap = now - m.at;
	const paused = gap > SMOOTH_PAUSE_MAX_MS;
	m.pause = paused ? SMOOTH_PAUSE_MAX_MS : Math.max(gap, m.gap);
	m.gap = paused ? 0 : gap;
	m.at = now;
	m.state = state;
}

/** When the last state of an entity goes out once more if it does not move on. */
function _smoothRestDue(m, tickMs) {
	return m.at + Math.max(2 * tickMs, m.pause + tickMs);
}

/**
 * The entities that have come to rest, as updates that repeat their last
 * state. Each one is returned once.
 * @param {any} rec @returns {any[] | null}
 */
function _smoothRested(rec) {
	const { moving, tickMs } = rec;
	let rested = null;
	let kept = 0;
	for (let i = 0; i < moving.length; i++) {
		const m = moving[i];
		if (!m.waiting) continue;
		// Half a tick absorbs the rounding of a fractional tickMs.
		// In a staggered room a joiner may already see a queued change.
		// Wait for its sleep key before repeating the published state.
		if (rec.tickTime < _smoothRestDue(m, tickMs) - tickMs / 2 || (rec.sleeping && rec.pendingWire.has(m.key))) {
			moving[kept++] = m;
			continue;
		}
		if (rec.authority.get(m.key) === m.entity) {
			// The owner predicts it, so it counts as commanded.
			(rested ??= []).push({ key: m.key, state: m.state, ws: m.entity.ws, commanded: true, rest: true });
		} else if (rec.motion.get(m.key) === m) rec.motion.delete(m.key);
		m.waiting = false;
		m.entity = m.state = undefined;
	}
	moving.length = kept;
	return rested;
}

function _clearSmoothSleepers(rec) {
	rec.sleeping?.clear();
	const sleepers = rec.cells?.sleepers;
	if (!sleepers) return;
	// Sockets remember positions in this order across an owner change.
	const { nextOrder } = sleepers;
	sleepers.clear();
	sleepers.nextOrder = nextOrder;
	rec.cells.ownerOffset = 0;
}

// A stable sleep key represents equivalent wire state. The authority still
// drains every command, and acknowledgements and events follow their own paths.
function _smoothWakeOrChange(rec, key, state) {
	let token;
	try {
		token = rec.cfg.interest.sleepKey(state);
		if (token?.then) Promise.resolve(token).catch(() => {});
	} catch { token = null; }
	const previous = rec.sleeping.get(key);
	if (previous && previous.token === token) {
		if (rec.cells) previous.state = state;
		return false;
	}
	if (previous) rec.cells?.sleepers?.delete(key);
	if (typeof token !== 'string' && !Number.isFinite(token)) {
		if (previous) rec.sleeping.delete(key);
		return true;
	}
	rec.sleeping.set(key, rec.cells ? { token, state } : { token });
	return true;
}

/**
 * Publish one drain result: the tick's updates, acknowledgements and events,
 * then the snapshot write and the rearm decision.
 * @param {any} rec @param {any} cluster @param {any} epoch
 * @param {{ updates: any[], acks: any[], events?: any[], idle: boolean }} drained
 */
function _smoothPublishTick(rec, cluster, epoch, drained) {
	const { acks, events = [], idle } = drained;
	let updates = drained.updates;
	if (cluster && !_smoothOwnerValid(rec, epoch)) return;
	const t = wallEpoch();
	let packCache = null;
	const trackRemoved = rec.cells !== null && events.length > 0;
	if (rec.cells?.groups) {
		rec.cells.collecting = true;
		rec.cells.fullT = cluster != null || t < rec.cells.lastStamp || t - rec.cells.lastStamp >= 32768;
		rec.cells.lastStamp = t;
	}
	if (trackRemoved) rec.cells.recordRemoved = true;
	let worldRun = null;
	try {
		// Server world hook (the ticking instance only - a cluster non-owner
		// returned before the drain above). Runs post-drain so it reads the tick's
		// settled states; its writes merge into this tick's updates/acks and land
		// in the catalog taken below, so they broadcast, ring-record, and cull
		// atomically with the drain.
		if (rec.world !== null && (rec.world.waitUntil === null || !idle || monotonicNow() >= rec.world.waitUntil)) {
			worldRun = rec.world.run(updates, acks, t);
		}
		if (cluster && !_smoothOwnerValid(rec, epoch)) return;
		if (rec.pendingJoins.size > 0) {
			const changed = new Set(updates.map(update => update.key));
			for (const key of rec.pendingJoins) {
				const entity = rec.authority.get(key);
				if (entity === undefined || changed.has(key)) continue;
				// The sync snapshot is the joiner's own copy, so use the same echo
				// suppression as acknowledged commands. Read the current authority:
				// a departed joiner must not return, and a moved one must not rewind.
				// Copy a borrowed array only when appending an announcement.
				if (rec.world === null && updates === drained.updates) updates = updates.slice();
				updates.push({ key, state: entity.state, ws: entity.ws, commanded: true, joined: true });
			}
			rec.pendingJoins.clear();
		}
		let wireUpdates = updates;
		if (rec.pendingBuckets) {
			rec.tickNo++;
			wireUpdates = _staggeredUpdates(rec, updates, idle && !worldRun?.rearm);
		} else if (rec.broadcastEvery > 1) {
			for (let i = 0; i < updates.length; i++) {
				rec.pendingWire.set(updates[i].key, updates[i].commanded);
			}
			rec.tickNo++;
			if (rec.pendingWire.size > 0 && (rec.tickNo % rec.broadcastEvery === 0 || idle)) {
				wireUpdates = [];
				for (const [key, commanded] of rec.pendingWire) {
					const e = rec.authority.get(key);
					if (e === undefined) continue;
					wireUpdates.push({ key, state: e.state, ws: e.ws, commanded });
				}
				rec.pendingWire.clear();
			} else {
				wireUpdates = [];
			}
		}
		if (rec.sleeping && wireUpdates.length) {
			const { cells } = rec;
			wireUpdates = wireUpdates.filter(u => {
				const rested = cells && !cells.groupLimit ? rec.sleeping.get(u.key) : undefined;
				if (!_smoothWakeOrChange(rec, u.key, u.state)) return false;
				if (rested) (cells.woken ??= new Map()).set(u.key, rested.state);
				return true;
			});
			if (cluster && !_smoothOwnerValid(rec, epoch)) return;
		}
		const asleep = idle && !worldRun?.rearm;
		const final = asleep || (!wireUpdates.length && !rec.pendingWire.size);
		_smoothNoteMotion(rec, rec.sleeping ? wireUpdates : updates);
		// With a lower broadcast rate the repeats share the frame of the next
		// publication. Staggered rooms and idle ones have none to wait for.
		if (rec.moving.length && (asleep || rec.entityPhase || rec.tickNo % rec.broadcastEvery === 0)) {
			const rested = _smoothRested(rec);
			// The drain may have lent the array.
			if (rested !== null) wireUpdates = wireUpdates.length ? wireUpdates.concat(rested) : rested;
		}
		const wantInterest = rec.interest !== null && (wireUpdates.length > 0 ||
			(rec.interestDirty && !rec.pendingWire.size) || (final && rec.interest.owed));
		const catalog = (rec.lagComp !== null || wantInterest) ? rec.authority.catalog() : null;
		let moved;
		if (wantInterest) {
			moved = new Map();
			for (let i = 0; i < wireUpdates.length; i++) {
				const u = wireUpdates[i];
				moved.set(u.key, { state: u.state, exclude: rec.noEcho && u.commanded ? u.key : undefined });
				if (u.rest) rec.interest.rest(u.key, u.state);
				else rec.interest.wake(u.key);
			}
		}
		const relevancy = wantInterest
			? rec.interest.compute(catalog, rec.registry.keys(), rec.interestTick++, rec.budgetOf ?? undefined, rec.sleeping, final, rec.noEcho ? moved : undefined)
			: null;
		if (rec.lagComp !== null && catalog !== null) {
			rec.lagComp.record(catalog, rec.monoClock.mono(t));
			if (!idle || (worldRun !== null && worldRun.dirty)) rec.lagCompLastActive = t;
		}
		if (wantInterest) rec.interestDirty = false;
		// Pack each distinct entity state at most once per tick across cell/broadcast/
		// culled updates and owner acknowledgements.
		if (wireUpdates.length > 0 || acks.length > 0 || relevancy !== null) {
			packCache = _createPackCache(rec);
		}
		// In a local broadcast the drain already contains the author socket.
		// Read it in place instead of allocating a second list before the acks.
		const local = !cluster && !rec.cells && !relevancy;
		let broadcastUpdates = local ? wireUpdates : null;
		// Older adapters emit immediately. Move all followers before the
		// first send so simultaneous crossings work in either phase order.
		const followFirst = rec.pendingBuckets && rec.cells && !rec.cells.collecting;
		if (followFirst) {
			for (const u of wireUpdates) {
				if (u.position === undefined) {
					const p = _smoothCellPosition(rec, u.state);
					u.position = p && { x: p.x, y: p.y };
				}
				const ws = rec.registry.get(u.key);
				if (u.position && ws && (rec.cells.ownFirst || !rec.cells.centers.has(u.key))) {
					_updateCellSubs(rec, u.key, ws, u.position.x, u.position.y);
				}
			}
		}
		for (let i = 0; !local && i < wireUpdates.length; i++) {
			const u = wireUpdates[i];
			if (rec.cells) {
				const p = _smoothCellUpdate(rec, u.key, u.state, t, packCache, rec.pendingBuckets ? u.position : undefined);
				if (followFirst) continue;
				const ws = rec.registry.get(u.key);
				if (p !== null && ws && (rec.cells.ownFirst || !rec.cells.centers.has(u.key))) {
					_updateCellSubs(rec, u.key, ws, p.x, p.y);
				}
				continue;
			}
			if (cluster) {
				if (!relevancy) {
					const localAuthor = rec.noEcho && u.commanded ? rec.registry.get(u.key) : undefined;
					(broadcastUpdates ??= []).push({ key: u.key, state: u.state, excludeWs: localAuthor });
				}
				const relayExclude = rec.noEcho && u.commanded && _isSmoothSurrogate(u.ws) ? u.key : undefined;
				if (typeof cluster.relayBroadcast === 'function') {
					if (_smoothOwnerValid(rec, epoch)) {
						// An edge that filters per viewer has to know a repeat when it sees one.
						const data = relevancy && u.rest ? { key: u.key, data: u.state, rest: true } : { key: u.key, data: u.state };
						cluster.relayBroadcast(rec.wireTopic, 'update', data, relayExclude, rec.eventSeq++, epoch);
					}
				}
			}
		}
		if (rec.cells && wireUpdates.length) rec.cells.previewTick = null;
		if (rec.cells?.collecting) _flushCells(rec, t, packCache, epoch);
		if (broadcastUpdates !== null) _smoothPublishUpdates(rec, broadcastUpdates, packCache, local);
		if (relevancy) {
			_smoothDeliverCulled(rec, relevancy, (key) => {
				const e = rec.authority.get(key);
				return e === undefined ? undefined : e.state;
			}, moved, t, false, packCache);
		}
		// In the ordinary one-tick callback send the authoritative drain in
		// place. Only hold an acknowledgement for a real backlog or ackHz.
		const catchingUp = !idle && (acks.length > 0 || rec.pendingAcks.size > 0)
			&& monotonicNow() >= rec.tickDue + (rec.rearm ? 0 : rec.tickMs);
		if (cluster && !_smoothOwnerValid(rec, epoch)) return;
		if (rec.ackEvery === 1 && !catchingUp && !rec.pendingAcks.size) {
			rec.sentRegularAcks = acks.length > 0;
			const direct = !cluster && rec.codec && rec.caps.sendWire && !rec.cfg.wire?.state;
			for (let i = 0; i < acks.length; i++) {
				const a = acks[i];
				if (a.ws && _smoothClosedWs.has(a.ws)) { _smoothDropAckGhost(rec, a); continue; }
				if (direct) rec.platform.sendWire(a.ws, rec.wireTopic, 'ack', { id: a.id, state: a.state, t }, rec.codec);
				else _sendSmoothAck(rec, cluster, a, t, epoch, packCache);
			}
		} else {
			_paceSmoothAcks(rec, cluster, epoch, t, updates, wireUpdates, acks, idle, catchingUp, packCache);
		}
		// Discrete one-shot events last (after the positions they happened at and
		// the owner's authoritative copy). Author-exclude the owner's echo of an
		// event it already drew optimistically, EXCEPT when it must receive the
		// authoritative copy: `toAuthor` (a hit the victim has to see) and `global`
		// (room-wide broadcast to the base topic). In `interest.cells` mode, non-global
		// events publish to the spatial cell topic (from `opts.pos`, `opts.entity`,
		// or the emitting entity's current cell) instead of the room-wide base topic.
		// The wire frame carries only {type,key,data,id}; the server-side
		// ws/commanded/opts never cross the wire.
		const tickValid = cluster ? () => _smoothOwnerValid(rec, epoch) : null;
		for (let i = 0; i < events.length; i++) {
			const e = events[i];
			const wire = { type: e.type, key: e.key, data: e.data, id: e.id };
			const authorKey = rec.cells !== null ? _smoothEventEntityKey(rec, e) : undefined;
			_smoothPublishEvent(rec, cluster, epoch, wire, e.opts, e.ws, authorKey, e.commanded, tickValid, packCache);
		}
	} finally {
		if (rec.cells?.collecting) _resetCellGroups(rec.cells);
		if (rec.cells?.woken) rec.cells.woken = null;
		if (trackRemoved) {
			rec.cells.recordRemoved = false;
			rec.cells.tickRemovedCells = null;
		}
	}
	// Owner with the snapshot opt-in: debounce-persist the topic state so a sibling
	// that takes over after this owner dies can resume entities from their last
	// state. Fire-and-forget on its own throttle (the same `t` the renew gate uses).
	if (cluster && _smoothOwnerValid(rec, epoch) && rec.cfg.snapshot && typeof cluster.writeSnapshot === 'function') {
		// Past the grace window a still-absent recovered client has departed: drop
		// its pending state so the cache stays bounded and the snapshot tracks the
		// live roster.
		if (rec.pendingSnapshot !== null && t - rec.pendingSnapshotAt >= _SMOOTH_PENDING_GRACE_MS) {
			rec.pendingSnapshot = null;
		}
		// Only while the topic holds live entities (an emptied topic stops refreshing
		// and its snapshot self-expires via the coordinator TTL). The payload unions
		// the catalog with any not-yet-rebound recovered states so a second failover
		// before they reconnect still recovers them.
		if (rec.authority.size > 0 && t - rec.lastSnap >= rec.cfg.snapshotDebounceMs) {
			rec.lastSnap = t;
			_smoothWriteSnapshot(rec, cluster);
		}
	}
	if (rec.authority.size === 0) {
		if (_smoothCanForget(rec, cluster)) _smoothForget(rec);
		else if (cluster && rec.cfg.interest?.observer && !rec.syncPending && !rec.handovers?.size && _smoothOwnerValid(rec, epoch)) {
			// A live camera still needs its subscriptions, but the next
			// player can join on another node without waiting out this lease.
			_smoothDemote(rec);
			_smoothReleaseOwner(rec, cluster, epoch);
		}
		return;
	}
	// A cluster owner keeps ticking while it holds ANY entity, even when the
	// drain is idle: the tick is what renews the ownership lease, so an idle
	// holding owner must not stop or its lease would expire under it (an entity
	// with no commands and the default hold-position onMissing goes idle but must
	// stay owned). Single-instance keeps the original demand-armed behavior.
	if (cluster) {
		// The lease needs the timer, but a quiet world that requested a
		// deadline can skip the hook. A wake during the tick takes precedence.
		if (rec.world !== null) {
			if (rec.rearm) rec.world.waitUntil = null;
			else if (worldRun !== null) rec.world.waitUntil = idle && !worldRun.rearm ? worldRun.wakeAt : null;
		}
		_armSmoothTick(rec);
	} else if (!idle || (worldRun !== null && worldRun.rearm) || rec.interest?.owed) {
		// World mutation, a pending world injection, or the hook returning true
		// (its explicit heartbeat) sustains the tick like drained motion does.
		_armSmoothTick(rec);
	} else if (rec.lagComp !== null && t - rec.lagCompLastActive < rec.cfg.hitTest.maxRewindMs) {
		// hitTest grace: keep recording the still board for one rewind window after
		// the last motion so a shot that rewinds into the just-gone-idle interval
		// brackets dense records (no mis-lerp across a tick gap). After the window
		// the ring's newest record is the still position and a later shot clamps to
		// it (a still world's current state IS what the shooter saw).
		_armSmoothTick(rec);
	} else {
		let wakeAt = worldRun !== null && worldRun.wakeAt !== null ? worldRun.wakeAt : Infinity;
		// An entity whose stop has not been published yet is due at a known time.
		for (const m of rec.moving) wakeAt = Math.min(wakeAt, _smoothRestDue(m, rec.tickMs));
		if (wakeAt <= rec.tickDue + rec.tickMs) _armSmoothTick(rec);
		else rec.wakeAt = wakeAt < Infinity ? wakeAt : null;
	}
}

// --- Callback failures inside the tick -------------------------------------
// `apply`, `onMissing` and injected commands are application code running on
// a timer, and `apply` / `onMissing` read client-sent commands. A throw must
// not leave the tick: it would end a single process, and cost a cluster worker
// its restart budget. The authority throws SmoothDrainError with the output it
// committed before the failure in `partial`; the tick publishes shallow copies
// of that output exactly like a successful drain and then reports. The
// authority keeps the failed work for a retry, but a pure callback throws
// again on the same input, so the tick discards it: the entity's queued
// commands, its onMissing step, or the failing server injection (keeping the
// entity's other pending and new server injections in a bounded stash to apply
// after its backoff). Each kind holds only that kind of work off for the
// entity, one tick at first and doubling with each further failure, so one
// entity cannot fail on every tick and a failing client command cannot make an
// entity immune to server injections.

/** Longest hold after repeated callback failures of one entity. */
const _SMOOTH_FAILURE_HOLD_MAX_MS = 30000;
/** A failure this long after the previous one starts the backoff over. */
const _SMOOTH_FAILURE_RESET_MS = 60000;
/** Shortest time between two failure reports of one declaration. */
const _SMOOTH_FAILURE_REPORT_MS = 60000;
/** Matches the adapter authority's default per-entity queue cap. */
const _SMOOTH_DEFAULT_QUEUE_CAP = 1024;
/** Per declaration, count failures suppressed since the previous report. */
let _smoothFailureReports = new WeakMap();

/** Stamp predicted events with their entity only for spatial filtering.
 * @param {Function} apply @param {boolean} stampEntity
 */
function _smoothApply(apply, stampEntity) {
	if (!stampEntity) return (state, command, ctx) => _plainValue(apply(state, command, ctx), 'live.smooth: apply');
	/** @type {any} */
	let wrappedCtx;
	return (state, command, ctx) => {
		if (ctx && typeof ctx.emitEvent === 'function' && wrappedCtx !== ctx) {
			wrappedCtx = ctx;
			const rawEmit = ctx.emitEvent;
			const emitEvent = (type, data, opts) => {
				const stamped = opts !== null && typeof opts === 'object'
					? { ...opts, [_SMOOTH_EVENT_ENTITY]: ctx.key }
					: { [_SMOOTH_EVENT_ENTITY]: ctx.key };
				return rawEmit(type, data, stamped);
			};
			ctx.emitEvent = emitEvent;
		}
		return _plainValue(apply(state, command, ctx), 'live.smooth: apply');
	};
}

/**
 * Contain a drain that threw: deliver its committed output once, evict the
 * failed work, then report. Nothing here drains again.
 * @param {any} rec @param {any} cluster @param {any} epoch @param {unknown} err
 */
function _smoothTickFailed(rec, cluster, epoch, err) {
	let partial = null;
	try {
		const DrainError = rec.runtime && rec.runtime.SmoothDrainError;
		if (typeof DrainError === 'function' && err instanceof DrainError) partial = /** @type {any} */ (err).partial ?? null;
	} catch { /* a value that cannot be classified carries no committed output */ }
	// Publish from shallow copies so join announcements or world.set mutations
	// during publish never alter `err.partial` before `onError` inspects it.
	const drained = {
		updates: partial !== null && Array.isArray(partial.updates) ? partial.updates.slice() : [],
		acks: partial !== null && Array.isArray(partial.acks) ? partial.acks.map(a => a && typeof a === 'object' ? { ...a } : a) : [],
		events: partial !== null && Array.isArray(partial.events) ? partial.events.slice() : [],
		// The drain did not finish: keep ticking.
		idle: false
	};
	// Read the authority before publishing: the world hook and the ghost
	// cleanup below may change it.
	const failed = partial === null ? [] : _smoothFailedEntities(err);
	for (const f of failed) _smoothEvictFailed(rec, f.key, f.phase, f.commandId);
	try {
		_smoothPublishTick(rec, cluster, epoch, drained);
		if (rec.pendingAcks.size) _flushSmoothAcks(rec);
	} finally {
		_smoothReportFailure(rec, err, partial !== null, failed.length === 0 ? null : failed[0].phase);
	}
}

/**
 * The authority identifies every failed command, injection or missing input.
 * @param {unknown} err
 * @returns {Array<{ key: string, phase: 'command' | 'onMissing' | 'injection', commandId: number | null }>}
 */
function _smoothFailedEntities(err) {
	let failures = null;
	try {
		const list = err !== null && typeof err === 'object' ? /** @type {any} */ (err).failures : undefined;
		if (Array.isArray(list) && list.length > 0) failures = list;
	} catch { /* an error that cannot be read carries no list */ }
	if (failures !== null) {
		/** @type {Array<{ key: string, phase: 'command' | 'onMissing' | 'injection', commandId: number | null }>} */
		const out = [];
		for (const f of failures) {
			if (f === null || typeof f !== 'object' || typeof f.key !== 'string') continue;
			const id = f.commandId;
			// A negative id is a server injection; null means onMissing threw.
			if (id === null) out.push({ key: f.key, phase: 'onMissing', commandId: null });
			else if (typeof id === 'number') out.push({ key: f.key, phase: id < 0 ? 'injection' : 'command', commandId: id });
		}
		if (out.length > 0) return out;
	}
	return [];
}

/**
 * Discard the failed work and start or extend that phase's backoff hold.
 * For a client command, discard all queued commands; the owner reconciles
 * through its next acknowledgement. For onMissing, hold coasting for the
 * backoff while commands still apply. For a server injection, drop only the
 * failing entry when identified and stash remaining pending injections until
 * the backoff passes.
 * @param {any} rec @param {string} key @param {'command' | 'onMissing' | 'injection'} phase
 * @param {number | null} [commandId] the failed injection's id, when the authority names it
 */
function _smoothEvictFailed(rec, key, phase, commandId = null) {
	const e = rec.authority.get(key);
	if (e === undefined) return;
	const now = monotonicNow();
	let holds = rec.drainHolds;
	if (holds === null) holds = rec.drainHolds = new Map();
	else {
		const halfTick = rec.tickMs / 2;
		for (const [k, h] of holds) {
			if (h.stash === null
				&& now >= h.commandsUntil
				&& (h.coastUntil === 0 || now >= h.coastUntil + halfTick)
				&& (h.injectionsUntil === 0 || now >= h.injectionsUntil + halfTick)
				&& now - h.at >= _SMOOTH_FAILURE_RESET_MS) {
				holds.delete(k);
			}
		}
	}
	let hold = holds.get(key);
	if (hold === undefined) holds.set(key, hold = { streak: 0, at: now, commandsUntil: 0, coastUntil: 0, injectionsUntil: 0, stash: null });
	else if (now - hold.at >= _SMOOTH_FAILURE_RESET_MS) hold.streak = 0;
	if (hold.streak < 30) hold.streak++;
	hold.at = now;
	const holdMs = Math.min(_SMOOTH_FAILURE_HOLD_MAX_MS, rec.tickMs * 2 ** (hold.streak - 1));
	if (phase === 'command') {
		e.queue.length = 0;
		hold.commandsUntil = now + holdMs;
	} else if (phase === 'onMissing') {
		// A failed onMissing step leaves nothing queued; the coasting hold below
		// keeps the entity from running it again until the backoff passes.
		hold.coastUntil = now + holdMs;
	} else {
		let remaining = null;
		if (Array.isArray(e.serverQueue)) {
			const idx = e.serverQueue.findIndex(c => c.id === commandId);
			if (idx >= 0) {
				e.serverQueue.splice(idx, 1);
				if (e.serverQueue.length > 0) remaining = e.serverQueue.map(c => c.cmd);
			}
			e.serverQueue.length = 0;
		}
		hold.injectionsUntil = now + holdMs;
		if (remaining !== null) {
			const cap = rec.cfg.queueCap ?? _SMOOTH_DEFAULT_QUEUE_CAP;
			const merged = hold.stash !== null ? remaining.concat(hold.stash) : remaining;
			if (merged.length > cap) merged.splice(0, merged.length - cap);
			hold.stash = merged;
		}
	}
}

/**
 * True while new client commands for `key` are discarded after one of its
 * commands made `apply` throw.
 * @param {any} rec @param {string} key
 */
function _smoothCommandsHeld(rec, key) {
	const hold = rec.drainHolds.get(key);
	return hold !== undefined && hold.commandsUntil > 0 && monotonicNow() < hold.commandsUntil;
}

/**
 * Enqueue a server-initiated command for `key` (`world.applyTo` / shoot
 * `applyTo`). While the entity is in an injection backoff hold (or still has
 * stashed injections waiting to flush in order), append to its bounded stash
 * so valid server commands wait out the backoff instead of running every tick.
 * @param {any} rec @param {string} key @param {any} cmd
 * @returns {boolean}
 */
function _smoothInject(rec, key, cmd) {
	if (rec.drainHolds === null) return rec.authority.inject(key, cmd);
	if (rec.authority.get(key) === undefined) return false;
	const hold = rec.drainHolds.get(key);
	if (hold !== undefined) {
		const active = hold.injectionsUntil > 0 && monotonicNow() < hold.injectionsUntil + rec.tickMs / 2;
		if (active || (hold.stash !== null && hold.stash.length > 0)) {
			const cap = rec.cfg.queueCap ?? _SMOOTH_DEFAULT_QUEUE_CAP;
			if (hold.stash === null) hold.stash = [];
			if (hold.stash.length >= cap) hold.stash.shift();
			hold.stash.push(cmd);
			return true;
		}
	}
	return rec.authority.inject(key, cmd);
}

/** Drop any stashed server injections when an entity leaves the authority. */
function _smoothDropStash(rec, key) {
	const hold = rec.drainHolds !== null ? rec.drainHolds.get(key) : undefined;
	if (hold !== undefined) hold.stash = null;
}

/**
 * Before a drain: suppress coasting for entities under an active onMissing
 * hold, re-inject stashed server commands once their injection backoff ends,
 * and forget expired holds. Returns true while at least one entity still has
 * stashed injections waiting so the room keeps ticking until they flush.
 * @param {any} rec
 * @returns {boolean}
 */
function _smoothPrepareHolds(rec) {
	const holds = rec.drainHolds;
	const now = monotonicNow();
	const halfTick = rec.tickMs / 2;
	let hasStashed = false;
	for (const [key, hold] of holds) {
		const coastHeld = hold.coastUntil > 0 && now < hold.coastUntil + halfTick;
		if (coastHeld) {
			const e = rec.authority.get(key);
			if (e !== undefined) e.active = false;
		} else if (hold.coastUntil > 0) {
			hold.coastUntil = 0;
		}
		const injectHeld = hold.injectionsUntil > 0 && now < hold.injectionsUntil + halfTick;
		if (hold.stash !== null) {
			if (rec.authority.get(key) === undefined) {
				hold.stash = null;
			} else if (injectHeld) {
				if (hold.stash.length > 0) hasStashed = true;
				else hold.stash = null;
			} else {
				const stash = hold.stash;
				hold.stash = null;
				hold.injectionsUntil = 0;
				for (let i = 0; i < stash.length; i++) rec.authority.inject(key, stash[i]);
			}
		} else if (!injectHeld && hold.injectionsUntil > 0) {
			hold.injectionsUntil = 0;
		}
		if (!coastHeld && !injectHeld && hold.stash === null
			&& now >= hold.commandsUntil
			&& now - hold.at >= _SMOOTH_FAILURE_RESET_MS) {
			holds.delete(key);
		}
	}
	if (holds.size === 0) rec.drainHolds = null;
	return hasStashed;
}

/**
 * A command entry a client may send: an object with a non-negative integer
 * id. What `cmd` holds is the application's to validate inside `apply`.
 * @param {any} c
 */
function _smoothCommandEntry(c) {
	return c !== null && typeof c === 'object' && Number.isInteger(c.id) && c.id >= 0;
}

/**
 * The batch itself when every entry is well formed, else the well-formed
 * entries, so a malformed one is neither forwarded nor queued.
 * @param {any[]} batch
 */
function _smoothValidCommands(batch) {
	for (let i = 0; i < batch.length; i++) {
		if (!_smoothCommandEntry(batch[i])) return batch.filter(_smoothCommandEntry);
	}
	return batch;
}

/**
 * Report a contained failure. With a server error handler installed, it gets
 * every failure. Otherwise report at most once a minute per declaration,
 * counting the failures in between. Never disclose a topic or entity key.
 * @param {any} rec @param {unknown} err @param {boolean} wrapped
 * @param {'command' | 'onMissing' | 'injection' | 'position' | 'observer' | 'pack' | 'publish' | 'shot' | null} phase
 */
function _smoothReportFailure(rec, err, wrapped, phase) {
	if (_serverState.serverErrorHandler) {
		_report(_serverState, 'serverErrorHandler', rec.name, err);
		return;
	}
	const now = monotonicNow();
	const last = _smoothFailureReports.get(rec.cfg);
	if (last !== undefined && now - last.at < _SMOOTH_FAILURE_REPORT_MS) {
		last.suppressed++;
		return;
	}
	_smoothFailureReports.set(rec.cfg, { at: now, suppressed: 0 });
	let error = err;
	if (wrapped) {
		try { error = Object.getOwnPropertyDescriptor(err, 'cause')?.value; }
		catch { /* A custom runtime may supply an opaque wrapper. */ }
	}
	emitRuntimeFailure({
		component: 'server.smooth', event: 'smooth.tick.callback-failed', severity: 'error',
		message: realtimeErrorMessage(REALTIME_ERROR_IDS.SMOOTH_DRAIN),
		attributes: { phase: phase ?? 'unknown', suppressed: last?.suppressed ?? 0 }
	}, { topic: rec.name, error });
}

/**
 * End one socket's membership in one smooth room (used by socket close and
 * explicit view leave). Preserves an entity for up to 5 seconds when another
 * open connection of the same identity is on standby, notifying it to resync.
 * @param {any} rec
 * @param {any} ws
 * @param {boolean} closing
 * @returns {{ error: unknown } | undefined}
 */
function _smoothLeaveRoom(rec, ws, closing) {
	const member = rec.closeMembers?.get(ws);
	if (!member || _smoothTopics.get(rec.name) !== rec) return undefined;
	let failure;
	const cluster = rec.platform && rec.platform.smooth;
	// Keep joins indexed until the awaiting handler commits, including the
	// interval after its reply has removed the correlation from pendingSync.
	const departures = cluster ? new Set() : null;
	if (member.joins) for (const [corr, key] of member.joins) {
		const pending = rec.pendingSync.get(corr);
		if (pending) {
			rec.pendingSync.delete(corr);
			if (pending.timer !== null) clearTimer(pending.timer);
			if (rec.displaced?.delete(pending.identity) && rec.displaced.size === 0) rec.displaced = null;
			pending.resolve(null);
		}
		departures?.add(key);
	}
	member.joins = null;
	member.wire = false;
	member.openViews?.clear();
	member.openViews = null;
	member.legacyJoined = false;
	member.pendingLeave = false;
	rec.views.delete(ws);
	if (!closing) _smoothUnsubscribeTopic(rec, ws, rec.wireTopic);
	const keys = [...member.keys];
	for (const key of keys) {
		if (_smoothRemoveStandby(rec, key, ws)) {
			const pendingHandover = rec.handovers?.get(key);
			if (pendingHandover && !_smoothHasLiveStandby(rec, key, ws)) {
				_smoothFinishHandover(rec, key, pendingHandover);
			} else if (departures && !rec.registry.has(key) && !_smoothHasLiveStandby(rec, key, ws)) {
				departures.add(key);
			}
		}
		let wasRegistered = false;
		if (rec.registry.get(key) === ws) {
			wasRegistered = true;
			_smoothUnregisterSocket(rec, key);
			_smoothPruneSyncRate(rec, key, closing);
			if (rec.interest) rec.interest.releaseSubscriber(key);
			if (rec.cells) _releaseCellSubs(rec, key);
			departures?.add(key);
		}
		if (rec.cells) _releaseSpectator(rec, ws, key);
		const ownedEntity = rec.authority.get(key);
		if (ownedEntity?.ws === ws) {
			if (_smoothHasLiveStandby(rec, key, ws)) {
				const sentinel = { __smoothHandover: true };
				rec.authority.ensure(key, sentinel, ownedEntity.state);
				rec.pendingAcks.delete(key);
				_smoothPruneKey(rec, key, ws);
				_smoothStartHandover(rec, key, sentinel, false, closing);
			} else {
				_smoothRemoveEntity(rec, key, ws);
				_wakeSmoothWorld(rec);
				_smoothPruneSyncRate(rec, key, closing);
				try { _smoothRelayRemove(rec, key); }
				catch (error) { failure ??= { error }; }
			}
		} else if (wasRegistered && ownedEntity === undefined && (!cluster || _smoothOwnerValid(rec)) && _smoothHasLiveStandby(rec, key, ws)) {
			// An observer tab left while another tab of the same identity is open.
			_smoothStartHandover(rec, key, null, false, closing);
		} else if (!rec.registry.has(key) && !ownedEntity) {
			_smoothPruneSyncRate(rec, key, closing);
		}
	}
	if (member.keys.size) member.keys.clear();
	_smoothUntrack(rec, ws, member);
	if (departures && !_smoothOwnerValid(rec)) {
		for (const key of departures) {
			if (!rec.registry.has(key) && !_smoothJoinPending(rec, key)) {
				if (_smoothHasLiveStandby(rec, key, ws)) {
					if (!rec.displaced?.has(key)) _smoothStartHandover(rec, key, null, true, closing);
				} else {
					if (rec.displaced?.delete(key) && rec.displaced.size === 0) rec.displaced = null;
					if (typeof cluster.relayLeave === 'function') {
						try { cluster.relayLeave(rec.wireTopic, key, cluster.instanceId); }
						catch (error) { failure ??= { error }; }
					}
				}
			}
		}
	}
	if (_smoothCanForget(rec, cluster)) _smoothForget(rec);
	return failure;
}

/**
 * Close-path drain: remove every smooth entity owned by a closing socket,
 * broadcast its departure, and drop topic records that emptied out.
 * @param {any} ws
 */
export function _drainSmoothOnClose(ws) {
	const rooms = _smoothSocketRooms.get(ws);
	if (!rooms) return;
	// A publish or relay failure must not strand the remaining identities on
	// this socket. Surface the first failure after draining all its rooms.
	let failure;
	for (const rec of [...rooms]) {
		const err = _smoothLeaveRoom(rec, ws, true);
		if (err) failure ??= err;
	}
	if (failure) throw failure.error;
}

/** Is this `ws` slot an owner-side stand-in for a remote client (not a real socket)? */
function _isSmoothSurrogate(ws) {
	return !!(ws && ws.__smoothSurrogate);
}

/**
 * The OWNER's stable stand-in socket for a remote client. The authority only
 * compares its `ws` slot by reference, so caching one surrogate per (instance,
 * identity) lets a forwarded command keep ownership of its entity across ticks.
 * @param {any} rec @param {string} originInstance @param {string} identity
 */
function _smoothSurrogate(rec, originInstance, identity) {
	const k = originInstance + '\u0000' + identity;
	let s = rec.surrogates.get(k);
	if (s === undefined) {
		s = { __smoothSurrogate: true, identity, originInstance };
		rec.surrogates.set(k, s);
	}
	return s;
}

/**
 * Forget a record: cancel its tick, settle any pending sync, drop it from the
 * topics map, and release the ownership lease so a sibling can take over within
 * a renew cycle. Single-instance behavior is identical to a bare topic delete
 * (no pending sync, not an owner).
 * @param {any} rec
 */
function _smoothForget(rec) {
	rec.rearm = false;
	if (rec.timer !== null) { clearTimer(rec.timer); rec.timer = null; }
	// A parked join still owns this record. Its finalizer reclaims an empty
	// record after all concurrent joins have settled.
	if (rec.syncPending > 0) return;
	_smoothCarrySyncRates(rec);
	_smoothClearHandovers(rec);
	rec.standby = null;
	rec.displaced = null;
	if (rec.entityPhase) _resetPhases(rec);
	_clearCellTabs(rec);
	_smoothDetachSockets(rec);
	if (rec.eventSeq > _smoothSeqFloor) _smoothSeqFloor = rec.eventSeq;
	// Settle every suspended sync so its awaiting handler resumes (and hits its
	// CONNECTION_CLOSED liveness re-check) rather than hanging forever.
	for (const p of rec.pendingSync.values()) {
		if (p.timer !== null) clearTimer(p.timer);
		p.resolve(null);
	}
	rec.pendingSync.clear();
	rec.joiningSockets = null;
	if (rec.interest) rec.interest.reset();
	if (rec.cells) {
		_clearCellEntities(rec.cells);
		rec.cells.intern.clear();
		rec.cells.wsIdentity = new WeakMap();
		rec.cells.wsKey = new WeakMap();
		rec.cells.bounds.clear();
		rec.cells.subs.clear();
		rec.cells.centers.clear();
		rec.cells.lastPos.clear();
		rec.cells.recordRemoved = false;
		rec.cells.tickRemovedCells = null;
	}
	if (rec.lagComp !== null) rec.lagComp.reset();
	rec.lcState?.clear();
	rec.lcDeparted?.clear();
	const removed = _smoothTopics.get(rec.name) === rec && _smoothTopics.delete(rec.name);
	const cluster = rec.platform && rec.platform.smooth;
	// Keep `_smoothReleases` and `_smoothAcquisitions` intact across record removal:
	// an in-flight release or retired acquisition must continue fencing any
	// replacement record that joins the same wire topic before it settles.
	if (removed && rec.owned && cluster && typeof cluster.releaseOwner === 'function') {
		_smoothDemote(rec);
		_smoothReleaseOwner(rec, cluster, rec.ownerEpoch);
	}
	if (removed && rec.cfg.onEmpty) {
		/** @param {unknown} err */
		const failed = err => emitRuntimeFailure({
			component: 'server.smooth', event: 'smooth.empty.failed', severity: 'warn',
			message: 'A live.smooth() onEmpty callback failed after room cleanup.'
		}, { error: err, topic: rec.name });
		try {
			const pending = rec.cfg.onEmpty(rec.name);
			if (typeof pending?.then === 'function') Promise.resolve(pending).catch(failed);
		} catch (err) { failed(err); }
	}
}

/**
 * Broadcast an entity removal to local subscribers and, when this instance owns
 * the topic in a cluster, relay it so every other instance drops it too.
 * @param {any} rec @param {string} key
 */
function _smoothRelayRemove(rec, key) {
	if (rec.entityPhase) _releasePhase(rec, key);
	_cancelSmoothMotion(rec, key);
	const rested = rec.sleeping?.get(key);
	if (rested) rec.sleeping.delete(key);
	rec.pendingAcks.delete(key);
	_smoothDropStash(rec, key);
	if (rec.lagComp !== null) rec.lagComp.remove(key);
	// Cells mode: the removal goes to the entity's last-known cell topic, locally
	// and (owner) relayed to the other instances inside _smoothCellRemove. No
	// base-topic broadcast.
	if (rec.cells) { _smoothCellRemove(rec, key, rested); return; }
	rec.interest?.forgetEntity(key);
	_smoothPublish(rec, 'remove', { key }, undefined);
	const cluster = rec.platform && rec.platform.smooth;
	if (cluster && _smoothOwnerValid(rec) && typeof cluster.relayBroadcast === 'function') {
		cluster.relayBroadcast(rec.wireTopic, 'remove', { key }, undefined, rec.eventSeq++, rec.ownerEpoch);
	}
}

// A failed send is a lost frame. Report it without interrupting the requester's
// retry timer or replacing the original error during a failed join's rollback.
function _smoothSendSyncFrame(rec, send) {
	try {
		const sent = send();
		if (sent?.then) Promise.resolve(sent).catch(error => _smoothReportFailure(rec, error, false, 'publish'));
	} catch (error) { _smoothReportFailure(rec, error, false, 'publish'); }
}

// One reservation and correlation span all attempts. Keep it cancellable by
// close and reload even while a retry waits for the shared acquisition.
async function _smoothRequestSync(rec, cluster, identity, corr, ws, assertActive) {
	if (rec.displaced?.delete(identity) && rec.displaced.size === 0) rec.displaced = null;
	const deadline = monotonicNow() + _SMOOTH_SYNC_WINDOW_MS;
	const pending = { resolve: null, timer: null, ws, identity, acquiring: false };
	const wait = (acquiring, ms) => new Promise((resolve, reject) => {
		pending.resolve = resolve;
		pending.acquiring = acquiring;
		pending.timer = setTimer(() => {
			// A reply in the same turn must not remove the next waiter's slot.
			pending.acquiring = true;
			resolve(_SMOOTH_TIMED_OUT);
		}, ms);
		if (acquiring) {
			_smoothAcquire(rec, cluster).then(resolve, reject);
			return;
		}
		_smoothSendSyncFrame(rec, () => cluster.requestSync(rec.wireTopic, identity, cluster.instanceId, corr));
	});
	rec.pendingSync.set(corr, pending);
	try {
		for (;;) {
			const left = deadline - monotonicNow();
			if (left <= 0) break;
			const reply = await wait(false, Math.min(_SMOOTH_SYNC_TIMEOUT_MS, left));
			if (reply !== _SMOOTH_TIMED_OUT) return reply;
			assertActive();
			const remaining = deadline - monotonicNow();
			if (remaining <= 0) break;
			const owned = await wait(true, remaining);
			clearTimer(pending.timer);
			if (owned === _SMOOTH_TIMED_OUT) break;
			if (owned !== false) return owned;
			assertActive();
		}
		throw new LiveError('UNAVAILABLE', 'Smooth owner did not answer sync; retry');
	} finally {
		clearTimer(pending.timer);
		rec.pendingSync.delete(corr);
	}
}

// A forwarded join can beat the lease response or the snapshot read. Hold
// requests only for that acquisition and coalesce retries of the same join.
function _smoothHoldSync(rec, cluster, identity, origin, corr, answer) {
	const operation = _smoothAcquisitions.get(cluster)?.get(rec.wireTopic);
	if (operation?.record !== rec || operation.generation !== rec.ownerGeneration) return;
	if (rec.heldSync?.operation !== operation) {
		const held = rec.heldSync = { operation, joins: new Map() };
		// The local join that started the acquisition can close before it settles.
		rec.syncPending++;
		const resume = owned => {
			try {
				if (!owned) return;
				for (const request of held.joins.values()) {
					if (_smoothTopics.get(rec.name) !== rec || rec.ownerGeneration !== operation.generation || !_smoothOwnerValid(rec)) return;
					try { answer(rec.wireTopic, request.identity, request.origin, request.corr); }
					catch (error) { _smoothReportFailure(rec, error, false, 'publish'); }
				}
			} finally {
				if (rec.heldSync === held) rec.heldSync = null;
				rec.syncPending--;
				if (_smoothCanForget(rec, cluster) && _smoothTopics.get(rec.name) === rec) {
					_smoothForget(rec);
				}
			}
		};
		operation.pending.then(resume, () => resume(false));
	}
	// Preserve arrival order across edges when the same identity changes sockets.
	rec.heldSync.joins.set(origin + '\u0000' + corr, { origin, identity, corr });
}

function _smoothCancelHeldSync(rec, identity, origin = undefined) {
	const held = rec.heldSync;
	if (!held) return 0;
	const before = held.joins.size;
	for (const [id, request] of held.joins) {
		if (request.identity === identity && (origin === undefined || request.origin === origin)) held.joins.delete(id);
	}
	return before - held.joins.size;
}

/**
 * Wire the inbound relay handlers on a cluster coordinator, once per coordinator.
 * The handlers dispatch by wire topic to the live record and act only when this
 * instance has a stake in the topic (owns it, or has a local subscriber). A
 * frame for a topic this instance does not track is correctly ignored.
 * @param {any} smooth
 */
function _ensureSmoothCluster(smooth) {
	if (!smooth) return;
	const preV1 = smooth.ownershipVersion === undefined;
	if ((smooth.ownershipVersion !== 1 && !preV1) || typeof smooth.acquireOwner !== 'function' || typeof smooth.renewOwner !== 'function' || typeof smooth.releaseOwner !== 'function') {
		throw reportDeploymentFault('smooth-cluster-ownership', new LiveError('INTERNAL_ERROR', 'Smooth cluster requires ownershipVersion: 1 and fenced lease methods; upgrade the coordinator to the SmoothCluster contract'));
	}
	if (preV1 && !_smoothPreV1Warned.has(smooth)) {
		_smoothPreV1Warned.add(smooth);
		console.warn('[svelte-realtime] live.smooth() cluster coordinator does not declare ownershipVersion: 1; it runs on the pre-v1 boolean ownership path, which cannot stop a replaced owner\'s late broadcasts during a takeover. Upgrade the coordinator to the SmoothCluster contract to fence them.\n  See: https://svti.me/smooth');
	}
	if (typeof smooth.onMessage !== 'function' || _smoothClustersWired.has(smooth)) return;
	_smoothClustersWired.add(smooth);
	// The epoch a received frame is delivered under, or null to drop it.
	/** @type {(rec: any, epoch: any, owner?: string) => string | null} */
	const deliveredUnder = (rec, epoch, owner) => preV1 ? _smoothPreV1Received(rec, owner) : _smoothAcceptEpoch(rec, epoch, owner) ? epoch : null;
	smooth.onMessage({
		// Owner: a non-owner forwarded a client's command batch. The non-owner edge
		// gates `relayCommand` on an established local sync (`rec.registry`), so
		// arriving commands belong to synced sockets tracked for close-path leave;
		// lazy ensure here preserves continuity across owner failover.
		onCommand: (wireTopic, identity, originInstance, batch) => {
			const rec = _smoothRecByWire(wireTopic);
			if (!rec || !_smoothOwnerValid(rec) || !Array.isArray(batch)) return;
			if (batch.length === 0) {
				if (identity === _SMOOTH_WAKE && rec.platform.smooth === smooth) _wakeSmoothWorld(rec);
				return;
			}
			if (_smoothObserver(rec.cfg, identity, rec.name) !== false) return;
			if (rec.drainHolds !== null && _smoothCommandsHeld(rec, identity)) return;
			const surrogate = _smoothSurrogate(rec, originInstance, identity);
			let existing = rec.authority.get(identity);
			if (existing !== undefined && existing.ws !== surrogate) {
				// A newer sync re-owns this identity from another connection; a
				// command bound to the stale surrogate is ignored (one owning
				// socket per entity, the same rule the local command path holds).
				return;
			}
			const view = batch[0]?.__smoothView;
			if (view !== undefined && (!_validView(view) || (existing && rec.views.get(surrogate)?.id !== view))) return;
			const lastAcked = existing ? existing.lastAckedId : 0;
			const fresh = batch.filter((c) => _smoothCommandEntry(c) && c.id > lastAcked);
			if (fresh.length === 0) return;
			if (existing === undefined) {
				_smoothEnsureJoined(rec, identity, surrogate, _smoothSeed(rec, identity), view);
			}
			if (_smoothOwnerValid(rec) && rec.authority.enqueue(identity, fresh, surrogate)) _armSmoothTick(rec);
		},
		// Owner: a non-owner asked for the catalog on behalf of a cold-joining
		// client. Ensure its surrogate, answer with the client's basis + catalog.
		// The FULL catalog, not the joiner-scoped join snapshot: this reply also
		// seeds the requesting instance's receive-side shadow, which serves EVERY
		// local subscriber there - scoping it to this one joiner would under-seed
		// the others' cull (a stationary in-range entity would turn invisible).
		onSync: function onSync(wireTopic, identity, originInstance, corr) {
			const rec = _smoothRecByWire(wireTopic);
			if (!rec || rec.platform?.smooth !== smooth) return;
			if (!_smoothOwnerValid(rec)) {
				_smoothHoldSync(rec, smooth, identity, originInstance, corr, onSync);
				return;
			}
			const observer = _smoothObserver(rec.cfg, identity, rec.name);
			if (observer === null || !_smoothOwnerValid(rec)) return;
			let ack = 0;
			if (!observer) {
				const surrogate = _smoothSurrogate(rec, originInstance, identity);
				const entity = rec.authority.get(identity);
				if (typeof corr === 'string' && surrogate.syncCorr === corr && !entity?.ws?.__smoothHandover) {
					// The reply was lost. A retry must not displace a newer join.
					if (entity?.ws !== surrogate) return;
					ack = entity.lastAckedId;
				} else {
					const value = typeof corr === 'string' && corr.startsWith(originInstance + ':') ? corr.slice(originInstance.length + 1) : '';
					const suffix = value.slice(-42, -36) === ':view:' ? value.slice(-36) : undefined;
					const order = Number(suffix ? value.slice(0, -42) : value);
					const ordered = Number.isSafeInteger(order) && order > 0;
					if (ordered && order < surrogate.syncOrder) return;
					const view = ordered && _validView(suffix) ? suffix : undefined;
					ack = _smoothEnsureJoined(rec, identity, surrogate, _smoothSeed(rec, identity), view, order).lastAckedId;
					surrogate.syncCorr = corr;
					if (ordered) surrogate.syncOrder = order;
					// Even a rejoin from the same instance may have a fresh edge clock.
					// Compare its first measured frame with the owner's prior frame.
					const previous = rec.lcState?.get(identity);
					if (previous) previous.lastOrigin = null;
				}
			} else {
				_smoothRetirePlayer(rec, identity);
				const local = rec.registry.get(identity);
				if (local && rec.cells) _placeCellSubscriber(rec, identity, local, () => _smoothOwnerValid(rec), false, true);
			}
			if (typeof smooth.sendSyncReply === 'function') {
				if (_smoothOwnerValid(rec)) _smoothSendSyncFrame(rec, () => smooth.sendSyncReply(wireTopic, corr, originInstance, {
					ack, states: _cellRoster(rec, rec.authority.catalog()), ...(rec.cells?.sleepers && { t: wallEpoch() })
				}, rec.ownerEpoch));
			}
		},
		// Requester: the owner answered our cold-join sync. Resolve the pending.
		onSyncReply: (wireTopic, corr, payload, epoch) => {
			const rec = _smoothRecByWire(wireTopic);
			// Even a late reply fences earlier epochs on other active joins.
			const accepted = rec ? deliveredUnder(rec, epoch) : null;
			if (accepted === null) return;
			const pending = rec.pendingSync.get(corr);
			if (!pending || pending.acquiring || !Array.isArray(payload?.states)) return;
			rec.pendingSync.delete(corr);
			if (pending.timer !== null) clearTimer(pending.timer);
			if (rec.displaced?.delete(pending.identity) && rec.displaced.size === 0) rec.displaced = null;
			if (rec.cells?.sleepers && !rec.owned) {
				if (Number.isFinite(payload.t)) rec.cells.ownerOffset = payload.t - wallEpoch();
				// The owner sends its full roster. Seed off-screen sleepers too,
				// before a later cell relay can replace or remove one.
				for (const item of payload.states) {
					if (accepted !== rec.lastSeenEpoch || rec.owned) break;
					if (!item || typeof item.key !== 'string') continue;
					const { key, state } = item;
					_smoothWakeOrChange(rec, key, state);
					if (!rec.sleeping.has(key)) continue;
					const p = _smoothCellPosition(rec, state);
					const entry = p && _cellEntryAt(rec.cells, p.x, p.y);
					if (accepted === rec.lastSeenEpoch && !rec.owned) rec.cells.sleepers.set(key, entry?.key ?? 'all');
				}
			}
			const reply = { payload, epoch: accepted, identity: pending.identity };
			if (!rec.cells) (rec.joiningRosters ??= new Set()).add(reply);
			pending.resolve(reply);
		},
		// Every instance: the owner relayed a broadcast. Drop older epochs and
		// seen/regressing sequences; only a higher epoch resets the counter.
		// Then deliver to local subscribers. With interest off, re-emit
		// immediately to all (excluding the author's local socket when the relay names
		// one) - byte-identical to the pre-cull behavior. With interest on, buffer
		// `update` frames into the shadow catalog and deliver them culled per local
		// subscriber on the cull tick; `event` and `remove` stay on the immediate
		// broadcast path (over-deliver rather than risk a ghost or a dropped one-shot),
		// matching the owner's policy. A CELL-topic frame (cells mode) is resolved
		// by its cell prefix and republished to this instance's own cell topic -
		// native local fan-out to exactly the sockets subscribed to that cell here,
		// never the base topic.
		onBroadcast: (wireTopic, event, data, excludeIdentity, seq, ownerInstance, epoch) => {
			if (!Number.isSafeInteger(seq) || seq < 0) return;
			const cellRec = _smoothCellRecByWire(wireTopic);
			if (cellRec !== null) {
				const rec = cellRec;
				// The owner stamps base events and cell frames from ONE counter
				// (rec.eventSeq) on one in-order channel, so the record's per-owner
				// watermark covers both families.
				const accepted = deliveredUnder(rec, epoch, ownerInstance);
				if (accepted === null) return;
				if (seq <= rec.lastSeenSeq) return;
				rec.lastSeenSeq = seq;
				// A live owner republishes nothing (its own publish already reached
				// local sockets; its own relays are instanceId-suppressed anyway).
				if (rec.owned) return;
				if (event === '__author-event') {
					if (typeof excludeIdentity === 'string') {
						const ws = rec.registry.get(excludeIdentity);
						if (ws !== undefined && !_smoothClosedWs.has(ws)) {
							const subs = rec.cells.subs.get(excludeIdentity);
							if (!subs || !subs.has(wireTopic.slice(rec.cells.prefix.length))) {
								_smoothSendTo(rec, ws, 'event', data, accepted);
							}
						}
					}
					return;
				}
				// Own-entity follow: a relayed update for a LOCAL subscriber's own
				// entity re-places its cell block (the non-owner has no tick follow).
				// Covers server-driven (onMissing) motion; commanded motion is also
				// followed on the ack path.
				if (event === 'update' && data && typeof data.key === 'string') {
					const ws = rec.registry.get(data.key);
					if (ws !== undefined) _smoothCellFollow(rec, data.key, ws, data.data, accepted);
				} else if (event === 'cell-batch' && Array.isArray(data?.entries)) {
					for (const entry of data.entries) {
						if (entry.remove || accepted !== rec.lastSeenEpoch) continue;
						const ws = rec.registry.get(entry.key);
						if (ws !== undefined) _smoothCellFollow(rec, entry.key, ws, entry.data, accepted);
					}
				}
				if (accepted !== rec.lastSeenEpoch || rec.owned) return;
				if (excludeIdentity === undefined) {
					_smoothPublishCell(rec, wireTopic, event, data, accepted);
				} else {
					const target = _smoothExcludeSockets(rec, excludeIdentity);
					if (target.excluded !== null) {
						_smoothPublishCellExcluding(rec, wireTopic, event, data, target.excluded, accepted);
					} else {
						_smoothPublishCell(rec, wireTopic, event, data, accepted, target.singleExclude);
					}
				}
				return;
			}
			const rec = _smoothRecByWire(wireTopic);
			if (!rec) return;
			const accepted = deliveredUnder(rec, epoch, ownerInstance);
			if (accepted === null) return;
			if (seq <= rec.lastSeenSeq) return;
			rec.lastSeenSeq = seq;
			if (event === 'resync') {
				if (!rec.owned && typeof data?.key === 'string') _smoothSendResync(rec, data.key, accepted);
				return;
			}
			if (event === '__displaced') {
				if (!rec.owned && data?.origin === smooth.instanceId && typeof data.key === 'string') {
					(rec.displaced ??= new Set()).add(data.key);
					if (rec.handovers?.get(data.key)?.localEdge) _smoothCancelHandover(rec, data.key);
				}
				return;
			}
			if (rec.joiningRosters && !rec.owned && typeof data?.key === 'string' && (event === 'update' || event === 'remove')) {
				// A single Redis read can contain an owner's roster followed by
				// newer changes. Local subscribers see those before the awaiting
				// sync can answer. Keep its roster current across that gap too.
				for (const reply of rec.joiningRosters) {
					if (reply.epoch !== accepted || data.key === reply.identity) continue;
					const rows = reply.rows ??= new Map(reply.payload.states.map(s => [s?.key, s]));
					if (event === 'remove') rows.delete(data.key);
					else rows.set(data.key, { key: data.key, state: data.data });
				}
			}
			if (rec.interest !== null && !rec.owned) {
				if (event === 'update' && data && rec.registry.size > 0) {
					// Buffer into the shadow catalog (the non-owner's running view) and
					// arm the cull tick; the relayed `excludeIdentity` is the author the
					// owner stamped, carried through as the per-frame echo exclude.
					if (rec.sleeping) {
						_smoothWakeOrChange(rec, data.key, data.data);
						if (accepted !== rec.lastSeenEpoch) return;
					}
					// The owner repeats the last state of an entity that stopped. It is
					// a new object here, so name the one it stands for.
					const known = data.rest === true ? rec.shadow.get(data.key) : undefined;
					if (known === undefined) rec.interest.wake(data.key);
					else rec.interest.rest(data.key, known);
					rec.shadow.set(data.key, data.data);
					rec.pendingRelay.set(data.key, { state: data.data, exclude: excludeIdentity });
					rec.shadowDirty = true;
					_armSmoothCull(rec);
					return;
				}
				if (event === 'remove' && data) {
					rec.sleeping?.delete(data.key);
					rec.shadow.delete(data.key);
					rec.pendingRelay.delete(data.key);
					rec.interest.forgetEntity(data.key);
				}
			}
			if (rec.owned) return;
			if (excludeIdentity === undefined) {
				_smoothPublish(rec, event, data, undefined, accepted);
				return;
			}
			const target = _smoothExcludeSockets(rec, excludeIdentity);
			if (target.excluded === null) {
				_smoothPublish(rec, event, data, target.singleExclude, accepted);
				return;
			}
			_smoothPublishExcluding(rec, event, data, target.excluded, accepted);
		},
		// The commanding client's instance: deliver the owner's ack to its socket.
		onAck: (wireTopic, identity, payload, epoch) => {
			const rec = _smoothRecByWire(wireTopic);
			const accepted = rec ? deliveredUnder(rec, epoch) : null;
			if (accepted === null) return;
			// The same identity can have a new predictor at id one on the
			// same edge and epoch. Do not follow a previous view's state.
			const ws = rec.registry.get(identity);
			if (payload?.__smoothView !== undefined) {
				if (rec.views.get(ws)?.id !== payload.__smoothView) return;
				payload = { id: payload.id, state: payload.state, t: payload.t };
			}
			// Capture the owner's wall stamp (carried on every ack) so a non-owner can
			// reconstruct the owner's clock for an edge-measured forwarded shot. Gated
			// on hitTest so a non-lag-comp topic pays nothing.
			if (rec.cfg.hitTest !== undefined && payload && typeof payload.t === 'number' && Number.isFinite(payload.t)) {
				rec.lastOwnerT = payload.t;
				rec.lastOwnerWall = wallEpoch();
			}
			if (ws !== undefined && _smoothObserver(rec.cfg, identity, rec.name) === false) {
				_smoothSendTo(rec, ws, 'ack', payload, accepted);
				// Cells mode: the ack carries the authoritative post-drain state, so a
				// non-owner follows its local subscriber's own entity from it (the
				// non-owner counterpart of the tick's own-entity follow).
				if (rec.cells && payload && payload.state !== undefined) {
					_smoothCellFollow(rec, identity, ws, payload.state, accepted);
				}
			}
		},
		// Owner: a remote client left. Drop its surrogate entity and broadcast
		// the removal so every instance forgets it, unless another open
		// connection of the same identity is waiting to take over. An ordinary
		// leave keeps the saved state: the server of the players may be stopping.
		onLeave: (wireTopic, identity, originInstance, erased) => {
			const rec = _smoothRecByWire(wireTopic);
			if (!rec || rec.platform?.smooth !== smooth) return;
			const key = originInstance + '\u0000' + identity;
			_smoothCancelHeldSync(rec, identity, originInstance);
			if (!_smoothOwnerValid(rec)) return;
			const surrogate = rec.surrogates.get(key);
			if (surrogate === undefined) return;
			if (erased === true && rec.cfg.snapshot) _smoothWriteSnapshot(rec, smooth, identity);
			rec.surrogates.delete(key);
			if (_smoothRemoveStandby(rec, identity, surrogate)) {
				const pendingHandover = rec.handovers?.get(identity);
				if (pendingHandover && !_smoothHasLiveStandby(rec, identity, surrogate)) {
					_smoothFinishHandover(rec, identity, pendingHandover);
					return;
				}
			}
			const existing = rec.authority.get(identity);
			if (existing?.ws === surrogate && _smoothHasLiveStandby(rec, identity, surrogate)) {
				const sentinel = { __smoothHandover: true };
				rec.authority.ensure(identity, sentinel, existing.state);
				rec.pendingAcks.delete(identity);
				_smoothStartHandover(rec, identity, sentinel, false, true);
				return;
			}
			const removed = rec.authority.removeWs(surrogate);
			if (removed.length > 0) _wakeSmoothWorld(rec);
			for (let i = 0; i < removed.length; i++) {
				if (rec.lcState) _smoothDepartLc(rec, removed[i]);
				_smoothRelayRemove(rec, removed[i]);
			}
			if (_smoothCanForget(rec)) _smoothForget(rec);
		},
		// Owner: a non-owner forwarded a client's shot. Resolve it against the ring
		// using the EDGE-measured durations (reach width + rewind age) applied to the
		// owner's OWN present - never re-measuring across the inter-instance hop, which
		// would fold that hop into the window. The authoritative hit rides the owner's
		// existing event broadcast back to the shooter's instance, so a forwarded shot
		// needs no correlated reply.
		onShoot: (wireTopic, identity, originInstance, payload) => {
			const rec = _smoothRecByWire(wireTopic);
			if (!rec || !_smoothOwnerValid(rec) || rec.lagComp === null) return;
			if (!payload || typeof payload !== 'object' || _smoothObserver(rec.cfg, identity, rec.name) !== false) return;
			const shooterEntity = rec.authority.get(identity);
			if (shooterEntity === undefined) return; // no entity here: this shooter cannot aim
			// Enforce owning-surrogate match: a stale edge that previously held
			// this identity must not fire after the shooter re-bound on another
			// instance (matching onCommand's surrogate ownership check).
			const surrogate = rec.surrogates.get(originInstance + '\u0000' + identity);
			if (surrogate === undefined || shooterEntity.ws !== surrogate) return;
			const ht = rec.cfg.hitTest;
			const nowWall = wallEpoch();
			const reach = typeof payload.reach === 'number' && Number.isFinite(payload.reach)
				? Math.max(0, Math.min(payload.reach, ht.maxRewindMs))
				: Math.min(ht.maxRewindMs, rec.aoi.interpDelayMs(identity, rec.tickMs * rec.broadcastEvery, nowWall));
			const rewindAge =
				typeof payload.rewindAge === 'number' && Number.isFinite(payload.rewindAge) && payload.rewindAge >= 0
					? payload.rewindAge
					: null;
			const nowMono = rec.monoClock.mono(nowWall);
			// Compare owner times at a handoff. Between syncs the edge has
			// exact render times, unaffected by variation in the relay delay.
			if (rewindAge !== null) {
				const ownerRt = nowMono - rewindAge;
				const st = _smoothGetLcState(rec, identity);
				if (st.lastOrigin !== originInstance && ownerRt < st.lastRt) return;
				st.lastOrigin = originInstance;
				st.lastRt = Math.max(st.lastRt, ownerRt);
			}
			// The detection signal fires from the edge-measured picture the owner cannot
			// recompute; a throwing hook never affects the shot.
			if (ht.detectionHook !== undefined && payload.detect && typeof payload.detect === 'object') {
				try {
					// Spread the forwarded picture first, then the trusted identity, so a
					// forged payload.detect.identity can never override the authoritative shooter.
					_dropResult(ht.detectionHook({ ...payload.detect, identity }));
				} catch {
					/* observability only */
				}
			}
			const rewindAt = _smoothRewindAt(nowMono, reach, rewindAge);
			_smoothResolveShot(rec, rec.name, identity, shooterEntity, rec.platform, payload.cmd, rewindAt, nowMono, { reach, detect: payload.detect }).catch(() => {});
		}
	});
}

/**
 * Validate the `wire` config: an object whose optional `state` and `command`
 * entries each carry a pack/unpack function pair. An empty object normalizes
 * to undefined (the off path stays byte-identical).
 * @param {any} wire
 */
function _validateWire(wire) {
	if (wire === null || typeof wire !== 'object') {
		throw new Error('[svelte-realtime] live.smooth() wire must be an object with optional state and command codec pairs\n  See: https://svti.me/smooth');
	}
	for (const side of ['state', 'command']) {
		const pair = wire[side];
		if (pair === undefined) continue;
		if (pair === null || typeof pair !== 'object' || typeof pair.pack !== 'function' || typeof pair.unpack !== 'function') {
			throw new Error('[svelte-realtime] live.smooth() wire.' + side + ' must be { pack(value), unpack(packed) }');
		}
	}
	if (wire.state !== undefined) _assertPlainOption(wire.state.pack, 'live.smooth: wire.state.pack', 'Prepare the packed value synchronously.');
	if (wire.state === undefined && wire.command === undefined) return undefined;
	return {
		state: wire.state === undefined ? undefined : { pack: (state) => _plainValue(wire.state.pack(state), 'live.smooth: wire.state.pack'), unpack: (packed) => wire.state.unpack(packed) },
		command: wire.command
	};
}

/**
 * Validate and normalize a `live.smooth({ interest })` config. Throws a
 * descriptive error on a malformed shape; returns the normalized interest the
 * relevancy pass consumes. `radius` and `position` are required when interest is
 * on (without a resolvable position there is nothing to cull on); `lod` bands,
 * when given, must be strictly ascending by `within` with an integer send-`rate`
 * of at least 1; `cell` tunes the spatial grid. `budget` is the per-subscriber
 * delivery ceiling (an integer of at least 1) the per-client cull enforces,
 * scaled down further for a backpressured socket; it applies to the per-client
 * interest mode only. With cells this requires explicit perViewer delivery.
 * @param {any} it
 */
function _validateInterest(it) {
	if (it === null || typeof it !== 'object') {
		throw new Error('[svelte-realtime] live.smooth() interest must be an object\n  See: https://svti.me/smooth');
	}
	if (!(typeof it.radius === 'number' && Number.isFinite(it.radius) && it.radius > 0)) {
		throw new Error('[svelte-realtime] live.smooth() interest.radius must be a positive number');
	}
	if (typeof it.position !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() interest.position must be a function (state) => ({ x, y }) | null');
	}
	_assertPlainOption(it.position, 'live.smooth: interest.position', 'Prepare positions synchronously.');
	if (it.cell !== undefined && !(typeof it.cell === 'number' && Number.isFinite(it.cell) && it.cell > 0)) {
		throw new Error('[svelte-realtime] live.smooth() interest.cell must be a positive number');
	}
	if (it.cells !== undefined && typeof it.cells !== 'boolean') {
		throw new Error('[svelte-realtime] live.smooth() interest.cells must be a boolean');
	}
	if (it.observer !== undefined && (it.cells !== true || typeof it.observer !== 'function')) {
		throw new Error('[svelte-realtime] live.smooth() interest.observer requires cells mode and a function (identity, topic) => boolean');
	}
	if (it.cells === true) {
		const cell = it.cell ?? 256;
		const reach = it.radius + cell;
		// A translated interval can straddle one more cell than the interval
		// centered at zero. Reserve that cell on both axes before accepting it.
		const side = Math.ceil(2 * (reach / cell)) + 1;
		if (!Number.isFinite(reach) || !Number.isSafeInteger(side) || side > MAX_CELL_BLOCK / side) {
			throw new Error('[svelte-realtime] live.smooth() interest.cells radius and cell must fit a finite block of at most ' + MAX_CELL_BLOCK + ' cells including hysteresis; increase interest.cell or reduce interest.radius');
		}
	}
	if (it.perViewer !== undefined && typeof it.perViewer !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.smooth() interest.perViewer must be a boolean');
	}
	if (it.cells && it.hotspot !== undefined && !it.perViewer) {
		throw new TypeError('[svelte-realtime] live.smooth() interest.hotspot with cells requires perViewer: true');
	}
	let hotspot;
	if (it.hotspot !== undefined) {
		const h = it.hotspot;
		if (!h || !Number.isSafeInteger(h.nearest) || h.nearest < 1 || !Number.isSafeInteger(h.rate) || h.rate < 2) {
			throw new Error('[svelte-realtime] live.smooth() interest.hotspot needs positive integer nearest and integer rate of at least 2');
		}
		hotspot = { nearest: h.nearest, rate: h.rate };
	}
	if (it.sleepKey !== undefined && typeof it.sleepKey !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() interest.sleepKey must be a function');
	}
	if (it.budget !== undefined) {
		if (!(typeof it.budget === 'number' && Number.isInteger(it.budget) && it.budget >= 1)) {
			throw new Error('[svelte-realtime] live.smooth() interest.budget must be an integer of at least 1');
		}
		if (it.cells === true && !it.perViewer) {
			throw new Error('[svelte-realtime] live.smooth() interest.budget applies to the per-client interest mode; cells mode fans out per cell and has no per-subscriber delivery walk to bound');
		}
	}
	if (
		it.centerPolicy !== undefined &&
		it.centerPolicy !== 'any' &&
		it.centerPolicy !== 'own-entity' &&
		typeof it.centerPolicy !== 'function'
	) {
		throw new Error(
			"[svelte-realtime] live.smooth() interest.centerPolicy must be 'any', 'own-entity', or a function (ctx, center, ownPos) => boolean | { x, y }"
		);
	}
	let lod;
	if (it.lod !== undefined) {
		if (!Array.isArray(it.lod) || it.lod.length === 0) {
			throw new Error('[svelte-realtime] live.smooth() interest.lod must be a non-empty array of { within, rate } bands');
		}
		let prev = 0;
		lod = it.lod.map((band) => {
			if (!band || typeof band !== 'object') {
				throw new Error('[svelte-realtime] live.smooth() interest.lod bands must be { within, rate } objects');
			}
			if (!(typeof band.within === 'number' && Number.isFinite(band.within) && band.within > 0)) {
				throw new Error('[svelte-realtime] live.smooth() interest.lod within must be a positive number');
			}
			if (!(typeof band.rate === 'number' && Number.isInteger(band.rate) && band.rate >= 1)) {
				throw new Error('[svelte-realtime] live.smooth() interest.lod rate must be an integer of at least 1');
			}
			if (band.within <= prev) {
				throw new Error('[svelte-realtime] live.smooth() interest.lod bands must be strictly ascending by within');
			}
			prev = band.within;
			return { within: band.within, rate: band.rate };
		});
	}
	return { radius: it.radius, position: _smoothPlain(it.position, 'interest.position'), lod, hotspot, perViewer: it.perViewer, sleepKey: it.sleepKey, cell: it.cell, budget: it.budget, cells: it.cells === true, observer: it.observer, centerPolicy: it.centerPolicy };
}

/**
 * Validate and normalize a `hitTest` config (server-rewind lag compensation).
 * `hitTest` REQUIRES `interest`: the replicated set is the authoritative security
 * gate (you cannot rewind/hit an entity that was never replicated to the
 * shooter), so a hitTest without an interest set has no candidate gate and is
 * rejected at registration. Either interest mode provides the gate: per-client
 * relevancy membership, or - under `interest.cells` - the shooter's cell
 * subscription. In ray mode, `shot` defines the geometry the framework rewinds
 * around and hands to the narrowphase.
 * The narrowphase is either the declarative `hitbox` (circle/aabb, framework-
 * owned) or the `resolve` escape hatch (app-owned custom geometry); at least one
 * is required. `onHit` (the consequence - usually ctx.applyTo + ctx.emitEvent)
 * is required in ray mode. `resolveShot` replaces the whole geometry path for
 * application-owned projectiles; it still uses interest for measured cadence.
 * `position` defaults to interest.position.
 *
 * @param {any} ht
 * @param {{ position: Function } | undefined} interest the already-validated interest config
 */
function _validateHitTest(ht, interest) {
	if (ht === null || typeof ht !== 'object') {
		throw new Error('[svelte-realtime] live.smooth() hitTest must be an object\n  See: https://svti.me/smooth');
	}
	if (interest === undefined) {
		throw new Error(
			'[svelte-realtime] live.smooth() hitTest requires interest - the relevancy set is the lag-compensation security gate (you cannot hit what was never replicated to the shooter)\n  See: https://svti.me/smooth'
		);
	}
	const custom = ht.resolveShot !== undefined;
	if (custom && typeof ht.resolveShot !== 'function') {
		throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.SMOOTH_CUSTOM_SHOT_CONFIG, ' must be a function (ctx, command, timing) => ...'));
	}
	if (custom && ['shot', 'hitbox', 'resolve', 'onHit', 'broadphase', 'defenderAllowance'].some(key => ht[key] !== undefined)) {
		throw new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.SMOOTH_CUSTOM_SHOT_CONFIG, ' cannot be combined with ray geometry or onHit'));
	}
	if (!custom && typeof ht.onHit !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() hitTest.onHit must be a function (ctx, target, info) => ...');
	}
	const shot = ht.shot;
	if (!custom && (!shot || typeof shot !== 'object' || shot.type !== 'ray')) {
		throw new Error("[svelte-realtime] live.smooth() hitTest.shot must be a { type: 'ray', origin, dir, maxDist } object");
	}
	if (!custom && (typeof shot.origin !== 'function' || typeof shot.dir !== 'function')) {
		throw new Error('[svelte-realtime] live.smooth() hitTest.shot.origin and shot.dir must be functions');
	}
	if (!custom) {
		_assertPlainOption(shot.origin, 'live.smooth: hitTest.shot.origin', 'Prepare the shot origin synchronously.');
		_assertPlainOption(shot.dir, 'live.smooth: hitTest.shot.dir', 'Prepare the shot direction synchronously.');
	}
	if (!custom && !(typeof shot.maxDist === 'number' && Number.isFinite(shot.maxDist) && shot.maxDist > 0)) {
		throw new Error('[svelte-realtime] live.smooth() hitTest.shot.maxDist must be a positive number');
	}
	const hasResolve = typeof ht.resolve === 'function';
	let hitbox;
	if (ht.hitbox !== undefined) {
		if (!ht.hitbox || typeof ht.hitbox !== 'object') {
			throw new Error('[svelte-realtime] live.smooth() hitTest.hitbox must be an object');
		}
		if (ht.hitbox.shape === 'circle') {
			if (!(typeof ht.hitbox.radius === 'number' && Number.isFinite(ht.hitbox.radius) && ht.hitbox.radius > 0)) {
				throw new Error('[svelte-realtime] live.smooth() hitTest.hitbox circle requires a positive radius');
			}
			hitbox = { shape: 'circle', radius: ht.hitbox.radius };
		} else if (ht.hitbox.shape === 'aabb') {
			if (!(typeof ht.hitbox.w === 'number' && ht.hitbox.w > 0 && typeof ht.hitbox.h === 'number' && ht.hitbox.h > 0)) {
				throw new Error('[svelte-realtime] live.smooth() hitTest.hitbox aabb requires positive w and h');
			}
			hitbox = { shape: 'aabb', w: ht.hitbox.w, h: ht.hitbox.h };
		} else {
			throw new Error("[svelte-realtime] live.smooth() hitTest.hitbox.shape must be 'circle' or 'aabb'");
		}
	}
	if (!custom && !hitbox && !hasResolve) {
		throw new Error('[svelte-realtime] live.smooth() hitTest needs a hitbox (declarative) or a resolve function (custom narrowphase)');
	}
	let broadphase;
	if (ht.broadphase !== undefined) {
		if (!ht.broadphase || typeof ht.broadphase !== 'object') {
			throw new Error('[svelte-realtime] live.smooth() hitTest.broadphase must be an object');
		}
		const bpMax = ht.broadphase.maxDist;
		if (bpMax !== undefined && !(typeof bpMax === 'number' && bpMax > 0)) {
			throw new Error('[svelte-realtime] live.smooth() hitTest.broadphase.maxDist must be a positive number');
		}
		const cone = ht.broadphase.cone;
		if (cone !== undefined && !(typeof cone === 'number' && cone >= -1 && cone <= 1)) {
			throw new Error('[svelte-realtime] live.smooth() hitTest.broadphase.cone must be a cosine in [-1, 1]');
		}
		broadphase = { maxDist: bpMax, cone };
	}
	if (ht.position !== undefined && typeof ht.position !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() hitTest.position must be a function (state) => ({ x, y }) | null');
	}
	_assertPlainOption(ht.position, 'live.smooth: hitTest.position', 'Prepare hit positions synchronously.');
	// The defender-protection cap: the furthest back any shot may rewind, i.e. the
	// worst-case "shot around the corner" a defender can eat. This is the
	// security-critical knob (a latency-faker can at most look like a real player at
	// this latency). Default 100ms is competitive/defender-friendly and suits a ~60Hz
	// topic - it fully compensates good connections (uplink + ~32ms interp) while
	// bounding peeker's advantage to ~one body-width at fast-game speeds. Raise it to
	// favor the shooter / support a high-ping community (the casual default was 1000);
	// it should stay >= one interpolation delay (~2x tickMs) or honest players whose
	// interp buffer alone exceeds the window clamp every shot.
	const maxRewindMs = ht.maxRewindMs === undefined ? 100 : ht.maxRewindMs;
	if (!(typeof maxRewindMs === 'number' && Number.isFinite(maxRewindMs) && maxRewindMs > 0)) {
		throw new Error('[svelte-realtime] live.smooth() hitTest.maxRewindMs must be a positive number');
	}
	if (ht.teleportThreshold !== undefined && !(typeof ht.teleportThreshold === 'number' && ht.teleportThreshold > 0)) {
		throw new Error('[svelte-realtime] live.smooth() hitTest.teleportThreshold must be a positive number');
	}
	if (ht.detectionHook !== undefined && typeof ht.detectionHook !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() hitTest.detectionHook must be a function (info) => ...');
	}
	// Opt-in, off by default. A graded benefit-of-the-doubt for a defender who broke
	// line of sight to the shooter in flight (the "I reached cover but still died"
	// complaint). The framework has positions, not visibility, so the app supplies
	// exposure(shooterState, targetState) => boolean; allowanceMs bounds how far the
	// rewind may be pulled back toward the present for a target that reached cover. It
	// only ever moves resolution toward now (favors the defender), so it can never help
	// a cheating shooter. Sits on top of the maxRewindMs cap, never bypasses it.
	let defenderAllowance;
	if (ht.defenderAllowance !== undefined) {
		const da = ht.defenderAllowance;
		if (da === null || typeof da !== 'object') {
			throw new Error('[svelte-realtime] live.smooth() hitTest.defenderAllowance must be an object { exposure, allowanceMs }');
		}
		if (typeof da.exposure !== 'function') {
			throw new Error('[svelte-realtime] live.smooth() hitTest.defenderAllowance.exposure must be a function (shooterState, targetState) => boolean');
		}
		if (!(typeof da.allowanceMs === 'number' && Number.isFinite(da.allowanceMs) && da.allowanceMs > 0)) {
			throw new Error('[svelte-realtime] live.smooth() hitTest.defenderAllowance.allowanceMs must be a positive number');
		}
		defenderAllowance = { exposure: da.exposure, allowanceMs: da.allowanceMs };
	}
	return {
		hitbox,
		shot: custom ? undefined : { type: 'ray', origin: _smoothPlain(shot.origin, 'hitTest.shot.origin'), dir: _smoothPlain(shot.dir, 'hitTest.shot.dir'), maxDist: shot.maxDist },
		resolveShot: custom ? ht.resolveShot : undefined,
		onHit: ht.onHit,
		resolve: hasResolve ? ht.resolve : undefined,
		broadphase,
		position: typeof ht.position === 'function' ? ht.position : interest.position,
		maxRewindMs,
		teleportThreshold: ht.teleportThreshold,
		detectionHook: typeof ht.detectionHook === 'function' ? ht.detectionHook : undefined,
		defenderAllowance
	};
}

// Resolve `shot.dir`'s app value into a unit direction. An app may return an
// angle in radians (the common 2D-aim case) or a vector; both normalise here so
// the ray test always gets a unit (dx,dy). A zero or malformed vector yields
// null (the shot is dropped rather than resolved along a degenerate ray).
function _shotUnitDir(d) {
	if (typeof d === 'number') {
		if (!Number.isFinite(d)) return null;
		return { x: Math.cos(d), y: Math.sin(d) };
	}
	if (d !== null && typeof d === 'object' && Number.isFinite(d.x) && Number.isFinite(d.y)) {
		const len = Math.sqrt(d.x * d.x + d.y * d.y);
		if (len === 0) return null;
		return { x: d.x / len, y: d.y / len };
	}
	return null;
}

/**
 * Reconstruct the topic owner's wall clock at a non-owner (the forwarding edge).
 * The owner stamps an absolute `t` on every ack; the edge captures it with its
 * own wall time (`onAck`), so the owner's clock "now" is that stamp plus the
 * wall time elapsed since. Returns null until an ack with a `t` has been seen
 * (cold start) - the edge then forwards no rewind age and the owner resolves the
 * shot at the present (favor the defender). Wall-elapsed (not the monotonic
 * seam) keeps it deterministic under a seeded/faked clock.
 * @param {any} rec
 * @returns {number | null}
 */
function _edgeOwnerNow(rec) {
	if (rec.lastOwnerT === null) return null;
	return rec.lastOwnerT + (wallEpoch() - rec.lastOwnerWall);
}

/**
 * Convert a reach window width + a rewind age (both DURATIONS, milliseconds)
 * into a rewindAt on a ring's own monotonic axis. A null age resolves at the
 * present (favor the defender); otherwise the aimed instant `now - age` is
 * floored by the reach window and capped at the present. This is the age-form of
 * the single-instance clamp `max(now - reach, min(rtMono, now))` and is
 * bit-identical to it for a local shot (where `age = now - rt`).
 * @param {number} nowMono @param {number} reach @param {number | null} rewindAge
 * @returns {number}
 */
export function _smoothRewindAt(nowMono, reach, rewindAge) {
	if (rewindAge === null || rewindAge === undefined) return nowMono;
	return Math.min(nowMono, Math.max(nowMono - reach, nowMono - rewindAge));
}

/**
 * The shoot path's mode-agnostic area-of-interest view: the exact gate radius,
 * the shooter's receipt-time replicated set, the departed-shell broadphase
 * around a rewound point, and the estimated client interpolation delay.
 * Per-client interest answers from its relevancy state. Cells mode answers from
 * the subscription maps: the replicated set is every entity whose current cell
 * the shooter is subscribed to - the transmit gate, since what the client
 * received is exactly cell-scoped - and the broadphase is the cell block around
 * the rewound point widened by one radius, the same 2x-radius recovery shell
 * the per-client broadphase queries (block quantization only ever over-includes,
 * and the exact-radius rewind trim re-applies the final gate). Built once per
 * record when hitTest is on, so the shot handlers never branch on the mode.
 * @param {any} rec
 */
function _smoothAoi(rec) {
	if (rec.cells !== null) {
		const cells = rec.cells;
		return {
			get radius() {
				return cells.radius;
			},
			candidatesFor(identity) {
				const subs = cells.subs.get(identity);
				if (subs === undefined) return undefined;
				return cells.entityCell.keysIn(subs);
			},
			broadphase(x, y) {
				// 'all' is never a block key, so always-visible entities stay out of
				// the broadphase - a position-based shot cannot hit them (the same
				// exclusion the per-client broadphase applies).
				// Twice the view radius needs at most four times its cell work.
				const wantRange = cells.wantRange;
				const bounded = cellRange(x, y, cells.radius + cells.radius, cells.size, 4 * MAX_CELL_BLOCK, wantRange);
				return cells.entityCell.keysInRange(cells, bounded ? wantRange : null);
			},
			interpDelayMs(identity, seedMs, now) {
				// The cell fan-out has no per-subscriber send walk to measure, and it
				// delivers every changed frame every tick (no LOD cadence), so the
				// dense-path estimate - twice the tick interval, the same cold-start
				// fallback per-client interest uses - IS the cadence the client sees.
				return targetDelayMs(seedMs);
			}
		};
	}
	return {
		get radius() {
			return rec.interest.radius;
		},
		candidatesFor(identity) {
			return rec.interest.getCandidates(identity);
		},
		broadphase(x, y) {
			return rec.interest.candidatesAt(x, y, rec.interest.radius * 2);
		},
		interpDelayMs(identity, seedMs, now) {
			return rec.interest.interpDelayMs(identity, seedMs, now);
		}
	};
}

/**
 * The server world view handed to `onTick`: a scoped authority surface for
 * server game logic (forces, deaths, respawns, scripted movers, NPCs). Built
 * once per record when `onTick` is configured; `run` binds it to one tick's
 * drain result, invokes the hook, and reports what it did so the tick can
 * publish and re-arm. The hook runs post-drain, so reads see the tick's
 * settled states, and every write lands in the SAME tick's broadcast (merged
 * into `updates`, with a pending ack fixed up to keep carrying the final
 * state - the invariant inject established) and in the catalog the rings and
 * relevancy consume below the hook.
 * @param {any} rec
 */
function _smoothWorld(rec) {
	const health = rec.tickHealth ??= {
		lagMs: 0, peakLagMs: 0, lateTicks: 0, droppedTicks: 0, overrunBackoffs: 0,
		achievedHz: null, windowStart: null, windowTicks: 0
	};
	// One sentinel per record: the `ws` slot for server entities. The authority
	// compares ws by reference, so re-ensuring a server key never resets it; no
	// close path ever matches the sentinel, so a server entity lives until
	// world.remove - the deliberate lifecycle (it also keeps its record alive).
	const sentinel = { __smoothServer: true };
	let updates = null;
	let acks = null;
	/** @type {Map<string, number> | null} */
	let updateIndex = null;
	/** @type {Map<string, number> | null} */
	let ackIndex = null;
	let removedUpdate = false;
	// A drain has at most one update and one ack per key. Tiny drains are
	// cheaper to scan. Build each larger index only when the hook mutates it.
	/** @param {{key: string}[]} entries @param {string} key @param {boolean} isAck */
	function indexOfKey(entries, key, isAck) {
		if (entries.length === 0) return -1;
		if (entries.length === 1) return entries[0].key === key ? 0 : -1;
		let index = isAck ? ackIndex : updateIndex;
		if (index === null) {
			if (entries.length <= 8) {
				for (let i = 0; i < entries.length; i++) if (entries[i].key === key) return i;
				return -1;
			}
			index = new Map();
			for (let i = 0; i < entries.length; i++) index.set(entries[i].key, i);
			if (isAck) ackIndex = index;
			else updateIndex = index;
		}
		return index.get(key) ?? -1;
	}
	let dirty = false;
	let armed = false;
	// Merge one changed entity into THIS tick's updates: overwrite the drain's
	// entry when the entity already moved this tick (one frame, final state),
	// else append a non-commanded update (the owner must receive it - the same
	// polarity onMissing/inject delivery holds). A pending ack for the entity is
	// updated to the final state so the owner reconciles in one step.
	function report(key, state, ws) {
		const update = indexOfKey(updates, key, false);
		if (update >= 0) {
			updates[update] = { key, state, ws: updates[update].ws, commanded: false };
		} else {
			updateIndex?.set(key, updates.length);
			updates.push({ key, state, ws, commanded: false });
		}
		const ack = indexOfKey(acks, key, true);
		if (ack >= 0) {
			acks[ack].state = state;
			acks[ack].worldSet = true;
		} else if (rec.pendingAcks.has(key)) {
			const pending = rec.pendingAcks.get(key);
			pending.state = state;
			// Publish positions first; the ack loop flushes this correction before events.
			ackIndex?.set(key, acks.length);
			acks.push({ key, ws, id: pending.id, state, worldSet: true });
		}
		dirty = true;
	}
	const world = {
		/** The resolved topic name this world belongs to. One onTick serves
		 * every room of its topic family; this is the key that keeps each
		 * room's server-side state (a bullet world, a match clock) apart. */
		get topic() {
			return rec.name;
		},
		tickHealth() {
			const { lagMs, peakLagMs, lateTicks, droppedTicks, overrunBackoffs, achievedHz } = health;
			return { lagMs, peakLagMs, lateTicks, droppedTicks, overrunBackoffs, achievedHz };
		},
		/** The entity's authoritative state, or undefined. A read-only value:
		 * assigning into it does not (and must not) reach the authority - use set. */
		get(key) {
			const e = rec.authority.get(key);
			return e === undefined ? undefined : e.state;
		},
		/** Every entity's `{ key, state }`, the post-drain snapshot. */
		catalog() {
			return rec.authority.catalog();
		},
		/**
		 * REPLACE an entity's state (teleport, respawn, scripted placement):
		 * broadcasts this tick, wakes onMissing. False for an unknown key.
		 */
		set(key, state) {
			const e = rec.authority.get(key);
			if (e === undefined) return false;
			rec.authority.set(key, state);
			report(key, state, e.ws);
			return true;
		},
		/**
		 * Run a command through the shared `apply` (a knockback impulse, damage) -
		 * the same name and semantics as the shoot ctx's applyTo. Applies on the
		 * NEXT tick (commands land on drains), which the hook's return arms.
		 */
		applyTo(key, cmd) {
			if (typeof key !== 'string') return false;
			if (_smoothInject(rec, key, cmd)) {
				armed = true;
				return true;
			}
			return false;
		},
		/**
		 * Create a SERVER entity (no connection): starts active, so onMissing
		 * drives it from its first tick; broadcasts its spawn this tick. An
		 * omitted initialState seeds through the warm-handoff-aware path (a
		 * snapshot-recovered state, else the declared `initial(key)`). For an
		 * EXISTING key this is a read - it never rebinds (rebinding a client
		 * entity to the server sentinel would steal its command stream, so a
		 * collision warns once in dev: give server entities their own key
		 * namespace, e.g. a prefix).
		 */
		ensure(key, initialState) {
			const existing = rec.authority.get(key);
			if (existing !== undefined) {
				if (_IS_DEV && existing.ws !== sentinel && !rec.worldEnsureWarned) {
					rec.worldEnsureWarned = true;
					console.warn(
						'[svelte-realtime] live.smooth() onTick world.ensure(' + JSON.stringify(key) + ') targets an entity owned by a live connection; ' +
						'server entities should use their own key namespace (e.g. a prefix). The call is a no-op read.'
					);
				}
				return existing.state;
			}
			const state = initialState !== undefined ? initialState : _smoothSeed(rec, key);
			rec.authority.ensure(key, sentinel, state, { active: true });
			if (rec.cells) _trackCellEntity(rec.cells, key);
			report(key, state, sentinel);
			return state;
		},
		/**
		 * Remove an entity with the full departure bundle every removal site
		 * holds: authority drop, ring drop, registry/interest/cells release, and
		 * the departure broadcast (cell-scoped in cells mode, cluster-relayed).
		 */
		remove(key) {
			const existing = rec.authority.get(key);
			if (existing === undefined) return false;
			if (rec.cells && rec.cells.recordRemoved) _smoothRecordRemovedCell(rec, key, existing.state);
			const index = indexOfKey(updates, key, false);
			if (index >= 0) {
				if (updateIndex === null) updates.splice(index, 1);
				else {
					updateIndex.delete(key);
					updates[index] = null;
					removedUpdate = true;
				}
			}
			_smoothCancelHandover(rec, key);
			_smoothClearStandby(rec, key, true);
			if (_isSmoothSurrogate(existing.ws)) {
				rec.surrogates.delete(existing.ws.originInstance + '\u0000' + key);
			}
			_smoothRemoveEntity(rec, key, existing.ws);
			if (rec.interest || rec.cells) _smoothUnregisterSocket(rec, key);
			if (rec.interest) rec.interest.releaseSubscriber(key);
			if (rec.cells) _releaseCellSubs(rec, key);
			_smoothRelayRemove(rec, key);
			dirty = true;
			return true;
		}
	};
	// App logic riding the framework tick: a failure must never kill the tick
	// (the drain's own updates still publish). Surface it once per record to
	// bound reports from a continuously ticking world.
	/** @param {unknown} err */
	const failed = (err) => {
		if (rec.worldThrowWarned) return;
		rec.worldThrowWarned = true;
		emitRuntimeFailure({
			component: 'server.smooth', event: 'smooth.tick.failed', severity: 'warn',
			message: 'A live.smooth() onTick callback failed. The tick continues without its remaining changes.'
		}, { error: err, topic: rec.name });
	};
	return {
		waitUntil: null,
		/**
		 * Bind the view to this tick's drain result and run the hook. Returns
		 * `{ dirty, rearm, wakeAt }`: `dirty` = state actually changed this tick (counts
		 * as live motion for the hitTest grace window); `rearm` = the next tick
		 * must fire (a mutation, a pending injection, or the hook returning true -
		 * the explicit heartbeat for time-based logic like respawn timers);
		 * `wakeAt` = the monotonic time of the next tick when the hook returned a
		 * delay, null without one.
		 */
		run(tickUpdates, tickAcks, t) {
			updates = tickUpdates;
			acks = tickAcks;
			dirty = false;
			armed = false;
			let more = false;
			let wakeAt = null;
			try {
				const answer = rec.cfg.onTick(world, t);
				if (answer === true) more = true;
				else if (typeof answer === 'number') {
					// A moment that has passed is due on the next tick. Infinity and
					// NaN name none: the room rests.
					if (answer <= rec.tickMs) more = true;
					else if (answer < Infinity) wakeAt = monotonicNow() + answer;
				} else if (typeof answer?.then === 'function') Promise.resolve(answer).catch(failed);
			} catch (err) { failed(err); }
			const result = { dirty, rearm: dirty || armed || more, wakeAt };
			if (removedUpdate) {
				// Compact once so survivors keep their wire order and a rejoin
				// of a removed key stays at the end of the tick's updates.
				let write = 0;
				for (const entry of updates) if (entry !== null) updates[write++] = entry;
				updates.length = write;
				removedUpdate = false;
			}
			updateIndex = null;
			ackIndex = null;
			updates = null;
			acks = null;
			return result;
		}
	};
}

// Retain a departing player's timing through a quick reconnect. Only
// departed identities enter this FIFO; active players never need scanning.
function _smoothDepartLc(rec, key) {
	const st = rec.lcState.get(key);
	if (!st || rec.registry.has(key) || rec.authority.get(key)) return;
	rec.lcState.delete(key);
	const departed = rec.lcDeparted;
	const now = monotonicNow();
	st.expiry = now + rec.cfg.hitTest.maxRewindMs;
	departed.set(key, st);
	for (const [id, entry] of departed) {
		if (departed.size <= _SMOOTH_LC_INACTIVE_CAP && now < entry.expiry) break;
		departed.delete(id);
	}
}

function _smoothRejoinLc(rec, key) {
	const st = rec.lcDeparted.get(key);
	if (!st) return;
	rec.lcDeparted.delete(key);
	if (monotonicNow() < st.expiry) rec.lcState.set(key, st);
}

function _smoothGetLcState(rec, key) {
	let st = rec.lcState.get(key);
	if (!st) {
		st = { tracker: null, lastRt: -Infinity, lastOrigin: null, expiry: 0 };
		rec.lcState.set(key, st);
	}
	return st;
}

/**
 * Edge measurement for a shot: from the shot payload compute the favor-shooter
 * reach WIDTH and the rewind AGE (both durations, axis-free), run the per-
 * shooter replay defense + latch, and - when a `detectionHook` or `resolveShot`
 * is configured - the latency detection picture. `now` is the wall time on the
 * OWNER's axis: `wallEpoch()` on the owner / single instance, the reconstructed
 * owner clock on a forwarding edge (null on edge cold start -> resolve at
 * present). Both the uplink sample and the replay latch live in `rec.lcState`
 * keyed by `shooterKey`, so re-syncing preserves the player clock. Returns
 * `{ cmd, reach, rewindAge, detect, nowMono }`, or null when the shot is a
 * replayed / older render-time the latch rejects.
 * @param {any} rec @param {any} _ctx @param {any} payload @param {string} shooterKey @param {number | null} now
 * @returns {{ cmd: any, reach: number, rewindAge: number | null, detect: any, nowMono: number | null } | null}
 */
export function _smoothEdgeMeasure(rec, _ctx, payload, shooterKey, now) {
	const ht = rec.cfg.hitTest;
	const cmd = payload.cmd;
	// No owner-clock basis yet (edge cold start): forward at the present.
	if (now === null) return { cmd, reach: ht.maxRewindMs, rewindAge: null, detect: null, nowMono: null };
	const nowMono = rec.monoClock.mono(now);
	const monoCorr = nowMono - now;
	const rtStamp = payload.rt;
	const serverInterp = rec.aoi.interpDelayMs(shooterKey, rec.tickMs * rec.broadcastEvery, now);
	let reach = Math.min(ht.maxRewindMs, serverInterp);
	let rewindAge = null;
	let detect = null;
	if (typeof rtStamp === 'number' && Number.isFinite(rtStamp)) {
		const st = _smoothGetLcState(rec, shooterKey);
		// Map the wall-axis render-time onto the monotonic axis so the replay
		// defense, the latch, and the age all live on one axis (a wall backstep
		// then stays continuous). monoCorr is zero in normal operation.
		const rtMono = rtStamp + monoCorr;
		// Replay defense: a real rendered instant only advances, so a render-time
		// strictly OLDER than the last accepted one (a captured shot resent to
		// re-resolve an old lineup) is dropped before it can resolve or forward.
		if (rtMono < st.lastRt) return null;
		const ackT = payload.ackT;
		// The client echoes the last server frame. Its age includes a whole
		// round trip plus time between frames, unlike the one-way rewind cap.
		const maxAckAge = Math.max(1000, 2 * ht.maxRewindMs + rec.tickMs * rec.broadcastEvery);
		const ackValid = Number.isFinite(ackT) && ackT > 0 && ackT <= now && now - ackT <= maxAckAge;
		if (ackValid) {
			st.tracker ??= createRttTracker();
			st.tracker.sample(Math.min(ht.maxRewindMs, (now - ackT) / 2), nowMono);
		}
		// Missing or stale echoes never borrow an earlier uplink sample.
		const maxUp = st.tracker?.maxUplink() ?? null;
		if (ackValid && maxUp !== null) reach = Math.min(ht.maxRewindMs, maxUp + serverInterp);
		// The rewind age is a pure duration the owner applies to its own present.
		rewindAge = Math.max(0, now - rtStamp);
		st.lastRt = Math.max(st.lastRt, Math.min(rtMono, nowMono));
		st.lastOrigin = null;
		if (ht.detectionHook !== undefined || ht.resolveShot !== undefined) {
			const minUp = st.tracker?.minUplink() ?? null;
			detect = {
				minUplink: minUp,
				maxUplink: maxUp,
				reach,
				interpDelay: serverInterp,
				divergence: minUp !== null && maxUp !== null ? maxUp - minUp : 0,
				ackMissing: !ackValid
			};
		}
	}
	return { cmd, reach, rewindAge, detect, nowMono };
}

/**
 * Run an application-owned projectile resolver after timing admission. Its
 * command/event capabilities end with this callback, socket entity or tenure.
 * @param {any} rec @param {string} name @param {string} shooterKey
 * @param {any} shooterEntity @param {any} platform @param {any} command
 * @param {number} rewindAt @param {number} nowMono @param {any} measurement
 */
async function _smoothResolveCustomShot(rec, name, shooterKey, shooterEntity, platform, command, rewindAt, nowMono, measurement) {
	const ht = rec.cfg.hitTest;
	const cluster = platform && platform.smooth;
	const epoch = rec.ownerEpoch, generation = rec.ownerGeneration;
	const shooterSocket = shooterEntity.ws;
	const valid = () => _smoothTopics.get(name) === rec && rec.authority.get(shooterKey) === shooterEntity && shooterEntity.ws === shooterSocket
		&& (!cluster || (generation === rec.ownerGeneration && _smoothOwnerValid(rec, epoch)));
	if (!valid()) return;
	const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
	const reach = Math.min(ht.maxRewindMs, finite(measurement?.reach) ?? ht.maxRewindMs);
	const detect = measurement?.detect;
	const timing = Object.freeze({
		rewindMs: Math.min(reach, Math.max(0, finite(nowMono - rewindAt) ?? 0)),
		reach,
		maxRewindMs: ht.maxRewindMs,
		minUplink: finite(detect?.minUplink),
		maxUplink: finite(detect?.maxUplink),
		interpDelay: finite(detect?.interpDelay)
	});
	let active = true, armed = false;
	const events = [];
	const context = Object.freeze({
		identity: shooterKey,
		platform,
		state: shooterEntity.state,
		applyTo(key, cmd) {
			if (!active || !valid() || typeof key !== 'string') return false;
			if (!_smoothInject(rec, key, cmd)) return false;
			armed = true;
			return true;
		},
		emitEvent(type, data, options) {
			if (active && valid() && typeof type === 'string') events.push({ type, data, options });
		}
	});
	try {
		const result = ht.resolveShot(context, command, timing);
		// A void callback ends its capability lifetime on return, before queued
		// microtasks run. Await only an actual asynchronous result.
		if (result && typeof result.then === 'function') await result;
		active = false;
		for (const event of events) {
			if (!valid()) return;
			const wire = {
				type: event.type,
				key: typeof event.options?.key === 'string' ? event.options.key : shooterKey,
				data: event.data,
				id: ++rec.shootEventSeq
			};
			_smoothPublishEvent(rec, cluster, epoch, wire, event.options, shooterSocket, shooterKey, false, valid);
		}
	} finally {
		active = false;
		// Injections already accepted before an application error still drain.
		if (armed && valid()) _armSmoothTick(rec);
	}
}

/**
 * Resolve a shot against the rewound world: gate candidates at `rewindAt`, run
 * the shot geometry from the shooter's CURRENT state, the broadphase + per-
 * candidate narrowphase, the nearest-first `onHit` consequence, and the hit-
 * event broadcast (plus cluster relay). Shared by the local / owner-direct shot
 * path and the forwarded-shot owner handler; the caller computes `rewindAt`
 * (directly from a local measurement, or from forwarded durations on the owner)
 * and supplies the platform whose `smooth` coordinator relays the hit events.
 * @param {any} rec @param {string} name @param {string} shooterKey
 * @param {any} shooterEntity @param {any} ctxPlatform @param {any} cmd @param {number} rewindAt @param {number} nowMono
 * @param {{ reach: number, detect?: any }} [measurement]
 */
export async function _smoothResolveShot(rec, name, shooterKey, shooterEntity, ctxPlatform, cmd, rewindAt, nowMono, measurement) {
	const ht = rec.cfg.hitTest;
	if (ht.resolveShot !== undefined) {
		return _smoothResolveCustomShot(rec, name, shooterKey, shooterEntity, ctxPlatform, cmd, rewindAt, nowMono, measurement);
	}
	const cluster = ctxPlatform && ctxPlatform.smooth;
	const epoch = rec.ownerEpoch, generation = rec.ownerGeneration;
	const valid = () => _smoothTopics.get(name) === rec && (!cluster || (generation === rec.ownerGeneration && _smoothOwnerValid(rec, epoch)));
	if (!valid()) return;
	// Candidate set, gated at the REWIND instant rather than at receipt: a target
	// the shooter had on screen when it fired is a valid hit even if it drifted
	// out of range in flight, and one that drifted in only after firing is not.
	// `rec.aoi` resolves the receipt-time set / broadphase / radius from whichever
	// interest mode the topic runs (per-client relevancy or cell subscription).
	const candKeys = new Set();
	const liveCand = rec.aoi.candidatesFor(shooterKey);
	if (liveCand !== undefined) for (const k of liveCand) if (k !== shooterKey) candKeys.add(k);
	// The geometric gate compares ring positions against the interest radius, so
	// it is only sound when the ring records the SAME position the interest set
	// uses (the default, where hitTest.position falls back to interest.position).
	// A custom hitTest.position in another space, or a null rewound center, skips
	// the gate and falls back to the receipt-time membership.
	const gateInRingSpace = rec.cfg.hitTest.position === rec.cfg.interest.position;
	const shooterAt = gateInRingSpace ? rec.lagComp.sample(shooterKey, rewindAt) : null;
	let world;
	if (shooterAt === null) {
		if (candKeys.size === 0) return;
		world = rec.lagComp.rewind(candKeys, rewindAt);
	} else {
		const radius = rec.aoi.radius;
		// Also broadphase the departed shell - entities near the shooter's rewound
		// position the receipt-time set no longer lists (they left in flight). The
		// exact gate below trims it back, so over-pulling is safe.
		const near = rec.aoi.broadphase(shooterAt.x, shooterAt.y);
		for (let i = 0; i < near.length; i++) if (near[i] !== shooterKey) candKeys.add(near[i]);
		if (candKeys.size === 0) return;
		world = rec.lagComp.rewindWithin(candKeys, rewindAt, shooterAt.x, shooterAt.y, radius * radius);
	}
	if (world.size === 0) return;
	// defenderAllowance (opt-in, off by default): a graded benefit-of-the-doubt for a
	// defender that broke line of sight to the shooter in flight. The app owns occlusion
	// via exposure(shooterState, targetState) (the framework has positions, not visibility).
	// A candidate visible to the shooter at the rewind instant but occluded by biasedAt =
	// min(now, rewindAt + allowanceMs) reached cover within the allowance window and is
	// DROPPED from the candidate set - it cannot be hit by this shot. Dropping (rather than
	// relocating the candidate to its later position) keeps the grace STRICTLY SUBTRACTIVE:
	// it can only ever turn a hit into a miss, never a miss into a hit, so it can never help
	// the shooter regardless of how the app's occlusion relates to the shot ray geometry. A
	// throwing/slow exposure hook fails safe to no grace (never the shot). Bounded by
	// allowanceMs, so it only relaxes the maxRewindMs cap toward the present, never past it.
	const da = ht.defenderAllowance;
	if (da !== undefined && nowMono !== null) {
		const biasedAt = Math.min(nowMono, rewindAt + da.allowanceMs);
		if (biasedAt > rewindAt) {
			const maybeGrace = new Set();
			for (const [key, s] of world) {
				let visThen;
				try { visThen = da.exposure(shooterEntity.state, s.state); } catch { continue; }
				if (visThen) maybeGrace.add(key);
			}
			if (maybeGrace.size > 0) {
				const later = rec.lagComp.rewind(maybeGrace, biasedAt);
				for (const key of maybeGrace) {
					const ls = later.get(key);
					if (ls === undefined) continue;
					let visLater;
					try { visLater = da.exposure(shooterEntity.state, ls.state); } catch { continue; }
					if (visLater) continue;
					world.delete(key);
				}
			}
		}
	}
	// Shot geometry from the shooter's CURRENT state: only the targets rewind. A
	// throw on malformed state drops the shot (favor-defender miss).
	let origin, dir;
	try {
		origin = ht.shot.origin(cmd, shooterEntity.state);
		dir = _shotUnitDir(ht.shot.dir(cmd, shooterEntity.state));
	} catch (err) {
		_smoothReportFailure(rec, err, false, 'shot');
		return;
	}
	if (origin === null || typeof origin !== 'object' || !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) return;
	if (dir === null) return;
	const maxDist = ht.shot.maxDist;
	const useResolve = typeof ht.resolve === 'function';
	// Broadphase distance cull, defaulting to maxDist plus the hitbox's own reach
	// so a target centred just past maxDist can still be struck on its near edge.
	const hitboxReach = useResolve
		? Infinity
		: ht.hitbox.shape === 'circle'
			? ht.hitbox.radius
			: 0.5 * Math.sqrt(ht.hitbox.w * ht.hitbox.w + ht.hitbox.h * ht.hitbox.h);
	const bpMaxDist = ht.broadphase && ht.broadphase.maxDist ? ht.broadphase.maxDist : maxDist + hitboxReach;
	const bpMaxSq = bpMaxDist * bpMaxDist;
	const cone = ht.broadphase ? ht.broadphase.cone : undefined;
	const shot = { origin, dir, maxDist };
	// The shoot ctx is per-shot (not per-target): applyTo (authoritative cross-
	// entity mutation) and emitEvent (the hit signal) are plain locals.
	let armed = false;
	const pendingEvents = [];
	const shootCtx = {
		identity: shooterKey,
		platform: ctxPlatform,
		applyTo(victimKey, victimCmd) {
			if (!valid() || typeof victimKey !== 'string') return false;
			if (_smoothInject(rec, victimKey, victimCmd)) {
				armed = true;
				return true;
			}
			return false;
		},
		emitEvent(type, data, opts) {
			if (!valid() || typeof type !== 'string') return;
			pendingEvents.push({ type, data, opts });
		}
	};
	// Broadphase cull + narrowphase per candidate, nearest-first. Penetration is
	// ON by default: every aligned candidate is hit unless onHit returns { stop: true }.
	const hits = [];
	for (const [key, s] of world) {
		const vx = s.x - origin.x;
		const vy = s.y - origin.y;
		const distSq = vx * vx + vy * vy;
		if (distSq > bpMaxSq) continue;
		if (cone !== undefined && cone !== null && distSq > 0) {
			if ((vx * dir.x + vy * dir.y) / Math.sqrt(distSq) < cone) continue;
		}
		let hit;
		if (useResolve) {
			hit = ht.resolve(shot, { key, pos: { x: s.x, y: s.y }, state: s.state }, shootCtx);
		} else if (ht.hitbox.shape === 'circle') {
			hit = rayCircleHit(origin.x, origin.y, dir.x, dir.y, maxDist, s.x, s.y, ht.hitbox.radius);
		} else {
			hit = rayAabbHit(origin.x, origin.y, dir.x, dir.y, maxDist, s.x, s.y, ht.hitbox.w, ht.hitbox.h);
		}
		if (hit !== null && hit !== undefined && Number.isFinite(hit.dist)) {
			hits.push({ key, pos: { x: s.x, y: s.y }, state: s.state, dist: hit.dist, point: hit.point, fallback: s.fallback });
		}
	}
	if (hits.length === 0) return;
	hits.sort((a, b) => a.dist - b.dist);
	for (let i = 0; i < hits.length; i++) {
		const h = hits[i];
		const target = { key: h.key, pos: h.pos, state: h.state };
		const info = { dist: h.dist, point: h.point, fraction: maxDist > 0 ? h.dist / maxDist : 0, rewindAt, rewindMs: h.fallback ? 0 : nowMono - rewindAt, fallback: h.fallback };
		if (!valid()) return;
		const verdict = await ht.onHit(shootCtx, target, info);
		if (verdict && verdict.stop) break;
	}
	// onHit may have awaited; if the topic was forgotten or this instance lost
	// ownership meanwhile, do not publish the events or arm a dead/demoted record.
	if (!valid()) return;
	for (let i = 0; i < pendingEvents.length; i++) {
		const pe = pendingEvents[i];
		const wire = {
			type: pe.type,
			key: pe.opts && typeof pe.opts.key === 'string' ? pe.opts.key : shooterKey,
			data: pe.data,
			id: ++rec.shootEventSeq
		};
		_smoothPublishEvent(rec, cluster, epoch, wire, pe.opts, shooterEntity.ws, shooterKey, false, valid);
	}
	if (armed) _armSmoothTick(rec);
}

/**
 * Declare a topic of smoothed (predicted / reconciled) entities.
 *
 * The app writes ONE pure `apply(state, command, ctx)` in a plain shared
 * module, imports it here for the authoritative step, and imports the same
 * module in the component for client-side prediction - the two sides can
 * never drift because there is only one copy. Each connected identity owns
 * exactly one entity per topic, keyed like presence rosters; a client can
 * only ever send commands, never state.
 *
 * ```js
 * // $live/board.js
 * import { live } from 'svelte-realtime';
 * import { apply } from './board.shared.js';
 *
 * export const shape = live.smooth({
 *   topic: (ctx, boardId) => `shape:${boardId}`,
 *   apply,
 *   initial: { x: 0, y: 0 }
 * });
 * ```
 *
 * Options: `topic` (string or `(ctx, ...args) => string`), `apply` (the
 * shared step), `initial` (starting state, or `(key) => state`), `guard?`
 * (auth check, same shape as room guards), `onMissing?` (per-tick
 * continuation for command-less entities; omitted = hold position),
 * `tickMs?` (authoritative tick interval, default 50), `broadcastHz?` (wire
 * broadcast rate: entity updates are sent every Nth tick - N derived from
 * tickMs - instead of every tick, with the motion of skipped ticks coalesced
 * into the next frame (an entity's CURRENT state, never a stale one) and the
 * client interpolation covering the widened gap. Acknowledgements, discrete
 * events, and removals stay per-tick, so the owner's reconciliation and
 * one-shot actions never lag. The final rest state always flushes when motion
 * stops. Default: broadcast every tick, byte-identical), `noEcho?` (suppress
 * echoing an owner's own commanded updates in broadcasts, default true - the
 * acknowledgement carries the owner's copy; onMissing motion has no
 * acknowledgement and always broadcasts to the owner too), `queueCap?`
 * (per-entity command queue bound), `snapshot?` (opt-in warm handoff: when
 * true, the topic owner persists a debounced state snapshot so a cluster
 * failover resumes entities from their last state (which must be JSON-
 * serializable, the same constraint the sync reply already relays) instead of `initial`;
 * cluster-only - it needs `platform.smooth` - and default false, so the
 * single-instance path is unchanged), `snapshotDebounceMs?` (snapshot write
 * throttle, default 1000), `topicArgs?` (explicit room-arg count
 * when the topic function's arity cannot express it), `interest?` (opt-in
 * area-of-interest culling for an uncapped lobby: each subscriber is delivered
 * only the entity updates inside its area of interest, near entities every tick
 * and fringe entities at a throttled cadence. `interest.radius` (required, the
 * cull radius in the app's position units) and `interest.position(state) =>
 * ({x,y}) | null` (required; null means always-visible) drive the cull; the
 * area-of-interest center is the subscriber's own entity by default. Optional
 * `interest.lod` is an ascending list of `{ within, rate }` level-of-detail
 * bands (send every `rate` ticks within that distance; the outer band's edge is
 * the cull radius), `interest.cell` tunes the spatial grid, and
 * `interest.budget` caps how many entities are delivered to one subscriber per
 * tick: past the ceiling the due set trims farthest-first (fringe bands demote
 * before the action around the player), a trimmed entity stays due and delivers
 * as soon as the budget frees, and the ceiling scales down automatically for a
 * subscriber whose socket is backpressured - congestion sheds the fringe
 * smoothly instead of letting the transport drop arbitrary frames. Per-client
 * interest mode only (with cells, enable perViewer). By default `interest.cells` switches to
 * population-scale cell-topic mode: area-of-interest becomes SUBSCRIPTION to
 * grid-cell topics (one encode per cell, native fan-out) instead of a
 * per-subscriber cull. `interest.centerPolicy` gates reported centers
 * ('any' default = ungated; 'own-entity' clamps positioned-entity owners to
 * their entity; a callback decides per report). Default off, so the
 * broadcast-all path is byte-identical), `wire?` (the topic's wire views:
 * app-owned codec pairs applied at the CLIENT wire boundary and nowhere else.
 * `wire.state = { pack, unpack }` packs every state the clients receive -
 * updates, acknowledgements, the sync roster - into a compact JSON-serializable
 * form, so a rich simulation state stops paying verbose-JSON prices per tick;
 * `wire.command = { pack, unpack }` is the inverse for inbound commands and
 * shots, unpacked at the RPC entry (a malformed packed command is dropped,
 * never applied). Everything internal - the authority, lag compensation,
 * interest culling, the cluster relay and shadow catalog, the warm-handoff
 * snapshot - runs on the full state; each instance packs independently at its
 * own client edge. The client channel must declare the SAME pairs (share the
 * module, like `apply`). Default off, byte-identical wire.
 *
 * @param {{ topic: string | Function, apply: Function, initial: any, guard?: Function, onAction?: Function, onMissing?: Function, tickMs?: number, broadcastHz?: number, stagger?: boolean, ackHz?: number, noEcho?: boolean, queueCap?: number, maxCommandsPerTick?: number, snapshot?: boolean, snapshotDebounceMs?: number, topicArgs?: number, encodeBinary?: (state: any) => Uint8Array | null, interest?: { radius: number, position: (state: any) => ({ x: number, y: number } | null), lod?: Array<{ within: number, rate: number }>, cell?: number, budget?: number }, wire?: { state?: { pack: (state: any) => any, unpack: (packed: any) => any }, command?: { pack: (cmd: any) => any, unpack: (packed: any) => any } } }} config
 */
export const _smoothRegister = function smooth(config) {
	_checkOptionNames('live.smooth', config);
	if (!config || typeof config !== 'object') {
		throw new Error('[svelte-realtime] live.smooth() requires a config object\n  See: https://svti.me/smooth');
	}
	const scope = _validateScope(config.scope);
	const isShared = scope === 'shared';
	const topicFn = config.topic;
	if (typeof topicFn !== 'function' && typeof topicFn !== 'string') {
		throw new Error('[svelte-realtime] live.smooth() requires a topic (string or (ctx, ...args) => string)\n  See: https://svti.me/smooth');
	}
	if (typeof topicFn === 'string') {
		if (isShared) _assertLogicalSharedTopic(topicFn);
		else if (topicFn.startsWith(_SHARED_TOPIC_NS)) throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
	}
	if (typeof config.apply !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() requires an apply(state, command, ctx) function - the shared simulation step\n  See: https://svti.me/smooth');
	}
	_assertPlainOption(config.apply, 'live.smooth: apply', 'Keep the simulation step synchronous.');
	if (config.initial === undefined) {
		throw new Error('[svelte-realtime] live.smooth() requires an initial state (a value, or (key) => state)\n  See: https://svti.me/smooth');
	}
	_assertPlainOption(config.initial, 'live.smooth: initial', 'Prepare the initial state synchronously.');
	if (config.onMissing !== undefined && typeof config.onMissing !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() onMissing must be a function (state, lastCommand) => state');
	}
	_assertPlainOption(config.onMissing, 'live.smooth: onMissing', 'Keep the simulation step synchronous.');
	const tickMs = config.tickMs === undefined ? 50 : config.tickMs;
	if (!(typeof tickMs === 'number' && Number.isFinite(tickMs) && tickMs > 0)) {
		throw new Error('[svelte-realtime] live.smooth() tickMs must be a positive number');
	}
	if (config.ackHz !== undefined && !(typeof config.ackHz === 'number' && Number.isFinite(config.ackHz) && config.ackHz >= 1)) {
		throw new Error('[svelte-realtime] live.smooth() ackHz must be a finite number of at least 1');
	}
	if (config.stagger !== undefined && typeof config.stagger !== 'boolean') {
		throw new TypeError('[svelte-realtime] live.smooth() stagger must be a boolean');
	}
	if (config.broadcastHz !== undefined && !(typeof config.broadcastHz === 'number' && Number.isFinite(config.broadcastHz) && config.broadcastHz > 0)) {
		throw new Error('[svelte-realtime] live.smooth() broadcastHz must be a positive number');
	}
	if (config.queueCap !== undefined && !(typeof config.queueCap === 'number' && Number.isInteger(config.queueCap) && config.queueCap >= 1)) {
		throw new Error('[svelte-realtime] live.smooth() queueCap must be an integer of at least 1');
	}
	if (config.maxCommandsPerTick !== undefined && (!Number.isInteger(config.maxCommandsPerTick) || config.maxCommandsPerTick < 1)) {
		throw new Error('[svelte-realtime] live.smooth() maxCommandsPerTick must be an integer of at least 1');
	}
	if (config.snapshot !== undefined && typeof config.snapshot !== 'boolean') {
		throw new Error('[svelte-realtime] live.smooth() snapshot must be a boolean');
	}
	const snapshotDebounceMs = config.snapshotDebounceMs === undefined ? _SMOOTH_SNAPSHOT_MS : config.snapshotDebounceMs;
	if (!(typeof snapshotDebounceMs === 'number' && Number.isFinite(snapshotDebounceMs) && snapshotDebounceMs > 0)) {
		throw new Error('[svelte-realtime] live.smooth() snapshotDebounceMs must be a positive number');
	}
	if (config.onTick !== undefined && typeof config.onTick !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() onTick must be a function (world, t) => void | boolean | number\n  See: https://svti.me/smooth');
	}
	if (config.onEmpty !== undefined && typeof config.onEmpty !== 'function') {
		throw new Error('[svelte-realtime] live.smooth() onEmpty must be a function (topic) => void\n  See: https://svti.me/smooth');
	}
	if (config.encodeBinary !== undefined && typeof config.encodeBinary !== 'function') {
		throw new TypeError('live.smooth() encodeBinary must be a function');
	}
	const wire = config.wire === undefined ? undefined : _validateWire(config.wire);
	const interest = config.interest === undefined ? undefined : _validateInterest(config.interest);
	const hitTest = config.hitTest === undefined ? undefined : _validateHitTest(config.hitTest, interest);
	if (hitTest && config.hitTest.position !== undefined) {
		hitTest.position = config.hitTest.position === config.interest.position
			? interest.position
			: _smoothPlain(config.hitTest.position, 'hitTest.position');
	}
	const cfg = {
		apply: config.apply,
		initial: typeof config.initial === 'function' ? _smoothPlain(config.initial, 'initial') : _plainValue(config.initial, 'live.smooth: initial'),
		onMissing: config.onMissing === undefined ? undefined : _smoothPlain(config.onMissing, 'onMissing'),
		queueCap: config.queueCap,
		maxCommandsPerTick: config.maxCommandsPerTick,
		tickMs,
		broadcastHz: config.broadcastHz,
		stagger: config.stagger,
		ackHz: config.ackHz,
		noEcho: config.noEcho !== false,
		snapshot: config.snapshot === true,
		snapshotDebounceMs,
		interest,
		hitTest,
		onTick: config.onTick,
		onEmpty: config.onEmpty,
		encodeBinary: config.encodeBinary,
		wire
	};
	if (config.onAction !== undefined && typeof config.onAction !== 'function') {
		throw new Error('live.smooth() onAction must be a function');
	}
	if (_IS_DEV && hitTest) {
		const interval = tickMs * _broadcastEvery(cfg);
		const delay = targetDelayMs(interval);
		if (hitTest.maxRewindMs < delay) {
			console.warn(
				'[svelte-realtime] live.smooth() hitTest.maxRewindMs (' + hitTest.maxRewindMs + ') is shorter than the ' + delay + ' ms by which a view draws the others late ' +
				'with ' + interval + ' ms between two broadcasts. Shots are then tested against newer positions than the player saw. ' +
				'Raise maxRewindMs, or set interpolationMs on the views to less than maxRewindMs. If they set it already, ignore this.\n  See: https://svti.me/smooth'
			);
		}
	}
	const onAction = config.onAction;
	const guard = config.guard;
	const argCount = config.topicArgs !== undefined
		? config.topicArgs
		: (typeof topicFn === 'function' ? Math.max(0, topicFn.length - 1) : 0);
	if (typeof topicFn === 'string') {
		const literalKey = isShared ? _sharedTopic(topicFn) : topicFn;
		if (_smoothLiteralTopics.has(literalKey)) {
			throw new Error('[svelte-realtime] live.smooth() duplicates a declaration for "' + topicFn + '". Declare one smooth world per topic.\n  See: https://svti.me/smooth');
		}
		_smoothLiteralTopics.set(literalKey, cfg);
	}

	// Prefix the resolved name ONCE with the connection's tenant or shared scope:
	// the wire topic (SMOOTH_TOPIC_PREFIX + name), the `_smoothTopics` map key,
	// the cluster relay channel, and the reverse `_smoothRecByWire` lookup all
	// derive from `name`, so scoping it here isolates an entire smooth entity per
	// tenant or unites it across tenants under `@s/`. Null tenant with default
	// scope -> unchanged (byte-identical single-tenant path).
	const assertLiteralTopic = (ctx, name) => {
		const lookupKey = isShared ? name : _stripTenantTopic(ctx.tenantId, name);
		const literal = _smoothLiteralTopics.get(lookupKey);
		if (literal && literal !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
	};
	const resolveName = (ctx, roomArgs) =>
		_resolveSurfaceTopic(scope, ctx.tenantId, typeof topicFn === 'function' ? _callTopicFn(topicFn, ctx, roomArgs) : topicFn);

	const smoothExport = /** @type {any} */ ({});
	smoothExport.__isSmooth = true;
	smoothExport.__smoothScope = scope;
	// The normalized, validated config. The deterministic-netcode sim reads it to
	// build a faithful record through the same `_smoothRecord` the handlers use,
	// without re-validating. Set once at declaration time (not per tick or
	// connection), so the hot path is unaffected.
	smoothExport.__smoothCfg = cfg;

	// Server operation only. Like sync it resolves the declaration with the
	// caller's guard and tenant. Unlike sync it must never acquire a room.
	smoothExport.wake = async (ctx, ...args) => {
		const roomArgs = args.slice(0, argCount);
		if (guard) await _runGuard(guard, ctx, roomArgs);
		const name = resolveName(ctx, roomArgs);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		if (rec && rec.cfg !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
		if (!cfg.onTick) return;
		const cluster = ctx.platform?.smooth ?? rec?.platform?.smooth;
		if (!cluster || (rec && _smoothOwnerValid(rec))) {
			if (rec) _wakeSmoothWorld(rec);
			return;
		}
		// A live function can run on a server with no local subscribers.
		const rt = _smoothRuntime || await _loadSmoothRuntime();
		cluster.relayCommand(rt.SMOOTH_TOPIC_PREFIX + name, _SMOOTH_WAKE, cluster.instanceId, []);
	};

	smoothExport.__smoothSync = live(async (ctx, ...args) => {
		const generation = _smoothReloadGeneration;
		const order = _smoothSyncOrder(ctx);
		const view = args[argCount]?.__smoothView;
		if (view !== undefined && !_validView(view)) throw new LiveError('INVALID_REQUEST', 'Invalid smooth view');
		const roomArgs = args.slice(0, argCount);
		if (guard) await _runGuard(guard, ctx, roomArgs);
		const name = resolveName(ctx, roomArgs);
		const rt = _smoothRuntime || await _loadSmoothRuntime();
		// A guard or cold runtime import can outlive the entire registry.
		// Check before creating a record, even if dispatch will discard the reply.
		if (generation !== _smoothReloadGeneration) throw new LiveError('UNAVAILABLE', 'Smooth topic reloaded during sync; retry');
		assertLiteralTopic(ctx, name);
		const rec = _smoothRecord(name, cfg, ctx.platform, rt, _platformSource(ctx));
		const key = _getSurfaceIdentityKey(ctx, isShared);
		if (ctx.ws && _smoothClosedWs.has(ctx.ws)) {
			if (_smoothCanForget(rec)) _smoothForget(rec);
			throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during smooth sync');
		}
		let syncMember = null;
		let viewEntry = null;
		let syncCommitted = false;
		const superseded = () => {
			// A delayed reply or retry can also race a newer tab on this edge.
			const current = rec.registry.get(key);
			return (current && current !== ctx.ws && rec.closeMembers?.get(current)?.syncOrder > order)
				|| (view && _staleSmoothView(rec, ctx.ws, view, order));
		};
		const assertCurrent = () => {
			if (superseded()) throw new LiveError('UNAVAILABLE', 'Smooth sync superseded by a newer view');
			if (view && viewEntry && syncMember.openViews?.get(view) !== viewEntry) throw new LiveError('UNAVAILABLE', 'Smooth view left during sync');
		};
		assertCurrent();
		if (ctx.ws) {
			syncMember = _smoothTrack(rec, ctx.ws);
			if (view && syncMember) {
				const openViews = syncMember.openViews ??= new Map();
				viewEntry = openViews.get(view);
				if (!viewEntry) {
					viewEntry = { order, committed: false, pending: 1 };
					openViews.set(view, viewEntry);
				} else {
					if (order > viewEntry.order) viewEntry.order = order;
					viewEntry.pending++;
				}
			}
		}
		let join = rec.syncJoins.get(ctx.ws);
		if (!join && rec.authority.get(key)?.ws !== ctx.ws && rec.registry.get(key) !== ctx.ws) {
			const retained = !!(ctx.ws && typeof ctx.ws.isSubscribed === 'function' && ctx.ws.isSubscribed(rec.wireTopic));
			if (!retained) {
				join = { pending: 0, retained: false };
				rec.syncJoins.set(ctx.ws, join);
			}
		}
		if (join) join.pending++;
		rec.syncPending++;
		let remoteCorr;
		let remoteCommitted = false;
		let joining = null;
		try {
			// Walk-visible membership for the reserved wire topic: the platform
			// subscribe updates the adapter's per-connection subscription state,
			// which is what the broadcast walk delivers by. Reserved-prefix
			// topics never ride the client's own subscribe frames.
			if (ctx.ws && ctx.platform && rec.caps.subscribe) {
				// A tenant-scoped (or shared-under-tenancy) smooth topic must pass the hooks from realtime().
				const tenantGuard = (ctx.tenantId || (_isTenancyEnabled() && isShared)) ? _beginGuardedSubscribe(ctx.ws, rec.wireTopic) : null;
				let denial;
				try {
					const admission = ctx.platform.subscribe(ctx.ws, rec.wireTopic);
					denial = _subscribeAnswer(admission && typeof admission.then === 'function' ? await admission : admission);
				} catch (err) {
					if (tenantGuard) _cancelGuardedSubscribe(ctx.ws, rec.wireTopic, tenantGuard);
					// A wrapper can start an immediately settling admission and then
					// throw. Drain its queued completion before releasing membership.
					await new Promise(resolve => setImmediateTimer(resolve));
					throw err;
				}
				if (tenantGuard) {
					const unguarded = _endGuardedSubscribe(ctx.ws, rec.wireTopic, tenantGuard, denial);
					if (unguarded !== null) {
						_undoUnguardedSubscribe(ctx.platform, ctx.ws, rec.wireTopic);
						throw new LiveError('TENANT_GUARD_REQUIRED', 'Subscribe refused: the server does not route subscribes through its tenant hooks');
					}
				}
				if (denial) {
					throw new LiveError(
						_denialCode(denial),
						'smooth topic subscribe denied: ' + denial
					);
				}
			} else if (ctx.ws && typeof ctx.ws.subscribe === 'function') {
				// A closed socket falls through to the liveness check below.
				if (_subscribeTracked(ctx.ws, rec.wireTopic) === 'RATE_LIMITED') {
					throw new LiveError('FORBIDDEN', 'smooth topic subscribe denied: RATE_LIMITED');
				}
			}
			// Re-sync flood cutoff, AFTER admission (a denied subscribe must not be
			// able to consume anyone's allowance) and before any O(catalog) work. The
			// reply carries the whole roster, so an unthrottled stream of ~60-byte
			// sync frames is a large work-per-byte asymmetry against a populated
			// topic; a real client syncs on join and on reconnect, never in a stream.
			// Liveness re-check FIRST: if the socket closed while the guard / runtime
			// load / subscribe was pending, the close drain has already run, and
			// ensuring now would create a ghost entity bound to a freed handle (or
			// steal ownership from a live tab). It also has to precede the allowance
			// bookkeeping below - the drain for this socket is already done, so an
			// entry minted after it would be orphaned in `rec.syncRate` forever, one
			// per attacker socket, keyed by a guest id nothing can re-derive.
			if (ctx.ws && _smoothClosedWs.has(ctx.ws)) {
				if (rec.timer === null && _smoothCanForget(rec)) _smoothForget(rec);
				throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during smooth sync');
			}
			if (_smoothTopics.get(name) !== rec) {
				throw new LiveError('UNAVAILABLE', 'Smooth topic reloaded during sync; retry');
			}
			assertLiteralTopic(ctx, name);
			assertCurrent();
			if (!_smoothSyncAdmit(rec, key)) {
				throw new LiveError(
					'RATE_LIMITED',
					'smooth re-sync rate exceeded (max ' + _SMOOTH_SYNC_MAX_PER_WINDOW + ' per ' +
					_SMOOTH_RESYNC_WINDOW_MS + 'ms per identity); back off and retry'
				);
			}
			const cluster = ctx.platform && ctx.platform.smooth;
			if (!cluster) reportUnsharedState('smooth',
				'Each worker runs its own copy of a live.smooth() room, so people on different workers do not see each other or see old positions. ' +
				'Set platform.smooth = createSmoothCluster(redis) from svelte-adapter-uws-extensions/redis/smooth, or run one I/O worker.');
			if (cluster) {
				// Bind the registry only after initialization succeeds, so a failed
				// replacement cannot displace a live socket with the same identity.
				_ensureSmoothCluster(cluster);
				const assertActive = () => {
					assertCurrent();
					if (ctx.ws && _smoothClosedWs.has(ctx.ws)) throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during smooth sync');
					if (_smoothTopics.get(name) !== rec || generation !== _smoothReloadGeneration) {
						throw new LiveError('UNAVAILABLE', 'Smooth topic reloaded during sync; retry');
					}
					assertLiteralTopic(ctx, name);
				};
				let owned = await _smoothAcquire(rec, cluster);
				assertActive();
				let received;
				if (!owned) {
					// The relay echoes this id unchanged. Preserve view order on retries.
					remoteCorr = cluster.instanceId + ':' + order + (view ? ':view:' + view : '');
					if (ctx.ws) {
						const member = _smoothTrack(rec, ctx.ws);
						(member.joins ??= new Map()).set(remoteCorr, key);
						const joiningSockets = rec.joiningSockets ??= new Map();
						joining = joiningSockets.get(key);
						if (!joining) joiningSockets.set(key, joining = []);
						joining.push(ctx.ws);
					}
					received = await _smoothRequestSync(rec, cluster, key, remoteCorr, ctx.ws, assertActive);
					if (rec.joiningRosters?.delete(received) && !rec.joiningRosters.size) rec.joiningRosters = null;
					if (received === _SMOOTH_SYNC_DROPPED) throw new LiveError('UNAVAILABLE', 'Smooth topic reloaded during sync; retry');
					assertActive();
					if (!received) throw new LiveError('UNAVAILABLE', 'Smooth owner did not answer sync; retry');
					owned = received === true;
				}
				// Became the ticking owner: the authoritative catalog supersedes any
				// receive-side shadow built while this instance was a non-owner, so drop it
				// (a later demotion rebuilds it from inbound relays). No-op when this
				// instance was already the owner or interest is off (the maps stay empty).
				if (owned && (rec.shadow.size > 0 || rec.pendingRelay.size > 0)) {
					rec.shadow.clear();
					rec.pendingRelay = new Map();
					rec.shadowDirty = false;
				}
				if (owned) {
					// This instance ticks the topic: ensure the entity against the real
					// socket (seeded from the snapshot when one was recovered, else the
					// declared initial - identical to single-instance when snapshot is off).
					const initial = _smoothJoinRole(cfg, key, name) ? _SMOOTH_OBSERVER : _smoothSeed(rec, key, false);
					const states = _smoothSyncRoster(rec, key, initial, ctx.ws);
					if (!_smoothOwnerValid(rec)) throw new LiveError('UNAVAILABLE', 'Smooth owner lease expired during sync; retry');
					if (rec.cells && ctx.ws) {
						const generation = rec.ownerGeneration, epoch = rec.ownerEpoch;
						const current = () => rec.ownerGeneration === generation && _smoothOwnerValid(rec, epoch);
						const placement = _placeCellSubscriber(rec, key, ctx.ws, current, true, initial === _SMOOTH_OBSERVER, initial);
						if (placement?.ready) {
							const before = rec.authority.get(key)?.state;
							await _awaitCellSync(rec, placement, states);
							_refreshCellPlayer(rec, key, initial, states, placement, before);
						}
						_commitCellSync(rec, key, ctx.ws, placement, order, current() && !superseded() && !(view && viewEntry && syncMember.openViews?.get(view) !== viewEntry));
					}
					assertCurrent();
					const ack = _smoothCommitParticipant(rec, key, ctx.ws, initial, view, order);
					if (rec.pendingSnapshot !== null) rec.pendingSnapshot.delete(key);
					// New entities already arm their announcement. An existing entity may
					// rejoin an idle world, which must resume even without a new command.
					if (rec.world !== null && initial !== _SMOOTH_OBSERVER) _armSmoothTick(rec);
					if (!_smoothOwnerValid(rec)) throw new LiveError('UNAVAILABLE', 'Smooth owner lease expired during sync; retry');
					if (ctx.ws) _smoothRegisterSocket(rec, key, ctx.ws, order);
					if (join) join.retained = true;
					syncCommitted = true;
					if (viewEntry) viewEntry.committed = true;
					if (syncMember) {
						if (!view) syncMember.legacyJoined = true;
						syncMember.pendingLeave = false;
					}
					const epoch = rec.ownerEpoch, generation = rec.ownerGeneration;
					_setResponseFence(ctx, () => _smoothTopics.get(name) === rec && rec.ownerGeneration === generation && _smoothOwnerValid(rec, epoch));
					return { topic: name, t: wallEpoch(), you: key, ack, states, ...(rec.lagComp !== null && { lc: 1 }), ...(rec.cells && { cells: 1 }) };
				}
				const reply = received.rows
					? { ...received.payload, states: [...received.rows.values()] }
					: received.payload;
				const valid = () => _smoothTopics.get(name) === rec && received.epoch === rec.lastSeenEpoch;
				if (!valid()) throw new LiveError('UNAVAILABLE', 'Smooth owner changed during sync; retry');
				// Scope and pack before committing any local subscriber state.
				const observer = _smoothJoinRole(cfg, key, name);
				let catalog = reply.states;
				if (observer) {
					// A delayed reply or ack can still carry the previous player's identity.
					if (catalog.some(entry => entry.key === key)) catalog = catalog.filter(entry => entry.key !== key);
				}
				const states = _smoothWireStates(rec, key, _smoothJoinSnapshot(rec, key, catalog, ctx.ws));
				// Cells mode on a non-owner: the local authority is empty, so place the
				// joiner's cell block from its own entry in the owner's reply (recorded
				// into lastPos by the follow), and scope the client-facing roster to its
				// cell block - the owner's reply is deliberately the FULL catalog (it is
				// also the own-position source here), but the client gets O(block).
				if (rec.cells && ctx.ws) {
					const ownEntry = catalog.find(s => s && s.key === key);
					const p = ownEntry && _smoothCellPosition(rec, ownEntry.state);
					const center = _cellCenter(rec.cells, key, ctx.ws);
					const placement = p && (rec.cells.ownFirst || !center) && valid()
						? _updateCellSubs(rec, key, ctx.ws, p.x, p.y, true)
						: _placeCellSubscriber(rec, key, ctx.ws, valid, true, observer);
					if (placement?.ready) await _awaitCellSync(rec, placement, states);
					_commitCellSync(rec, key, ctx.ws, placement, order, valid() && !superseded() && !(view && viewEntry && syncMember.openViews?.get(view) !== viewEntry));
					if (p) rec.cells.lastPos.set(key, { x: p.x, y: p.y });
				}
				assertCurrent();
				if (!valid()) throw new LiveError('UNAVAILABLE', 'Smooth owner changed during sync; retry');
				if (observer) rec.cells?.lastPos.delete(key);
				if (ctx.ws) {
					_smoothRegisterSocket(rec, key, ctx.ws, order);
					if (view && order >= (rec.views.get(ctx.ws)?.order ?? 0)) rec.views.set(ctx.ws, { id: view, order });
				}
				// Seed the receive-side shadow catalog from the owner's snapshot so the cull
				// can deliver a stationary in-range remote entity on first sight (an entity
				// that has not moved since this client joined sends no relay frame, so without
				// the seed it would be invisible - an under-delivery). Keep the full catalog
				// here even though the client-facing snapshot above is scoped: a later
				// center change must reveal stationary entities outside the initial view.
				if (rec.interest !== null) {
					for (let i = 0; i < reply.states.length; i++) rec.shadow.set(reply.states[i].key, reply.states[i].state);
				}
				if (join) join.retained = true;
				syncCommitted = true;
				if (viewEntry) viewEntry.committed = true;
				if (syncMember) {
					if (!view) syncMember.legacyJoined = true;
					syncMember.pendingLeave = false;
				}
				remoteCommitted = true;
				_setResponseFence(ctx, () => _smoothTopics.get(name) === rec && valid());
				return {
					topic: name,
					t: Math.max(0, wallEpoch() + (rec.cells?.ownerOffset ?? 0)),
					you: key,
					ack: observer ? 0 : reply.ack,
					states,
					...(rec.lagComp !== null && { lc: 1 }),
					...(rec.cells && { cells: 1 })
				};
			}
			const initial = _smoothJoinRole(cfg, key, name) ? _SMOOTH_OBSERVER : _smoothResolveInitial(cfg, key);
			const states = _smoothSyncRoster(rec, key, initial, ctx.ws);
			if (rec.cells && ctx.ws) {
				const placement = _placeCellSubscriber(rec, key, ctx.ws, undefined, true, initial === _SMOOTH_OBSERVER, initial);
				if (placement?.ready) {
					const before = rec.authority.get(key)?.state;
					await _awaitCellSync(rec, placement, states);
					_refreshCellPlayer(rec, key, initial, states, placement, before);
				}
				_commitCellSync(rec, key, ctx.ws, placement, order, !_staleSmoothView(rec, ctx.ws, view, order) && !(view && viewEntry && syncMember.openViews?.get(view) !== viewEntry));
			}
			assertCurrent();
			const ack = _smoothCommitParticipant(rec, key, ctx.ws, initial, view, order);
			// Interest topics need the identity -> socket map even single-instance (the
			// cluster path keeps it for ack routing; interest reuses it as the
			// per-subscriber relevancy and delivery set; cells mode reuses it to follow a
			// subscriber's own entity for its cell block). No awaits follow, so the
			// liveness re-check above still holds.
			if ((rec.interest || rec.cells) && ctx.ws) _smoothRegisterSocket(rec, key, ctx.ws);
			// New entities already arm their announcement. An existing entity may
			// rejoin an idle world, which must resume even without a new command.
			if (rec.world !== null && initial !== _SMOOTH_OBSERVER) _armSmoothTick(rec);
			if (join) join.retained = true;
			syncCommitted = true;
			if (viewEntry) viewEntry.committed = true;
			if (syncMember) {
				if (!view) syncMember.legacyJoined = true;
				syncMember.pendingLeave = false;
			}
			return {
				topic: name,
				t: wallEpoch(),
				you: key,
				ack,
				// Interest on (either mode): scope the join snapshot to the joiner's
				// area of interest (the roster fanout is O(n^2) if every joiner gets
				// the whole board). Broadcast path: the full catalog, unchanged.
				states,
				...(rec.lagComp !== null && { lc: 1 }),
				...(rec.cells && { cells: 1 })
			};
		} finally {
			// Keep the socket available for echo exclusion until sync has committed
			// or failed, even if a broadcast shares the turn with the owner's reply.
			let joinDrained = false;
			if (joining) {
				const member = rec.closeMembers?.get(ctx.ws);
				joinDrained = !member?.joins?.delete(remoteCorr);
				if (member) _smoothUntrack(rec, ctx.ws, member);
				const idx = joining.indexOf(ctx.ws);
				if (idx !== -1) joining.splice(idx, 1);
				if (joining.length === 0 && rec.joiningSockets !== null && rec.joiningSockets.get(key) === joining) {
					rec.joiningSockets.delete(key);
					if (rec.joiningSockets.size === 0) rec.joiningSockets = null;
				}
			}
			let shouldCompleteLeave = false;
			if (viewEntry && syncMember && view) {
				viewEntry.pending--;
				if (!viewEntry.committed && viewEntry.pending <= 0 && syncMember.openViews?.get(view) === viewEntry) {
					syncMember.openViews.delete(view);
					if (syncMember.openViews.size === 0) syncMember.openViews = null;
				}
				if (!syncCommitted && syncMember.pendingLeave && !syncMember.legacyJoined && !syncMember.openViews?.size && ctx.ws && !_smoothClosedWs.has(ctx.ws)) {
					syncMember.pendingLeave = false;
					shouldCompleteLeave = true;
				}
				if (!shouldCompleteLeave) _smoothUntrack(rec, ctx.ws, syncMember);
			}
			rec.syncPending--;
			if (join && --join.pending === 0) {
				// A sibling sync on this socket can have succeeded while this one
				// awaited admission. Only roll back a wholly unaccepted reservation.
				if (!join.retained && ctx.ws && !_smoothClosedWs.has(ctx.ws)) {
					// Rollback releases this reservation without revoking another
					// subscribe still awaiting its independent admission hook.
					_forgetGuardedTopic(ctx.ws, rec.wireTopic);
					let released = false;
					try { released = releaseSubscription(ctx.ws, rec.wireTopic); } catch { /* freed handle */ }
					if (!released) {
						try { ctx.ws.unsubscribe(rec.wireTopic); } catch { /* freed handle */ }
					}
				}
				rec.syncJoins.delete(ctx.ws);
				if (!join.retained && !rec.authority.get(key) && !rec.registry.has(key)) {
					_smoothPruneSyncRate(rec, key, Boolean(ctx.ws && _smoothClosedWs.has(ctx.ws)));
				}
			}
			if (shouldCompleteLeave) {
				joinDrained = true;
				_smoothLeaveRoom(rec, ctx.ws, false);
			}
			const cluster = rec.platform && rec.platform.smooth;
			if (remoteCorr !== undefined && !remoteCommitted && !rec.owned && cluster && !rec.registry.has(key) && !joinDrained) {
				const liveRec = _smoothTopics.get(name);
				const stillJoining = _smoothJoinPending(rec, key) ||
					(liveRec && liveRec !== rec && (liveRec.registry.has(key) || _smoothJoinPending(liveRec, key)));
				if (!stillJoining) {
					if (_smoothHasLiveStandby(rec, key, ctx.ws)) {
						if (!rec.displaced?.has(key)) _smoothStartHandover(rec, key, null, true, true);
					} else {
						_smoothCancelHandover(rec, key);
						if (rec.displaced?.delete(key) && rec.displaced.size === 0) rec.displaced = null;
						if (typeof cluster.relayLeave === 'function') {
							_smoothSendSyncFrame(rec, () => cluster.relayLeave(rec.wireTopic, key, cluster.instanceId));
						}
					}
				}
			}
			if (_smoothTopics.get(rec.name) === rec && _smoothCanForget(rec, cluster)) _smoothForget(rec);
		}
	});

	smoothExport.__smoothCommand = live.volatile(async (ctx, ...args) => {
		if (guard) await _runGuard(guard, ctx, args.slice(0, argCount));
		command(ctx, args, _readIngressData(ctx));
	});

	/** @param {any} ctx @param {any[]} args @param {any} meta */
	function command(ctx, args, meta) {
		let batch = args[argCount];
		if (!Array.isArray(batch) || batch.length === 0) return;
		// Wire view: commands arrive packed; unpack at the entry so everything
		// downstream - the local enqueue AND the cross-node forward - runs on
		// the full command. A malformed entry is dropped, never applied.
		const wireCmd = cfg.wire !== undefined ? cfg.wire.command : undefined;
		if (wireCmd !== undefined) {
			const unpacked = [];
			for (let i = 0; i < batch.length; i++) {
				const c = batch[i];
				if (!_smoothCommandEntry(c)) continue;
				try {
					unpacked.push({ id: c.id, cmd: wireCmd.unpack(c.cmd) });
				} catch {
					/* malformed packed command: drop the entry */
				}
			}
			batch = unpacked;
		} else {
			batch = _smoothValidCommands(batch);
		}
		if (batch.length === 0) return;
		if (ctx.ws && _smoothClosedWs.has(ctx.ws)) return;
		const name = resolveName(ctx, argCount ? args.slice(0, argCount) : []);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		// Only a synced member of an active topic may submit commands; unsynced
		// commands must never create topic records, bypass subscribe admission,
		// or spawn ghost entities on a cluster owner.
		if (rec === undefined) return;
		if (rec.cfg !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
		const key = _getSurfaceIdentityKey(ctx, isShared);
		const view = meta?.view ?? args[argCount + 1]?.__smoothView;
		if (view !== undefined && rec.views.get(ctx.ws)?.id !== view) return;
		if (_smoothObserver(cfg, key, name) !== false) return;
		const member = cfg.interest?.observer && rec.registry.get(key);
		if (member && member !== ctx.ws) return;
		const cluster = ctx.platform && ctx.platform.smooth;
		if (cluster && !_smoothOwnerValid(rec)) {
			// Non-owner: require an established local sync for this socket before
			// forwarding the batch to the topic's owner.
			if (!ctx.ws || rec.registry.get(key) !== ctx.ws) return;
			if (typeof cluster.relayCommand === 'function') {
				// Keep the generation on the envelope, never on the user's
				// command. A relay send cannot confirm admission at the owner.
				if (view) {
					batch = batch.slice();
					batch[0] = { ...batch[0], __smoothView: view };
				}
				cluster.relayCommand(rec.wireTopic, key, cluster.instanceId, batch);
			}
			return;
		}
		// After a callback failure the entity's commands are held off a while.
		if (rec.drainHolds !== null && _smoothCommandsHeld(rec, key)) return;
		const existing = rec.authority.get(key);
		if (existing === undefined) {
			// Require an established sync before accepting commands. Only a socket
			// already admitted in `rec.registry` on a promoted cluster owner may
			// re-ensure its entity across failover without a fresh sync round-trip.
			if (!cluster || !ctx.ws || rec.registry.get(key) !== ctx.ws) return;
			_smoothEnsureJoined(rec, key, ctx.ws, _smoothSeed(rec, key));
			if (rec.cells) _placeCellSubscriber(rec, key, ctx.ws, () => _smoothOwnerValid(rec));
		} else if (!ctx.ws || existing.ws !== ctx.ws) {
			// One entity, one owning socket: the socket that last synced owns
			// the command stream. A second tab takes over by syncing, never
			// by racing commands, and a socket-less context cannot steer an entity.
			return;
		}
		if ((cluster && !_smoothOwnerValid(rec)) || !rec.authority.enqueue(key, batch, ctx.ws)) return;
		_armSmoothTick(rec);
		// This confirms the codec baseline, not a simulation tick. A partial
		// unpack, duplicate or unconfirmed forward must never advance it.
		if (meta?.binding && batch[batch.length - 1].id === meta.id) {
			const owner = rec.authority.get(key);
			if (owner?.ws !== ctx.ws || owner.lastAcceptedCmdId !== meta.id) return;
			try {
				meta.platform.send(ctx.ws, '__smoothIngress', 'ack', { binding: meta.binding, id: meta.id }, { compress: false });
			} catch { /* a lost confirmation keeps the client on absolute ids */ }
		}
	}

	// One-shot application data never enters the predictor or command codec.
	smoothExport.__smoothAction = live.volatile(async (ctx, ...args) => {
		if (!onAction || !ctx.ws) return;
		const roomArgs = args.slice(0, argCount);
		if (guard) await _runGuard(guard, ctx, roomArgs);
		if (_smoothClosedWs.has(ctx.ws)) return;
		const name = resolveName(ctx, roomArgs);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		if (!rec || rec.cfg !== cfg) return;
		const key = _getSurfaceIdentityKey(ctx, isShared);
		const meta = _readIngressData(ctx);
		const view = meta?.view ?? args[argCount + 1]?.__smoothView;
		if (view !== undefined && rec.views.get(ctx.ws)?.id !== view) return;
		if (_smoothObserver(cfg, key, name) !== false) return;
		const member = ctx.platform?.smooth && !_smoothOwnerValid(rec) ? rec.registry.get(key) : rec.authority.get(key)?.ws;
		if (member === ctx.ws) await onAction(ctx, args[argCount], ...roomArgs);
	});

	// Report (or clear) a subscriber's area-of-interest center - the optional
	// `smooth-center` override for a spectator / free-cam whose view is not its own
	// entity's position. Volatile (a lost report is corrected by the next one), and
	// inert unless the topic opted into `interest`. The center is consumed by whichever
	// instance culls this subscriber: the owner (or single-instance) via the tick, and
	// now a non-owner via its receive-side cull tick. A null payload clears the override
	// (reverting to the own-entity center).
	smoothExport.__smoothCenter = live.volatile(async (ctx, ...args) => {
		if (guard) await _runGuard(guard, ctx, args.slice(0, argCount));
		return reportCenter(ctx, args, _readIngressData(ctx));
	});

	/** @param {any} ctx @param {any[]} args @param {any} meta */
	function reportCenter(ctx, args, meta) {
		const roomArgs = args.slice(0, argCount);
		if (ctx.ws && _smoothClosedWs.has(ctx.ws)) return;
		const name = resolveName(ctx, roomArgs);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		// Only a live, interest-on or cells topic has a center to act on. No runtime
		// load and no record creation: a center for a topic with no entities yet is
		// moot, so it is dropped, not buffered.
		if (rec === undefined || (!rec.interest && !rec.cells)) return;
		if (rec.cfg !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
		const key = _getSurfaceIdentityKey(ctx, isShared);
		const view = meta?.view ?? args[argCount + 1]?.__smoothView;
		if (view !== undefined && (rec.views.get(ctx.ws)?.id !== view || rec.registry.get(key) !== ctx.ws)) return;
		const center = args[argCount];
		const registered = rec.registry.get(key);
		if (rec.cfg.interest?.observer && registered && registered !== ctx.ws) return;
		// Cells mode: the reported center (or its clearing) drives which cell topics
		// this subscriber is subscribed to - server-driven interest as SUBSCRIPTION.
		// A report passes interest.centerPolicy first ('any' accepts, byte-identical);
		// a REJECTED report behaves like no report: any previously-accepted override
		// is dropped and the block reverts to the own-entity center. Clearing (null)
		// is allowed under every policy - reverting to the own entity is always safe.
		if (rec.cells) {
			const ws = ctx.ws, cells = rec.cells;
			if (!ws) return;
			let applied;
			if (center != null) {
				if (typeof center !== 'object' || !Number.isFinite(center.x) || !Number.isFinite(center.y)) return;
				applied = _smoothCenterPolicy(rec, ctx, key, center) ?? undefined;
			}
			const tab = cells.tabs.get(key)?.get(ws);
			if (applied && tab?.bounds?.valid && !tab.request && !tab.pending.size && _sameCellBlock(cells, tab.bounds, applied.x, applied.y)) {
				_setCellCenter(cells, tab, applied);
				return;
			}
			if (!applied && !tab) return;
			if (!applied && registered !== ws) {
				_releaseCellTab(rec, tab);
				return;
			}
			const placement = applied
				? _updateCellSubs(rec, key, ws, applied.x, applied.y, true, false, tab)
				: _placeCellSubscriber(rec, key, ws, undefined, true, undefined, undefined, true);
			if (placement === true) {
				_setCellCenter(cells, tab, applied);
				return;
			}
			if (!placement) {
				if (!applied && tab) _releaseCellTab(rec, tab);
				return;
			}
			if (placement.ready) return _awaitCellCenter(rec, placement, view, applied);
			_commitCellCenter(rec, placement, view, applied);
			return;
		}
		// Membership gate: only a live subscriber of this topic may steer
		// the per-client relevancy cull. Without it one ~40-byte frame from ANY
		// connection forced a full O(subscribers x catalog) interest.compute()
		// pass per tick on an otherwise idle board. The registry is the local
		// subscriber set on every interest path (single-instance and cluster),
		// and centers are node-local, so the local registry is the whole check.
		// (Cells mode above deliberately accepts a pre-sync spectator report; its
		// block placement costs O(block) and self-diffs, never a catalog pass.)
		if (!rec.registry.has(key)) return;
		let centerChanged;
		if (center === null || center === undefined) {
			centerChanged = rec.interest.clearCenter(key);
		} else if (center && typeof center === 'object' && typeof center.x === 'number' && typeof center.y === 'number' && Number.isFinite(center.x) && Number.isFinite(center.y)) {
			// Same policy gate as cells mode; a rejected report clears any stale
			// override so the cull recenters on the own entity.
			const applied = _smoothCenterPolicy(rec, ctx, key, center);
			if (applied === null) centerChanged = rec.interest.clearCenter(key);
			else centerChanged = rec.interest.reportCenter(key, applied.x, applied.y);
		} else {
			return;
		}
		// Force the next tick to recompute relevancy for the new center, and arm one:
		// the owner tick (or single-instance), or a non-owner's receive-side cull tick
		// so the new center takes effect on its locally-culled delivery too. An
		// identical re-report (or a clear with nothing held) changes no center, so
		// it owes no pass (repeated reports must not repeat the O(S x N)
		// recompute).
		if (!centerChanged) return;
		rec.interestDirty = true;
		const cluster = ctx.platform && ctx.platform.smooth;
		if (!cluster || rec.owned || rec.registry.size > 0) _armSmoothTick(rec);
	}

	// Match the exact handler and arity for each operation. Only commands
	// and centers without application hooks can finish synchronously.
	_smoothCommandArity.set(smoothExport.__smoothCommand, argCount);
	_smoothCenterArity.set(smoothExport.__smoothCenter, argCount);
	if (onAction) _smoothActionArity.set(smoothExport.__smoothAction, argCount);
	_registerSmoothSyncHandler(smoothExport.__smoothSync, args => {
		if (!_ingressRouteRegistered) return 0;
		const offer = args[argCount];
		return _smoothV2 && offer?.commandIngress === 2 && _validView(offer.__smoothView) ? 2 : 1;
	}, guard ? undefined : {
		command: smoothExport.__smoothCommand, run: command, contextual: typeof topicFn === 'function',
		center: interest && typeof interest.centerPolicy !== 'function' ? smoothExport.__smoothCenter : undefined,
		report: reportCenter
	});

	// Fire-and-forget shot resolution: rewind every candidate to the instant the
	// shooter saw the world, test the shot against those historical positions, and
	// apply the result authoritatively. Registered for every smooth surface
	// alongside command/sync/center (the client always exposes shoot()); on a topic
	// with no `hitTest` the handler is a safe no-op - `rec.lagComp === null` returns
	// early below. Volatile - a lost shot is the app's to retransmit, never the
	// framework's; there is no reply.
	smoothExport.__smoothShoot = live.volatile(async (ctx, ...args) => {
		const roomArgs = args.slice(0, argCount);
		if (guard) await _runGuard(guard, ctx, roomArgs);
		let payload = args[argCount];
		if (payload === null || typeof payload !== 'object') return;
		// Wire view: a shot's command arrives packed like any other command.
		const wireShot = cfg.wire !== undefined ? cfg.wire.command : undefined;
		if (wireShot !== undefined) {
			try {
				payload = { ...payload, cmd: wireShot.unpack(payload.cmd) };
			} catch {
				return; // malformed packed command: drop the shot
			}
		}
		if (ctx.ws && _smoothClosedWs.has(ctx.ws)) return;
		const name = resolveName(ctx, roomArgs);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		// No live record, or hit testing off: nothing to resolve. (Defense in depth -
		// the RPC is only registered when hitTest is configured.)
		if (rec === undefined || rec.lagComp === null) return;
		if (rec.cfg !== cfg) throw new LiveError('FORBIDDEN', 'Smooth topic belongs to another declaration');
		const shooterKey = _getSurfaceIdentityKey(ctx, isShared);
		if (_smoothObserver(cfg, shooterKey, name) !== false) return;
		const cluster = ctx.platform && ctx.platform.smooth;
		if (cluster && !_smoothOwnerValid(rec)) {
			// EDGE: this instance does not own the ring (the authoritative catalog and
			// the history ring live on the owner). Measure latency against the
			// reconstructed owner clock, run the replay defense, and forward the
			// bounded DURATIONS (reach width + rewind age) to the owner, which resolves
			// the shot on its own ring axis - never re-measuring across the hop, which
			// would fold the inter-instance latency into the reach. Inert when the
			// coordinator predates relayShoot (an older extensions build): the shot
			// stays a no-op, exactly as it did before forwarded shots existed.
			if (typeof cluster.relayShoot !== 'function') return;
			if (!ctx.ws || rec.registry.get(shooterKey) !== ctx.ws) return;
			const fwd = _smoothEdgeMeasure(rec, ctx, payload, shooterKey, _edgeOwnerNow(rec));
			if (fwd === null) return; // a replayed / older render-time, dropped at the edge
			cluster.relayShoot(rec.wireTopic, shooterKey, cluster.instanceId, {
				cmd: fwd.cmd,
				reach: fwd.reach,
				rewindAge: fwd.rewindAge,
				...(fwd.detect && { detect: fwd.detect })
			});
			return;
		}
		// OWNER / single instance: this instance holds the ring. Measure against the
		// local wall clock and resolve the shot here.
		const shooterEntity = rec.authority.get(shooterKey);
		if (shooterEntity === undefined) return; // a shooter with no entity cannot aim
		if (!ctx.ws || shooterEntity.ws !== ctx.ws) return;
		const ht = rec.cfg.hitTest;
		const m = _smoothEdgeMeasure(rec, ctx, payload, shooterKey, wallEpoch());
		if (m === null) return;
		// Detection signal (opt-in): fire from this shot's locally-measured picture.
		// A throwing hook never affects the shot.
		if (ht.detectionHook !== undefined && m.detect) {
			try {
				_dropResult(ht.detectionHook({ ...m.detect, identity: shooterKey }));
			} catch {
				/* observability only */
			}
		}
		const rewindAt = _smoothRewindAt(m.nowMono, m.reach, m.rewindAge);
		await _smoothResolveShot(rec, name, shooterKey, shooterEntity, ctx.platform, m.cmd, rewindAt, m.nowMono, m);
	});

	// Explicit view leave: one-way, no declaration guard (a caller whose room
	// access was revoked must still be able to leave; module _guard still runs).
	// Drops only the named view id for this connection; when its last open view
	// of the room has gone, ends room membership and unsubscribes the room topic
	// without resetting the re-sync rate limit.
	smoothExport.__smoothLeave = live.volatile(async (ctx, ...args) => {
		if (!ctx.ws || _smoothClosedWs.has(ctx.ws)) return;
		const view = args[argCount]?.__smoothView;
		if (!_validView(view)) return;
		const roomArgs = args.slice(0, argCount);
		const name = resolveName(ctx, roomArgs);
		assertLiteralTopic(ctx, name);
		const rec = _smoothTopics.get(name);
		if (!rec) {
			if (_smoothPrefix !== null && typeof ctx.ws.isSubscribed === 'function') {
				const wireTopic = _smoothPrefix + name;
				try {
					if (ctx.ws.isSubscribed(wireTopic)) {
						_forgetGuardedTopic(ctx.ws, wireTopic);
						if (ctx.platform && typeof ctx.platform.unsubscribe === 'function') {
							ctx.platform.unsubscribe(ctx.ws, wireTopic);
						} else if (!releaseSubscription(ctx.ws, wireTopic)) {
							ctx.ws.unsubscribe(wireTopic);
						}
					}
				} catch { /* closing socket */ }
			}
			return;
		}
		if (rec.cfg !== cfg) return;
		const member = rec.closeMembers?.get(ctx.ws);
		const leaving = member?.openViews?.get(view);
		if (!leaving) return;
		member.openViews.delete(view);
		if (member.openViews.size === 0) member.openViews = null;
		let hasCommitted = member.legacyJoined;
		let hasPending = false;
		if (member.openViews) {
			for (const entry of member.openViews.values()) {
				if (entry.committed) hasCommitted = true;
				if (entry.pending > 0) hasPending = true;
			}
		}
		if (hasCommitted) {
			member.pendingLeave = false;
			if (rec.views.get(ctx.ws)?.id === view) {
				rec.views.delete(ctx.ws);
				const key = _getSurfaceIdentityKey(ctx, isShared);
				if (rec.authority.get(key)?.ws === ctx.ws || rec.registry.get(key) === ctx.ws) {
					const cluster = rec.platform && rec.platform.smooth;
					_smoothSendResyncTo(rec, ctx.ws, false, Boolean(cluster && !_smoothOwnerValid(rec)));
				}
			}
			return;
		}
		if (hasPending) {
			member.pendingLeave = true;
			if (rec.views.get(ctx.ws)?.id === view) rec.views.delete(ctx.ws);
			return;
		}
		const failure = _smoothLeaveRoom(rec, ctx.ws, false);
		if (failure) throw failure.error;
	});

	return smoothExport;
};
