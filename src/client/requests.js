// @ts-check
/**
 * The connection with `onRequest()`. A build puts `getCoreConnection` of the
 * adapter here when the connection comes without it (see adapter-open.js): that
 * returns the same connection with everything it can do.
 * @param {any} connection
 */
export const withRequests = (connection) => connection;
