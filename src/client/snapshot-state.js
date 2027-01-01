// @ts-check
// The snapshots behind `.current` and what current.js and sample.js add to
// reading them. This module imports nothing, so it is there whichever of the
// others loads first.

/**
 * @typedef {{ read: () => any, version: (fresh?: boolean) => any, [key: string]: any }} Snapshot
 */

/** Realtime sources expose cached snapshots to projections without a wire subscription. @type {WeakMap<object, Snapshot>} */
export const snapshots = /* @__PURE__ */ new WeakMap();
const ssrSnapshot = /* @__PURE__ */ Symbol.for('svelte-realtime.ssr-snapshot');

/**
 * @type {{
 *   track?: (store: any, snapshot: Snapshot, value: any) => void,
 *   peek?: (snapshot: Snapshot) => void,
 *   notify?: (snapshot: Snapshot | undefined) => void,
 *   sampling: boolean,
 *   deferred?: (store: any, run: any, version: any) => () => void
 * }}
 */
export const hooks = { sampling: false };

/** @param {any} store */
export function _hasCurrent(store) { return snapshots.has(store); }

/** SSR stores expose snapshots without a browser subscription bridge. */
export function _canPeek(store) { return snapshots.has(store) || store?.[ssrSnapshot] === true; }

/** @param {any} store */
export function _peekCurrent(store) {
	const snapshot = snapshots.get(store);
	if (!snapshot) return store.current;
	hooks.peek?.(snapshot);
	return snapshot.read();
}

/** A stream's token changes even when its data is updated in place. */
export function _currentVersion(store) {
	const snapshot = snapshots.get(store);
	return snapshot ? snapshot.version() : store.current;
}

/** Read a private, in-memory store, never a transport-backed public store. */
export function _localValue(store) {
	let value;
	store.subscribe(v => { value = v; })();
	return value;
}

/** Notify detached reads, which have no subscription to relay the write. */
export function _notifyCurrent(store) {
	hooks.notify?.(snapshots.get(store));
}
