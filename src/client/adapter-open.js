// @ts-check
// The shared connection without topics. A build puts `getSendConnection` in the
// place of `getCoreConnection` when the installed adapter has it: a connection
// without what requests.js adds and without the facts of the server.
// @ts-ignore an older adapter does not export it, and no build uses this file with it
export { getCoreConnection as openShared } from 'svelte-adapter-uws/client/core';
