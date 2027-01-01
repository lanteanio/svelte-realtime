// @ts-check
// raw-topics.js for a build with an adapter that has the topics of the server
// on their own.
// @ts-ignore an older adapter does not export it, and no build uses this file with it
import { withManagedTopics } from 'svelte-adapter-uws/client/core';
import { _topicsAdded } from './connection.js';

/** @param {any} connection */
export function addTopics(connection) {
	if (!connection.onManaged) withManagedTopics(connection);
	_topicsAdded();
	return connection;
}

/** @param {any} connection @param {string} topic @returns {import('svelte/store').Readable<any>} */
export const readTopic = (connection, topic) => addTopics(connection).onManaged(topic);

/** `onManaged` marks the topic itself. */
export const setManaged = () => {};
