// @ts-check
import { _stopRevocationChannels } from './revoke.js';
//
// Process lifecycle: graceful-shutdown drain + in-flight accounting.
//
// The adapter owns the shutdown signal (SIGTERM) and calls the ws-hooks
// `shutdown({ platform })` hook ONCE, before it closes the listen socket and
// flushes the open WebSockets (`ws.end(1001)`). `realtime()` wires its own
// `shutdown` into that hook, so a graceful deploy drains in-flight work before
// any socket is cut.
//
// Two cooperating pieces:
//   - an in-flight counter the dispatch funnels (text/binary RPC, SSR
//     direct-call) and the cron tick increment around handler execution;
//   - a "shutting down" gate the same funnels read to reject NEW work with
//     `UNAVAILABLE` once a drain has begun.
//
// On shutdown: raise the gate (new work rejected), stop the cron scheduler +
// the stale-reload watchdogs (no new background work), wait for the in-flight
// count to reach zero or the drain budget to elapse, then run the registered
// teardown handlers in order. The in-flight drain is bounded by `drainMs`. In
// clustered mode the adapter's `SHUTDOWN_TIMEOUT` (default 30s) force-terminates
// the worker as a hard cap, so keep both the drain budget AND your handler work
// well under it; in single-process mode a handler that never resolves is the
// app's own responsibility to bound (it would otherwise hold process exit open).
//
// Zero-config: even with no `onShutdown` handler registered, the default drain
// runs, so an app gets a graceful in-flight drain for free.

import { _IS_DEV } from './env.js';
import { monotonicNow, setTimer } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure } from './runtime-failure.js';

/** @typedef {import('../server.js').ShutdownDrainResult} ShutdownDrainResult */

/** Default in-flight drain budget (ms) when no registration specifies one. */
const _DEFAULT_DRAIN_MS = 5000;
/** Poll cadence (ms) while waiting for the in-flight count to reach zero. */
const _DRAIN_POLL_MS = 25;

let _shuttingDown = false;
let _inFlight = 0;
/** @type {Array<{ handler: (ctx: { platform: any, drain: ShutdownDrainResult }) => any, drainMs: number | undefined, generation: number, owner: { id: number } | null, serverId: string | undefined, cancelled: boolean, first: boolean }>} */
let _handlers = [];
const _devLifecycleContext = Symbol.for('svelte-adapter-uws.dev-lifecycle-context');
/**
 * Vite can run this module twice: natively for the Vite plugin, and in the SSR
 * graph of an adapter that keeps svelte-realtime inside it. The plugin only
 * reaches the native copy, so each copy lists itself for reload adoption and
 * server close. The key is weak, since every SSR reload retires a copy. The
 * value holds a copy while it has callbacks of a hooks evaluation to run.
 * @type {Map<WeakRef<DevCopy>, DevCopy | null> | null}
 */
const _devCopies = _IS_DEV ? (globalThis[Symbol.for('svelte-realtime.dev-lifecycles')] ??= new Map()) : null;
/** @typedef {{ adopt: (evaluation: object, owner: object) => void, close: (serverId: string, native: boolean) => Promise<void> }} DevCopy */
/** @type {DevCopy} */
const _devCopy = { adopt: _adoptHere, close: _closeHere };
const _devCopyRef = new WeakRef(_devCopy);
/** The server whose SSR graph runs this copy. The native copy serves them all. */
const _devCopyServer = _IS_DEV ? globalThis.__uws_dev_platform?.processId : undefined;
/** Owners with a platform waiting for their own shutdown, even after an init timeout. */
let _activatedOwners = new WeakSet();
/** @type {WeakMap<object, () => Promise<void>>} */
let _platformTeardowns = new WeakMap();
/** @type {(() => void) | null} cron scheduler stop, wired once at init (no import cycle). */
let _stopScheduler = null;
/** @type {((platform: any) => void) | null} rearm retained work after a Vite drain. */
let _resumeScheduler = null;
/** @type {(() => void) | null} invalidate cached hook-lane bindings after a Vite hooks reload. */
let _onPlatformReplaced = null;
/** @type {((platform: any) => Promise<void> | void) | null} shorten room instance leases on graceful shutdown. */
let _shutdownRooms = null;
/** @type {((signal?: AbortSignal | null) => Promise<void>) | null} */
let _saveDocuments = null;
/** @type {(() => void) | null} report events whose watchers never loaded, once the drain is over. */
let _reportEarlyEvents = null;
/** @type {((budgetMs: number) => Promise<number>) | null} send held values and wait for effects and webhooks; resolves with the number left. */
let _finishWork = null;
/** @type {(() => unknown) | null} */
let _sendHeldPublishes = null;
/** @type {Promise<ShutdownDrainResult> | null} latched so concurrent shutdown calls share one run. */
let _shutdownPromise = null;
/** @type {Promise<{ ctx: { platform?: any }, drain: ShutdownDrainResult, claimedHandlers: any } > | null} latched drain promise. */
let _drainPromise = null;
/** @type {Promise<ShutdownDrainResult> | null} latched post-drain teardown promise. */
let _disposePromise = null;
/** @type {WeakMap<object, Promise<{ ctx: { platform?: any }, drain: ShutdownDrainResult, claimedHandlers: any }>>} */
let _retiredDrainStates = new WeakMap();
/** @type {WeakMap<object, Promise<ShutdownDrainResult>>} */
let _retiredDisposePromises = new WeakMap();

/** The adapter gives each Vite hooks instance a new platform. */
let _devPlatform = null;
/** The first drain may belong to a hooks file that exported only shutdown. */
let _shutdownPlatform = null;
/** Best-effort fallback for Vite adapters without evaluation ownership. */
let _lifecycleGeneration = 0;
/** Generation of the currently active dev `realtime()` hooks instance. */
let _activeGeneration = 0;
/** @type {WeakMap<object, Promise<ShutdownDrainResult> | null>} */
let _retiredDevPlatforms = new WeakMap();
/** Dev Vite base platforms seen on globalThis.__uws_dev_platform. */
let _knownViteOwners = new WeakSet();
/** Dev link from a transformed platform wrapper (e.g. bus.wrap(p)) to its raw source. */
let _platformOrigin = new WeakMap();
/**
 * Bumped whenever a dev verdict of _observeLifecyclePlatform or
 * _isRetiredLifecyclePlatform can change for a platform already judged, and
 * when globalThis.__uws_dev_platform is replaced. The message hooks ask both
 * on every frame; a platform judged at the current revision skips the
 * prototype-chain walks.
 */
let _verdictRevision = 0;
/** @type {any} the Vite global platform the current revision was taken with. */
let _verdictGlobal;
/** @type {WeakMap<object, number>} revision at which a platform was observed. */
let _observedAt = new WeakMap();
/** @type {WeakMap<object, number>} revision at which a platform was judged not retired. */
let _liveAt = new WeakMap();
/** Platforms some _platformOrigin link resolves to. */
let _originTargets = new WeakSet();

function _currentVerdictRevision() {
	const current = globalThis.__uws_dev_platform;
	if (current !== _verdictGlobal) {
		_verdictGlobal = current;
		_verdictRevision++;
	}
	return _verdictRevision;
}

const _MAX_PROTO_HOPS = 16;

function _isObj(v) {
	return v !== null && (typeof v === 'object' || typeof v === 'function');
}

function _resolveOrigin(platform) {
	let cur = platform;
	for (let i = 0; i < 4; i++) {
		const next = _platformOrigin.get(cur);
		if (!next || next === cur) break;
		cur = next;
	}
	return cur;
}

function _inProtoChain(obj, target) {
	let cur = obj;
	for (let i = 0; cur && i < _MAX_PROTO_HOPS; i++) {
		if (cur === target) return true;
		cur = Object.getPrototypeOf(cur);
	}
	return false;
}

function _hasRetiredInProtoChain(obj) {
	let cur = obj;
	for (let i = 0; cur && i < _MAX_PROTO_HOPS; i++) {
		if (_retiredDevPlatforms.has(cur)) return true;
		cur = Object.getPrototypeOf(cur);
	}
	return false;
}

function _hasKnownViteOwnerInProtoChain(obj) {
	let cur = obj;
	for (let i = 0; cur && i < _MAX_PROTO_HOPS; i++) {
		if (_knownViteOwners.has(cur)) return true;
		cur = Object.getPrototypeOf(cur);
	}
	return false;
}

/**
 * Mint a dev lifecycle generation for a `realtime()` call and record the
 * current Vite global platform as a known owner.
 * @returns {number}
 */
export function _beginLifecycleGeneration() {
	if (!_IS_DEV) return 0;
	const current = globalThis.__uws_dev_platform;
	if (_isObj(current) && !_knownViteOwners.has(current)) {
		_knownViteOwners.add(current);
		_verdictRevision++;
	}
	return ++_lifecycleGeneration;
}

/** Link a transformed platform wrapper (e.g. createMessage({ platform })) to its raw source in dev. */
export function _linkLifecyclePlatform(derived, source) {
	if (!_IS_DEV || !_isObj(derived) || !_isObj(source) || derived === source) return;
	const origin = _resolveOrigin(source);
	const previous = _platformOrigin.get(derived);
	if (previous === origin) return;
	_platformOrigin.set(derived, origin);
	_originTargets.add(origin);
	// A transform that returns a fresh wrapper per frame links an object no
	// verdict was taken for and no other link resolves through, which leaves
	// every verdict held standing.
	if (previous !== undefined || _originTargets.has(derived) || _liveAt.has(derived) || _observedAt.has(derived)) _verdictRevision++;
}

/** The Vite adapter inherits its WebSocket and HTTP request platforms from
 * the platform it hands to init and shutdown (possibly multiple prototype hops
 * or wrapped via createMessage({ platform })).
 * @param {any} platform
 */
function currentViteOwner(platform) {
	if (!_isObj(platform)) return null;
	try {
		return _viteOwnerForBase(_resolveOrigin(platform));
	} catch {
		return null;
	}
}

function _viteOwnerForBase(base) {
	const current = globalThis.__uws_dev_platform;
	return _isObj(current) && _inProtoChain(base, current) ? current : null;
}

/** @param {any} platform */
export function _isRetiredLifecyclePlatform(platform) {
	if (!_IS_DEV || !_isObj(platform)) return false;
	const revision = _currentVerdictRevision();
	if (_liveAt.get(platform) === revision) return false;
	try {
		if (_isRetiredBase(_resolveOrigin(platform))) return true;
	} catch {
		return false;
	}
	_liveAt.set(platform, revision);
	return false;
}

function _isRetiredBase(base) {
	if (_hasRetiredInProtoChain(base)) return true;
	const current = globalThis.__uws_dev_platform;
	// Only a previously observed Vite global owner is retired on rotation.
	return _isObj(current) && !_inProtoChain(base, current) && _hasKnownViteOwnerInProtoChain(base);
}

/**
 * Determine whether a dev `realtime().init({ platform })` call belongs to a
 * retired or superseded reload (for example a timed-out async `init` settling
 * after `resetPlatform` and a newer reload already activated).
 * @param {any} platform
 * @param {number} [generation]
 * @returns {boolean}
 */
export function _isRetiredLifecycleInit(platform, generation = 0) {
	if (!_IS_DEV || !_isObj(platform)) return false;
	if (_isRetiredLifecyclePlatform(platform)) return true;
	try {
		const base = _resolveOrigin(platform);
		const current = globalThis.__uws_dev_platform;
		if (_isObj(current)) {
			// If base is (or inherits from) the current live Vite global platform,
			// it is live - never let a generation counter retire it (e.g. multiple
			// realtime() calls, cached room.hooks, or a failed double-save).
			if (currentViteOwner(base) !== null) return false;
			// Otherwise globalThis.__uws_dev_platform has already rotated past base
			// (e.g. resetPlatform after a timed-out init). Allow another Vite server
			// with a distinct processId unless a newer generation already activated.
			const distinctServer = typeof base.processId === 'string' && base.processId.length > 0
				&& typeof current.processId === 'string' && current.processId.length > 0
				&& base.processId !== current.processId;
			const supersededByRotation = !distinctServer && (_devPlatform !== null || _shutdownPlatform !== null);
			const supersededByActiveGen = generation > 0 && _activeGeneration > 0 && generation < _activeGeneration;
			if (supersededByRotation || supersededByActiveGen) {
				if (!_retiredDevPlatforms.has(base)) {
					_retiredDevPlatforms.set(base, null);
					_verdictRevision++;
				}
				return true;
			}
			return false;
		}
		// If base is (or inherits from) the active live dev platform, it is NOT a
		// rotated/retired reload (e.g. two realtime() calls sharing one platform).
		if (_devPlatform !== null && _inProtoChain(base, _devPlatform)) return false;
		if (generation > 0 && _activeGeneration > 0 && generation < _activeGeneration) {
			if (!_retiredDevPlatforms.has(base)) {
				_retiredDevPlatforms.set(base, null);
				_verdictRevision++;
			}
			return true;
		}
	} catch {
		return false;
	}
	return false;
}

/** Open the replacement development instance after its init succeeds.
 * @param {object} platform
 * @param {number} [generation]
 */
export function _activateLifecyclePlatform(platform, generation = 0) {
	if (!_IS_DEV) return;
	const owner = globalThis[_devLifecycleContext]?.ownerOf(platform);
	if (owner) _activatedOwners.add(owner);
	const current = globalThis.__uws_dev_platform;
	if (_isObj(current) && !_knownViteOwners.has(current)) {
		_knownViteOwners.add(current);
		_verdictRevision++;
	}
	platform = currentViteOwner(platform) ?? platform;
	if (generation > _activeGeneration) _activeGeneration = generation;
	if (platform === _devPlatform) return;
	_verdictRevision++;
	_activateDevPlatform(platform);
	// Judge the new instance once here, so the first frames it serves find
	// the verdict instead of walking its prototype chain.
	_isRetiredLifecyclePlatform(platform);
}

/** @param {object} platform */
function _activateDevPlatform(platform) {
	const previous = _devPlatform ?? _shutdownPlatform;
	if (previous !== null && previous !== platform) {
		const drained = _shutdownPromise !== null || _drainPromise !== null;
		_retiredDevPlatforms.set(previous, _shutdownPromise);
		if (_drainPromise) _retiredDrainStates.set(previous, _drainPromise);
		if (_disposePromise) _retiredDisposePromises.set(previous, _disposePromise);
		_shutdownPlatform = null;
		_shutdownPromise = null;
		_drainPromise = null;
		_disposePromise = null;
		_shuttingDown = false;
		_devPlatform = platform;
		_onPlatformReplaced?.();
		if (drained) _resumeScheduler?.(platform);
	} else {
		_devPlatform = platform;
	}
}

/**
 * Wire the cron-engine scheduler stop. Called once by server.js so this module
 * never imports cron-engine (keeps the dependency one-way: cron -> lifecycle is
 * fine, lifecycle -> cron would cycle).
 * @param {() => void} stopScheduler
 * @param {(platform: any) => void} resumeScheduler
 */
export function _installLifecycle(stopScheduler, resumeScheduler, onPlatformReplaced = null, shutdownRooms = null, reportEarlyEvents = null, saveDocuments = null, finishWork = null, sendHeldPublishes = null) {
	_stopScheduler = stopScheduler;
	_resumeScheduler = resumeScheduler;
	_onPlatformReplaced = onPlatformReplaced;
	_shutdownRooms = shutdownRooms;
	_reportEarlyEvents = reportEarlyEvents;
	_saveDocuments = saveDocuments;
	_finishWork = finishWork;
	_sendHeldPublishes = sendHeldPublishes;
}

/**
 * An app can export shutdown without init. Its replacement's request or
 * shutdown hook still receives the current Vite platform explicitly, both on
 * hooks reloads and across Vite dev-server restarts (which mint a new processId).
 * @param {object} platform
 */
function observeRequestPlatform(platform) {
	const owner = currentViteOwner(platform);
	if (!owner || owner === _devPlatform) return;
	_activateLifecyclePlatform(owner);
}

/**
 * Observe a dev-mode adapter platform so a hooks reload without an `init` hook
 * retires the previous platform and bumps dependent state before per-connection
 * lane checks run. Safe against null, primitives, and throwing Proxy traps.
 * @param {any} platform
 */
export function _observeLifecyclePlatform(platform) {
	if (!_IS_DEV || !_isObj(platform)) return;
	if (_observedAt.get(platform) === _currentVerdictRevision()) return;
	try {
		const base = _resolveOrigin(platform);
		if (!(_devPlatform && _inProtoChain(base, _devPlatform)) && !_isRetiredBase(base)) {
			const owner = _viteOwnerForBase(base);
			if (owner && owner !== _devPlatform) _activateLifecyclePlatform(owner);
		}
	} catch {
		// Ignore exotic platform wrappers whose traps throw.
		return;
	}
	// Observing again at the same revision would find the same owner and do
	// nothing; an activation above has already moved the revision.
	_observedAt.set(platform, _currentVerdictRevision());
}

/** @param {object} [platform] @returns {boolean} whether this work is draining. */
export function _isShuttingDown(platform) {
	if (_IS_DEV && _isObj(platform)) {
		try {
			const base = _resolveOrigin(platform);
			if (!(_devPlatform && _inProtoChain(base, _devPlatform))) {
				if (_isRetiredLifecyclePlatform(base)) return true;
				observeRequestPlatform(base);
			}
		} catch {
			// Ignore exotic platform wrappers whose traps throw.
		}
	}
	return _shuttingDown;
}

/** @returns {number} current count of in-flight server handlers. */
export function inFlightCount() {
	return _inFlight;
}

/** Mark a unit of server work as started (dispatch funnels + cron tick). */
export function _enterInFlight() {
	_inFlight++;
}

/** Mark a unit of server work as settled. Clamped so it never goes negative. */
export function _exitInFlight() {
	if (_inFlight > 0) _inFlight--;
}

/**
 * Register a teardown handler run during graceful shutdown, after in-flight
 * work has drained or exhausted its budget. Handlers run in registration order
 * and receive `{ platform, drain }`, with the immutable pre-teardown outcome. A throwing
 * handler is logged and ignored so one failure cannot abort the rest.
 *
 * `drainMs` sets the in-flight drain budget (the largest across all
 * registrations wins; default 5000ms when none specify one). Keep it well
 * under the adapter's `SHUTDOWN_TIMEOUT` (default 30s), which is the hard cap.
 *
 * @param {(ctx: { platform: any, drain: ShutdownDrainResult }) => void | Promise<void>} handler
 * @param {{ drainMs?: number }} [options]
 * @returns {() => void} unregister fn
 */
export function onShutdown(handler, options) {
	if (typeof handler !== 'function') {
		throw new Error('[svelte-realtime] onShutdown(handler): handler must be a function');
	}
	let drainMs;
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null) {
			throw new Error('[svelte-realtime] onShutdown: options must be an object');
		}
		drainMs = options.drainMs;
		if (drainMs !== undefined && (typeof drainMs !== 'number' || !Number.isFinite(drainMs) || drainMs < 0)) {
			throw new Error('[svelte-realtime] onShutdown: drainMs must be a non-negative finite number');
		}
	}
	return _register(handler, drainMs, false);
}

/**
 * Release something of the framework before the handlers of the app run. They
 * often close the connection it needs.
 * @param {() => Promise<void>} handler
 */
export function _onRelease(handler) {
	return _register(handler, undefined, true);
}

/** Whether these hooks run in the development server of Vite. */
export const _isViteDev = () => _IS_DEV && Boolean(globalThis.__uws_dev_platform);

/** Tells one evaluation of the dev hooks from the next. Always 0 in production. */
export function _currentEvaluation() {
	if (!_IS_DEV) return 0;
	return globalThis[_devLifecycleContext]?.currentOwner(globalThis.__uws_dev_platform) ?? _lifecycleGeneration;
}

/** @param {(ctx: any) => any} handler @param {number | undefined} drainMs @param {boolean} first */
function _register(handler, drainMs, first) {
	// The adapter evaluates the next module before retiring its predecessor.
	// The async scope identifies it even before realtime(), or with shared hooks.
	const vite = _IS_DEV ? globalThis.__uws_dev_platform : null;
	const owner = _IS_DEV ? globalThis[_devLifecycleContext]?.currentOwner(vite) ?? null : null;
	const entry = {
		handler, drainMs, generation: _IS_DEV ? _lifecycleGeneration : 0, owner,
		serverId: owner ? vite?.processId : undefined, cancelled: false, first
	};
	_handlers.push(entry);
	if (owner) _listDevCopy();
	return () => {
		entry.cancelled = true;
		const i = _handlers.indexOf(entry);
		if (i !== -1) _handlers.splice(i, 1);
		if (owner) _listDevCopy();
	};
}

function _listDevCopy() {
	if (!_devCopies) return;
	for (const [ref, held] of _devCopies) if (!held && !ref.deref()) _devCopies.delete(ref);
	_devCopies.set(_devCopyRef, _handlers.some(entry => entry.owner) ? _devCopy : null);
}
_listDevCopy();

function _liveDevCopies() {
	return [...(_devCopies ?? [])].map(([ref, held]) => held ?? ref.deref()).filter(copy => copy !== undefined);
}

// Claim synchronously, preserving registration order and allowing off() while
// the drain waits. A failed or superseded evaluation has no shutdown hook.
// The adapter numbers evaluations in start order, so a later owner's drain
// can release skipped evaluations without claiming a pending replacement.
function _claimHandlers(platform, generation, late) {
	const owner = globalThis[_devLifecycleContext]?.ownerOf(platform);
	if (owner) _activatedOwners.delete(owner);
	const claimed = [];
	const remaining = [];
	for (const entry of _handlers) {
		let take;
		if (entry.owner) {
			take = entry.owner === owner || (!late && owner && entry.owner.id < owner.id
				&& entry.serverId === platform.processId && !_activatedOwners.has(entry.owner));
			// A skipped load never served a request. Its cleanup must not
			// lengthen or shorten the live instance's drain.
			if (take && entry.owner !== owner) entry.drainMs = undefined;
		} else if (late) {
			take = generation > 0 && generation < _activeGeneration && entry.generation === generation;
		} else {
			// Outside Vite, multiple realtime() calls share one process drain.
			take = !globalThis.__uws_dev_platform || !generation || entry.generation <= generation;
		}
		(take ? claimed : remaining).push(entry);
	}
	_handlers = remaining;
	_listDevCopy();
	return claimed;
}

/** Adopt a cached runner evaluation when the adapter receives its exports. */
export function _adoptDevEvaluation(evaluation, owner) {
	for (const copy of _liveDevCopies()) copy.adopt(evaluation, owner);
}

function _adoptHere(evaluation, owner) {
	if (_activatedOwners.has(evaluation)) return;
	for (const entry of _handlers) {
		if (entry.owner === evaluation) entry.owner = owner;
	}
}

/**
 * A failed final edit (or a failed first load) may have no later owner to
 * drain it. On Vite close release only skipped evaluations for this server.
 * The adapter still owns the live and late-initializing instances' shutdown.
 * @param {string} serverId
 */
export async function _closeDevEvaluations(serverId) {
	if (!_IS_DEV || !serverId) return;
	for (const copy of _liveDevCopies()) await copy.close(serverId, copy === _devCopy);
}

/** @param {string} serverId @param {boolean} native */
async function _closeHere(serverId, native) {
	const dev = globalThis[_devLifecycleContext];
	if (!dev) return;
	// The global names the newest server. An older one that closes first may
	// have no platform left here, but its skipped evaluations still end.
	const platform = [globalThis.__uws_dev_platform, _devPlatform].find(p => p?.processId === serverId);
	const active = dev.ownerOf(platform);
	const copyServer = native ? undefined : _devCopyServer;
	const claimed = [];
	_handlers = _handlers.filter(entry => {
		if (!entry.owner || (copyServer ?? entry.serverId) !== serverId || entry.owner === active || _activatedOwners.has(entry.owner)) return true;
		claimed.push(entry);
		return false;
	});
	_listDevCopy();
	// A cold import can start cron before throwing. With no active hooks the
	// adapter has no shutdown to call, so drain this server's registry here.
	if (platform && !active && dev.ownerSymbol in platform && (!copyServer || copyServer === serverId)
		&& (!_devPlatform || _devPlatform === platform) && !_shutdownPromise) {
		const drain = await _runShutdown({ platform });
		await _runHandlers({ platform }, drain, claimed);
	} else if (claimed.length) {
		await _runHandlers({ platform }, await _drainInFlight(0), claimed);
	}
}

/**
 * Cached hooks can start on more than one Vite platform. A late shutdown
 * after an init timeout must only tear down the platform it belongs to.
 * @param {object} platform
 * @param {() => Promise<void>} handler
 */
export function _onPlatformShutdown(platform, handler) {
	_platformTeardowns.set(platform, handler);
	return () => {
		if (_platformTeardowns.get(platform) === handler) _platformTeardowns.delete(platform);
	};
}

/** @param {unknown} err */
function reportTeardownFailure(err) {
	emitRuntimeFailure({
		component: 'server.lifecycle', event: 'shutdown.handler.failed', severity: 'error',
		message: 'An onShutdown handler failed. Teardown will continue.'
	}, { error: err });
}

/**
 * Run the graceful shutdown sequence. Idempotent: a second call (or a
 * concurrent one) returns the first run's promise rather than draining twice.
 * Wired as the `realtime()` `shutdown` hook the adapter invokes on SIGTERM.
 *
 * When `ctx.deferDispose` is `true`, runs the drain only (raise shutdown gate,
 * stop scheduler, drain in-flight work, stop revocation channels, shorten room
 * leases) and leaves `_platformTeardowns` and `onShutdown` handlers until
 * `_runDispose(ctx)` runs after WebSocket `1001` close hooks and HTTP drain.
 * Standalone `shutdown(ctx)` without `deferDispose` runs both phases together.
 *
 * @param {{ platform?: any, deferDispose?: boolean }} [ctx]
 * @param {number} [generation]
 * @returns {Promise<ShutdownDrainResult>}
 */
export function _runShutdown(ctx, generation = 0) {
	const deferDispose = ctx?.deferDispose === true;
	const platform = ctx?.platform;
	const handlerCtx = ctx && deferDispose
		? (() => { const { deferDispose: _ignored, ...rest } = ctx; return rest; })()
		: (ctx || { platform: undefined });
	if (_IS_DEV && platform && typeof platform === 'object') {
		// If replacePlatform already rotated globalThis.__uws_dev_platform before
		// the next instance activated, a repeated shutdown for _shutdownPlatform
		// still returns its original drain promise instead of synthesizing a fresh one.
		if (platform === _shutdownPlatform) {
			if (deferDispose && _drainPromise) return _drainPromise.then(s => s.drain);
			if (_shutdownPromise) return _shutdownPromise;
			if (!deferDispose && _drainPromise) {
				if (!_disposePromise) {
					_disposePromise = _drainPromise.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers));
				}
				_shutdownPromise = _disposePromise;
				return _shutdownPromise;
			}
		}
		if (!_retiredDevPlatforms.has(platform)) observeRequestPlatform(platform);
		// A timed-out dev init can settle after its replacement is serving. A
		// late cleanup observes the old drain without stopping the new instance.
		if ((_devPlatform !== null && platform !== _devPlatform) || _isRetiredLifecyclePlatform(platform)) {
			const existingDispose = _retiredDisposePromises.get(platform) || _retiredDevPlatforms.get(platform);
			if (deferDispose) {
				if (existingDispose) return existingDispose;
				let retiredState = _retiredDrainStates.get(platform);
				if (!retiredState) {
					const claimed = _claimHandlers(platform, generation, true);
					retiredState = _drainInFlight(0).then(drain => ({ ctx: handlerCtx, drain, claimedHandlers: claimed }));
					_retiredDrainStates.set(platform, retiredState);
					if (!_retiredDevPlatforms.has(platform)) _retiredDevPlatforms.set(platform, null);
					_verdictRevision++;
				}
				return retiredState.then(s => s.drain);
			}
			let retired = existingDispose;
			if (!retired) {
				const existingState = _retiredDrainStates.get(platform);
				if (existingState) {
					retired = existingState.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers));
				} else {
					const claimed = _claimHandlers(platform, generation, true);
					retired = _drainInFlight(0).then(drain => _runTeardown(handlerCtx, drain, claimed));
				}
				_retiredDevPlatforms.set(platform, retired);
				_retiredDisposePromises.set(platform, retired);
				_verdictRevision++;
			}
			return retired;
		}
		if (!_shutdownPromise && !_drainPromise) _shutdownPlatform = platform;
	}
	if (deferDispose) {
		if (_shutdownPromise) return _shutdownPromise;
		if (!_drainPromise) _drainPromise = _doDrain(handlerCtx, generation);
		return _drainPromise.then(s => s.drain);
	}
	if (_shutdownPromise) return _shutdownPromise;
	const statePromise = _drainPromise ?? (_drainPromise = _doDrain(handlerCtx, generation));
	if (!_disposePromise) {
		_disposePromise = statePromise.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers));
	}
	_shutdownPromise = _disposePromise;
	return _shutdownPromise;
}

/**
 * Post-drain teardown: runs `_platformTeardowns` and registered
 * `onShutdown` handlers after WebSocket close hooks and HTTP drain finish.
 * Idempotent: returns the existing promise if teardown already ran (including
 * via standalone single-phase `shutdown(ctx)`). If called directly without a
 * prior `shutdown(ctx)`, runs the drain and then the teardown so nothing is leaked.
 *
 * @param {{ platform?: any }} [ctx]
 * @param {number} [generation]
 * @returns {Promise<ShutdownDrainResult>}
 */
export function _runDispose(ctx, generation = 0) {
	const platform = ctx?.platform;
	if (_IS_DEV && platform && typeof platform === 'object') {
		if (platform === _shutdownPlatform) {
			if (_disposePromise) return _disposePromise;
			if (_drainPromise) {
				_disposePromise = _drainPromise.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers));
				_shutdownPromise = _disposePromise;
				return _disposePromise;
			}
		}
		if (!_retiredDevPlatforms.has(platform)) observeRequestPlatform(platform);
		if ((_devPlatform !== null && platform !== _devPlatform) || _isRetiredLifecyclePlatform(platform)) {
			const existingDispose = _retiredDisposePromises.get(platform) || _retiredDevPlatforms.get(platform);
			if (existingDispose) return existingDispose;
			const existingState = _retiredDrainStates.get(platform);
			const retired = existingState
				? existingState.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers))
				: _runShutdown({ platform }, generation);
			_retiredDevPlatforms.set(platform, retired);
			_retiredDisposePromises.set(platform, retired);
			_verdictRevision++;
			return retired;
		}
	}
	if (_disposePromise) return _disposePromise;
	if (_drainPromise) {
		_disposePromise = _drainPromise.then(s => _runTeardown(s.ctx, s.drain, s.claimedHandlers));
		_shutdownPromise = _disposePromise;
		return _disposePromise;
	}
	return _runShutdown({ platform }, generation);
}

/**
 * The drain: stop accepting new work, stop background schedulers, drain
 * in-flight handlers, stop revocation channels, and shorten room leases.
 * @param {{ platform?: any }} ctx
 * @param {number} [generation]
 */
async function _doDrain(ctx, generation = 0) {
	_shuttingDown = true; // gate up: new RPC / SSR / cron work is now rejected
	const claimedHandlers = _IS_DEV && ctx.platform ? _claimHandlers(ctx.platform, generation, false) : null;
	if (_stopScheduler) {
		try {
			_stopScheduler();
		} catch (err) {
			emitRuntimeFailure({
				component: 'server.lifecycle', event: 'shutdown.scheduler-stop.failed', severity: 'error',
				message: 'The cron scheduler failed to stop. Shutdown will continue.'
			}, { error: err });
		}
	}
	const budget = _drainBudget(claimedHandlers ?? _handlers);
	let drain = await _drainInFlight(budget);
	_reportEarlyEvents?.();
	// Effects publish and use the database, so they end before the room leases
	// shrink, the bus stops and any teardown handler runs. A development reload
	// keeps the process with its timers and lanes, and must not wait for them.
	if (_finishWork && !_isDevServer()) {
		const startedAt = monotonicNow();
		const left = await _finishWork(Math.max(0, budget - drain.elapsedMs));
		const remaining = drain.remaining + left;
		drain = Object.freeze({
			drained: remaining === 0, timedOut: remaining !== 0, remaining,
			elapsedMs: drain.elapsedMs + Math.max(0, monotonicNow() - startedAt)
		});
	}
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.lifecycle',
			event: drain.timedOut ? 'shutdown.drain.timed-out' : 'shutdown.drain.completed',
			severity: drain.timedOut ? 'warn' : 'info', dataClass: 'operational',
			message: drain.timedOut ? 'Shutdown drain budget expired with tracked handlers still active.' : 'Shutdown tracked handlers drained before teardown.',
			attributes: { ...drain }
		});
	} catch { /* Telemetry must not prevent teardown. */ }
	// Before the rooms: a visitor keeps a seat for a few seconds only from there on.
	if (_saveDocuments) {
		try { await _saveDocuments(ctx.signal); } catch (err) { reportTeardownFailure(err); }
	}
	// Peer requests can still disconnect sockets while handlers drain.
	if (_shuttingDown) _stopRevocationChannels();
	// Shorten room instance leases to the 5-second reconnect grace window while
	// Redis is still open (before app onShutdown handlers close it).
	if (_shutdownRooms) {
		try { await _shutdownRooms(ctx.platform); } catch {}
	}
	return { ctx, drain, claimedHandlers };
}

/** The largest `drainMs` of the handlers. @param {any[]} handlers @returns {number} */
function _drainBudget(handlers) {
	const specified = handlers.map((h) => h.drainMs).filter((ms) => ms !== undefined);
	return specified.length ? Math.max(...specified) : _DEFAULT_DRAIN_MS;
}

async function _runTeardown(ctx, drain, claimedHandlers) {
	// A close hook may have published since the drain of a stop in two steps.
	if (!_isDevServer()) _sendHeldPublishes?.();
	const teardown = _platformTeardowns.get(ctx.platform);
	if (teardown) await teardown().catch(reportTeardownFailure);
	return _runHandlers(ctx, drain, claimedHandlers);
}

async function _runHandlers(ctx, drain, claimedHandlers) {
	const toRun = claimedHandlers ?? _handlers;
	const leftMs = _drainBudget(toRun) - drain.elapsedMs;
	for (const entry of [...toRun.filter(({ first }) => first), ...toRun.filter(({ first }) => !first)]) {
		if (entry.cancelled) continue;
		if (!claimedHandlers && !_handlers.includes(entry)) continue;
		try {
			const { handler } = entry;
			await handler(/** @type {any} */ ({ ...ctx, drain }));
		} catch (err) {
			reportTeardownFailure(err);
		}
	}
	// An event that one of them published may wait for live modules. A module
	// that is slower than the rest of the budget must not lose it in silence.
	if (!_isDevServer()) {
		await _drainInFlight(leftMs);
		_reportEarlyEvents?.();
	}
	return drain;
}

/** Whether Vite owns this process. */
function _isDevServer() {
	return _IS_DEV && !!(globalThis[_devLifecycleContext] || globalThis.__uws_dev_platform);
}

/**
 * Resolve when the in-flight count reaches zero or the budget elapses,
 * whichever comes first. Polls via the runtime-seam timer so a seeded sim
 * harness drives it deterministically.
 * @param {number} budgetMs
 * @returns {Promise<ShutdownDrainResult>}
 */
function _drainInFlight(budgetMs) {
	const start = monotonicNow();
	const outcome = () => Object.freeze({
		drained: _inFlight === 0, timedOut: _inFlight !== 0,
		remaining: _inFlight, elapsedMs: Math.max(0, monotonicNow() - start)
	});
	if (_inFlight === 0 || budgetMs <= 0) return Promise.resolve(outcome());
	return new Promise((resolve) => {
		const tick = () => {
			const remainingMs = budgetMs - (monotonicNow() - start);
			if (_inFlight === 0 || remainingMs <= 0) {
				resolve(outcome());
				return;
			}
			setTimer(tick, Math.min(_DRAIN_POLL_MS, remainingMs));
		};
		setTimer(tick, Math.min(_DRAIN_POLL_MS, budgetMs));
	});
}

/**
 * Reset all lifecycle state. Tests / HMR only. Clears the gate, the in-flight
 * counter, the registered handlers, and the latched shutdown promise. Does NOT
 * unwire `_installLifecycle` (the cron stop binding is process-stable).
 */
export function _resetLifecycle() {
	_activatedOwners = new WeakSet();
	_devPlatform = null;
	_shutdownPlatform = null;
	_lifecycleGeneration = 0;
	_activeGeneration = 0;
	_retiredDevPlatforms = new WeakMap();
	_knownViteOwners = new WeakSet();
	_platformOrigin = new WeakMap();
	_observedAt = new WeakMap();
	_liveAt = new WeakMap();
	_originTargets = new WeakSet();
	_verdictRevision++;
	_shuttingDown = false;
	_inFlight = 0;
	_handlers = [];
	_listDevCopy();
	_platformTeardowns = new WeakMap();
	_shutdownPromise = null;
	_drainPromise = null;
	_disposePromise = null;
	_retiredDrainStates = new WeakMap();
	_retiredDisposePromises = new WeakMap();
}
