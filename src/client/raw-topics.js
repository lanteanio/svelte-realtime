// @ts-check
// Topics with everything the adapter has for them, also the subscribe frames
// of a page, which no stream needs: the server subscribes its topic.
import * as _adapterClient from 'svelte-adapter-uws/client';
import { openConnection } from './adapter-link.js';
import { _topicsAdded } from './connection.js';

/**
 * A connection can be open without topics. The adapter adds them to it as soon
 * as this module is loaded, because `on` brings them. `connect` would too, but
 * with the code for its options. It also opens a connection the app closed.
 * @param {any} connection
 */
export function addTopics(connection) {
	if (!connection.on) {
		_adapterClient.on('__rpc');
		connection = openConnection();
	}
	_topicsAdded();
	return connection;
}

/** @param {any} connection @param {string} topic @returns {import('svelte/store').Readable<any>} */
export const readTopic = (connection, topic) => addTopics(connection).on(topic);

/** The server subscribes this topic. @param {string} topic */
export const setManaged = (topic) => _adapterClient.setTopicManaged(topic);
