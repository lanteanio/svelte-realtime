// @ts-check
// How the client reaches the adapter's connection: with everything the
// connection can do. A build puts adapter-link-core.js in the place of this
// file when the installed adapter can open a connection without topics, so a
// page that only calls functions does not load them.
import { connect } from 'svelte-adapter-uws/client';

export { status as adapterStatus, failure as adapterFailure, revoked as adapterRevoked } from 'svelte-adapter-uws/client';

/** The shared connection, opened when there is none. @returns {any} */
export const openConnection = () => connect();

/** Open it with an address or an authentication. @param {any} options */
export const connectWith = (options) => connect(options);

/**
 * Listen to a topic that the server sends without a subscription.
 * @param {typeof import('./connection.js')._followBinding} follow
 * @param {string} topic @param {(envelope: any) => void} fn
 * @returns {() => void}
 */
export const onReserved = (follow, topic, fn) => follow((connection, emit) => connection.on(topic).subscribe(emit))(fn);
