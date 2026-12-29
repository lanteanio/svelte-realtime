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
import { LiveError } from './live-error.js';
import { heldPublishes, _dropHeld, _sendHeld, _startHolding } from './held-publishes.js';

// Seam: the register fns _resolveAllLazy dispatches to live in server.js (and
// cron-engine for registerCron); injected at init.
let __registerCron, __register, __registerDerived, __registerEffect, __registerWebhookOut, __registerAggregate, _deliverEarly, _refuseCalls, _ensureWrap;
export function installLazy(seams) {
	__registerCron = seams.registerCron;
	__register = seams.register;
	__registerDerived = seams.registerDerived;
	__registerEffect = seams.registerEffect;
	__registerWebhookOut = seams.registerWebhookOut;
	__registerAggregate = seams.registerAggregate;
	_deliverEarly = seams.deliverEarly;
	_refuseCalls = seams.refuseCalls;
	_ensureWrap = seams.ensureWrap;
}

/** @type {Promise<void> | null} */
let _lazyInitPromise = null;

/** @type {boolean} Set to true once all lazy entries have been resolved */
let _lazyResolved = false;
export let _lazyGeneration = 0;
/** @type {Map<any, Promise<any>> | null} Registrations of the active drain that are not done, with their modules. */
let _activeQueue = null;

/** How long calls wait for the app's init hook, counted from the start. */
const _INIT_HOLD_MS = 30_000;
/** How long work waits that no visitor asks for, such as cron jobs and publishes. */
const _INIT_LIMIT_MS = 300_000;
/** After this long the log says that calls wait for it. */
const _INIT_NOTICE_MS = 5_000;
/** How long the first call of a development server waits for the first request, with which SvelteKit runs its own init. */
const _FIRST_REQUEST_MS = 5_000;
/** Set while calls wait for init and the log has not said so. @type {any} */
let _initNotice = null;
/**
 * Pending while the app's init hook has not ended. `steps` is what
 * realtime().init leaves until then. When it is late, calls no longer wait, and
 * at the limit everything goes on.
 * @typedef {{ calls: PromiseWithResolvers<void>, others: PromiseWithResolvers<void>, timer: any, isRunning: boolean, isLate: boolean, isPastLimit: boolean, wasOvertaken: boolean, steps: Array<() => unknown>, finishing: Promise<void> | null }} InitHold
 */
/** @type {InitHold | null} */
let _initHold = null;
/** true for what init itself calls, which must not wait for its end. @type {AsyncLocalStorage<true | typeof _BACKGROUND>} */
const _insideInit = new AsyncLocalStorage();
/** For what init only starts. */
const _BACKGROUND = 'background';

/** @returns {InitHold} */
function _beginHold() {
	if (_initHold !== null) return _initHold;
	/** @type {InitHold} */
	const hold = _initHold = { calls: Promise.withResolvers(), others: Promise.withResolvers(), timer: null, isRunning: false, isLate: false, isPastLimit: false, wasOvertaken: false, steps: [], finishing: null };
	hold.timer = setTimer(() => {
		if (!hold.isRunning) return _endHold(hold);
		// init may still prepare what these files use, and one that fails now
		// fails until the restart. So calls are refused until its end.
		hold.isLate = true;
		hold.timer = setTimer(() => {
			hold.isPastLimit = true;
			hold.others.resolve();
			_loadPolicies();
		}, _INIT_LIMIT_MS - _INIT_HOLD_MS);
		hold.timer?.unref?.();
		hold.calls.resolve();
	}, _INIT_HOLD_MS);
	hold.timer?.unref?.();
	if (_policyModules.length !== 0) _startHolding();
	return hold;
}

/** Run what waited for the end of init, then let calls and publishes go on. @param {InitHold} hold */
function _finishInit(hold) {
	return hold.finishing ??= (async () => {
		// The steps see that this has begun.
		await null;
		try { for (const step of hold.steps) await _insideInit.run(true, step); }
		finally { _endHold(hold); }
	})();
}

/** @param {InitHold} hold @param {unknown} [failure] - of init */
function _endHold(hold, failure) {
	clearTimer(hold.timer);
	if (_initHold === hold) {
		_initHold = null;
		// A store that stays on would cost every later call of the process.
		_insideInit.disable();
		clearTimer(_initNotice);
		_initNotice = null;
	}
	// A development server runs init again, and a build stops.
	if (failure === undefined) _settleHeld();
	else if (!_policiesOnDemand) _dropHeld(failure);
	hold.calls.resolve();
	hold.others.resolve();
}

/**
 * Leave a step of `realtime().init` until the app's init has ended, because the
 * live files with stream policies may use at their top what init prepares after
 * it. False when the step has to run now.
 * @param {() => unknown} step
 */
export function _untilInitEnds(step) {
	if (_initHold === null || !_initHold.isRunning || _initHold.finishing !== null || !_isPolicyMissing()) return false;
	_initHold.steps.push(step);
	return true;
}

/**
 * Wrap what `init` is exported from in src/hooks.ws.js, the hook or an object
 * that has it. The Vite plugin adds the call.
 *
 * The server takes connections while init runs. A live file that loads before
 * the first call may use at its top what init prepares, and Node keeps a failed
 * import: one early call to any file would break it until the restart.
 * @template T
 * @param {T} hook
 * @param {boolean} [development] - hold from the start of init, because hooks can be loaded without one
 * @returns {T}
 */
export function __holdForInit(hook, development = false) {
	const init = _initOf(hook);
	if (init === null) return hook;
	if (!development) _beginHold();
	/** @this {any} @param {any[]} args */
	function heldInit(...args) {
		const hold = _beginHold();
		hold.isRunning = true;
		// Rows of an endpoint that publishes before realtime().init runs.
		if (_isPolicyMissing()) _ensureWrap(args[0]?.platform);
		const fail = (/** @type {unknown} */ error) => {
			hold.finishing ??= Promise.resolve();
			_endHold(hold, error ?? new Error('init failed'));
			throw error;
		};
		let running;
		try { running = _insideInit.run(true, () => init.apply(this, args)); }
		catch (error) { return fail(error); }
		if (hold.steps.length === 0 && typeof running?.then !== 'function') {
			_endHold(hold);
			return running;
		}
		return Promise.resolve(running).then(async (value) => {
			await _finishInit(hold);
			return value;
		}, fail);
	}
	return _withInit(hook, heldInit);
}

/** @param {any} hook @returns {Function | null} */
function _initOf(hook) {
	const init = typeof hook === 'function' ? hook : hook?.init;
	return typeof init === 'function' ? init : null;
}

/**
 * The same hooks with another init. The set can be frozen, like the one of a
 * room, so it stays as it is, and a proxy may not answer another value for it.
 * @param {any} hook @param {Function} init
 */
function _withInit(hook, init) {
	if (typeof hook === 'function') return init;
	const copy = Object.create(hook, { init: { value: init, writable: true, configurable: true } });
	for (const key of Reflect.ownKeys(hook)) {
		Object.defineProperty(copy, key, {
			value: key === 'init' ? init : hook[key],
			enumerable: Object.prototype.propertyIsEnumerable.call(hook, key), writable: true, configurable: true
		});
	}
	return copy;
}

/**
 * Pending in development until `init` of src/hooks.server has ended. SvelteKit
 * runs it with the first request, a build before the server starts.
 * @type {{ ended: Promise<void>, release: () => void, timer: any } | null}
 */
let _serverInit = null;
let _serverInitStarted = false;

function _endServerInit() {
	const waiting = _serverInit;
	if (waiting === null) return;
	_serverInit = null;
	clearTimer(waiting.timer);
	_settleHeld();
	waiting.release();
}

/** The app has such an init, and it has not run yet. */
export function __expectServerInit() {
	if (_serverInitStarted || _serverInit !== null) return;
	/** @type {() => void} */
	let release = () => {};
	const ended = new Promise((/** @type {(value: void) => void} */ resolve) => { release = resolve; });
	_serverInit = { ended, release, timer: null };
}

/** @template T @param {T} hook @returns {T} */
export function __holdForServerInit(hook) {
	const init = _initOf(hook);
	if (init === null) return hook;
	return _withInit(hook, function heldInit(/** @type {any[]} */ ...args) {
		if (!_serverInitStarted) {
			__expectServerInit();
			_serverInitStarted = true;
			const waiting = /** @type {NonNullable<typeof _serverInit>} */ (_serverInit);
			clearTimer(waiting.timer);
			waiting.timer = setTimer(_endServerInit, _INIT_HOLD_MS);
			waiting.timer?.unref?.();
		}
		let running;
		try { running = init(...args); }
		catch (error) { _endServerInit(); throw error; }
		if (typeof running?.then !== 'function') { _endServerInit(); return running; }
		running.then(_endServerInit, _endServerInit);
		return running;
	});
}

/** What a call has to wait for before live files may load, or null. */
function _initPending() {
	const caller = _insideInit.getStore();
	if (caller === true) return null;
	if (_initHold !== null) {
		if (!_initHold.isLate) return _initHold.calls.promise;
		if (caller === _BACKGROUND && !_initHold.isPastLimit) return _initHold.others.promise;
	}
	if (_serverInit === null) return null;
	if (_serverInit.timer === null) {
		_serverInit.timer = setTimer(() => {
			emitOperationalEvent({
				source: 'svelte-realtime', dataClass: 'operational',
				component: 'server.lazy', event: 'lazy.init.waiting', severity: 'warn',
				message: 'Live files load now, before init in src/hooks.server has run. In development SvelteKit runs it with the first request. ' +
					'If a live file fails because it uses at its top what that init prepares, open a page and save the file.',
				attributes: {}
			});
			_endServerInit();
		}, _FIRST_REQUEST_MS);
		_serverInit.timer?.unref?.();
	}
	return _serverInit.ended;
}

/** Whether a file has yet to load that may use at its top what init prepares: one with a policy, or with a check or limit for every call. */
const _isInitNeeded = () => _policiesPending || _lazyQueue.some(item => item.type === 'setup');

/**
 * Whether a visitor has to try again later: init takes long, and such a file
 * could fail for good if it loads before its end.
 */
function _isStarting() {
	return _initHold !== null && _initHold.isLate && !_initHold.isPastLimit && _initHold.finishing === null && _insideInit.getStore() === undefined && _isInitNeeded();
}

/**
 * An SSR import also evaluates the real module for its plain exports. Waiting
 * in .load() alone would let Node remember a failed import until the restart.
 * @template T
 * @param {() => Promise<T>} load
 */
export async function __importLive(load) {
	const hold = _initHold;
	if (hold?.isRunning) {
		const caller = _insideInit.getStore();
		if (caller !== true) {
			await (caller === _BACKGROUND ? hold.others : hold.calls).promise;
			// Even a file without a policy can capture a client at module scope.
			if (hold === _initHold && !hold.isPastLimit) throw new LiveError('UNAVAILABLE', 'The server is still starting; retry');
		}
	}
	return load();
}

function _reportInitWait() {
	emitOperationalEvent({
		source: 'svelte-realtime', dataClass: 'operational',
		component: 'server.lazy', event: 'lazy.init.waiting', severity: 'warn',
		message: 'Calls wait for the init hook in src/hooks.ws, for at most 30 seconds from the start, because a live file has a stream policy or sets something up for every call. ' +
			'If init requests a page or an endpoint of its own server, that request may wait for init too: make the request after init, without awaiting it there.',
		attributes: {}
	});
}

/**
 * Run what init only starts and does not wait for, such as a poll, so that it
 * waits for the end of init, longer than a visitor.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function _afterInit(fn) {
	return _initHold === null ? fn() : _insideInit.run(_BACKGROUND, fn);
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
		_settleHeld();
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
					' a live module that calls live.middleware(). Every call is refused, because its check is missing. If the module needs something your init hook prepares, a call, or a request for a page that imports the module, loaded it before init had finished. Prepare that in init of src/hooks.server. Fix the module, or call live.middleware() in src/hooks.ws.js.'),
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

/** @typedef {{ load: () => unknown, required: boolean, name: string | undefined, reported: boolean }} PolicyModule */
/** Modules whose streams decide how other modules' publishes are sent, while they are missing. @type {PolicyModule[]} */
let _policyModules = [];
/** All of them, for a development reload that fails. @type {PolicyModule[]} */
let _knownPolicies = [];
/** @type {Promise<void> | null} */
let _policyLoad = null;
/** Resolves when they take too long. @type {Promise<void> | null} */
let _policyLate = null;
/** Whether calls still have to ask for them. */
let _policiesPending = false;
let _policyGeneration = 0;
/** Development loads them on demand, and an edit can repair one. */
let _policiesOnDemand = false;
/** Runs once they are there. @type {(() => void) | null} */
let _onPolicies = null;
/** How long to wait for a module that does not redact or project, and for server calls to wait at all. */
const _POLICY_SLOW_MS = 10000;

const _isPolicyMissing = () => _policyModules.length !== 0 || _policyLoad !== null;

/**
 * Load a module at startup because it declares transform, piiRedact or
 * replay, or topics next to such a stream. Publishes wait or are refused until
 * every module is there. They load with `realtime().init`, not with the
 * registry, and after all of the app's own init.
 * @param {() => unknown} load
 * @param {boolean} required - the module can redact or project, so nothing is sent without it
 * @param {string} [name] - the file, for messages
 * @param {boolean} [development]
 */
export function _queuePolicy(load, required, name, development = false) {
	_lazyResolved = false;
	_policiesPending = true;
	_policiesOnDemand = development;
	const module = { load, required, name, reported: false };
	_policyModules.push(module);
	_knownPolicies.push(module);
	_holdForPolicies(_loadForPublish);
	if (development || _initHold !== null) _startHolding();
}

/** A publish needs them. Before init has ended nothing may start their import. */
function _loadForPublish() {
	if (_initHold === null && _serverInit === null) _loadPolicies();
}

/** Send or give up what waits, once nothing can change any more which policies there are. */
function _settleHeld() {
	if (heldPublishes === null || _initHold !== null || _serverInit !== null || _policyLoad !== null || _hmrReload !== null) return;
	if (_policyModules.length === 0) _sendHeld();
	else if (heldPublishes.length !== 0) _loadPolicies();
}

/** What a failed reload has to register again. */
export function _snapshotPolicies() { return _isPolicyMissing() ? [..._knownPolicies] : []; }

/** Forget them for a reload, which registers what there is then. */
export function _resetPolicies() {
	_policyGeneration++;
	_policyModules = [];
	_knownPolicies = [];
	_policyLoad = null;
	_policiesPending = false;
	_holdForPolicies(null);
	// What waits goes out even if no module with a policy is left.
	if (heldPublishes !== null) microtask(_settleHeld);
}

/** Why a file did not load, and what to do. @param {PolicyModule} module @param {unknown} error */
function _policyFailure({ name }, error) {
	return new Error(`[svelte-realtime] ${name ?? 'A live module'} did not load: ${diagnosticErrorMessage(error)}\n` +
		(_initHold?.wasOvertaken ? '  It loaded 5 minutes after the start, while init in src/hooks.ws was still running. Move what takes that long to init of src/hooks.server. A built server listens once that one has ended.\n' : '') +
		'  It has or may have a stream with transform, piiRedact or replay, so a built server does not run without it. ' +
		'If it uses something outside of its functions that your own setup prepares, prepare that in init of src/hooks.server, or in a file that src/hooks.server imports. That is always early enough.\n' +
		'  init in src/hooks.ws can be too late: a request for a page or an endpoint that imports the live file runs it at once, and if it fails then, it stays broken until the restart. ' +
		"Other requests wait for that init, but the server cannot wait for an init that src/hooks.ws passes on with export * from: write export { init } from.", { cause: error });
}

/** @returns {Promise<void> | null} null when nothing is missing; rejects when a required module fails */
export function _loadPolicies() {
	if (_policyLoad === null && _policyModules.length !== 0) {
		const generation = _policyGeneration;
		const overtaken = _initHold?.isLate && _initHold.finishing === null ? _initHold : null;
		if (overtaken !== null) overtaken.wasOvertaken = true;
		const loading = _policyLoad = (async () => {
			/** @type {PolicyModule[]} */
			const failed = [];
			/** @type {unknown} */
			let failure;
			/** @type {Map<PolicyModule, string>} */
			const missing = new Map();
			/** @type {any} */
			let slow;
			const late = _policyLate = new Promise(resolve => {
				slow = setTimer(() => {
					const names = [...missing.values()].join(', ');
					if (generation === _policyGeneration) _policiesPending = false;
					if ([...missing.keys()].some(module => module.required)) console.warn(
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
				const results = await Promise.allSettled(batch.map(async (module) => {
					missing.set(module, module.name ?? String(module.load));
					const loading = (async () => { try { await module.load(); } finally { missing.delete(module); } })();
					// One that never finishes its import holds up no stream but its own.
					await (module.required ? loading : Promise.race([loading, late]));
				}));
				// A reload has registered others meanwhile.
				if (generation !== _policyGeneration) { clearTimer(slow); return; }
				for (const [i, result] of results.entries()) {
					if (result.status === 'fulfilled') continue;
					const module = batch[i];
					if (!module.reported) {
						emitRuntimeFailure({
							component: 'server.lazy', event: 'lazy.registration.failed', severity: 'error',
							message: realtimeErrorMessage(REALTIME_ERROR_IDS.LAZY_REGISTRATION, ' a live module.'),
							attributes: { path: module.name ?? null }
						}, { error: result.reason });
						printDevStack(result.reason);
					}
					module.reported = true;
					if (!module.required) continue;
					if (failed.length === 0) failure = _policyFailure(module, result.reason);
					failed.push(module);
				}
			}
			clearTimer(slow);
			_policyModules = failed;
			_policyLoad = null;
			_policiesPending = false;
			if (failed.length !== 0) {
				_holdForPolicies(_loadForPublish, true);
				_dropHeld(failure);
				throw failure;
			}
			_holdForPolicies(null);
			// Loaded before init has ended: what waited for its end starts now.
			if (overtaken !== null) _finishInit(overtaken).catch(() => {});
			const then = _onPolicies;
			_onPolicies = null;
			try { then?.(); }
			finally { _settleHeld(); }
		})();
		// Not every caller waits. Publishes stay refused after a failure.
		loading.catch(() => {});
	}
	return _policyLoad;
}

/**
 * What `realtime().init` waits for. A development server starts without them:
 * an edit can repair a file, and SvelteKit's own init may not have run.
 * @returns {Promise<void> | null}
 */
export function _startPolicies() {
	if (!_policiesOnDemand) return _loadPolicies();
	return _serverInit === null ? _loadPolicies()?.catch(() => {}) ?? null : null;
}

/** Load them with a reload. Rejects when a file fails, unless SvelteKit's own init has not run. */
export function _startReloadedPolicies() {
	return _initHold === null && _serverInit === null ? _loadPolicies() : null;
}

/** Run a check that needs every policy now, or when they are there. @param {() => void} check */
export function _whenPoliciesLoaded(check) {
	if (!_isPolicyMissing()) return check();
	_onPolicies = () => {
		try { check(); }
		catch (error) {
			emitRuntimeFailure({
				component: 'server.lazy', event: 'lazy.configuration.failed', severity: 'error',
				message: 'The replay store does not fit the live modules.'
			}, { error });
			printDevStack(error);
		}
	};
}

/**
 * Settles when the modules are there, failed or take too long; null when nothing is missing. Never rejects.
 * @returns {Promise<void> | null}
 */
export function _policiesSettled() {
	if (!_isPolicyMissing()) return null;
	// The event of a call that init makes itself waits, not the call.
	if (_initHold !== null && _insideInit.getStore() === true) return null;
	const init = _initPending();
	if (init !== null) return init.then(() => _policiesSettled() ?? undefined);
	// What the caller publishes waits.
	if (_isStarting()) return null;
	const loading = _loadPolicies();
	return loading && Promise.race([loading.catch(() => {}), /** @type {Promise<void>} */ (_policyLate)]);
}

/**
 * Resolve all deferred (lazy) cron/derived/effect/aggregate/room-action registrations.
 * Concurrent callers await one drain. A later registration starts a new drain.
 * @returns {Promise<true | undefined>} true when nothing was loaded, because the server is still starting
 */
export async function _resolveAllLazy() {
	if (_hmrReload !== null) {
		await _waitForHmrReload();
		if (_hmrReload !== null) return;
	}
	if (_isLazyResolved()) return;
	// What a visitor asks for waits for the end of init, before the modules with
	// policies are asked for: their import would run too early as well.
	const init = _isInitNeeded() ? _initPending() : null;
	if (init !== null) {
		if (_initNotice === null && _initHold !== null) {
			_initNotice = setTimer(_reportInitWait, _INIT_NOTICE_MS);
			_initNotice?.unref?.();
		}
		await init;
		return _resolveAllLazy();
	}
	if (_isStarting()) return true;
	// A module that fails or hangs keeps publishes refused, and other calls still run.
	const policies = _policiesSettled();
	if (policies !== null) {
		const generation = _policyGeneration;
		await policies;
		if (generation !== _policyGeneration) return _resolveAllLazy();
	}
	if (_lazyResolved) return;
	if (_lazyInitPromise) {
		await _lazyInitPromise;
		if (!_lazyResolved || _hmrReload !== null) return _resolveAllLazy();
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
	if (!_lazyResolved || _hmrReload !== null) return _resolveAllLazy();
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
export function _isLazyResolved() { return _lazyResolved && _hmrReload === null && !_policiesPending; }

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
