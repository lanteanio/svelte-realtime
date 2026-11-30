// @ts-check
//
// Client-side de-herd dispatch (the receive half of `publish(..., { jitterMs })`).
// A live frame stamped with a jitter window `j` is handed to the stream after a
// LOCAL random delay in [0, j), so N clients ramp their reaction (retry / refetch /
// re-render) instead of all firing at t+0. The random offset is rolled PER CLIENT -
// the wire carries the window, not a server-rolled value - so the receivers
// genuinely spread rather than deferring in lockstep. FIFO-safe: while a deferral
// is pending, later frames are held behind it in arrival order so a deferred frame
// is never overtaken, and the hold queue is bounded by count and by payload so a
// flood cannot grow it without limit (a hidden tab may run the timer late).

import { monotonicNow, randomFloat, setTimer, clearTimer } from '../client-runtime.js';
import { envelopeWeight, WAITING_WEIGHT_MAX } from './payload-weight.js';

/** Upper bound on the honored window, matching the server-side ceiling. */
const JITTER_MAX = 60000;
/** A pending jitter window always yields at this many arrivals. */
const QUEUE_CAP = 1024;
/** Inspect retained payloads once a jitter window has actually stayed open this long. */
const WEIGH_AFTER_MS = 100;
/** Check a short hold after its first successor and then in groups of this size. */
const CHECK_INTERVAL = 16;

/**
 * Report an error thrown while applying one held frame; the frames after it
 * still apply.
 * @param {unknown} err
 */
function reportHeldFrameError(err) {
	if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
	else console.error('[svelte-realtime] held live event:', err);
}

/**
 * Create a per-stream de-herd dispatcher. `apply` dispatches a frame to the stream
 * immediately; the returned `dispatch` defers it when it carries a `j` window.
 *
 * @param {(envelope: any) => void} apply
 * @param {(envelope: any) => void} [applyHeld] - receives successive frames during one flush
 * @returns {{ dispatch: (envelope: any) => void, clear: () => void, flush: () => void, holding: () => boolean }}
 */
export function createJitterDispatch(apply, applyHeld = apply) {
	/** @type {any} */ let timer = null;
	/** @type {any[] | null} */ let queue = null;
	/** The first envelope is weighed immediately. Each successor is weighed at most once. */
	let held = 0;
	let weighed = 0;
	let nextCheck = 2;
	let weighAfter = 0;
	/** First held event that has not been dispatched. Shared by nested flushes. */ let next = 0;

	/**
	 * Apply the held frames now, in order (the timer, an overflow, or a caller
	 * that cannot wait). A frame that throws is reported and the rest apply.
	 */
	function flush() {
		// Clear the handle in case flush was triggered early (queue overflow) rather
		// than by the timer firing - a no-op clear on an already-fired handle.
		if (timer !== null) { clearTimer(timer); timer = null; }
		const batch = queue;
		if (!batch) return;
		// A subscriber can start a local change while applying one event.
		// Its nested flush must finish the older events already received.
		while (queue === batch) {
			const envelope = batch[next++];
			if (next === batch.length) {
				queue = null;
				next = 0;
			}
			try {
				applyHeld(envelope);
			} catch (err) {
				reportHeldFrameError(err);
			}
		}
	}

	/** @param {any[]} batch */
	function checkHold(batch) {
		// During a flush, the running loop delivers newer arrivals itself.
		if (timer === null) return;
		const count = batch.length;
		if (count >= QUEUE_CAP) { flush(); return; }
		if (weighAfter !== 0 && monotonicNow() < weighAfter) {
			nextCheck = Math.min(count + CHECK_INTERVAL, QUEUE_CAP);
			return;
		}
		weighAfter = 0;
		nextCheck = count + 1;
		while (weighed < batch.length) {
			const weight = envelopeWeight(batch[weighed++], WAITING_WEIGHT_MAX - held);
			if (queue !== batch) return;
			held += weight;
			if (held > WAITING_WEIGHT_MAX) { flush(); return; }
		}
	}

	/** @param {any} envelope @param {number} windowMs */
	function openWindow(envelope, windowMs) {
		const delay = randomFloat() * Math.min(windowMs, JITTER_MAX);
		const batch = [envelope];
		queue = batch;
		weighed = 1;
		nextCheck = 2;
		weighAfter = delay >= WEIGH_AFTER_MS ? 0 : monotonicNow() + WEIGH_AFTER_MS;
		const openingWeight = envelopeWeight(envelope, WAITING_WEIGHT_MAX);
		if (queue !== batch) return;
		held = openingWeight;
		if (held > WAITING_WEIGHT_MAX) flush();
		else {
			timer = setTimer(flush, delay);
			// A custom payload getter can receive another event during the estimate.
			if (batch.length >= nextCheck) checkHold(batch);
		}
	}

	/** @param {any} envelope */
	function dispatch(envelope) {
		if (queue !== null) {
			if (queue.push(envelope) >= nextCheck) checkHold(queue);
			return;
		}
		const j = envelope.j;
		if (typeof j === 'number' && j > 0) openWindow(envelope, j);
		else apply(envelope);
	}

	/** Drop a pending deferral (teardown / refetch): the held frames are stale. */
	function clear() {
		next = 0;
		if (timer !== null) { clearTimer(timer); timer = null; }
		queue = null;
	}

	/** Whether frames are held back. */
	const holding = () => queue !== null;

	return { dispatch, clear, flush, holding };
}
