// @ts-check
// `onDerived()`, the one export for topics that the page subscribes itself.
import { derived } from 'svelte/store';
import { _conn, _followBinding } from './connection.js';
import { readTopic } from './raw-topics.js';
import { _withCurrent } from './snapshots.js';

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
		_conn();
		const topic = topicFn($value);
		return _followBinding((connection, fn) => readTopic(connection, topic).subscribe(fn))(publish);
	}, null);
	return _withCurrent(out, () => current);
}
