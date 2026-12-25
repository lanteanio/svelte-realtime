// @ts-check
import * as Svelte from 'svelte';
import * as stores from 'svelte/store';
import { microtask } from '../client-runtime.js';

/** Realtime sources expose cached snapshots to projections without a wire subscription. */
const snapshots = /* @__PURE__ */ new WeakMap();
const ssrSnapshot = /* @__PURE__ */ Symbol.for('svelte-realtime.ssr-snapshot');

/** @param {any} store */
export function _hasCurrent(store) { return snapshots.has(store); }

/** SSR stores expose snapshots without a browser subscription bridge. */
export function _canPeek(store) { return snapshots.has(store) || store?.[ssrSnapshot] === true; }

/** @param {any} store */
export function _peekCurrent(store) {
	const snapshot = snapshots.get(store);
	if (!snapshot) return store.current;
	// A map or combination can be read twice in the same tick, before its
	// own subscription starts. Track source writes without acquiring a reader.
	if (runtime?.effect_tracking()) {
		snapshot.writes ??= runtime.mutable_source(0, true, false);
		runtime.get(snapshot.writes);
	}
	return snapshot.read();
}

/** A stream's token changes even when its data is updated in place. */
export function _currentVersion(store) { return snapshots.has(store) ? snapshots.get(store).version() : store.current; }

/** Read a private, in-memory store, never a transport-backed public store. */
export function _localValue(store) {
	let value;
	store.subscribe(v => { value = v; })();
	return value;
}

// A foreign derived store can itself read a Realtime stream. During the
// synchronous get/stop pair give it a snapshot, even through nested stores.
let sampling = false;

/** @param {any} store */
export function _sampleCurrent(store) {
	if (_canPeek(store)) return _peekCurrent(store);
	const previous = sampling;
	sampling = true;
	try { return stores.get(store); }
	finally { sampling = previous; }
}

// Both exports are absent in Svelte 4. Reflect keeps the optional lookup
// from becoming an unresolved named import in production builds.
/** @param {'fromStore' | 'toStore'} name */
function optionalStore(name) {
	return name in stores && Reflect.get(stores, name);
}
export const _fromStore = /* @__PURE__ */ optionalStore('fromStore');
const toStore = /* @__PURE__ */ optionalStore('toStore');

// The Vite plugin supplies the client primitives synchronously for Svelte 5.
// Svelte 4 and SSR must never resolve the client runtime.
const _SVELTE5_CLIENT = null;
// A direct ESM import can hydrate inside $derived before the lifecycle
// probe loads. Keep this a namespace lookup since Svelte 4 lacks untrack.
// The plugin replaces it too, or a build would keep every Svelte export.
const _SVELTE = Svelte;
export const _untrack = _SVELTE.untrack ?? (fn => fn());
/** @type {any} */
let runtime;
let fallback = false;

/**
 * Check the lifecycle behavior once. A detached derived records dependencies
 * without adding reactions. Connecting it resumes its suspended effects.
 * @param {any} rt
 */
function setup(rt) {
	try {
		const supported = rt.untrack(() => {
			const signal = rt.mutable_source(0, true, false);
			let runs = 0;
			const detached = rt.derived(() => {
				rt.render_effect(() => { runs++; return () => {}; });
				return rt.get(signal);
			});
			rt.get(detached);
			if (signal.reactions !== null || runs !== 1) return false;
			const stop = rt.effect_root(() => { rt.render_effect(() => { rt.get(detached); }); });
			const connected = signal.reactions !== null && Number(runs) === 2;
			stop();
			return connected && signal.reactions === null;
		});
		if (supported) runtime = rt;
	} catch { /* Older Svelte versions may not expose these primitives. */ }
	stopProbe?.();
	stopProbe = undefined;
	if (!runtime) {
		fallback = true;
		if (import.meta.env?.DEV) console.warn('[svelte-realtime] This Svelte runtime cannot distinguish detached .current reads. A detached $derived may keep a subscription active. Use an owned effect or update Svelte.');
	}
}

// Direct ESM consumers have no Vite transform. Until the dynamic import
// resolves, only derived reads must wait for the connection check. A direct
// effect can subscribe immediately using fromStore, avoiding a second run.
// Use an isolated, private write to detect Svelte's read-only context.
/** @type {((value: number) => void) | undefined} */
let probe;
/** @type {(() => void) | undefined} */
let stopProbe;
let sequence = 0;
function readOnlyContext() {
	if (!probe) {
		let calls = 0;
		const state = _fromStore({ subscribe(run) {
			probe = run;
			run(0);
			return () => { probe = undefined; };
		} });
		stopProbe = toStore(() => ++calls > 2 ? state.current : 0).subscribe(() => {});
	}
	try { probe?.(++sequence); return false; }
	catch { return true; }
}

// A build without store readers has no need for the Svelte lifecycle probe.
/** @type {Promise<void> | null} */
let pending = /* @__PURE__ */ startRuntime();

function startRuntime() {
	if (_SVELTE5_CLIENT) {
		setup(_SVELTE5_CLIENT);
		return null;
	}
	if (!_fromStore || !toStore) return null;
	// On the server toStore only takes a snapshot. The client also runs
	// the getter in an effect when the first subscriber arrives.
	let runs = 0;
	toStore(() => ++runs).subscribe(() => {})();
	if (runs > 1) {
		const spec = 'svelte/internal/' + 'client';
		/** @param {any} rt */
		const ready = (rt) => {
			pending = null;
			setup(rt);
		};
		return import(/* @vite-ignore */ spec).then(ready, () => ready(null));
	}
	return null;
}

/** Notify detached reads, which have no subscription to relay the write. */
export function _notifyCurrent(store) {
	const snapshot = snapshots.get(store);
	snapshot?.notify?.();
	if (snapshot?.writes) runtime.untrack(() => runtime.set(snapshot.writes, ++sequence));
}

let waiting;
function waitForRuntime() {
	const ready = pending;
	waiting ??= _fromStore({ subscribe(run) {
		let active = true;
		run(false);
		ready.then(() => { if (active) run(true); });
		return () => { active = false; };
	} });
	void waiting.current;
}

/** Unowned multiplayer views must join synchronously when rendered. */
export function _readView(track) {
	if (!runtime) {
		if (pending && readOnlyContext()) return waitForRuntime();
		return track();
	}
	if (!runtime.effect_tracking()) return;
	const signal = runtime.mutable_source(0, true, false);
	runtime.get(runtime.derived(() => runtime.get(signal)));
	if (signal.reactions) return track();
	// The initial disconnected read has no owner. If that same cached
	// derived later connects, Svelte resumes this effect before rendering.
	let initial = true;
	runtime.render_effect(() => {
		if (!initial) track();
		initial = false;
		return () => {};
	});
}

/** The first subscriber delivery may already be the cached snapshot. */
function listen(store, run, value, token, version) {
	let first = true;
	return store.subscribe(next => {
		const duplicate = first && Object.is(value, next) && Object.is(token, version(true));
		first = false;
		if (!duplicate) run(next);
	});
}

/** A synchronous snapshot followed by a live subscription only if retained. */
function deferred(store, run, version) {
	let active = true;
	let stop;
	const value = _peekCurrent(store);
	const token = version(true);
	run(value);
	microtask(() => {
		if (!active) return;
		stop = listen(store, run, value, token, version);
		if (!active) stop();
	});
	return () => { active = false; stop?.(); };
}

/**
 * One signal per observed store, shared by every reader. Check ownership
 * after Svelte has linked the reaction graph. A teardown followed by a new
 * render in the same tick then keeps the existing subscription.
 */
function tracker(store, snapshot) {
	const rt = runtime;
	const marker = rt.mutable_source(0, true, false);
	const bump = () => rt.untrack(() => rt.set(marker, ++sequence));
	let stop;
	let scheduled = false;
	let value, token;
	function sync() {
		scheduled = false;
		if (!marker.reactions) {
			const off = stop;
			stop = undefined;
			off?.();
			// A later disconnected read must recheck the cached snapshot.
			bump();
		} else if (!stop) {
			stop = listen(store, bump, value, token, snapshot.version);
		}
		value = token = undefined;
	}
	function schedule() {
		if (scheduled) return;
		scheduled = true;
		microtask(sync);
	}
	function attach() {
		if (!stop) schedule();
		return schedule;
	}
	snapshot.notify = () => { if (!stop) bump(); };
	return next => {
		if (!stop && !scheduled) {
			value = next;
			token = snapshot.version(true);
		}
		rt.get(marker);
		rt.render_effect(attach);
	};
}

/**
 * @template {{ subscribe: Function }} T
 * @param {T} store
 * @param {() => any} read
 * @param {(fresh?: boolean) => any} [version] A fresh read can reuse a projection's token.
 * @returns {T & { readonly current: any }}
 */
export function _withCurrent(store, read, version = read) {
	const snapshot = { read, version };
	snapshots.set(store, snapshot);
	const subscribe = store.subscribe;
	store.subscribe = function (run) {
		if (sampling) return deferred(store, run, version);
		return subscribe.apply(this, arguments);
	};

	let track, bridge;
	Object.defineProperty(store, 'current', {
		enumerable: true,
		get() {
			const value = read();
			if (runtime) {
				if (runtime.effect_tracking()) {
					track ??= tracker(store, snapshot);
					track(value);
				}
			} else if (pending && readOnlyContext()) {
				waitForRuntime();
			} else if (fallback || pending) {
				bridge ??= _fromStore({ subscribe: run => deferred(store, run, version) });
				void bridge.current;
			}
			return value;
		}
	});
	return /** @type {T & { readonly current: any }} */ (store);
}
