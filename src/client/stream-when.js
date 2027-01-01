// @ts-check
// `when()` of a stream: a store that holds the subscription only while a
// condition is true.
import { _withCurrent, _peekCurrent, _currentVersion } from './snapshots.js';
import { _sampleCurrent } from './sample.js';
import { pageParts } from './stream-page-parts.js';

/**
 * @param {any} core What a stream shows its parts, see `core` in stream.js.
 * @param {any} self The stream, or the store that stands in for it.
 * @param {boolean | { subscribe: Function } | (() => boolean)} condition
 * @returns {{ subscribe: Function }}
 */
export function createWhen(core, self, condition) {
	let innerUnsub = null;
	// Determine condition type
	const isStore = Boolean(condition && typeof condition === 'object' && typeof condition.subscribe === 'function');
	const isFn = typeof condition === 'function';
	let currentVal = (!isStore && !isFn && condition) ? core.view.value : undefined;
	let valVersion = -1;
	let staleVersion = -2;
	/** @type {Set<{ fn: (v: any) => void }>} */
	const subs = new Set();
	let subCount = 0;
	let active = false;
	let activating = false;
	/** @type {(() => void) | null} */
	let conditionUnsub = null;

	function readCondition() {
		if (isStore) return Boolean(_sampleCurrent(condition));
		if (isFn) return Boolean(condition());
		return Boolean(condition);
	}

	function activate() {
		if (innerUnsub || activating) return;
		activating = true;
		active = true;
		try {
			const unsub = self.subscribe((v) => {
				currentVal = v;
				valVersion = Object.is(v, core.view.value) ? core.version : staleVersion--;
				for (const entry of subs) entry.fn(currentVal);
			});
			if (!active) unsub();
			else innerUnsub = unsub;
		} catch (err) {
			active = false;
			valVersion = -1;
			throw err;
		} finally {
			activating = false;
		}
	}

	function deactivate(keepValue = false) {
		if (!innerUnsub && currentVal === undefined && valVersion === -1) return;
		active = false;
		const unsub = innerUnsub;
		innerUnsub = null;
		valVersion = -1;
		unsub?.();
		if (keepValue) return;
		currentVal = undefined;
		for (const entry of subs) entry.fn(currentVal);
	}

	function handleCondition(value) {
		if (value && subCount > 0) {
			activate();
		} else if (!value) {
			deactivate();
		}
	}

	return _withCurrent({
		subscribe(fn) {
			const entry = { fn };
			let unsubscribed = false;
			const started = subCount === 0;
			subCount++;
			try {
				if (started) {
					if (isStore) {
						conditionUnsub = condition.subscribe((v) => handleCondition(v));
					} else if (isFn) {
						// Poll the getter on subscribe. For true reactivity with
						// Svelte 5 $state, users should wrap in $derived or pass a store.
						handleCondition(condition());
					} else if (condition) {
						activate();
					}
				}
				subs.add(entry);
				fn(currentVal);
			} catch (err) {
				unsubscribed = true;
				subs.delete(entry);
				if (--subCount === 0) {
					deactivate(true);
					const cUnsub = conditionUnsub;
					conditionUnsub = null;
					cUnsub?.();
				}
				throw err;
			}

			return () => {
				if (unsubscribed) return;
				unsubscribed = true;
				subs.delete(entry);
				if (--subCount === 0) {
					deactivate(true);
					const cUnsub = conditionUnsub;
					conditionUnsub = null;
					cUnsub?.();
				}
			};
		}
	},
	() => subCount > 0 ? currentVal : (readCondition() ? _peekCurrent(self) : undefined),
	() => subCount > 0 ? (active ? valVersion : -1) : (readCondition() ? _currentVersion(self) : -1)
	);
}

/** Bring this part to the streams of a page, see stream-page-parts.js. @internal */
export function __addWhen() { pageParts.when = createWhen; }
