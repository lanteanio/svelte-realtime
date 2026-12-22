// @ts-check
import { clearTimer, setTimer, wallEpoch } from '../shared/runtime.js';
import { safeAssign } from '../shared/safe-assign.js';
import { _outsideLocks } from './lock-signal.js';
import { state } from './state.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _isShuttingDown } from './lifecycle.js';
import { MAX_BYTES, _roughSize } from './early-events.js';
import { _copyEventData, _createAggregateState, _gateRestoredAggregate, _publishRestoredAggregate, _reduceAggregate, _reportReactiveError, _reportWatcherFailure, _rollTumblingWindow } from './reactive.js';

/** The events one read keeps: the default queue length of an effect. */
const MAX_EVENTS = 10_000;
/** How long broadcasts wait after the first failure, so a short outage shows nobody a low number. */
const HOLD_MS = 10_000;
const READ_TIMEOUT_MS = 60_000;
const MAX_RETRY_MS = 60_000;

/**
 * Load the start value of an aggregate or of one of its windows. Events are
 * kept from the call of the loader until it answers, then folded over its
 * value and published once. After a failure the holder counts from `init()`
 * and answers readers while the loader is tried again; each try keeps the
 * events since its own call.
 *
 * Sets `holder._snapshot` until the value is there. Returns the function that
 * starts the first read, so that all windows can keep events before any
 * loader runs.
 *
 * @param {any} entry
 * @param {any} holder - the entry, or one of its windows
 * @param {() => any} load
 * @param {boolean} [changed] - publish the loaded value even when no event arrived
 * @returns {() => void}
 */
export function prepareSnapshot(entry, holder, load, changed = false) {
	const generation = entry._generation;
	const topic = holder.outputTopic ?? entry.topic;
	const ready = Promise.withResolvers();
	/** @type {{ event: string, data: any, boundary: any, bytes: number }[]} */
	let events = [];
	let first = 0; // the oldest one that is still kept
	let bytes = 0;
	let dropped = 0;
	let started = false;
	let reading = false;
	let counting = false; // holder.state takes events directly
	let visible = false; // the ordinary fold publishes again
	let delay = 1000;
	/** @type {any} */
	let platform;
	/** @type {any} */
	let deadline;
	/** @type {any} */
	let retry;
	/** @type {any} */
	let release;

	const pending = holder._snapshot = { capture, closeWindow, stop };
	holder._snapshotLoader = load;
	holder._hydrationPromise = ready.promise;
	return () => {
		if (entry._persistedGeneration) entry._persistedGeneration.bootstrap.then(read, stop);
		else read();
	};

	/** Take an event before the fold does. False leaves it to the ordinary fold. */
	function capture(event, data, target, boundary) {
		if (!started) return true;
		platform = target;
		changed = true;
		if (reading) keep(event, data, boundary);
		if (visible) return false;
		if (counting && _reduceAggregate(entry, holder, event, data, generation, boundary)) refreshReaders();
		return true;
	}

	/** Keep an event for the value that is being loaded. The oldest ones make room. */
	function keep(event, data, boundary) {
		const size = _roughSize(data);
		if (size > MAX_BYTES) {
			dropped++;
			return;
		}
		while (events.length - first >= MAX_EVENTS || bytes + size > MAX_BYTES) {
			bytes -= events[first].bytes;
			events[first++] = /** @type {any} */ (null);
			dropped++;
		}
		if (first >= MAX_EVENTS) {
			events = events.slice(first);
			first = 0;
		}
		events.push({ event, data: _copyEventData(data), boundary, bytes: size });
		bytes += size;
	}

	/** The period ends. Returns whether its closing value may be published. */
	function closeWindow() {
		// Before the first call the loader still reads the period that begins now.
		if (!started) return false;
		const publish = visible && !reading;
		holder._snapshotLoader = null;
		stop();
		return publish;
	}

	function stop() {
		if (holder._snapshot !== pending) return;
		holder._snapshot = null;
		clearTimer(deadline);
		clearTimer(retry);
		clearTimer(release);
		forget();
		unblock();
	}

	function forget() {
		events = [];
		first = bytes = 0;
	}

	function unblock() {
		ready.resolve(undefined);
		holder._hydrationPromise = null;
	}

	function current() {
		if (holder._snapshot !== pending) return false;
		if (holder.type === 'tumbling') _rollTumblingWindow(entry, holder, wallEpoch(), platform);
		return holder._snapshot === pending;
	}

	async function read() {
		if (!current()) return;
		started = reading = true;
		deadline = arm(() => failed(new Error('Aggregate snapshot exceeded 60 seconds'), true), READ_TIMEOUT_MS);
		let restored;
		try {
			const value = await load();
			if (!current()) return;
			// Nothing saved: what has been counted so far is the whole total.
			if (value && typeof value === 'object' && Object.keys(value).length > 0) {
				entry._aggregateUsed = true;
				restored = safeAssign(_createAggregateState(entry.reducers, entry.forget), value);
			}
		} catch (error) {
			reading = false;
			clearTimer(deadline);
			failed(error, false);
			forget();
			dropped = 0;
			return;
		}
		reading = visible = false;
		clearTimer(deadline);
		const outdated = changed || counting;
		if (restored) holder.state = restored;
		if (restored || !counting) replay();
		if (!current()) return;
		if (_isShuttingDown()) {
			// Keep holding: the other servers have the value, this one ends.
			refreshReaders();
			unblock();
			return;
		}
		holder._snapshotLoader = null;
		stop();
		if (outdated) publish();
		else refreshReaders();
	}

	/** Fold the kept events. One published by a reducer meanwhile folds at once, as in the ordinary fold. */
	function replay() {
		counting = true;
		// After a timeout the read still collects events, so its list can grow meanwhile.
		for (const { event, data, boundary } of events.slice(first)) {
			if (holder._snapshot !== pending) break;
			try { _reduceAggregate(entry, holder, event, data, generation, boundary); }
			catch (error) { _reportWatcherFailure(entry.source, error); }
		}
		if (dropped > 0 && holder._snapshot === pending) {
			emitRuntimeFailure({
				component: 'server.reactive', event: 'reactive.aggregate.snapshot-overflow', severity: 'error',
				message: 'While loading an aggregate snapshot the oldest events were discarded.',
				attributes: { dropped }
			}, { topic });
		}
	}

	function failed(error, timedOut) {
		if (!current()) return;
		if (!counting) {
			replay();
			if (!current()) return;
			refreshReaders();
			unblock();
			// The first failure speaks for the tries that follow. While the server
			// stops, its own teardown is the usual cause and nothing is tried again.
			if (_isShuttingDown()) return;
			report(error);
			if (!current()) return;
			if (timedOut) show();
			else release = arm(show, HOLD_MS);
		}
		if (timedOut || holder._snapshot !== pending) return;
		retry = arm(() => { if (!_isShuttingDown()) read(); }, delay);
		delay = Math.min(delay * 2, MAX_RETRY_MS);
	}

	/** Publish what has been counted and leave the rest to the ordinary fold. */
	function show() {
		if (!current() || _isShuttingDown()) return;
		visible = true;
		if (changed) publish();
	}

	function publish() {
		_publishRestoredAggregate(entry, holder, platform ?? state.derivedPlatform ?? state.cronPlatform);
	}

	/** Readers of a private aggregate get the last value that passed its gate. */
	function refreshReaders() {
		if (holder.privacy && (holder.privacy.strategy === 'suppress' || state.privacySecret)) _gateRestoredAggregate(entry, holder);
	}

	function report(error) {
		emitRuntimeFailure({
			component: 'server.reactive', event: 'reactive.aggregate.snapshot-failed', severity: 'error',
			message: 'An aggregate could not load its snapshot. It is counting from its initial state.'
		}, { topic, error });
		_reportReactiveError('aggregate', error, entry.path);
	}
}

/** @param {() => any} run @param {number} ms */
function arm(run, ms) {
	const timer = setTimer(run, ms);
	timer.unref?.();
	return timer;
}

/**
 * Read the start value of an aggregate, or of each window that has a loader.
 * @param {any} entry
 * @param {(holder: any) => any} loaderOf
 * @param {boolean} [changed]
 */
export function startSnapshots(entry, loaderOf, changed) {
	if (entry._requiresGenerationStore) return;
	const starts = [];
	for (const holder of entry.windowStates ? entry.windowStates.values() : [entry]) {
		const load = holder.type === 'sliding' ? null : loaderOf(holder);
		if (load) starts.push(prepareSnapshot(entry, holder, load, changed));
	}
	for (const start of starts) _outsideLocks(start);
}

/**
 * Read again every start value that has not arrived, after a development
 * reload brought the aggregate or the stopped server back. Pages may hold a
 * count from before, so the value is published in any case.
 * @param {any} entry
 */
export function restartSnapshots(entry) {
	for (const holder of entry.windowStates ? entry.windowStates.values() : [entry]) holder._snapshot?.stop();
	startSnapshots(entry, holder => holder._snapshotLoader, true);
}
