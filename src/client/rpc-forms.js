// @ts-check
// `with()` and `createOptimistic()` of a function in `$live`. A build brings
// them to the pages that name one of them (src/vite/stream-parts.js), every
// other import has them through rpc-forms-default.js.
import { microtask, now, setTimer, clearTimer } from '../client-runtime.js';
import { _getTimeout } from './connection.js';
import { clientState, pending, _dedupMap } from './internal-state.js';
import { _storeAgain } from './offline.js';
import { _armTimeout, _buildDedupKey, _invalidArgs, _sendRpc, _serializeArgs, _slept, _takeStarted, _timedOut, _warnCoalesceOnce } from './rpc.js';
import { callForms } from './stream-page-parts.js';

// The plugin inlines this guard before bundling so dependency prebundles
// and production builds agree. Direct imports keep the default queue.
// @ts-ignore defined by the build or absent from an untransformed client
const _OFFLINE_BUILD = typeof __SVELTE_REALTIME_OFFLINE__ === 'undefined' || __SVELTE_REALTIME_OFFLINE__ !== false;

/**
 * The time limits of a queued call, if its callers differ in them, with what
 * ends the wait of each.
 * @type {WeakMap<object, Map<number, (e: any) => void>>}
 */
const _queuedLimits = /* @__PURE__ */ new WeakMap();

/**
 * The promise for one more caller of a call made in this turn. Callers with the
 * same time limit share one. The others are in one flat list, so that the answer
 * reaches the last caller as directly as the first.
 * @param {string} path
 * @param {{ promise: Promise<any>, started: any, timeout: number, callers?: Map<number, any> }} shared
 * @param {number} timeout
 */
function _shareCall(path, shared, timeout) {
	const { promise, started } = shared;
	const entry = _OFFLINE_BUILD && started?.queuedAt ? started : pending.get(started);
	if (!entry || entry.settled || timeout === shared.timeout) return promise;
	let { callers } = shared;
	if (!callers) {
		const list = callers = shared.callers = new Map();
		if (_OFFLINE_BUILD && entry === started) {
			_queuedLimits.set(entry, new Map([[shared.timeout, entry.reject]]));
			entry.timeout = shared.timeout;
		}
		for (const end of ['resolve', 'reject']) {
			const first = entry[end];
			entry[end] = (/** @type {any} */ value) => {
				first(value);
				for (const caller of list.values()) {
					clearTimer(caller.timer);
					caller[end](value);
				}
			};
		}
	}
	let caller = callers.get(timeout);
	if (!caller) {
		/** @type {any} */
		const added = caller = {};
		callers.set(timeout, added);
		added.promise = new Promise((resolve, reject) => {
			added.resolve = resolve;
			added.reject = reject;
		});
		if (_OFFLINE_BUILD && entry === started) {
			_queuedLimits.get(entry)?.set(timeout, added.reject);
			if (timeout > entry.timeout) {
				// The request waits for the longest of them. Stored once for the turn.
				if (entry.timeout === shared.timeout) microtask(() => { void _storeAgain(entry); });
				entry.timeout = timeout;
			}
		} else {
			entry.others++;
			added.timer = _armTimeout(path, started, timeout, added.reject);
		}
	}
	return caller.promise;
}

/**
 * @internal A queued call was just sent. A caller whose time limit is shorter than
 * that of the request stops waiting at its own; the call itself goes on.
 * @param {any} entry
 * @returns {(() => void) | undefined} what to call once the request has ended
 */
export function _startCallerLimits(entry) {
	const limits = _queuedLimits.get(entry);
	if (!limits) return undefined;
	const since = now();
	/** @type {any[]} */
	const timers = [];
	for (const [timeout, reject] of limits) {
		if (timeout < entry.timeout) timers.push(setTimer(() => {
			// After a device sleep the call goes up again, and its time starts over.
			if (!_slept(since, timeout)) reject(_timedOut(entry.path, timeout));
		}, timeout));
	}
	return () => timers.forEach(clearTimer);
}

/**
 * `rpc.with(opts)`, see rpc.js.
 * @param {any} rpcCall @param {string} path @param {{ timeout?: number } | undefined} defaults @param {string} textPrefix
 * @param {{ idempotencyKey?: string, timeout?: number }} opts
 */
function withOptions(rpcCall, path, defaults, textPrefix, opts) {
	const idempotencyKey = opts && opts.idempotencyKey;
	if (!idempotencyKey && !opts?.timeout) return rpcCall;
	const timeout = opts?.timeout ?? defaults?.timeout;
	return function withCall(...args) {
		let serialized;
		try { serialized = _serializeArgs(args, path); }
		catch (cause) { return _invalidArgs(path, args, cause); }
		// Dedup only when an idempotency key is bound, and only the same
		// arguments: another payload has its own answer.
		if (!clientState.batchCollector && idempotencyKey) {
			const dedupKey = _buildDedupKey(path + '\0K' + idempotencyKey, args, serialized);
			const existing = _dedupMap.get(dedupKey);
			if (existing) {
				_warnCoalesceOnce(path);
				return _shareCall(path, existing, timeout || _getTimeout());
			}
			_takeStarted();
			const promise = _sendRpc(path, args, idempotencyKey, timeout, undefined, true, serialized, textPrefix);
			_dedupMap.set(dedupKey, { promise, started: _takeStarted(), timeout: timeout || _getTimeout() });
			microtask(() => _dedupMap.delete(dedupKey));
			return promise;
		}
		return _sendRpc(path, args, idempotencyKey, timeout, undefined, true, serialized, textPrefix);
	};
}

/**
 * `rpc.createOptimistic(...args)`, see rpc.js.
 * @param {any} rpcCall @param {any[]} args
 */
function createOptimistic(rpcCall, args) {
	const [store, callArgsOrChange, optimisticChange] = args;
	if (!store || typeof store.mutate !== 'function') {
		throw new Error('[svelte-realtime] createOptimistic: first argument must be a stream store with a .mutate() method');
	}
	// Curry detection: 2 args means (store, change), return a callable.
	if (args.length === 2) {
		const change = callArgsOrChange;
		if (change == null) {
			throw new Error('[svelte-realtime] createOptimistic: optimisticChange is required (use { event, data } or (current, args) => newValue)');
		}
		return function curriedCreateOptimistic(...callArgs) {
			const wrapped = typeof change === 'function'
				? /** @param {any} current */ (current) => /** @type {any} */ (change)(current, callArgs)
				: change;
			return store.mutate(() => rpcCall(...callArgs), wrapped);
		};
	}
	// Direct form: (store, callArgs, change)
	const callArgs = callArgsOrChange;
	if (!Array.isArray(callArgs)) {
		throw new Error('[svelte-realtime] createOptimistic: callArgs must be an array (got ' + (callArgs === null ? 'null' : typeof callArgs) + ')');
	}
	if (optimisticChange == null) {
		throw new Error('[svelte-realtime] createOptimistic: optimisticChange is required (use { event, data } or (current, args) => newValue)');
	}
	const wrapped = typeof optimisticChange === 'function'
		? (current) => optimisticChange(current, callArgs)
		: optimisticChange;
	return store.mutate(() => rpcCall(...callArgs), wrapped);
}

/** Bring this part to the functions of a page, see stream-page-parts.js. @internal */
export function __addForms() {
	callForms.with = withOptions;
	callForms.createOptimistic = createOptimistic;
}
