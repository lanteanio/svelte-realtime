// @ts-check
// `createReactiveStream()`, and `rune()` of a stream, which calls it.
import { _fromStore } from './current.js';
import { _hasCurrent } from './snapshot-state.js';
import { pageParts } from './stream-page-parts.js';

/**
 * First-class reactive-stream primitive for Svelte 5 fine-grained reactivity:
 * wrap any store-shaped source (an object with `subscribe`, or a bare
 * subscribe function) into a `{ readonly current }` handle backed by Svelte's
 * `createSubscriber` protocol - only the `$derived` / template expressions
 * that actually READ `.current` re-evaluate when the source updates, and the
 * upstream subscription starts on first read and stops when the last reader's
 * effect tears down.
 *
 * Implemented over `svelte/store`'s `fromStore`, which drives
 * `createSubscriber` internally on Svelte 5.7+ - routing through the store
 * module (a namespace import whose missing exports become `undefined`, not
 * module-load errors) is what keeps this file loadable under the `^4 || ^5`
 * peer range while `svelte/reactivity` itself only exists on 5. Under Svelte
 * 4 this throws with guidance; the `{ subscribe }` store contract is the
 * version-portable baseline.
 *
 * Realtime stores already have `.current` and are returned unchanged.
 * Foreign stores follow fromStore semantics, including a temporary
 * subscription when read outside a reaction.
 *
 * @param {{ subscribe: (fn: (value: any) => void) => (() => void) } | ((fn: (value: any) => void) => (() => void))} source
 * @returns {{ readonly current: any }}
 */
export function createReactiveStream(source) {
	if (_hasCurrent(source)) return source;
	if (typeof _fromStore !== 'function') {
		throw new Error(
			'[svelte-realtime] createReactiveStream requires Svelte 5 for foreign stores (svelte/store does not export fromStore)'
		);
	}
	const store = typeof source === 'function' ? { subscribe: source } : source;
	if (!store || typeof store.subscribe !== 'function') {
		throw new Error('[svelte-realtime] createReactiveStream requires a store ({ subscribe }) or a subscribe function');
	}
	return _fromStore(/** @type {any} */ (store));
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addRune() { pageParts.rune = createReactiveStream; }
