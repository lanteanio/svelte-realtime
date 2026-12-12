// @ts-check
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
/** @type {Array<{ handler: (ctx: { platform: any, drain: ShutdownDrainResult }) => any, drainMs: number | undefined, generation: number, cancelled: boolean }>} */
let _handlers = [];
/** @type {WeakMap<object, () => Promise<void>>} */
let _platformTeardowns = new WeakMap();
/** @type {(() => void) | null} cron scheduler stop, wired once at init (no import cycle). */
let _stopScheduler = null;
/** @type {((platform: any) => void) | null} rearm retained work after a Vite drain. */
let _resumeScheduler = null;
/** @type {(() => void) | null} invalidate cached hook-lane bindings after a Vite hooks reload. */
let _onPlatformReplaced = null;
/** @type {Promise<ShutdownDrainResult> | null} latched so concurrent shutdown calls share one run. */
let _shutdownPromise = null;

/** The adapter gives each Vite hooks instance a new platform. */
let _devPlatform = null;
/** The first drain may belong to a hooks file that exported only shutdown. */
let _shutdownPlatform = null;
/** Monotonic generation minted per dev `realtime()` call so a new module's teardown stays separate from the retiring module's drain. */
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
		const drained = _shutdownPromise !== null;
		_retiredDevPlatforms.set(previous, _shutdownPromise);
		_shutdownPlatform = null;
		_shutdownPromise = null;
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
export function _installLifecycle(stopScheduler, resumeScheduler, onPlatformReplaced = null) {
	_stopScheduler = stopScheduler;
	_resumeScheduler = resumeScheduler;
	_onPlatformReplaced = onPlatformReplaced;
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
	const entry = { handler, drainMs, generation: _IS_DEV ? _lifecycleGeneration : 0, cancelled: false };
	_handlers.push(entry);
	return () => {
		entry.cancelled = true;
		const i = _handlers.indexOf(entry);
		if (i !== -1) _handlers.splice(i, 1);
	};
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
 * @param {{ platform?: any }} [ctx]
 * @param {number} [generation]
 * @returns {Promise<ShutdownDrainResult>}
 */
export function _runShutdown(ctx, generation = 0) {
	const platform = ctx?.platform;
	if (_IS_DEV && platform && typeof platform === 'object') {
		// If replacePlatform already rotated globalThis.__uws_dev_platform before
		// the next instance activated, a repeated shutdown for _shutdownPlatform
		// still returns its original drain promise instead of synthesizing a fresh one.
		if (platform === _shutdownPlatform && _shutdownPromise) {
			return _shutdownPromise;
		}
		if (!_retiredDevPlatforms.has(platform)) observeRequestPlatform(platform);
		// A timed-out dev init can settle after its replacement is serving. A
		// late cleanup observes the old drain without stopping the new instance.
		if ((_devPlatform !== null && platform !== _devPlatform) || _isRetiredLifecyclePlatform(platform)) {
			if (generation > 0 && _activeGeneration > 0 && generation < _activeGeneration) {
				_handlers = _handlers.filter((entry) => entry.generation !== generation);
			}
			let retired = _retiredDevPlatforms.get(platform);
			if (!retired) {
				const teardown = _platformTeardowns.get(platform);
				retired = _drainInFlight(0);
				if (teardown) retired = retired.then(async drain => {
					await teardown().catch(reportTeardownFailure);
					return drain;
				});
				_retiredDevPlatforms.set(platform, retired);
				_verdictRevision++;
			}
			return retired;
		}
		if (!_shutdownPromise) _shutdownPlatform = platform;
	}
	if (_shutdownPromise) return _shutdownPromise;
	_shutdownPromise = _doShutdown(ctx || { platform: undefined }, generation);
	return _shutdownPromise;
}

/**
 * @param {{ platform?: any }} ctx
 * @param {number} [generation]
 * @returns {Promise<ShutdownDrainResult>}
 */
async function _doShutdown(ctx, generation = 0) {
	_shuttingDown = true; // gate up: new RPC / SSR / cron work is now rejected
	// In dev, synchronously claim only the handlers belonging to this (or an
	// earlier) module generation so a newly loaded replacement module's
	// handlers are neither run nor pruned during the retiring drain, and an
	// overlapping replacement shutdown cannot double-run or inherit drainMs.
	const devScoped = _IS_DEV && Boolean(ctx.platform);
	let claimedHandlers = null;
	if (devScoped) {
		const maxGen = typeof generation === 'number' && generation > 0 ? generation : Infinity;
		claimedHandlers = [];
		const remaining = [];
		for (const entry of _handlers) {
			if (entry.generation <= maxGen) claimedHandlers.push(entry);
			else remaining.push(entry);
		}
		_handlers = remaining;
	}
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
	const budgetSource = claimedHandlers ?? _handlers;
	const specified = /** @type {number[]} */ (budgetSource.map((h) => h.drainMs).filter((ms) => ms !== undefined));
	const budget = specified.length ? Math.max(...specified) : _DEFAULT_DRAIN_MS;
	const drain = await _drainInFlight(budget);
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.lifecycle',
			event: drain.timedOut ? 'shutdown.drain.timed-out' : 'shutdown.drain.completed',
			severity: drain.timedOut ? 'warn' : 'info', dataClass: 'operational',
			message: drain.timedOut ? 'Shutdown drain budget expired with tracked handlers still active.' : 'Shutdown tracked handlers drained before teardown.',
			attributes: { ...drain }
		});
	} catch { /* Telemetry must not prevent teardown. */ }
	const teardown = _platformTeardowns.get(ctx.platform);
	if (teardown) await teardown().catch(reportTeardownFailure);
	const toRun = claimedHandlers ?? _handlers.slice();
	for (const entry of toRun) {
		if (entry.cancelled) continue;
		if (!claimedHandlers && !_handlers.includes(entry)) continue;
		try {
			const { handler } = entry;
			await handler(/** @type {any} */ ({ ...ctx, drain }));
		} catch (err) {
			reportTeardownFailure(err);
		}
	}
	return drain;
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
	_platformTeardowns = new WeakMap();
	_shutdownPromise = null;
}
