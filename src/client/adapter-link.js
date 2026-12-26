// @ts-check
// How the client reaches the adapter's connection: with everything the
// connection can do. A build puts adapter-link-core.js in the place of this
// file when the installed adapter can open a connection without topics, so a
// page that only calls functions does not load them.
import * as adapter from 'svelte-adapter-uws/client';
import { connect } from 'svelte-adapter-uws/client';

export { status as adapterStatus, failure as adapterFailure, revoked as adapterRevoked } from 'svelte-adapter-uws/client';

/** The shared connection, opened when there is none. @returns {any} */
export const openConnection = () => connect();

/**
 * How often `close()` ended a session. An adapter that does not count them
 * answers 0, also as a mock in a test, where reading a missing export throws.
 * @returns {number}
 */
// @ts-ignore an older adapter does not export it
export const closedSessions = () => { try { return adapter.sessionGeneration(); } catch { return 0; } };

/** Open it with an address or an authentication. @param {any} options */
export const connectWith = (options) => connect(options);

/**
 * Listen to a topic that the server sends without a subscription.
 * @param {typeof import('./connection.js')._followBinding} follow
 * @param {string} topic @param {(envelope: any) => void} fn
 * @returns {() => void}
 */
export const onReserved = (follow, topic, fn) => follow((connection, emit) => connection.on(topic).subscribe(emit))(fn);
