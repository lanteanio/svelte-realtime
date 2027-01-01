// @ts-check
// adapter-link.js for a build with an adapter that can open a connection
// without topics. The first module that needs a topic adds them to it, see
// adapter-topics.js.
import { writable } from 'svelte/store';
// @ts-ignore an older adapter does not have the last three, and no build uses this file with it
import { connectCore, onReservedEvent, sessionGeneration } from 'svelte-adapter-uws/client/core';
import { openShared } from './adapter-open.js';

export { status as adapterStatus, failure as adapterFailure, revoked as adapterRevoked } from 'svelte-adapter-uws/client';

/** @returns {any} */
export const openConnection = () => openShared();

/** @returns {number} */
export const closedSessions = () => sessionGeneration();

/** @param {any} options */
export const connectWith = (options) => connectCore(options);

/**
 * The listener follows the shared connection by itself. The event goes through
 * a store as it does with topics, so everything the listener sets is delivered
 * in the same order.
 * @param {any} _follow @param {any} topic @param {(envelope: any) => void} fn
 * @returns {() => void}
 */
export const onReserved = (_follow, topic, fn) => {
	const events = writable(null);
	/** @type {{ error: unknown } | null} */
	let failure = null;
	// An error must not end the delivery to other stores. The adapter reports it.
	const stop = events.subscribe((event) => { try { fn(event); } catch (error) { failure = { error }; } });
	const stopListening = onReservedEvent(topic, (/** @type {any} */ event) => {
		// A subscriber of another store that throws ends this delivery, as it does with topics.
		try { events.set(event); } catch { return; }
		if (failure === null) return;
		const { error } = failure;
		failure = null;
		throw error;
	});
	return () => { stopListening(); stop(); };
};
