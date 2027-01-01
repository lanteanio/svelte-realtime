// @ts-check
// Makes a read of `.current` follow its store inside an effect, a `$derived`
// or a template. See snapshots.js for what the stores have without it.
import * as stores from 'svelte/store';
import { microtask } from '../client-runtime.js';
import { deferred, listen } from './deferred.js';
import { hooks } from './snapshot-state.js';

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
/** Whether the plugin did, so that nothing has to wait for them. */
const _SUPPLIED = false;
let fallback = false;

/**
 * Check the lifecycle behavior once. A detached derived records dependencies
 * without adding reactions. Connecting it resumes its suspended effects.
 * @param {any} rt
 * @returns {any} the runtime, if stores can use it
 */
function setup(rt) {
	let supported = false;
	try {
		supported = rt.untrack(() => {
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
	} catch { /* Older Svelte versions may not expose these primitives. */ }
	stopProbe?.();
	stopProbe = undefined;
	if (!supported) {
		fallback = true;
		if (import.meta.env?.DEV) console.warn('[svelte-realtime] This Svelte runtime cannot distinguish detached .current reads. A detached $derived may keep a subscription active. Use an owned effect or update Svelte.');
	}
	return supported ? rt : undefined;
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

// A build without store readers has no need for either. Each call returns what
// those readers use, so a bundler keeps the call exactly when it keeps them.
/** @type {any} */
let runtime = /* @__PURE__ */ suppliedRuntime();
/** @type {Promise<void> | null} */
let pending = /* @__PURE__ */ startRuntime();

function suppliedRuntime() {
	return _SUPPLIED ? setup(_SVELTE5_CLIENT) : undefined;
}

function startRuntime() {
	if (_SUPPLIED || !_fromStore || !toStore) return null;
	// On the server toStore only takes a snapshot. The client also runs
	// the getter in an effect when the first subscriber arrives.
	let runs = 0;
	toStore(() => ++runs).subscribe(() => {})();
	if (runs > 1) {
		const spec = 'svelte/internal/' + 'client';
		/** @param {any} rt */
		const ready = (rt) => {
			pending = null;
			runtime = setup(rt);
		};
		return import(/* @vite-ignore */ spec).then(ready, () => ready(null));
	}
	return null;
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
		if (!_SUPPLIED && pending && readOnlyContext()) return waitForRuntime();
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

/** @param {any} store @param {any} snapshot @param {any} value What the read returns. */
function track(store, snapshot, value) {
	if (runtime) {
		if (runtime.effect_tracking()) (snapshot.track ??= tracker(store, snapshot))(value);
	} else if (!_SUPPLIED && pending && readOnlyContext()) {
		waitForRuntime();
	} else if (fallback || (!_SUPPLIED && pending)) {
		snapshot.bridge ??= _fromStore({ subscribe: run => deferred(store, run, snapshot.version) });
		void snapshot.bridge.current;
	}
}

/** Bring this to the stores of a page. @internal */
export function __addCurrent() {
	hooks.track = track;
	// A map or combination can be read twice in the same tick, before its
	// own subscription starts. Track source writes without acquiring a reader.
	hooks.peek = (snapshot) => {
		if (!runtime?.effect_tracking()) return;
		snapshot.writes ??= runtime.mutable_source(0, true, false);
		runtime.get(snapshot.writes);
	};
	hooks.notify = (snapshot) => {
		snapshot?.notify?.();
		if (snapshot?.writes) runtime.untrack(() => runtime.set(snapshot.writes, ++sequence));
	};
}
