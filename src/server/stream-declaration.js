// @ts-check
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { LiveError } from './live-error.js';

// Path-aware wrappers close over their own registration. A second export
// needs its own callable even when both share one configured wrapper.
export const ROUTE_WRAPPER = Symbol.for('svelte-realtime.route-wrapper');

/** @param {unknown} merge @param {string} declaration */
export function _assertMergeStrategy(merge, declaration) {
	if (merge !== 'crud' && merge !== 'latest' && merge !== 'set' && merge !== 'presence' && merge !== 'cursor') {
		throw new TypeError('[svelte-realtime] ' + declaration + ' merge must be one of crud, latest, set, presence, cursor');
	}
}

/**
 * Report whether `fn` is itself a stream/realtime primitive (including
 * object-shaped primitives such as `live.room`, `live.multiplayer`, `live.doc`,
 * `live.smooth`, and lazy registry wrappers) or wraps one along its
 * `__wrappedFn` chain. Passing a stream or realtime primitive as another
 * stream's loader would overwrite or drop its access filter and lifecycle hooks.
 *
 * @param {any} fn
 * @returns {boolean}
 */
export function _hasNestedStream(fn) {
	const seen = new Set();
	for (let f = /** @type {any} */ (fn); (typeof f === 'function' || (typeof f === 'object' && f !== null)) && !seen.has(f); f = f.__wrappedFn) {
		seen.add(f);
		if (
			f.__isStream === true ||
			f.__isAggregate === true ||
			f.__isRoom === true ||
			f.__isMultiplayer === true ||
			f.__isDoc === true ||
			f.__isSmooth === true ||
			f.__lazy === true
		) return true;
	}
	return false;
}

/** @param {string} wrapper @param {any} fn */
export function _assertRpcWrapperTarget(wrapper, fn) {
	if (!_hasNestedStream(fn)) return;
	_throwRpcWrapperOrder(wrapper);
}

/** @param {string} declaration @param {any} loader */
export function _assertStreamLoaderTransport(declaration, loader) {
	if (loader?.__isBinary === true || loader?.__isUpload === true) _throwRpcWrapperOrder(declaration);
}

/**
 * Copy upload endpoint metadata onto an enclosing wrapper so upload dispatch,
 * introspection, route cloning, and stream-loader checks recognize wrapped
 * `live.upload()` handlers.
 *
 * @param {any} wrapper
 * @param {any} fn
 */
export function _copyUploadMeta(wrapper, fn) {
	if (fn?.__isUpload === true) {
		wrapper.__isUpload = true;
		wrapper.__uploadOptions = fn.__uploadOptions;
	}
}

/** @param {string} declaration */
function _throwRpcWrapperOrder(declaration) {
	throw new LiveError(
		realtimeErrorCode(REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER),
		realtimeErrorMessage(REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER, ' (' + declaration + ')')
	);
}
