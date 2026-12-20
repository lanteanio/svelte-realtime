// @ts-check
import { _lazyQueue } from './state.js';
import { _validSegmentRe } from './validate.js';
import { setTimer, clearTimer } from '../shared/runtime.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { isNativeError } from 'node:util/types';

// Seam: the register fns _resolveAllLazy dispatches to live in server.js (and
// cron-engine for registerCron); injected at init.
let __registerCron, __register, __registerDerived, __registerEffect, __registerWebhookOut, __registerAggregate;
export function installLazy(seams) {
	__registerCron = seams.registerCron;
	__register = seams.register;
	__registerDerived = seams.registerDerived;
	__registerEffect = seams.registerEffect;
	__registerWebhookOut = seams.registerWebhookOut;
	__registerAggregate = seams.registerAggregate;
}

/** @type {Promise<void> | null} */
let _lazyInitPromise = null;

/** @type {boolean} Set to true once all lazy entries have been resolved */
let _lazyResolved = false;
export let _lazyGeneration = 0;
/** @type {{ queue: any[], index: number, promise: Promise<any> | null } | null} */
let _activeQueue = null;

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
	if (existing >= 0) _lazyQueue[existing] = entry;
	else _lazyQueue.push(entry);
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
	if (_lazyInitPromise) {
		await _lazyInitPromise;
		if (!_isLazyResolved()) return _resolveAllLazy();
		return;
	}
	if (_lazyQueue.length === 0) { _lazyResolved = true; return; }
	const generation = _lazyGeneration;
	const loading = Promise.resolve().then(async () => {
		if (generation !== _lazyGeneration) return;
		const queue = _lazyQueue.splice(0);
		/** @type {{ queue: any[], index: number, promise: Promise<any> | null }} */
		const active = { queue, index: 0, promise: null };
		_activeQueue = active;
		for (; active.index < queue.length || _lazyQueue.length > 0; active.index++) {
			if (generation !== _lazyGeneration) return;
			if (active.index === queue.length) queue.push(..._lazyQueue.splice(0));
			const { type, path, loader } = queue[active.index];
			try {
				active.promise = Promise.resolve(loader());
				const fn = await active.promise;
				if (generation !== _lazyGeneration) return;
				if (!fn) continue;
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
			} catch (err) {
				if (generation !== _lazyGeneration) return;
				emitRuntimeFailure({
					component: 'server.lazy', event: 'lazy.registration.failed', severity: 'error',
					message: realtimeErrorMessage(REALTIME_ERROR_IDS.LAZY_REGISTRATION, ' a live module.')
				}, { path, error: err });
			} finally { active.promise = null; }
		}
		if (generation !== _lazyGeneration) return;
		if (_activeQueue === active) _activeQueue = null;
		_lazyInitPromise = null;
		_lazyResolved = true;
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

/** Capture queued declarations and the uncommitted tail of an active drain. */
export function _snapshotLazyQueue() {
	const active = _activeQueue;
	const pending = active ? active.queue.slice(active.index) : [];
	if (active?.promise && pending.length) {
		const promise = active.promise;
		pending[0] = { ...pending[0], loader: () => promise };
	}
	return [...pending, ..._lazyQueue];
}

/** Reset lazy init state for HMR teardown (staying _prepareHmr cannot assign imported bindings). */
export function _resetLazy() {
	_lazyGeneration++;
	_activeQueue = null;
	_lazyResolved = false;
	_lazyInitPromise = null;
}
