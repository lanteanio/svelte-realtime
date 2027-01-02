// @ts-check
// What every realtime store has: `.current`, a snapshot that projections can
// read, and a version for it. The code that makes a read of `.current` follow
// the store is in current.js. A build brings it to the pages that name
// `.current` (src/vite/stream-parts.js), every other import has it from here.
import { addByDefault } from './current-default.js';
import { hooks, snapshots } from './snapshot-state.js';

export { _canPeek, _currentVersion, _hasCurrent, _localValue, _notifyCurrent, _peekCurrent } from './snapshot-state.js';

// The Vite plugin puts Svelte's own function here, which tells whether code
// runs inside an effect.
/** @type {(() => boolean) | null} */
const _EFFECT_TRACKING = null;

/**
 * @template {{ subscribe: Function }} T
 * @param {T} store
 * @param {() => any} read
 * @param {(fresh?: boolean) => any} [version] A fresh read can reuse a projection's token.
 * @returns {T & { readonly current: any }}
 */
export function _withCurrent(store, read, version = read) {
	if (!hooks.track) addByDefault?.();
	const snapshot = { read, version };
	snapshots.set(store, snapshot);
	const subscribe = store.subscribe;
	store.subscribe = function (run) {
		if (hooks.sampling) return /** @type {any} */ (hooks.deferred)(store, run, version);
		return subscribe.apply(this, arguments);
	};
	Object.defineProperty(store, 'current', {
		enumerable: true,
		get() {
			const value = read();
			if (hooks.track) hooks.track(store, snapshot, value);
			else if (_EFFECT_TRACKING?.()) warnUnnamed();
			return value;
		}
	});
	return /** @type {T & { readonly current: any }} */ (store);
}

let warned = false;
function warnUnnamed() {
	if (warned) return;
	warned = true;
	console.error('[svelte-realtime] .current does not update this page, because no module of this bundle names it. Write .current in the code that reads it, or in the bundle the store comes from.');
}
