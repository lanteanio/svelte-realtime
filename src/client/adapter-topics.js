// @ts-check
// The topics of the shared connection, for streams, signals and the raw events.
import { derived } from 'svelte/store';
import * as _adapterClient from 'svelte-adapter-uws/client';
import { openConnection } from './adapter-link.js';
import { _withCurrent } from './snapshots.js';
import { _conn, _followBinding, _topicsAdded } from './connection.js';

/**
 * A connection can be open without topics. The adapter adds them to it as soon
 * as this module is loaded, because `on` brings them. `connect` would too, but
 * with the code for its options. It also opens a connection the app closed.
 * @param {any} connection
 */
function withTopics(connection) {
	if (!connection.on) {
		_adapterClient.on('__rpc');
		connection = openConnection();
	}
	_topicsAdded();
	return connection;
}

/**
 * A topic store that follows the client from a closed connection to the next.
 * @param {string} topic
 * @returns {import('svelte/store').Readable<any>}
 */
export function _onTopic(topic) {
	_conn();
	return { subscribe: _followBinding((connection, fn) => withTopics(connection).on(topic).subscribe(fn)) };
}

/**
 * Every event of the connection from now on, without the last one before.
 * @param {(event: any) => void} fn
 * @returns {() => void}
 */
export function _onLiveEvents(fn) {
	_conn();
	let initialized = false;
	return _followBinding((connection, emit) => {
		if (!initialized) {
			initialized = true;
			emit(null);
		}
		const { events } = withTopics(connection);
		if (!events) return () => {};
		let live = false;
		const unsub = events.subscribe((/** @type {any} */ event) => {
			if (live) emit(event);
		});
		live = true;
		return unsub;
	})(fn);
}

/**
 * Raw inbound topic-event stream of the bound connection, used by generated
 * smooth views to receive cell-scoped discrete events without adding an adapter
 * import to the smooth rune module.
 * @type {import('svelte/store').Readable<import('svelte-adapter-uws/client').WSEvent | null>}
 * @internal
 */
export const __events = { subscribe: _onLiveEvents };

/**
 * The adapter's `onDerived`, with its topic stores on the bound connection
 * (see `status`).
 * @template T
 * @param {(value: T) => string} topicFn
 * @param {import('svelte/store').Readable<T>} store
 * @returns {import('svelte/store').Readable<any>}
 */
export function onDerived(topicFn, store) {
	let current = null;
	const out = derived(store, ($value, set) => {
		const publish = value => { current = value; set(value); };
		if ($value == null) {
			publish(null);
			return;
		}
		return _onTopic(topicFn($value)).subscribe(publish);
	}, null);
	return _withCurrent(out, () => current);
}
