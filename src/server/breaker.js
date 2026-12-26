// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { LiveError } from './live-error.js';
import { LIVE_ERROR_BRAND, hasErrorBrand } from '../shared/error-brand.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { clearTimer, randomFloat, setTimer, wallEpoch } from '../shared/runtime.js';
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { _copyUploadMeta, _handlerOf, _isOwnLayer, _markLayer } from './stream-declaration.js';
import { _assertPlainOption, _dropResult, _plainValue } from './plain-value.js';
import { _RPC_DISCONNECTED, _RPC_DEADLINE, _watchRpcDeadline, _unwatchRpcDeadline, rpcTick } from './rpc-admission.js';

/**
 * Only these typed replies indicate failure of the protected operation.
 * A handler may use TIMEOUT for an unanswered push to another client.
 * BreakerAttempt accounts for the RPC's own deadline separately.
 * Realtime itself no longer uses SERVICE_UNAVAILABLE and INTERNAL, but an
 * application or a store may.
 */
const _FAILURE_CODES = new Set([
	'SERVICE_UNAVAILABLE',
	'INTERNAL_ERROR',
	'INTERNAL',
	'LOCK_EXECUTION_TIMEOUT'
]);

/**
 * What open breakers threw. A breaker around another one counts these, unlike
 * the UNAVAILABLE of a server that stops or reloads.
 * @type {WeakSet<object>}
 */
const _openRefusals = new WeakSet();

/** @param {unknown} err */
function _isNeutralReply(err) {
	try {
		return (err instanceof LiveError || hasErrorBrand(err, LIVE_ERROR_BRAND))
			&& !_FAILURE_CODES.has(/** @type {LiveError} */ (err).code)
			&& !_openRefusals.has(/** @type {object} */ (err));
	} catch { return false; }
}

/**
 * Whether an upload ended before its handler did: the client cancelled, left
 * or broke a limit, or the upload ran out of time, which a slow client can
 * cause as well. A driver watching the signal then rejects with an error of
 * its own, which says nothing about the protected operation.
 * @param {any} ctx
 */
function _uploadEnded(ctx) {
	const signal = ctx?.upload && ctx.abortSignal;
	return signal?.aborted === true && _isNeutralReply(signal.reason);
}

/**
 * The loader run in progress. A breaker around the loader marks the run when it
 * answers with its fallback. One that the loader calls in its own body covers
 * only a part of the answer and marks nothing.
 * @typedef {{ fn: any, fallback: boolean, failure: { err: unknown } | null, own?: boolean, keepsError?: boolean, entered?: any[], outer?: LoaderRun, breaker?: any, answer?: any }} LoaderRun
 * @type {AsyncLocalStorage<LoaderRun>}
 */
const _loaderRun = new AsyncLocalStorage();

/**
 * The run handed to `breaker`, which is called next, in the same turn. Most
 * calls then need no async storage.
 * @type {LoaderRun | undefined}
 */
let _direct;

/**
 * With `own` the walk ends at a function an application put in between: what
 * that function did belongs to the answer, whatever a breaker inside it said.
 * @param {any} fn @param {(layer: any) => boolean} test @param {boolean} [own]
 */
function _someLayer(fn, test, own) {
	for (let layer = fn, depth = 0; typeof layer === 'function' && depth < 16; layer = layer.__wrappedFn, depth++) {
		if (own && !_isOwnLayer(layer)) return false;
		if (test(layer)) return true;
	}
	return false;
}

/** @param {any} layer */
const _answersFallback = (layer) => layer.__breakerFallback === true;

/**
 * Start tracking one run of a loader, or return null when no breaker with a
 * fallback wraps it. `failure` is set when the loader itself ran and failed.
 * @param {any} fn
 * @returns {LoaderRun | null}
 */
export function _trackFallback(fn) {
	return _canFallBack(fn) ? { fn, fallback: false, failure: null } : null;
}

/**
 * @param {LoaderRun | null} run
 * @param {Function} call
 * @param {...any} args
 */
export function _runTracked(run, call, ...args) {
	return run ? _loaderRun.run(run, /** @type {any} */ (call), ...args) : call(...args);
}

/**
 * The run, if `layer` belongs to its function and runs for the first time.
 * From then on the handler can call the same layer again for a part of its
 * answer, which says nothing about the answer itself.
 * @param {LoaderRun | undefined} run @param {any} layer @param {(layer: any) => boolean} test
 */
function _enter(run, layer, test) {
	if (!run || run.entered?.includes(layer) || !_someLayer(run.fn, test, run.own)) return undefined;
	(run.entered ??= []).push(layer);
	return run;
}

/**
 * `_enter` for the run in progress. The breaker the handed-over run is meant
 * for takes it away, so whatever starts inside that breaker finds its own run.
 * @param {any} breaker
 */
function _enterCurrent(breaker) {
	const handed = _direct;
	if (handed?.breaker !== breaker) return _enter(_loaderRun.getStore(), breaker, (layer) => _handlerOf(layer) === breaker);
	_direct = undefined;
	return handed;
}

/** Whether a breaker with a fallback wraps `fn`. @param {any} fn @param {boolean} [own] see _someLayer */
export const _canFallBack = (fn, own) => _someLayer(fn, _answersFallback, own);

/**
 * The breaker to call for `fn` when it is the only one with a fallback.
 * @param {any} fn @returns {any}
 */
export function _onlyFallback(fn) {
	const breaker = _isOwnLayer(fn) ? _handlerOf(fn) : undefined;
	return typeof breaker?.__breakerRewrap === 'function' && breaker.__breakerFallback && !_canFallBack(breaker.__wrappedFn, true) ? breaker : undefined;
}

/** The run in progress, if its answer is the one of `fn`. @param {LoaderRun | undefined} run @param {any} fn */
const _outerRun = (run, fn) => run?.fn === fn ? undefined : _enter(run, fn, (layer) => layer === fn);

/**
 * Call `fn` for a caller that must tell its result from a fallback. Await
 * `answer` and then read `fallback`.
 * @param {any} fn @param {any} ctx @param {any[]} args @param {any} breaker see _onlyFallback
 * @returns {LoaderRun}
 */
export function _callTracked(fn, ctx, args, breaker) {
	const store = _loaderRun.getStore();
	const outer = store && _outerRun(store, fn);
	/** @type {LoaderRun} */
	const run = { fn, fallback: false, failure: null, own: true, keepsError: !outer || outer.keepsError, entered: undefined, outer, breaker, answer: undefined };
	if (breaker && !store) {
		_direct = run;
		run.answer = breaker(ctx, ...args);
	} else run.answer = _loaderRun.run(run, fn, ctx, ...args);
	return run;
}

/** A stream that loads through such a caller learns of the fallback too. @param {LoaderRun} run */
export function _passOn({ outer, failure }) {
	if (!outer) return;
	outer.fallback = true;
	outer.failure ??= failure;
}

/** The same for a caller that got the fallback of a call of `fn` it waited for. @param {any} fn */
export function _passOnShared(fn) {
	const outer = _outerRun(_loaderRun.getStore(), fn);
	if (outer) outer.fallback = true;
}

/**
 * Whether a failed background run is worth repeating: its loader has a fallback
 * and the breaker counts this failure. A refusal by the application stands.
 * @param {any} fn @param {unknown} err
 */
export function _retriesFailure(fn, err) {
	return !_isNeutralReply(err) && _canFallBack(fn);
}

/**
 * Repeat a background run whose answer the breaker held back: after 1.5 to 3
 * seconds first, later each time, and at most 30 seconds apart.
 * @param {{ retryTimer: any, retries: number }} holder
 * @param {() => void} run
 */
export function _scheduleRetry(holder, run) {
	_cancelRetry(holder);
	const delay = Math.min(1500 * 2 ** holder.retries++, 15000);
	holder.retryTimer = setTimer(() => {
		holder.retryTimer = null;
		run();
	}, delay + delay * randomFloat());
	holder.retryTimer?.unref?.();
}

/** @param {any} cb */
function _isOpen(cb) {
	try { return cb.isHealthy === false || (typeof cb.isOpen === 'function' && _plainValue(cb.isOpen(), 'live.breaker: isOpen') === true); }
	catch { return false; }
}

/** @param {{ retryTimer: any }} holder */
export function _cancelRetry(holder) {
	if (holder.retryTimer === null) return;
	clearTimer(holder.retryTimer);
	holder.retryTimer = null;
}

/** @param {any} cb @param {any} release @param {boolean} admittedHealthy */
function _releaseNeutral(cb, release, admittedHealthy) {
	if (typeof release === 'function') {
		try { _dropResult(release()); } catch { /* neutral release must not mask the caller error */ }
		return true;
	}
	if (admittedHealthy) return true;
	try { return cb.isHealthy === true; } catch { return false; }
}

// A probeTimeout can close a probing window before the RPC deadline. A
// later probe may already be running, so checking state at settlement alone
// cannot distinguish them. Share one listener across the window's probes.
const _probeWindows = new WeakMap();

/** @param {any} cb */
function _observeProbe(cb) {
	try {
		if (cb.state !== 'probing' || typeof cb.subscribe !== 'function') return null;
		let window = _probeWindows.get(cb);
		if (!window) {
			window = { pending: 0, closed: false, stop: null };
			window.stop = cb.subscribe((_from, to, key) => {
				// Another probe's success leaves pending siblings accountable.
				// Once broken, no old probe can affect the next probing window.
				if (to !== 'broken' || key) return;
				window.closed = true;
				_probeWindows.delete(cb);
				window.stop();
			});
			_probeWindows.set(cb, window);
		}
		window.pending++;
		return window;
	} catch { return null; } // State observation is optional for custom breakers.
}

// A signal reader may still reject with its driver's abort error this turn.
// Admission must observe its deadline even inside a synchronous abort listener.
/** @type {Map<object, Set<BreakerAttempt>>} */
const _pending = new Map();
/** @param {any} cb */
function _flushDue(cb) {
	if (!_pending.size) return;
	const attempts = _pending.get(cb);
	if (attempts) for (const attempt of attempts) attempt.expire();
}

class BreakerAttempt {
	/** @param {{ tick: number, signalRead: boolean, close: { tick: number } }} deadline
	 * @param {any} cb @param {any} [release] @param {boolean} [admittedHealthy] */
	constructor(deadline, cb, release, admittedHealthy) {
		this.deadline = deadline;
		this.cb = cb;
		this.release = release;
		this.admittedHealthy = admittedHealthy;
		this.probe = _observeProbe(cb);
		this.done = false;
		if (deadline.tick <= rpcTick) this.expire();
		else _watchRpcDeadline(deadline.tick, this);
	}

	deferForAbort() {
		if (!this.deadline.signalRead) return false;
		let attempts = _pending.get(this.cb);
		if (!attempts) _pending.set(this.cb, attempts = new Set());
		attempts.add(this);
		return true;
	}

	// Whichever path wins retires the attempt. A probe whose own window
	// has already ended cannot deliver a verdict to a newer one.
	take() {
		if (this.done) return false;
		this.done = true;
		const probe = this.probe;
		if (!probe) return true;
		if (probe.closed) return false;
		if (--probe.pending === 0) {
			_probeWindows.delete(this.cb);
			try { probe.stop(); } catch {}
		}
		return true;
	}

	/** @param {unknown} [err] */
	expire(err) {
		const attempts = _pending.get(this.cb);
		if (attempts?.delete(this) && !attempts.size) _pending.delete(this.cb);
		if (!this.take()) return;
		try {
			// Legacy isOpen breakers have no admission snapshot or neutral verdict.
			// A disconnect earlier than the deadline wins even for stalled work.
			// A close during deadline abort listeners cannot undo that deadline.
			if (this.admittedHealthy !== undefined && this.deadline.close.tick < this.deadline.tick
				&& _releaseNeutral(this.cb, this.release, this.admittedHealthy)) return;
			_dropResult(this.cb.failure?.(err ?? new LiveError('TIMEOUT', 'The call passed its deadline')));
		} catch { /* A custom breaker must not interrupt the shared deadline tick. */ }
	}

	/** @param {unknown} [err] */
	settle(err) {
		if (this.deadline.tick <= rpcTick) {
			this.expire(err);
			return false;
		}
		_unwatchRpcDeadline(this.deadline.tick, this);
		return this.take();
	}
}

/** @param {any} ctx @param {any} cb @param {any} [release] @param {boolean} [admittedHealthy] */
function _watchAttempt(ctx, cb, release, admittedHealthy) {
	const deadline = ctx?.[_RPC_DEADLINE];
	return deadline ? new BreakerAttempt(deadline, cb, release, admittedHealthy) : null;
}

// Seams: _copyStreamMeta (copies stream registration metadata onto a wrapper)
// and _scopedLoaderChecks (the live.scoped layers of a wrapper chain) stay in
// server.js, where several live.* families share them; breaker reaches them
// through this, set at init (mirrors installSmooth).
let _copyStreamMeta;
let _scopedLoaderChecks;
export function installBreaker(seams) {
	_copyStreamMeta = seams.copyStreamMeta;
	_scopedLoaderChecks = seams.scopedLoaderChecks;
}

/**
 * Wrap a stream initFn call with a circuit breaker.
 * When the breaker is open, returns the fallback value or throws UNAVAILABLE.
 *
 * Wrappers run in the order they are declared, so a `live.scoped` predicate
 * inside the breaker would run after the breaker admitted the call: its
 * refusal would be a breaker failure, and an open breaker would answer the
 * refused caller with the fallback. A `live.scoped` layer anywhere in the
 * chain of `fn` is therefore refused at declaration; the predicate goes
 * outside, `live.scoped(predicate, live.breaker(options, fn))`.
 *
 * @param {{ breaker: any, name?: string, fallback?: any }} options
 * @param {Function} fn - The stream initFn
 * @returns {Function}
 */
export const _breakerRegister = function breaker(options, fn) {
	const { breaker: cb, fallback } = options ?? {};
	const usesGuard = typeof cb?.guard === 'function';
	if (!usesGuard && typeof cb?.isOpen !== 'function') {
		throw new LiveError('VALIDATION', '[svelte-realtime] live.breaker({ breaker }, fn) expects an options object with a breaker that provides guard() or isOpen()');
	}
	if (typeof fn !== 'function') throw new TypeError('[svelte-realtime] live.breaker({ breaker }, fn) expects a function as the second argument');
	if (usesGuard) _assertPlainOption(cb.guard, 'live.breaker: guard', 'Keep the state of the breaker up to date in the background.');
	else _assertPlainOption(cb.isOpen, 'live.breaker: isOpen', 'Keep the state of the breaker up to date in the background.');
	const name = typeof options.name === 'string' ? options.name.trim().slice(0, 120) || 'unnamed' : 'unnamed';
	// A window stream gets a live.scoped layer only from a live.scoped around
	// its aggregate, and every wrapper that carries the windows records the
	// root it wraps, so this walk also finds the windows' predicates.
	if (_scopedLoaderChecks(fn).length > 0) {
		throw new LiveError(
			realtimeErrorCode(REALTIME_ERROR_IDS.BREAKER_AROUND_SCOPED),
			realtimeErrorMessage(REALTIME_ERROR_IDS.BREAKER_AROUND_SCOPED, ' (breaker "' + name + '"): declare the predicate outside it, live.scoped(predicate, live.breaker(options, fn))')
		);
	}
	let openReported = false;
	/** @param {LoaderRun | undefined} run */
	const refused = (run) => {
		if (!openReported) {
			openReported = true;
			try {
				emitOperationalEvent({
					source: 'svelte-realtime', component: 'server.breaker', event: 'breaker.open',
					severity: 'warn', dataClass: 'operational',
					message: 'A circuit breaker refused an operation.',
					attributes: { name, state: 'open', openObservedAt: wallEpoch() }
				});
			} catch { /* Observability must not prevent the availability response. */ }
		}
		if (fallback !== undefined) {
			if (run) run.fallback = true;
			return typeof fallback === 'function' ? fallback() : fallback;
		}
		const refusal = new LiveError('UNAVAILABLE', 'Service is temporarily unavailable, try again shortly');
		_openRefusals.add(refusal);
		throw refusal;
	};
	/** @param {Function} wrapper */
	const enter = (wrapper) => fallback === undefined ? undefined
		: _enterCurrent(wrapper);
	/**
	 * A load that fails and leaves the breaker open, such as a probe, gets the
	 * same answer as the next one. A plain call keeps its error.
	 * @param {LoaderRun | undefined} run @param {unknown} err
	 */
	const failed = (run, err) => {
		if (!run || run.keepsError || !_isOpen(cb)) throw err;
		run.failure = { err };
		return refused(run);
	};
	// Select the stable breaker API once, outside the operation hot path.
	/** @param {Function} target */
	const makeWrapper = (target) => usesGuard ? async function breakerWrapper(ctx, ...args) {
		const run = enter(breakerWrapper);
		_flushDue(cb);
		let release;
		try { release = _plainValue(cb.guard(), 'live.breaker: guard'); }
		catch (err) {
			if (err?.name !== 'CircuitBrokenError') throw err;
			return refused(run);
		}
		// Breakers whose guard() returns no release function cannot return a
		// spent probe slot; snapshot whether admission happened while healthy
		// so a caller refusal never counts against a healthy breaker or aborts
		// another caller's later probe.
		let admittedHealthy = false;
		if (typeof release !== 'function') {
			try { admittedHealthy = cb.isHealthy === true; } catch { admittedHealthy = false; }
		}
		openReported = false;
		const attempt = _watchAttempt(ctx, cb, release, admittedHealthy);
		try {
			const result = await (args.length === 0 ? target(ctx) : target(ctx, ...args));
			if (attempt && !attempt.settle()) return result;
			// A handler that gave up on an ended upload returns without a verdict too.
			if (cb.success && !(_uploadEnded(ctx) && _releaseNeutral(cb, release, admittedHealthy))) _dropResult(cb.success());
			return result;
		} catch (err) {
			if (attempt && !attempt.settle(err)) throw err;
			if ((ctx?.[_RPC_DISCONNECTED] || _isNeutralReply(err) || _uploadEnded(ctx)) && _releaseNeutral(cb, release, admittedHealthy)) throw err;
			if (cb.failure) _dropResult(cb.failure(err));
			return failed(run, err);
		}
	} : async function legacyBreakerWrapper(ctx, ...args) {
		const run = enter(legacyBreakerWrapper);
		_flushDue(cb);
		if (cb.isOpen && _plainValue(cb.isOpen(), 'live.breaker: isOpen')) return refused(run);
		openReported = false;
		const attempt = _watchAttempt(ctx, cb);
		try {
			const result = await (args.length === 0 ? target(ctx) : target(ctx, ...args));
			if (attempt && !attempt.settle()) return result;
			if (cb.success) _dropResult(cb.success());
			return result;
		} catch (err) {
			if (attempt && !attempt.settle(err)) throw err;
			if (cb.failure) _dropResult(cb.failure(err));
			return failed(run, err);
		}
	};
	const wrapper = makeWrapper(fn);
	_copyStreamMeta(wrapper, fn);
	_copyUploadMeta(wrapper, fn);
	// Mark plain-callback breaker exports as live endpoints (matching live.scoped)
	// so createTestEnv() and dev direct-load register them.
	/** @type {any} */ (wrapper).__isLive = true;
	// Chain walkers (route options, rate-limit and idempotency paths,
	// deprecation and volatile markers) see through the breaker.
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	/** @type {any} */ (wrapper).__breakerRewrap = makeWrapper;
	/** @type {any} */ (wrapper).__breakerFallback = fallback !== undefined;
	_markLayer(wrapper);
	if (/** @type {any} */ (fn)?.__isAggregate && /** @type {any} */ (fn).__windowStreams) {
		/** @type {Record<string, Function>} */
		const wrappedWindows = {};
		for (const [wn, winFn] of Object.entries(/** @type {any} */ (fn).__windowStreams)) {
			wrappedWindows[wn] = _breakerRegister(options, /** @type {Function} */ (winFn));
		}
		/** @type {any} */ (wrapper).__windowStreams = wrappedWindows;
	}
	return wrapper;
};
