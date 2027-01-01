// @ts-check
// Reading a store once, for `combine()` and `when()`.
import { get } from 'svelte/store';
import { deferred } from './deferred.js';
import { _canPeek, _peekCurrent, hooks } from './snapshot-state.js';

/**
 * A foreign derived store can itself read a Realtime stream. During the
 * synchronous get/stop pair give it a snapshot, even through nested stores.
 * @param {any} store
 */
export function _sampleCurrent(store) {
	if (_canPeek(store)) return _peekCurrent(store);
	const previous = hooks.sampling;
	hooks.deferred = deferred;
	hooks.sampling = true;
	try { return get(store); }
	finally { hooks.sampling = previous; }
}
