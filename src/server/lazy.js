// @ts-check
import { _lazyQueue, _lazyWatchers } from './state.js';
import { _clearEarly, _hasEarly, _reloadEarly } from './early-events.js';
import { _validSegmentRe } from './validate.js';
import { setTimer, clearTimer, microtask } from '../shared/runtime.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure, printDevStack } from './runtime-failure.js';
import { isNativeError } from 'node:util/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { _holdForPolicies } from './publish-helpers.js';

// Seam: the register fns _resolveAllLazy dispatches to live in server.js (and
// cron-engine for registerCron); injected at init.
let __registerCron, __register, __registerDerived, __registerEffect, __registerWebhookOut, __registerAggregate, _deliverEarly, _refuseCalls;
export function installLazy(seams) {
	__registerCron = seams.registerCron;
	__register = seams.register;
	__registerDerived = seams.registerDerived;
	__registerEffect = seams.registerEffect;
	__registerWebhookOut = seams.registerWebhookOut;
	__registerAggregate = seams.registerAggregate;
	_deliverEarly = seams.deliverEarly;
	_refuseCalls = seams.refuseCalls;
}

/** @type {Promise<void> | null} */
let _lazyInitPromise = null;

/** @type {boolean} Set to true once all lazy entries have been resolved */
let _lazyResolved = false;
export let _lazyGeneration = 0;
/** @type {Map<any, Promise<any>> | null} Registrations of the active drain that are not done, with their modules. */
let _activeQueue = null;

/** How long live files that count for every call wait for the app's init hook, counted from the start. */
const _INIT_HOLD_MS = 30_000;
/** After this long the log says that calls wait for it. */
const _INIT_NOTICE_MS = 5_000;
/** Set while calls wait for init and the log has not said so. @type {any} */
let _initNotice = null;
/** Pending while the app's init hook has not ended. @type {Promise<void> | null} */
let _initHold = null;
/** What init itself calls must not wait for its end. */
const _insideInit = new AsyncLocalStorage();

/**
 * Wrap what `init` is exported from in src/hooks.ws.js, the hook or an object
 * that has it. The Vite plugin adds the call to builds.
 *
 * The server takes connections while init runs. A live file that loads before
 * the first call may use at its top what init prepares, and Node keeps a failed
 * import: one early call to any file would break it until the restart.
 * @template T
 * @param {T} hook
 * @returns {T}
 */
export function __holdForInit(hook) {
	const init = typeof hook === 'function' ? hook : /** @type {any} */ (hook)?.init;
	if (typeof init !== 'function') return hook;
	/** @type {() => void} */
	let release;
	const hold = _initHold = new Promise((/** @type {(value: void) => void} */ resolve) => { release = resolve; });
	const timer = setTimer(end, _INIT_HOLD_MS);
	timer?.unref?.();
	function end() {
		clearTimer(timer);
		// A store that stays on would cost every later call of the process.
		if (_initHold === hold) {
			_initHold = null;
			_insideInit.disable();
			clearTimer(_initNotice);
			_initNotice = null;
		}
		release();
	}
	/** @this {any} @param {any[]} args */
	function heldInit(...args) {
		try {
			const running = _insideInit.run(true, () => init.apply(this, args));
			Promise.resolve(running).then(end, end);
			return running;
		} catch (error) { end(); throw error; }
	}
	return /** @type {any} */ (typeof hook === 'function' ? heldInit : new Proxy(/** @type {any} */ (hook), {
		get: (target, key) => key === 'init' ? heldInit : Reflect.get(target, key)
	}));
}

/** Whether somebody outside of the app's init hook asks while it still runs. */
function _waitsForInit() { return _initHold !== null && !_insideInit.getStore(); }

function _reportInitWait() {
	emitOperationalEvent({
		source: 'svelte-realtime', dataClass: 'operational',
		component: 'server.lazy', event: 'lazy.init.waiting', severity: 'warn',
		message: 'Calls wait for the init hook in src/hooks.ws, for at most 30 seconds from the start, because a live file sets something up for every call. ' +
			'If init requests a page or an endpoint of its own server, that request may wait for init too: make the request after init, without awaiting it there.',
		attributes: {}
	});
}

/**
 * Run what init only starts and does not wait for, such as a poll, so that it
 * waits for the end of init like a visitor.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function _afterInit(fn) {
	return _initHold === null ? fn() : _insideInit.run(undefined, fn);
}

/** After this long a module that has not loaded is reported, and its events are no longer kept. */
const _STALLED_MS = 60_000;
const _WATCHER_TYPES = new Set(['effect', 'webhookOut', 'aggregate', 'derived']);

/** Default safety bound on holding incoming calls while a dev HMR reload awaits Vite. */
const _HMR_RELOAD_HOLD_MS = 10000;
/** @type {{ promise: Promise<void>, resolve: () => void, timer: any, timedOut: boolean, done: boolean } | null} */
let _hmrReload = null;

/**
 * Mark an asynchronous development HMR reload in progress. Incoming RPCs,
 * direct loads, uploads, and scheduled ticks await the reload barrier before
 * inspecting the cleared registry so they observe the reloaded (or restored)
 * handlers rather than a transient empty registry.
 * @param {number} [timeoutMs]
 * @returns {() => void}
 */
export function _beginHmrReload(timeoutMs = _HMR_RELOAD_HOLD_MS) {
	_lazyResolved = false;
	/** @type {() => void} */
	let resolve;
	const promise = new Promise(r => { resolve = r; });
	const entry = { promise, resolve: /** @type {() => void} */ (resolve), timer: null, timedOut: false, done: false };
	if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
		entry.timer = setTimer(() => {
			if (entry.done) return;
			entry.timedOut = true;
			entry.timer = null;
			entry.resolve();
		}, timeoutMs);
		if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
	}
	const previous = _hmrReload;
	_hmrReload = entry;
	if (previous && !previous.done) {
		if (previous.timer !== null) { clearTimer(previous.timer); previous.timer = null; }
		previous.resolve();
	}
	return function finishHmrReload() {
		if (entry.done) return;
		entry.done = true;
		if (entry.timer !== null) { clearTimer(entry.timer); entry.timer = null; }
		if (_hmrReload === entry) _hmrReload = null;
		entry.resolve();
	};
}

/** True while an asynchronous development HMR reload has not yet committed or rolled back. */
export function _isHmrReloading() { return _hmrReload !== null; }

/** Wait for any active development HMR reload to settle (or hit its safety bound). */
export async function _waitForHmrReload() {
	while (_hmrReload !== null) {
		const current = _hmrReload;
		if (current.timedOut) return;
		await current.promise;
		if (_hmrReload === current && current.timedOut) return;
	}
}

/** Add a declaration even when a request drained the queue during an HMR import.
 * Replaces any queued entry for the same `(type, path)` so a second registry
 * evaluation before draining cannot register the same job or effect twice.
 * @param {(typeof _lazyQueue)[number]} entry
 */
export function _queueLazy(entry) {
	_lazyResolved = false;
	const existing = _lazyQueue.findIndex(item => item.type === entry.type && item.path === entry.path);
	if (existing >= 0) {
		_lazyWatchers.delete(_lazyQueue[existing]);
		_lazyQueue[existing] = entry;
	} else _lazyQueue.push(entry);
	if (_WATCHER_TYPES.has(entry.type)) _lazyWatchers.add(entry);
}

/** Stop keeping events for a registration that is done, failed or stalled. @param {any} item */
function _releaseWatcher(item) {
	if (_lazyWatchers.delete(item) && _lazyWatchers.size === 0) _clearEarly();
}

/**
 * Load one queued module and register its export.
 * @param {any} item @param {Map<any, Promise<any>>} active @param {number} generation
 */
async function _loadLazy(item, active, generation) {
	const { type, path, loader } = item;
	const stalled = setTimer(() => {
		if (generation !== _lazyGeneration) return;
		// Nobody gets an answer meanwhile, so the line has to name the file.
		emitOperationalEvent({
			source: 'svelte-realtime', dataClass: 'application',
			component: 'server.lazy', event: 'lazy.registration.stalled', severity: 'error',
			message: 'A live module has not finished loading. Every call waits for it, and what it declares stays inactive until it has.',
			attributes: { path }
		});
		_releaseWatcher(item);
	}, _STALLED_MS);
	stalled.unref?.();
	try {
		const module = Promise.resolve(loader());
		active.set(item, module);
		const fn = await module;
		if (generation !== _lazyGeneration || !fn) return;
		switch (type) {
			case 'cron':
				__registerCron(path, fn);
				break;
			case 'derived':
				__register(path, fn);
				__registerDerived(path, fn);
				break;
			case 'effect':
				__registerEffect(path, fn);
				break;
			case 'webhookOut':
				__registerWebhookOut(path, fn);
				break;
			case 'aggregate':
				__register(path, fn);
				__registerAggregate(path, fn);
				break;
			case 'room-actions': {
				const modulePath = path.substring(0, path.lastIndexOf('/'));
				// Bind the room's enumeration identity to its stable module
				// path so cluster replicas of one export agree on the
				// roster key and pub/sub topic. `path` is `rel/name`.
				if (typeof (/** @type {any} */ (fn).__setEnumId) === 'function') {
					/** @type {any} */ (fn).__setEnumId(path);
				}
				if (/** @type {any} */ (fn).__actions) {
					for (const [k, v] of Object.entries(/** @type {any} */ (fn).__actions)) {
						if (_validSegmentRe.test(k)) {
							__register(path + '/__action/' + k, v, modulePath);
						}
					}
				}
				break;
			}
		}
		if (_lazyWatchers.has(item)) _deliverEarly(type, path);
	} catch (err) {
		if (generation !== _lazyGeneration) return;
		if (item.middleware) {
			_refuseCalls();
			// The whole server is out of service until somebody fixes this one
			// file, so the line has to name it and the reason.
			emitOperationalEvent({
				source: 'svelte-realtime', dataClass: 'application',
				component: 'server.lazy', event: 'lazy.registration.failed', severity: 'error',
				message: realtimeErrorMessage(REALTIME_ERROR_IDS.LAZY_REGISTRATION,
					' a live module that calls live.middleware(). Every call is refused, because its check is missing. If the module needs something your init hook prepares, a call loaded it before init had finished. Fix the module, or call live.middleware() in src/hooks.ws.js.'),
				attributes: { path, error: diagnosticErrorMessage(err) }
			});
			printDevStack(err);
			return;
		}
		emitRuntimeFailure({
			component: 'server.lazy', event: 'lazy.registration.failed', severity: 'error',
			message: realtimeErrorMessage(REALTIME_ERROR_IDS.LAZY_REGISTRATION, ' a live module.'),
			attributes: { path }
		}, { error: err });
		printDevStack(err);
	} finally {
		clearTimer(stalled);
		if (generation === _lazyGeneration) {
			active.delete(item);
			_releaseWatcher(item);
		}
	}
}

/** Modules whose streams decide how other modules' publishes are sent. @type {{ load: () => unknown, required: boolean, reported: boolean }[]} */
let _policyModules = [];
/** @type {Promise<void> | null} */
let _policyLoad = null;
/** Resolves when they take too long. @type {Promise<void> | null} */
let _policyLate = null;
/** How long to wait for a module that does not redact or project, and for server calls to wait at all. */
const _POLICY_SLOW_MS = 10000;

/**
 * Load a module at startup because it declares transform, piiRedact or
 * replay, or topics next to such a stream. Publishes are refused until every
 * module is there. They load with `realtime().init`, not with the registry,
 * so the app's own server init runs first.
 * @param {() => unknown} load
 * @param {boolean} required - the module can redact or project, so nothing is sent without it
 */
export function _queuePolicy(load, required) {
	_lazyResolved = false;
	_policyModules.push({ load, required, reported: false });
	// Before init has ended, only init itself may start their import.
	_holdForPolicies(() => { if (!_waitsForInit()) _loadPolicies(); });
}

/** @returns {Promise<void> | null} null when nothing is missing; rejects when a required module fails */
export function _loadPolicies() {
	if (_policyLoad === null && _policyModules.length !== 0) {
		_policyLoad = (async () => {
			/** @type {typeof _policyModules} */
			const failed = [];
			/** @type {unknown} */
			let failure;
			/** @type {Map<() => unknown, boolean>} */
			const missing = new Map();
			/** @type {any} */
			let slow;
			const late = _policyLate = new Promise(resolve => {
				slow = setTimer(() => {
					const names = Array.from(missing.keys(), String).join(', ');
					if (Array.from(missing.values()).includes(true)) console.warn(
						'[svelte-realtime] Nothing can be published yet, because live modules that may redact or transform are still loading after 10 seconds. ' +
						'Check what they await outside of functions: ' + names
					);
					else console.warn(
						'[svelte-realtime] Going on without live modules that are still loading after 10 seconds. Until then, their topics can miss the replay buffer ' +
						'or lose the fields another stream redacts. Check what they await outside of functions: ' + names
					);
					resolve();
				}, _POLICY_SLOW_MS);
			});
			slow?.unref?.();
			while (_policyModules.length !== 0) {
				const batch = _policyModules.splice(0);
				const results = await Promise.allSettled(batch.map(async ({ load, required }) => {
					missing.set(load, required);
					const loading = (async () => { try { await load(); } finally { missing.delete(load); } })();
					// One that never finishes its import holds up no stream but its own.
					await (required ? loading : Promise.race([loading, late]));
				}));
				for (const [i, result] of results.entries()) {
					if (result.status === 'fulfilled') continue;
					if (!batch[i].reported) emitRuntimeFailure({
						component: 'server.lazy', event: 'lazy.registration.failed', severity: 'error',
						message: realtimeErrorMessage(REALTIME_ERROR_IDS.LAZY_REGISTRATION, ' a live module.')
					}, { error: result.reason });
					batch[i].reported = true;
					if (!batch[i].required) continue;
					if (failed.length === 0) failure = result.reason;
					failed.push(batch[i]);
				}
			}
			clearTimer(slow);
			_policyModules = failed;
			if (failed.length !== 0) throw failure;
			_holdForPolicies(null);
		})().finally(() => { _policyLoad = null; });
		// Not every caller waits. Publishes stay refused after a failure.
		_policyLoad.catch(() => {});
	}
	return _policyLoad;
}

/**
 * Settles when the modules are there, failed or take too long; null when nothing is missing. Never rejects.
 * @returns {Promise<void> | null}
 */
export function _policiesSettled() {
	if (_policyModules.length !== 0 && _waitsForInit()) return /** @type {Promise<void>} */ (_initHold).then(() => _policiesSettled() ?? undefined);
	const loading = _loadPolicies();
	return loading && Promise.race([loading.catch(() => {}), /** @type {Promise<void>} */ (_policyLate)]);
}

/**
 * Resolve all deferred (lazy) cron/derived/effect/aggregate/room-action registrations.
 * Concurrent callers await one drain. A later registration starts a new drain.
 */
export async function _resolveAllLazy() {
	if (_hmrReload !== null) {
		await _waitForHmrReload();
		if (_hmrReload !== null) return;
	}
	if (_lazyResolved) return;
	// What a visitor asks for waits for the end of init, before the modules with
	// policies are asked for: their import would run too early as well.
	if (_waitsForInit() && (_policyModules.length !== 0 || _lazyQueue.some(item => item.type === 'setup'))) {
		if (_initNotice === null) {
			_initNotice = setTimer(_reportInitWait, _INIT_NOTICE_MS);
			_initNotice?.unref?.();
		}
		await _initHold;
		return _resolveAllLazy();
	}
	// A module that fails or hangs keeps publishes refused, and other calls still run.
	const policies = _policiesSettled();
	if (policies !== null) await policies;
	if (_lazyResolved) return;
	if (_lazyInitPromise) {
		await _lazyInitPromise;
		if (!_isLazyResolved()) return _resolveAllLazy();
		return;
	}
	if (_lazyQueue.length === 0) {
		_lazyResolved = true;
		_clearEarly();
		return;
	}
	const generation = _lazyGeneration;
	const loading = Promise.resolve().then(async () => {
		if (generation !== _lazyGeneration) return;
		const active = _activeQueue = new Map();
		// Side by side, so that a module which never finishes its import holds up
		// no registration but its own.
		while (_lazyQueue.length > 0) {
			await Promise.all(_lazyQueue.splice(0).map(item => _loadLazy(item, active, generation)));
			if (generation !== _lazyGeneration) return;
		}
		if (_activeQueue === active) _activeQueue = null;
		_lazyInitPromise = null;
		_lazyResolved = true;
		if (_lazyWatchers.size === 0) _clearEarly();
		// Config assertions that need the FULL registration set have to re-run
		// here: the Vite codegen registers every aggregate lazily, so at
		// `_activateDerived` time the registry is still empty and an init-time
		// check would pass vacuously on exactly the apps it protects.
		//
		// Reported, never thrown. This runs inside the shared `_lazyInitPromise`,
		// which the RPC/cron/alarm paths await OUTSIDE their own try blocks and
		// fire-and-forget, so a throw here becomes an unhandled rejection - process
		// termination under Node's default, i.e. a crash loop under a supervisor,
		// with the triggering call never answered. The publish-time throw in
		// the privacy gate remains the actual enforcement.
		for (const check of _afterResolve) {
			try {
				check();
			} catch (err) {
				if (generation !== _lazyGeneration) return;
				// Publish only fixed messages. Local errors may name private topics.
				const required = realtimeErrorMessage(REALTIME_ERROR_IDS.AGGREGATE_GENERATION_STORE);
				const detail = isNativeError(err) && Object.getOwnPropertyDescriptor(err, 'message')?.value;
				const message = typeof detail === 'string' && detail.includes('[' + REALTIME_ERROR_IDS.AGGREGATE_GENERATION_STORE + ']')
					? required
					: typeof detail === 'string' && detail.startsWith('[svelte-realtime] live.aggregate privacy:')
						? 'Configure privacySecret for aggregates with keyed statistical noise.'
						: 'Check aggregate privacy and generation settings after lazy registration.';
				emitRuntimeFailure({
					component: 'server.lazy', event: 'lazy.configuration.failed', severity: 'error',
					message
				}, { error: err });
			}
		}
	});
	_lazyInitPromise = loading;
	await loading;
	if (!_isLazyResolved()) return _resolveAllLazy();
}

/** @type {Array<() => void>} Hooks run independently once the lazy queue has fully drained. */
let _afterResolve = [];

/**
 * Register one or more callbacks to run independently after the lazy queue drains (see `_resolveAllLazy`).
 * @param {...(() => void)} fns
 */
export function _setAfterLazyResolve(...fns) {
	_afterResolve = fns.filter((fn) => typeof fn === 'function');
}

/** Live read of the lazy-resolved flag - the staying RPC / cron paths gate on it. */
export function _isLazyResolved() { return _lazyResolved && _hmrReload === null; }

/** Whether waiting events have started the load of the live modules. */
let _loadingForEvents = false;

/**
 * Load the live modules for events that wait for them. One load serves them
 * all; only one that a development reload held up is tried again.
 */
export function _loadForEvents() {
	if (_loadingForEvents) return;
	_loadingForEvents = true;
	const generation = _lazyGeneration;
	const done = () => {
		if (generation === _lazyGeneration && (_hmrReload !== null || _lazyWatchers.size === 0)) _loadingForEvents = false;
	};
	_afterInit(_resolveAllLazy).then(done, done);
}

/** Capture queued declarations and the uncommitted tail of an active drain. */
export function _snapshotLazyQueue() {
	const pending = [];
	for (const [item, module] of _activeQueue ?? []) pending.push({ ...item, loader: () => module });
	return [...pending, ..._lazyQueue];
}

/**
 * Reset lazy init state for HMR teardown (staying _prepareHmr cannot assign imported bindings).
 * @param {boolean} [load] Load the next registry without waiting for a call
 */
export function _resetLazy(load = false) {
	_lazyGeneration++;
	_activeQueue = null;
	_lazyWatchers.clear();
	_lazyResolved = false;
	_lazyInitPromise = null;
	_loadingForEvents = false;
	_reloadEarly();
	// The next registry receives the events that wait, or releases them.
	if (load || _hasEarly()) microtask(_loadForEvents);
}
