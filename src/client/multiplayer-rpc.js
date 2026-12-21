// @ts-check
import { CURSOR_WARNING, sanitizeCursor } from '../shared/reaction.js';
export { sanitizeReaction } from '../shared/reaction.js';

let warned = false;

/** @param {any[]} args @param {number} offset @param {string} method */
export function checkCursor(args, offset, method) {
	const frame = sanitizeCursor(args, offset, method === 'reportViewport');
	if (!frame) {
		if (!warned) {
			warned = true;
			if (typeof console !== 'undefined' && console.warn) {
				console.warn('[svelte-realtime] ' + CURSOR_WARNING);
			}
		}
		return false;
	}
	// Each method owns its rest array. Capture object data before a join
	// can delay the send, leaving positional arguments in their original form.
	if (typeof args[offset] === 'object') args[offset] = frame;
	return true;
}

/**
 * Namespace sends can have leading topic arguments. A held room or generated
 * stub supplies the exact offset. Otherwise the object sample is last, or the
 * call ends in a run of numeric coordinates.
 * @param {any[]} args @param {string} kind @param {number | undefined} known
 */
function valid(args, kind, known) {
	if (kind !== 'move' && kind !== 'reportViewport') return true;
	let offset = known ?? Math.max(0, args.length - 1);
	if (known === undefined && typeof args[offset] === 'number') {
		while (offset > 0 && typeof args[offset - 1] === 'number') offset--;
	}
	return checkCursor(args, offset, kind);
}

/**
 * The optional room binding waits for the join. A namespace without a
 * visible roster still validates its samples without loading Svelte runes.
 * @param {any} rpc @param {'move' | 'reportViewport' | 'field' | 'react'} kind
 * @param {number} [topicArgs]
 * @param {(args: any[]) => any} [find]
 * @param {Function} [dispatch]
 */
export function bindMultiplayerRpc(rpc, kind, topicArgs, find, dispatch) {
	/** @param {Function} fn @param {any[]} args @param {boolean} oneWay @param {boolean} [own] */
	function send(fn, args, oneWay, own) {
		const entry = find?.(args);
		const known = topicArgs ?? entry?.args.length;
		if (!valid(args, kind, known)) return oneWay ? undefined : Promise.resolve();
		return entry && dispatch ? dispatch(entry, kind, fn, args, oneWay, own) : fn(...args);
	}
	const call = (/** @type {any[]} */ ...args) => send(rpc, args, false);
	call.fresh = (/** @type {any[]} */ ...args) => send(rpc.fresh, args, false);
	call.send = (/** @type {any[]} */ ...args) => { send(rpc.send, args, true); };
	call.fireAndForget = (/** @type {any[]} */ ...args) => { send(rpc.fireAndForget, args, true); };
	call.with = (/** @type {any} */ opts) => {
		const bound = rpc.with(opts);
		// Like the RPC's own, the bound callable is a plain function.
		return bound === rpc ? call : (/** @type {any[]} */ ...args) => send(bound, args, false, true);
	};
	// The RPC's own createOptimistic validates and shapes the change; the store
	// it mutates runs this call instead of the bare RPC.
	const via = (/** @type {any} */ store, /** @type {any[]} */ callArgs) => ({
		mutate: (/** @type {any} */ _op, /** @type {any} */ change) => {
			const args = callArgs.slice();
			const entry = find?.(args);
			const known = topicArgs ?? entry?.args.length;
			if (!valid(args, kind, known)) return Promise.resolve();
			return store.mutate(() => call(...args), change);
		}
	});
	call.createOptimistic = function createOptimisticCall(/** @type {any} */ store, /** @type {any} */ callArgsOrChange, /** @type {any} */ optimisticChange) {
		if (arguments.length === 2) {
			rpc.createOptimistic(store, callArgsOrChange);
			return (/** @type {any[]} */ ...callArgs) => rpc.createOptimistic(via(store, callArgs), callArgs, callArgsOrChange);
		}
		if (!store || typeof store.mutate !== 'function' || !Array.isArray(callArgsOrChange)) return rpc.createOptimistic(store, callArgsOrChange, optimisticChange);
		return rpc.createOptimistic(via(store, callArgsOrChange), callArgsOrChange, optimisticChange);
	};
	return call;
}
