// @ts-check
import * as replay from 'svelte-adapter-uws/plugins/replay';

// Older adapters still provide the replay plugin. Keep the server entry
// loadable there, but never substitute checkSubscribe for confirmed membership.
const admit = Reflect.get(replay, 'authorizeReplay');

/** Share the active adapter's pending subscriptions and guarded replay sends. */
export const authorizeReplay = typeof admit === 'function' ? admit : async () => {
	throw new TypeError('authorizeReplay requires an adapter with confirmed replay authorization in plugins/replay.');
};
