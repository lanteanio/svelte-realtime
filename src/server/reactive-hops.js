// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { _lazyWatchers, _watchedTopics } from './state.js';
import { _isAwaited, _roundFor, _workRound } from './work-lane.js';

/**
 * Async reactive hop depth, carried across async `live.derived`, `live.effect`
 * and debounced `live.aggregate` hops so async cycles cannot bypass the depth
 * cap. Deactivated when the run settles, so a timer or listener created inside
 * a handler starts a chain of its own. `round` is the stop round of the job.
 * @type {AsyncLocalStorage<{ depth: number, active: boolean, round: number }>}
 */
export const _reactiveDepth = new AsyncLocalStorage();

/**
 * The hop count of the code on the stack. One for the whole process, because a
 * reducer can publish through another server in it. A run of an
 * AsyncLocalStorage copies the async context, so work that is over before
 * anything can await counts here only.
 */
export const _stack = { depth: 0 };

/** How many reactive hops led to the code that runs now. */
export function _currentHops() {
	const frame = _reactiveDepth.getStore();
	return Math.max(_stack.depth, frame && frame.active ? frame.depth : 0);
}

/** Added to a hop count when a stop waits for what the chain causes. */
const _AWAITED_HOP = 16;

/** The hop count for events that are sent later. Nothing counts hops while no topic is watched. */
export function _reactiveHops() {
	if (_watchedTopics.size === 0 && _lazyWatchers.size === 0) return 0;
	return _currentHops() + (_isAwaited(_workRound()) ? _AWAITED_HOP : 0);
}

/**
 * Send events that were queued at an earlier point, as part of the chain that
 * published them.
 * @template T
 * @param {number} hops @param {(value: T) => void} send @param {T} value
 */
export function _runAtHop(hops, send, value) {
	const frame = { depth: hops % _AWAITED_HOP, active: true, round: _roundFor(hops >= _AWAITED_HOP) };
	const previous = _stack.depth;
	_stack.depth = 0;
	try { _reactiveDepth.run(frame, send, value); }
	finally {
		frame.active = false;
		_stack.depth = previous;
	}
}

/**
 * Send something that was held until a stop, so that the stop waits for what it causes.
 * @template T
 * @param {(value: T) => void} send @param {T} value
 */
export function _runAwaited(send, value) {
	_runAtHop(_AWAITED_HOP, send, value);
}

/**
 * A copy of a coalesced value as it goes over the wire. Sockets and buses may
 * serialize such a value later, for example for a socket that is behind. What a
 * watcher changes in its data must not reach them, so the two never share it.
 * @param {any} data
 */
export function _wireCopy(data) {
	if (data === null || typeof data !== 'object') return data;
	try { return JSON.parse(JSON.stringify(data)); }
	catch { return data; }
}

/** Whether an event on this topic has a watcher, or may get one from a module that is still to load. @param {string} topic */
export function mayBeWatched(topic) {
	return _lazyWatchers.size !== 0 || _watchedTopics.has(topic);
}

/**
 * The frame in which a replay store publishes an event on a watched topic. A
 * store that answers later publishes after its caller has ended, so the frame
 * stays active until then and keeps the stop round of the caller.
 * @param {string} topic
 */
export function _replayFrame(topic) {
	return mayBeWatched(topic) ? new ReplayFrame() : null;
}

class ReplayFrame {
	#depth = _currentHops();
	#caller = ReplayFrame.#callerOf(_reactiveDepth.getStore());
	#isDetached = false;
	#isEnded = false;
	round = _workRound();

	/** A write from within the answer of another one belongs to the same caller. @param {any} frame */
	static #callerOf(frame) { return frame instanceof ReplayFrame ? frame.#caller : frame; }

	/** `active` and `depth` read like the plain fields of the other frames. */
	get active() { return !this.#isEnded || this.#caller?.active === true; }

	get depth() {
		if (!this.#isDetached) return this.#depth;
		return this.#caller?.active ? this.#caller.depth : 0;
	}

	/**
	 * The store answers later. What it publishes belongs to the chain of the caller
	 * only while the caller runs, like all else that is left behind. A stop counts
	 * on, so that a loop cannot use up its whole time.
	 */
	detach() { this.#isDetached = !_isAwaited(this.round); }

	/** The store has answered. What it still leaves behind counts while the caller runs. */
	end() { this.#isEnded = true; }
}
