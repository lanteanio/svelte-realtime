// @ts-check
import { state } from './state.js';
import { LiveError } from './live-error.js';

export const CALL_PATH = Symbol('svelte-realtime.call-path');
export const CALL_HANDLER = Symbol('svelte-realtime.call-handler');

/**
 * An inner wrapper can be shared by multiple declarations. Use the actual
 * route when it owns this wrapper. A direct call using another RPC's ctx
 * must keep its own registered namespace.
 * @param {any} ctx
 * @param {Function} wrapper
 * @param {string} fallback
 */
export function _wrapperPath(ctx, wrapper, fallback) {
	const path = ctx?.[CALL_PATH];
	if (!path || path === fallback) return fallback;
	// A registration may change while an outer wrapper is awaiting.
	let fn = ctx[CALL_HANDLER];
	for (let depth = 0; fn && depth < 10; depth++) {
		if (fn === wrapper) return path;
		fn = fn.__wrappedFn;
	}
	return fallback;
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
