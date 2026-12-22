// @ts-check
import { REALTIME_ERROR_IDS, realtimeErrorCode, realtimeErrorMessage } from '../error-registry.js';
import { LiveError } from './live-error.js';

// Each of the library's own functions shows itself under one of these, so the
// function behind an application's proxy or copy can still be found. They are
// configurable: a read-only one would make reading it throw on a proxy that
// answers something else for unknown symbols.
export const ROUTE_WRAPPER = Symbol.for('svelte-realtime.route-wrapper');
export const HANDLER = Symbol('svelte-realtime.handler');

// What the library knows about its functions is kept here and not on them. A
// proxy or a copy can show every property, and an application can overwrite it.
/** @type {WeakMap<Function, { bind: (fn: any) => any, inner: any }>} */
const _routeWrappers = new WeakMap();
/**
 * When each of these wrappers was made, how many there were when the live
 * module of an export began to run, and which wrappers have the name that calls
 * from other routes go by. Shared by all copies of the library.
 * @type {{ count: number, at: WeakMap<Function, number>, begun: WeakMap<Function, number>, named: WeakSet<Function> }}
 */
export const _made = /** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.wrappers-made')] ??= { count: 0, at: new WeakMap(), begun: new WeakMap(), named: new WeakSet() };
/** @type {WeakMap<Function, { handler: any, source: any }>} */
const _exports = new WeakMap();

/**
 * Path-aware wrappers close over their own registration. A second export needs
 * its own callable even when both share one configured wrapper, so remember how
 * `bind` makes `wrapper` around `inner`.
 * @param {any} wrapper @param {(fn: any) => any} bind @param {any} inner
 */
export function _setRouteWrapper(wrapper, bind, inner) {
	_routeWrappers.set(wrapper, { bind, inner });
	_made.at.set(wrapper, ++_made.count);
	Object.defineProperty(wrapper, ROUTE_WRAPPER, { value: wrapper, configurable: true });
}

/**
 * The rate limit that `layer` is, or that an application's proxy or copy of
 * one shows, if it goes by the name of its route.
 * @param {any} layer
 */
export function _routeLimit(layer) {
	const limit = layer[ROUTE_WRAPPER];
	return limit?.__isRateLimited && !limit.__hasOwnName ? limit : undefined;
}

/**
 * The name for the `nth` of several wrappers that must not meet under one
 * name. The first keeps the plain one.
 * @param {string} path @param {number} nth
 */
export const _nthName = (path, nth) => (nth > 1 ? path + '//' + nth : path);

/** @param {any} fn */
export const _routeWrapperOf = fn => _routeWrappers.get(fn);

/** The wrapper behind an application's proxy or copy. @param {any} fn */
export const _shownRouteWrapper = fn => _routeWrappers.has(fn[ROUTE_WRAPPER]) ? fn[ROUTE_WRAPPER] : undefined;

/** @param {any} fn @param {any} handler the function dispatch calls @param {any} source the declared function */
export function _setExport(fn, handler, source) {
	_exports.set(fn, { handler, source });
	if (_layers.has(source)) _layers.add(fn);
	Object.defineProperty(fn, HANDLER, { value: fn, configurable: true });
}

/** @param {any} fn */
export const _exportOf = fn => _exports.get(fn);

/**
 * The function to call for an export. The library's own export only passes a
 * call on, so dispatch calls the handler behind it. A proxy, a mock or a
 * wrapper that an application puts around an export is called itself.
 * @param {any} fn
 * @returns {any}
 */
export const _handlerOf = fn => _exports.get(fn)?.handler ?? fn;

// Shared by all copies of the library in the process: a live module can load
// another copy than the one that registers it.
/** @type {WeakSet<Function>} */
const _layers = /** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.layers')] ??= new WeakSet();

/** Mark a wrapper that the library may open to call the function inside. @param {any} wrapper */
export function _markLayer(wrapper) {
	_layers.add(wrapper);
}

/**
 * Whether `fn` is such a wrapper, or the library's export of one. A proxy, a
 * copy or an inheriting function that an application puts around a wrapper
 * shows the same marks, but opening it would skip what the application does.
 * @param {any} fn
 */
export function _isOwnLayer(fn) {
	return _layers.has(fn);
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
