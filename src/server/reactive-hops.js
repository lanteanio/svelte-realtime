// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { _lazyWatchers, _watchedTopics } from './state.js';

/**
 * Async reactive hop depth, carried across async `live.derived`, `live.effect`
 * and debounced `live.aggregate` hops so async cycles cannot bypass the depth
 * cap. Deactivated when the run settles, so a timer or listener created inside
 * a handler starts a chain of its own.
 * @type {AsyncLocalStorage<{ depth: number, active: boolean }>}
 */
export const _reactiveDepth = new AsyncLocalStorage();

/**
 * The hop count of the code on the stack. One for the whole process, because a
 * reducer can publish through another server in it.
 */
export const _stack = { depth: 0 };

/** How many reactive hops led to the code that runs now. */
export function _currentHops() {
	const frame = _reactiveDepth.getStore();
	return Math.max(_stack.depth, frame && frame.active ? frame.depth : 0);
}

/** The hop count for events that are sent later. Nothing counts hops while no topic is watched. */
export function _reactiveHops() {
	return _watchedTopics.size === 0 && _lazyWatchers.size === 0 ? 0 : _currentHops();
}

/**
 * Send events that were queued at an earlier point, as part of the chain that
 * published them.
 * @template T
 * @param {number} hops @param {(value: T) => void} send @param {T} value
 */
export function _runAtHop(hops, send, value) {
	const frame = { depth: hops, active: true };
	const previous = _stack.depth;
	_stack.depth = 0;
	try { _reactiveDepth.run(frame, send, value); }
	finally {
		frame.active = false;
		_stack.depth = previous;
	}
}
