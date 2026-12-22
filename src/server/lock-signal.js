// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediateTimer } from '../shared/runtime.js';

/**
 * The innermost `live.lock` the running code is in, and how many locks are
 * held. A bundle can load this module twice, and both copies must see the
 * same locks.
 * @type {AsyncLocalStorage<HeldLock | undefined> & { held: number }}
 */
const _scope = /** @type {any} */ (globalThis)[Symbol.for('svelte-realtime.lock-scope')] ??= Object.assign(new AsyncLocalStorage(), { held: 0 });

// Before Node 24, `run` slows down every promise of the process until the
// storage is disabled. Do that while no lock is held, once per turn.
let _releasing = parseInt(process.versions.node) >= 24;
function _releaseHooks() {
	_releasing = false;
	if (_scope.held === 0) _scope.disable();
}

/** Whether the running code carries a lock, held or ended. */
export const _carriesLock = () => _scope.getStore() !== undefined;

/**
 * Start work that a publish or an alarm triggers. It has a caller of its own,
 * so the lock of the code that triggered it says nothing about it.
 * @template {any[]} A
 * @param {(...args: A) => any} fn
 * @param {A} args
 */
export const _outsideLocks = (fn, ...args) => _carriesLock() ? _scope.run(undefined, fn, ...args) : fn(...args);

/**
 * The same in two steps, for a job that has a microtask of its own: ask where
 * it is submitted, which is one comparison while no lock is held, and leave
 * where it starts. Leaving in the turn of a handler would take the lock away
 * from that handler. Work left running after the last lock ended counts as
 * outside, because a lock that such a job starts skips ended locks anyway.
 */
export const _mayHoldLock = () => _scope.held > 0 && _carriesLock();
export const _leaveLocks = () => _scope.enterWith(undefined);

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

	/** Built on the first read. It also covers the outer locks that were held when this one started. */
	get signal() {
		if (this.#signal) return this.#signal;
		const signals = [this.parent?.signal, this.lease, this.deadline].filter(signal => signal instanceof AbortSignal);
		return (this.#signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals));
	}
}

/** Read this where a lock is requested: some locks start a queued callback in the async context of the previous holder. */
export const _currentLock = () => _stillHeld(_scope.getStore());

/**
 * `ctx.lockSignal`. It sits on the prototype of a call's context, and on any other object that is passed as one.
 * Work that a handler left running still reads the signal of its lock, or a loop that polls it would miss the loss.
 */
export const _lockSignalAccessor = {
	get: () => _scope.getStore()?.signal,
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
		// The signal keeps the loss of an outer lock that has ended.
		if (lock.parent?.settled && lock.parent.signal.aborted) void lock.signal;
		lock.parent = _stillHeld(lock.parent);
		if (--_scope.held === 0 && !_releasing) {
			_releasing = true;
			setImmediateTimer(_releaseHooks)?.unref?.();
		}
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
	const lock = new HeldLock(_stillHeld(parent), lease, deadline);
	_scope.held++;
	return _scope.run(lock, _settle, lock, run);
}
