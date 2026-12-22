// @ts-check
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { LiveError } from './live-error.js';

// Path-aware wrappers close over their own registration. A second export
// needs its own callable even when both share one configured wrapper.
export const ROUTE_WRAPPER = Symbol.for('svelte-realtime.route-wrapper');

export const HANDLER = Symbol('svelte-realtime.handler');

// An application's proxy or copy can show everything a library function has,
// and a proxy can name itself as the owner of it. What only the library's own
// function may do is therefore decided without asking the function: by this
// set, which two copies of the library share, and by a private field below.
/** @type {WeakSet<Function>} */
const _routeWrappers = /** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.route-wrappers')] ??= new WeakSet();

/** Whether the library made this very function as a path-aware wrapper. @param {any} fn */
export const _isRouteWrapper = fn => _routeWrappers.has(fn);

// Both entries are configurable: a read-only one would make reading it throw
// on an application's proxy that answers something else for unknown symbols.
/** @param {any} wrapper @param {(fn: any) => any} bind */
export function _setRouteWrapper(wrapper, bind) {
	_routeWrappers.add(wrapper);
	Object.defineProperty(wrapper, ROUTE_WRAPPER, { value: { owner: wrapper, bind }, configurable: true });
}

/**
 * The wrapper `fn` is, or the one it shows when it is a proxy or a copy that
 * an application put around a wrapper. `bind` makes the wrapper again around
 * another function.
 * @param {any} fn
 * @returns {{ owner: any, bind: (fn: any) => any } | undefined}
 */
export function _routeWrapperOf(fn) {
	return fn?.[ROUTE_WRAPPER];
}

/** What an export knows about itself, under `HANDLER`. */
export class ExportEntry {
	#owner;
	/** @param {any} owner @param {any} handler the function dispatch calls @param {any} source the declared function */
	constructor(owner, handler, source) {
		this.#owner = owner;
		this.handler = handler;
		this.source = source;
	}

	/** @param {any} entry @param {any} fn the function that showed the entry */
	static owns(entry, fn) {
		return typeof entry === 'object' && entry !== null && #owner in entry && entry.#owner === fn;
	}
}

/**
 * The function to call for an export. The library's own export only passes a
 * call on, so dispatch calls the handler behind it. A proxy, a mock or a
 * wrapper that an application puts around an export can show the export's
 * entry too; it is not the owner and is called itself.
 * @param {any} fn
 * @returns {any}
 */
export function _handlerOf(fn) {
	const entry = fn[HANDLER];
	return entry !== undefined && ExportEntry.owns(entry, fn) ? entry.handler : fn;
}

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
