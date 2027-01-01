// @ts-check

/**
 * Injectable runtime environment for the clock, RNG, and timers - browser build.
 *
 * Browser client code reads time, randomness, and schedules timers exclusively
 * through the named helpers exported here instead of touching `Date.now`,
 * `Math.random`, `crypto`, or `setTimeout` directly. The helper names and the
 * environment shape are kept byte-identical with the node `shared/runtime.js`
 * copy so the two never drift and callers are interchangeable. The difference is
 * the binding: this copy is backed entirely by browser globals (no `node:`
 * imports), so it bundles cleanly for the browser, while a controlled simulation
 * harness running the same client code under node can still swap in seeded
 * virtual implementations via `setRuntimeEnv`.
 *
 * Without a virtual environment each helper calls the native global itself, so
 * a page ships only the helpers it uses. The full environment object is there
 * for the three functions at the end.
 *
 * @module svelte-realtime/client-runtime
 */

// The browser clock is a direct wall read: the clients never had a 1Hz cache,
// so reading `Date.now()` per call preserves their existing behavior (and lets a
// test's fake-timer Date mock propagate directly). `performance.now()` drives
// monotonic duration math when present, falling back to the wall clock when not.
const monotonic = /* @__PURE__ */ systemClock();
function systemClock() {
	if (typeof globalThis.performance === 'undefined' || typeof globalThis.performance.now !== 'function') return () => Date.now();
	// Fix the epoch once so a wall clock step cannot change a duration.
	const epoch = Date.now() - globalThis.performance.now();
	return () => epoch + globalThis.performance.now();
}

const enqueue = /* @__PURE__ */ systemMicrotask();
function systemMicrotask() {
	return typeof globalThis.queueMicrotask === 'function'
		? (cb) => globalThis.queueMicrotask(cb)
		: (cb) => Promise.resolve().then(cb);
}

// v4-shaped fallback when Web Crypto randomUUID is unavailable (non-secure
// context / old browser). Uses the env RNG so a seeded run still reproduces it.
function _uuidFallback(rngFloat) {
	let out = '';
	for (let i = 0; i < 36; i++) {
		if (i === 8 || i === 13 || i === 18 || i === 23) { out += '-'; continue; }
		if (i === 14) { out += '4'; continue; }
		const r = (rngFloat() * 16) | 0;
		out += (i === 19 ? ((r & 0x3) | 0x8) : r).toString(16);
	}
	return out;
}

const uuid = /* @__PURE__ */ systemUuid();
function systemUuid() {
	const source = globalThis.crypto;
	return typeof source?.randomUUID === 'function' ? () => source.randomUUID() : () => _uuidFallback(() => Math.random());
}

const bytes = /* @__PURE__ */ systemBytes();
function systemBytes() {
	const source = globalThis.crypto;
	return typeof source?.getRandomValues === 'function'
		? (n) => source.getRandomValues(new Uint8Array(n))
		: (n) => { const a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = (Math.random() * 256) | 0; return a; };
}

// Only the simulator and introspection need a complete frozen object. These
// methods always read the host, even while an override is active.
function createDefaultEnv() {
	return Object.freeze({
		clock: Object.freeze({
			now: () => Date.now(),
			monotonic,
			wallEpoch: () => Date.now() // exact wall clock; identity baseline
		}),
		rng: Object.freeze({
			float: () => Math.random(),
			u32: () => (Math.random() * 0x100000000) >>> 0,
			uuid,
			bytes
		}),
		timers: Object.freeze({
			set: (cb, ms, ...a) => setTimeout(cb, ms, ...a),
			setInterval: (cb, ms, ...a) => setInterval(cb, ms, ...a),
			// No setImmediate in the browser: a zero-delay macrotask is the closest.
			setImmediate: (cb, ...a) => setTimeout(cb, 0, ...a),
			clear: (h) => clearTimeout(h),
			clearInterval: (h) => clearInterval(h),
			queueMicrotask: enqueue
		}),
		tz: undefined // effective timezone for cron evaluation; undefined = real local TZ
	});
}
const defaultEnv = /* @__PURE__ */ createDefaultEnv();

// The named helpers are the ONLY thing browser client code imports. In a
// browser the overrides stay unset and unused helpers drop out.
/** @type {any} */
let current, clock, rng, timers;
export const now = () => (clock ?? Date).now();
export const monotonicNow = () => clock ? clock.monotonic() : monotonic();
export const wallEpoch = () => clock ? clock.wallEpoch() : Date.now();
export const randomFloat = () => rng ? rng.float() : Math.random();
export const randomU32 = () => rng ? rng.u32() : (Math.random() * 0x100000000) >>> 0;
export const randomUuid = () => rng ? rng.uuid() : uuid();
export const randomBytes = (n) => rng ? rng.bytes(n) : bytes(n);
export const setTimer = (cb, ms, ...a) => timers ? timers.set(cb, ms, ...a) : setTimeout(cb, ms, ...a);
export const setIntervalTimer = (cb, ms, ...a) => timers ? timers.setInterval(cb, ms, ...a) : setInterval(cb, ms, ...a);
export const setImmediateTimer = (cb, ...a) => timers ? timers.setImmediate(cb, ...a) : setTimeout(cb, 0, ...a);
export const clearTimer = (h) => timers ? timers.clear(h) : clearTimeout(h);
export const clearIntervalTimer = (h) => timers ? timers.clearInterval(h) : clearInterval(h);
export const microtask = (cb) => timers ? timers.queueMicrotask(cb) : enqueue(cb);
export const effectiveTimeZone = () => current?.tz;

/**
 * Install a virtual environment (the simulator / test harness only). Refuses in
 * a node production build unless explicitly forced, so a stray call can never
 * swap the clock under a live deployment; in a real browser there is no
 * `process` and nothing calls this anyway. A partial env merges over the native
 * defaults, so a harness can override just the clock and keep native rng / timers.
 *
 * @param {object} [env] - Partial environment. Any of `clock`, `rng`, `timers`
 *   may carry a subset of their fields; provided fields override the native
 *   default, omitted fields fall through to native. `tz` overrides only when the
 *   property is present (including an explicit `undefined`).
 * @param {object} [opts]
 * @param {boolean} [opts.force] - Allow the swap even when
 *   `process.env.NODE_ENV === 'production'`. Use only inside a controlled
 *   simulation harness.
 * @returns {object} The newly installed frozen environment.
 */
export function setRuntimeEnv(env, opts) {
	const force = opts && opts.force === true;
	if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production' && !force) {
		throw new Error('client runtime: setRuntimeEnv refused in production (pass { force: true } only inside a controlled simulation harness)');
	}
	current = Object.freeze({
		clock: Object.freeze({ ...defaultEnv.clock, ...(env && env.clock) }),
		rng: Object.freeze({ ...defaultEnv.rng, ...(env && env.rng) }),
		timers: Object.freeze({ ...defaultEnv.timers, ...(env && env.timers) }),
		tz: env && Object.prototype.hasOwnProperty.call(env, 'tz') ? env.tz : defaultEnv.tz
	});
	({ clock, rng, timers } = current);
	return current;
}

/** Restore the native environment. */
export function resetRuntimeEnv() { current = clock = rng = timers = undefined; }

/**
 * Read-only accessor for the active environment (test / sim introspection only).
 * @returns {object} The active frozen environment.
 */
export function getRuntimeEnv() { return current ?? defaultEnv; }
