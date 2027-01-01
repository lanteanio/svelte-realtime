// @ts-check
// Subscriptions that start only when the reader keeps them.
import { microtask } from '../client-runtime.js';
import { _peekCurrent } from './snapshot-state.js';

/** The first subscriber delivery may already be the cached snapshot. */
export function listen(store, run, value, token, version) {
	let first = true;
	return store.subscribe(next => {
		const duplicate = first && Object.is(value, next) && Object.is(token, version(true));
		first = false;
		if (!duplicate) run(next);
	});
}

/** A synchronous snapshot followed by a live subscription only if retained. */
export function deferred(store, run, version) {
	let active = true;
	let stop;
	const value = _peekCurrent(store);
	const token = version(true);
	run(value);
	microtask(() => {
		if (!active) return;
		stop = listen(store, run, value, token, version);
		if (!active) stop();
	});
	return () => { active = false; stop?.(); };
}
