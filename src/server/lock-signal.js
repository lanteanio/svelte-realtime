// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The innermost `live.lock` the running code is in. A bundle can load this
 * module twice, and both copies must see the same locks.
 * @type {AsyncLocalStorage<HeldLock>}
 */
const _scope = /** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.lock-scope')] ??= new AsyncLocalStorage();

/**
 * Skip settled locks: work that a handler left running still carries its lock.
 * @param {HeldLock | undefined} lock
 */
function _stillHeld(lock) {
	while (lock?.settled) lock = lock.parent;
	return lock;
}

class HeldLock {
	/** @type {AbortSignal | undefined} */
	#signal;
	settled = false;

	/** @param {HeldLock | undefined} parent @param {unknown} lease @param {AbortSignal | undefined} deadline */
	constructor(parent, lease, deadline) {
		this.parent = parent;
		this.lease = lease;
		this.deadline = deadline;
	}

	/** Built on the first read. It also covers the outer locks that are still held then. */
	get signal() {
		if (this.#signal) return this.#signal;
		const signals = [_stillHeld(this.parent)?.signal, this.lease, this.deadline].filter(signal => signal instanceof AbortSignal);
		return (this.#signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals));
	}
}

/** Read this where a lock is requested: some locks start a queued callback in the async context of the previous holder. */
export const _currentLock = () => _stillHeld(_scope.getStore());

/** `ctx.lockSignal`. It sits on the prototype of a call's context, and on any other object that is passed as one. */
export const _lockSignalAccessor = {
	get: () => _currentLock()?.signal,
	/** @param {any} value */
	set(value) { Object.defineProperty(this, 'lockSignal', { value, writable: true, enumerable: true, configurable: true }); },
	configurable: true
};

/** @template T @param {HeldLock} lock @param {(lock: HeldLock) => T | Promise<T>} run */
async function _settle(lock, run) {
	try { return await run(lock); }
	finally {
		lock.settled = true;
		// Locks that keep starting one another must not build an endless chain.
		lock.parent = _stillHeld(lock.parent);
	}
}

/**
 * Run a handler as the holder of a lock.
 * @template T
 * @param {any} ctx
 * @param {HeldLock | undefined} parent the lock held where this one was requested
 * @param {unknown} lease what the lock passed to its callback
 * @param {AbortSignal | undefined} deadline
 * @param {(lock: HeldLock) => T | Promise<T>} run
 * @returns {Promise<T>}
 */
export function _runLocked(ctx, parent, lease, deadline, run) {
	// An object that has a `lockSignal`, or takes no new property, stays as it is.
	try { if (!('lockSignal' in ctx)) Reflect.defineProperty(ctx, 'lockSignal', _lockSignalAccessor); } catch {}
	const lock = new HeldLock(parent, lease, deadline);
	return _scope.run(lock, _settle, lock, run);
}
