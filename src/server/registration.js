// @ts-check
import { cronRegistry, registry, state } from './state.js';
import { LiveError } from './live-error.js';
import { _IS_DEV } from './env.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _made, _nthName, _routeLimit } from './stream-declaration.js';

// A wrapper can come from another copy of the library than the call. It has to
// find the route too, or its results would be shared with every other route.
export const CALL_PATH = Symbol.for('svelte-realtime.call-path');
export const CALL_HANDLER = Symbol.for('svelte-realtime.call-handler');
/** Set when the caller gets no reply, so a handler can settle without holding its permit. */
export const CALL_ONE_WAY = Symbol('svelte-realtime.call-one-way');
/** A handler property called with (ws, platform, args) when admission refuses a one-way call. */
export const ON_CALL_REFUSED = Symbol('svelte-realtime.on-call-refused');

/** How many wrappers existed when a context was built. */
export const CALL_BORN = Symbol('svelte-realtime.call-born');

let _wrappers = 0;
let _budgets = 0;

export const _wrapperCount = () => _wrappers;

/** @typedef {{ born: number, name: string, route: string | undefined, told: string }} WrapperState */

/** What one wrapper object remembers about itself. @returns {WrapperState} */
export function _wrapperState() {
	return { born: ++_wrappers, name: '', route: undefined, told: '' };
}

/**
 * Whether a wrapper was there before the call began. One that was not may be
 * made again by the next call.
 * @param {any} ctx @param {WrapperState} own
 */
const _isLasting = (ctx, own) => own.born <= ctx?.[CALL_BORN];

/** @param {string} helper @param {unknown} name */
export function _assertWrapperName(helper, name) {
	if (name !== undefined && (typeof name !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(name))) {
		throw new TypeError('[svelte-realtime] ' + helper + ': name must be 1 to 128 printable ASCII characters without spaces');
	}
}

/**
 * The namespace that registration gave a wrapper, or '' for a wrapper it could
 * not see, because an application's own function stands in front of it.
 *
 * An inner wrapper can be shared by multiple declarations. Use the actual
 * route when it owns this wrapper. A call from another route goes by the name
 * the wrapper got when its module ran, if it has one. A name that came with the
 * registration of a route would depend on what this process has loaded, and
 * stored results outlive it. A budget does not.
 *
 * Rate limits around each other are numbered from the outside in, or a short
 * window would use up a long one.
 * @param {any} ctx
 * @param {Function} wrapper
 * @param {string | undefined} registered
 * @returns {string}
 */
function _registeredPath(ctx, wrapper, registered) {
	const path = ctx?.[CALL_PATH];
	if (path && path !== registered) {
		// A registration may change while an outer wrapper is awaiting.
		let fn = ctx[CALL_HANDLER];
		for (let depth = 0, nth = 1; fn && depth < 10; depth++) {
			if (fn === wrapper) return fn.__isRateLimited ? _nthName(path, nth) : path;
			if (_routeLimit(fn)) nth++;
			fn = fn.__wrappedFn;
		}
	}
	return registered && (path === registered || _made.named.has(wrapper) || /** @type {any} */ (wrapper).__isRateLimited) ? registered : '';
}

/** The text of a wrapper's handler, also of a proxy or a function with a `toString` of its own. @param {any} wrapper @returns {string} */
const _sourceOf = wrapper => Function.prototype.toString.call(wrapper.__wrappedFn);

const _OWN_BUDGETS = 100;
/** @type {Map<string, Map<number, { name: string, own: number }>>} Shared budgets by handler source and size of the window. */
const _sources = new Map();

/**
 * The namespace of a rate budget. Budgets live in this process, so a wrapper
 * without a registered path is told apart by itself: two of them never meet,
 * and one that serves several routes, a guard or a middleware keeps one budget.
 * One that a call made would start afresh every time. It counts with all
 * others made around the same handler text, whatever route made them, because
 * a guard can make one for every route it protects. Windows of about the same
 * length count together, since one can be computed for each call. Others stay
 * apart: a short window would end the count of a long one. Past a hundred
 * around one handler text, wrappers are made while the server runs, such as one
 * for each connection. They count together too, or connecting again would renew
 * a budget and fill the table that all callers share.
 * @param {any} ctx
 * @param {Function} wrapper
 * @param {string | undefined} registered
 * @param {WrapperState} own
 * @param {number} windowMs
 */
export function _budgetPath(ctx, wrapper, registered, own, windowMs) {
	const path = _registeredPath(ctx, wrapper, registered);
	if (path) return path;
	if (own.name) return own.name;
	const source = _sourceOf(wrapper);
	let sizes = _sources.get(source);
	if (!sizes) _sources.set(source, sizes = new Map());
	const size = Math.floor(Math.log2(windowMs));
	let shared = sizes.get(size);
	if (!shared) sizes.set(size, shared = { name: '/' + ++_budgets, own: 0 });
	return own.name = _isLasting(ctx, own) && shared.own++ < _OWN_BUDGETS ? '/' + ++_budgets : shared.name;
}

/**
 * The namespace of stored results. A store can outlive this process and serve
 * others, so only a name that is the same everywhere will do: a wrapper
 * without a registered path goes below the route that runs it. The slash keeps
 * it apart from a wrapper the same route does own, which can be around this one
 * and hold its slot while this one asks.
 *
 * A second route is refused. Nothing tells a helper, which must not act twice
 * for one key, from a wrapper declared for two routes, whose results may not be
 * for the same callers.
 * @param {any} ctx
 * @param {Function} wrapper
 * @param {string | undefined} registered
 * @param {WrapperState} own
 */
export function _resultPath(ctx, wrapper, registered, own) {
	const path = _registeredPath(ctx, wrapper, registered);
	if (path) {
		// A route owns it, and a handler that called it has results of its own.
		if (own.route && !own.told && !_made.named.has(wrapper) && _isServed(own.route)) _reportNoName(path, own, 'several-routes');
		return path;
	}
	const route = ctx?.[CALL_PATH] || '';
	own.route ??= route;
	if (own.route !== route) {
		if (_isServed(own.route)) _refuseRoute(own, route);
		own.route = route;
	}
	if (route) return route + '/';
	if (!own.told) _reportNoRoute(wrapper, own);
	return '';
}

/** A reload or another test environment can take a route away. @param {string} route */
function _isServed(route) {
	const path = route.split('//')[0];
	return !path || registry.has(path) || cronRegistry.has(path);
}

/** @param {WrapperState} own @param {string} route */
function _refuseRoute(own, route) {
	if (own.told !== 'several-routes') _reportNoName(route, own, 'several-routes');
	const [first, second] = [own.route, route].map(path => (path ? `'${path}'` : 'a call without a route'));
	throw new Error(`[svelte-realtime] live.idempotent: ${first} and ${second} run the same wrapper. Set its name option to keep one set of results for both, or give each route a wrapper of its own.`);
}

/** @type {Set<string>} Handler sources reported without a route. */
const _noRoute = new Set();

/** Once per handler text: such a context does not say whether a call made the wrapper. @param {any} wrapper @param {WrapperState} own */
function _reportNoRoute(wrapper, own) {
	own.told = 'no-route';
	const source = _sourceOf(wrapper);
	if (_noRoute.has(source)) return;
	_noRoute.add(source);
	_reportNoName(undefined, own, 'no-route');
}

const _RESULTS_CAP = 1000;
/** @type {Map<string, { own: WrapperState, store: object, revision: number }>} */
const _resultOwners = new Map();

/**
 * Report two wrappers that meet in one stored result. Only in development: a
 * key can hold user data, which must not outlive an erasure for a diagnostic.
 * @param {any} ctx
 * @param {string} key
 * @param {WrapperState} own
 * @param {object} store
 */
export function _checkResultOwner(ctx, key, own, store) {
	if (!_IS_DEV || !own.route || own.told || !_isLasting(ctx, own)) return;
	const revision = state.registrationRevision;
	const last = _resultOwners.get(key);
	if (last && last.own === own && last.revision === revision) return;
	// A development reload replaces the wrappers of a route.
	if (last && last.own !== own && last.store === store && last.revision === revision) _reportNoName(own.route, own, 'several-wrappers');
	if (!last && _resultOwners.size >= _RESULTS_CAP) _resultOwners.delete(_resultOwners.keys().next().value);
	_resultOwners.set(key, { own, store, revision });
}

/** @param {string | undefined} route @param {WrapperState} own @param {string} reason */
function _reportNoName(route, own, reason) {
	own.told = reason;
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.rpc',
		event: 'idempotency.name.missing', severity: 'warn', dataClass: 'operational',
		message: 'A live.idempotent() wrapper behind an application function needs the name option.',
		attributes: { path: route ?? null, reason }
	});
}

/**
 * Refuse a handler whose registration or guard changed while its call waited.
 * @param {number} revision
 */
export function _assertRegistrationRevision(revision) {
	if (state.registrationRevision !== revision) {
		throw new LiveError('UNAVAILABLE', 'Live handlers changed; retry the request');
	}
}
