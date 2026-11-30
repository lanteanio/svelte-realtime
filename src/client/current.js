// @ts-check
import * as stores from 'svelte/store';
import { microtask } from '../client-runtime.js';

/** Realtime sources expose cached snapshots to projections without a wire subscription. */
const snapshots = new WeakMap();
const ssrSnapshot = Symbol.for('svelte-realtime.ssr-snapshot');

/** @param {any} store */
export function _hasCurrent(store) { return snapshots.has(store); }

/** SSR stores expose snapshots without a browser subscription bridge. */
export function _canPeek(store) { return snapshots.has(store) || store?.[ssrSnapshot] === true; }

/** @param {any} store */
export function _peekCurrent(store) { return snapshots.has(store) ? snapshots.get(store).read() : store.current; }

/** A stream's token changes even when its data is updated in place. */
export function _currentVersion(store) { return snapshots.has(store) ? snapshots.get(store).version() : store.current; }

/** Foreign stores expose their value only through the Svelte subscription contract. */
export function _currentReader(store) {
	if (_canPeek(store)) return store;
	return typeof stores.fromStore === 'function' ? stores.fromStore(store) : {
		get current() { return stores.get(store); }
	};
}

/** Read a private, in-memory store, never a transport-backed public store. */
export function _localValue(store) {
	let value;
	store.subscribe(v => { value = v; })();
	return value;
}

/**
 * Add a cached read without changing the store subscription contract. Svelte's
 * fromStore subscribes briefly even outside a reaction; those reads receive a
 * snapshot and cancel before the deferred upstream subscription can start.
 * A lasting reaction owns the upstream until Svelte releases its last reader.
 * The namespace import keeps the same stores usable with Svelte 4.
 * @template {{ subscribe: Function }} T
 * @param {T} store
 * @param {() => any} read
 * @param {() => any} [version]
 * @param {boolean} [tracksInputs] Whether read already tracks its source stores in a Svelte reaction.
 * @returns {T & { readonly current: any }}
 */
export function _withCurrent(store, read, version = read, tracksInputs = false) {
	let bridge;
	snapshots.set(store, { read, version });
	Object.defineProperty(store, 'current', {
		enumerable: true,
		get: tracksInputs ? read : function () {
			if (typeof stores.fromStore === 'function') {
				bridge ??= stores.fromStore({
					subscribe(run) {
						let active = true;
						let stop;
						const initialValue = read();
						const initialVersion = version();
						run(initialValue);
						microtask(() => {
							if (!active) return;
							let first = true;
							stop = store.subscribe(value => {
								// Deferred setup must not deliver the same cached snapshot twice.
								const duplicate = first && Object.is(value, initialValue) && Object.is(version(), initialVersion);
								first = false;
								if (!duplicate) run(value);
							});
							if (!active) stop();
						});
						return () => { active = false; stop?.(); };
					}
				});
				void bridge.current;
			}
			return read();
		}
	});
	return /** @type {T & { readonly current: any }} */ (store);
}
