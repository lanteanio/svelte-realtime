// @ts-check
// The topics of the shared connection, for streams, signals and the raw events.
import { _conn, _followBinding } from './connection.js';
import { addTopics, readTopic } from './topic-plane.js';

/**
 * A topic store that follows the client from a closed connection to the next.
 * @param {string} topic
 * @returns {import('svelte/store').Readable<any>}
 */
export function _onTopic(topic) {
	_conn();
	return { subscribe: _followBinding((connection, fn) => readTopic(connection, topic).subscribe(fn)) };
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
		const { events } = addTopics(connection);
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
