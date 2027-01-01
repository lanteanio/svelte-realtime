// @ts-check
import { writable } from 'svelte/store';
import { _withCurrent } from './snapshots.js';

/**
 * Quiescence tracking: count of streams currently in `'loading'` or
 * `'reconnecting'` state. The `quiescent` store emits `true` when this
 * counter is zero (no stream is fetching or recovering), and `false`
 * otherwise. A multi-stream page can drop a single loading spinner at
 * the moment all streams have settled, instead of flickering one
 * spinner per stream.
 *
 * Streams self-register in their first-subscribe path (when
 * `fetchAndSubscribe` runs) and self-deregister on cleanup or on
 * settling (`'connected'` / `'error'`).
 */
let _inFlightCount = 0;
const _quiescentStore = /* @__PURE__ */ writable(true);

export function _addInFlight() {
	if (_inFlightCount++ === 0) _quiescentStore.set(false);
}
export function _removeInFlight() {
	if (_inFlightCount === 0) return;
	if (--_inFlightCount === 0) _quiescentStore.set(true);
}

/**
 * Reactive store that emits `true` when every active stream has
 * finished loading (or errored) and `false` while at least one is
 * fetching or recovering. Initial value is `true` (no streams yet).
 *
 * Useful for rendering a single page-level loading state instead of
 * per-stream spinners, and for detecting "all streams have caught up
 * after a reconnect" - watch for a `false -> true` transition while
 * the adapter's connection status is `'open'`.
 *
 * @type {import('svelte/store').Readable<boolean>}
 */
export const quiescent = /* @__PURE__ */ _withCurrent({
	subscribe(run) { return _quiescentStore.subscribe(run); }
}, () => _inFlightCount === 0);

/**
 * Reset quiescence tracking. Tests only.
 * @internal
 */
export function _resetQuiescence() {
	_inFlightCount = 0;
	_quiescentStore.set(true);
}
