// @ts-check
// Numbered events and versions: a stream with `replay` counts what the server's
// buffer holds, one with `delta.fromSeq` follows the numbers of the application
// and one with `delta.diff` asks for what changed since a version. The part puts
// events in their order, asks for missing ones and reads the answers.
import { clearTimer, randomFloat, setTimer } from '../client-runtime.js';
import { envelopeWeight, WAITING_WEIGHT_MAX } from './payload-weight.js';
import { sameData } from './same-data.js';
import { createArrivals } from './stream-arrivals.js';

/** Frames held back or remembered at most. */
const _FRAMES_MAX = 1024;

// How long a missing number may take before the stream asks for it. The relay
// itself gives a frame up after five seconds.
const _HOLE_WAIT_MS = 150;
const _HOLE_WAIT_MAX_MS = 2400;

/**
 * Does a replay answer from the buffer continue a resume from `cursor`? Its
 * entries must run on from the cursor without a hole in the same generation,
 * all the way to the returned sequence. A cold flag can seed its full value
 * without a cursor.
 * @param {any} response
 * @param {{seq?: number, epoch?: number}} request
 */
function _replayContinues(response, { seq, epoch }) {
	if (seq === undefined) return true;
	if (!Number.isSafeInteger(epoch) || response.epoch !== epoch || !Array.isArray(response.data)) return false;
	if (!Number.isSafeInteger(response.seq) || response.seq - seq !== response.data.length) return false;
	return response.data.every((entry, index) => entry?.seq === seq + index + 1);
}

/** @param {any} core What a stream shows its parts, see `_numbers` in stream.js. */
export function __replay(core) {
	const { at, early, shape } = core;
	const arrivals = core.arrivals(createArrivals);
	// Frames of the replay buffer's numbering that arrived ahead of their turn.
	// Two publishing replicas reach a client in either order, so the number in
	// between is usually still on its way through the relay.
	/** @type {Map<number, { frame: any, weight: number }> | null} */
	let held = null;
	let heldWeight = 0;
	/** @type {any} */
	let holeTimer = null;
	// A relay slower than the wait makes every swap look like a loss. When a
	// number turns up after the stream asked for it, wait longer next time.
	let holeWait = _HOLE_WAIT_MS;
	let askedAfter = Infinity;

	function clearHeld() {
		if (holeTimer !== null) clearTimer(holeTimer);
		holeTimer = null;
		held = null;
		heldWeight = 0;
	}

	// A loaded stream that asks again from its cursor on an open socket. Frames
	// received since it stopped applying them wait in the pre-answer buffer.
	let resuming = false;
	let resumeRetries = 0;
	/** @type {any} */
	let resumeTimer = null;

	/**
	 * Ask again from the last number in order. The server sends what the buffer
	 * still holds after it and falls back to the loader when that is not enough.
	 */
	function _resumeFromCursor() {
		clearHeld();
		if (!core.canAsk() || core.busy()) return;
		resuming = true;
		core.fetch();
	}

	/**
	 * A busy server can refuse the question. The socket and the view are fine,
	 * so ask again later.
	 * @param {any} err
	 */
	function _retryResume(err) {
		if (!resuming || resumeRetries === 3 || !core.canAsk() ||
			!['UNAVAILABLE', 'OVERLOADED', 'RATE_LIMITED', 'TIMEOUT'].includes(err?.code)) return false;
		resumeTimer = setTimer(() => {
			resumeTimer = null;
			_resumeFromCursor();
		}, 1000 * (1 << resumeRetries++) + randomFloat() * 1000);
		return true;
	}

	function _stopResume() {
		clearHeld();
		clearAsking();
		if (resumeTimer !== null) clearTimer(resumeTimer);
		resumeTimer = null;
		resumeRetries = 0;
		resuming = false;
	}

	/** Stop asking and go on from the cursor with what arrived meanwhile. */
	function _endResume() {
		const waited = resuming && early.weight >= 0 && at.epoch !== undefined;
		_stopResume();
		if (!waited) return;
		const waiting = early.frames;
		core.resetBuffer();
		at.loaded = true;
		for (const frame of waiting) {
			if (_counted(frame, at.epoch)) _receiveCounted(frame);
			else core.dispatch(frame);
		}
		clearHeld();
	}

	/** @param {number | null} last the number in front of the hole */
	function _awaitHole(last) {
		holeTimer = setTimer(() => {
			holeTimer = null;
			if (held === null) return;
			// A busy stream closes one hole and opens the next. Only a hole
			// that stayed open for the whole wait is a lost frame.
			if (at.seq !== last) { _awaitHole(at.seq); return; }
			askedAfter = last ?? Infinity;
			_resumeFromCursor();
			// Clients of one server see the same hole at the same moment.
		}, holeWait * (1 + randomFloat()));
	}

	/** @param {any} frame @param {number} seq @param {number | null} last */
	function _holdAhead(frame, seq, last) {
		if (held?.has(seq)) return;
		const weight = envelopeWeight(frame, WAITING_WEIGHT_MAX);
		if (held?.size === _FRAMES_MAX || heldWeight + weight > WAITING_WEIGHT_MAX) {
			_resumeFromCursor();
			return;
		}
		(held ??= new Map()).set(seq, { frame, weight });
		heldWeight += weight;
		if (holeTimer === null) _awaitHole(last);
	}

	function _releaseHeld() {
		while (held !== null && at.seq !== null) {
			const next = at.seq + 1;
			const entry = held.get(next);
			if (!entry) return;
			held.delete(next);
			heldWeight -= entry.weight;
			if (held.size === 0) held = null;
			at.seq = next;
			core.dispatch(entry.frame);
		}
	}

	// A frame published past the replay buffer carries its worker's generation
	// instead of the buffer's. It is displayed and leaves the cursor alone. The
	// first one of a generation asks the server once whether the buffer itself
	// started over: an incremental answer says no, a loader answer replaces the
	// view. Known ones never ask again. Keyed rows wait for that answer, since
	// rows of two generations must not meet in one view.
	/** @type {Set<number> | null} */
	let otherEpochs = null;
	/** @type {Set<number> | null} */
	let askingEpochs = null;
	/** @type {any} */
	let askTimer = null;

	function clearAsking() {
		if (askTimer !== null) clearTimer(askTimer);
		askTimer = askingEpochs = null;
	}

	/** @param {number} epoch */
	function _askEpoch(epoch) {
		if (otherEpochs?.has(epoch) || askingEpochs?.has(epoch) || askingEpochs?.size === 8) return;
		(askingEpochs ??= new Set()).add(epoch);
		if (shape.merge === 'crud') { at.loaded = false; resuming = true; }
		askTimer ??= setTimer(() => {
			askTimer = null;
			_resumeFromCursor();
		}, randomFloat() * 150);
	}

	/** The server named the buffer's generation after these frames arrived. @param {number} current */
	function _settleEpochs(current) {
		const asked = askingEpochs;
		clearAsking();
		if (asked) for (const epoch of asked) {
			if (otherEpochs?.size === 8) otherEpochs.delete(otherEpochs.values().next().value);
			(otherEpochs ??= new Set()).add(epoch);
		}
		otherEpochs?.delete(current);
	}

	/** Receive a live frame of a stream whose cursor counts the replay buffer. @param {any} envelope */
	function _receiveCounted(envelope) {
		const { seq, epoch } = envelope;
		if (epoch !== undefined && epoch !== at.epoch) {
			_askEpoch(epoch);
			if (!at.loaded) { core.bufferBeforeAnswer(envelope); return; }
		} else if (seq !== undefined) {
			if (at.seq === null || !Number.isSafeInteger(seq) || seq < 0) { core.gapMarker(envelope); return; }
			// The checked prefix already contains it.
			if (seq <= at.seq) {
				if (seq > askedAfter) {
					askedAfter = Infinity;
					holeWait = Math.min(holeWait * 2, _HOLE_WAIT_MAX_MS);
				}
				return;
			}
			if (seq !== at.seq + 1) { _holdAhead(envelope, seq, at.seq); return; }
			// A subscriber can deliver the next frame while this one is applied.
			if (held !== null && held.has(seq)) { _releaseHeld(); return; }
			at.seq = seq;
			core.dispatch(envelope);
			if (held !== null) _releaseHeld();
			return;
		}
		core.dispatch(envelope);
	}

	// The application's own numbers can have holes, arrive in either order and
	// repeat for different events, so only the identical event is a duplicate:
	// one an answer already carried, or one delivered again after a reconnect.
	// Recent events are kept for that comparison, bounded by count and weight.
	/** @type {number | null} */
	let appHigh = null;
	/** @type {any[]} */
	let appRecent = [];
	/** @type {number[]} */
	let appWeights = [];
	let appFirst = 0;
	let appWeight = 0;

	function resetApplication() {
		appHigh = null;
		appRecent = [];
		appWeights = [];
		appFirst = appWeight = 0;
	}

	/** @type {any} Last known version for delta sync */
	let version;
	// Events of the server so far, how many of them there were at the last request
	// and how many `version` covers. A version that comes back to an earlier
	// value cannot tell the difference.
	let received = 0;
	let asked = 0;
	let covered = 0;

	/** The next request asks for everything. */
	function _forget() {
		_stopResume();
		resetApplication();
		version = undefined;
	}

	/** @param {any} frame */
	function _rememberApplication(frame) {
		const weight = envelopeWeight(frame, WAITING_WEIGHT_MAX);
		if (!(weight <= WAITING_WEIGHT_MAX)) return;
		appRecent.push(frame);
		appWeights.push(weight);
		appWeight += weight;
		while (appRecent.length - appFirst > _FRAMES_MAX || appWeight > WAITING_WEIGHT_MAX) {
			appWeight -= appWeights[appFirst];
			appRecent[appFirst++] = undefined;
		}
		if (appFirst >= _FRAMES_MAX) {
			appRecent = appRecent.slice(appFirst);
			appWeights = appWeights.slice(appFirst);
			appFirst = 0;
		}
	}

	/**
	 * Whether to display a numbered application event.
	 * @param {any} frame
	 */
	function _acceptApplication(frame) {
		const { seq, event, data } = frame;
		if (!Number.isSafeInteger(seq) || seq < 0) {
			// The cursor stays behind it, so an answer from there would bring it again.
			if (appHigh !== null) core.snapshotNext();
			return true;
		}
		let gone = false;
		if (appHigh === null || seq > appHigh) {
			// Nothing tells an unused number from a lost event. Display this
			// one and take a full snapshot on the next subscribe.
			if (appHigh !== null && seq !== appHigh + 1) core.snapshotNext();
			appHigh = seq;
		} else {
			const id = shape.merge === 'crud' ? data?.[shape.key] : undefined;
			for (let i = appFirst; i < appRecent.length; i++) {
				const prior = appRecent[i];
				if (prior.seq === seq && prior.event === event && sameData(prior.data, data)) return false;
				// Its row was deleted under a higher number, so in order this
				// late event changes nothing that is still there.
				if (id !== undefined && prior.seq > seq && prior.event === 'deleted' && prior.data?.[shape.key] === id) gone = true;
			}
		}
		_rememberApplication(frame);
		return !gone;
	}

	/** @param {any} frame @param {number} epoch */
	function _counted(frame, epoch) {
		return (frame.epoch === undefined || frame.epoch === epoch) && Number.isSafeInteger(frame.seq) && frame.seq >= 0;
	}

	/**
	 * A replay answer and the frames that arrived before it overlap. Apply each
	 * event where it arrived, so one of another numbering stays between its
	 * neighbours. Events that never arrived here come as early as their number
	 * allows. Leaves the frames after the answer's head in the buffer.
	 * @param {any[]} events
	 * @param {number} head
	 * @param {number} epoch
	 */
	function _interleave(events, head, epoch) {
		const own = new Set();
		for (const frame of early.frames) if (_counted(frame, epoch)) own.add(frame.seq);
		const merged = [];
		let next = 0;
		let i = 0;
		const unseen = () => { while (next < events.length && !own.has(events[next].seq)) merged.push(events[next++]); };
		unseen();
		for (; i < early.frames.length; i++) {
			const frame = early.frames[i];
			if (!_counted(frame, epoch)) { merged.push(frame); continue; }
			const seq = /** @type {number} */ (frame.seq);
			if (seq > head) break;
			while (next < events.length && events[next].seq <= seq) merged.push(events[next++]);
			unseen();
		}
		while (next < events.length) merged.push(events[next++]);
		early.frames = early.frames.slice(i);
		return merged;
	}

	/**
	 * Put the early frames of the buffer's numbering in order, drop what the
	 * answer already covers and hold what arrived ahead of a hole. Frames of
	 * another numbering keep their place between them.
	 * @param {number} head
	 * @param {number} epoch
	 * @param {boolean} replay
	 * @returns {number} the last number in order
	 */
	function _orderBuffer(head, epoch, replay) {
		// A fold happened in order and within one numbering.
		const { folded, consecutive, first, last: lastArrived } = arrivals.read();
		if (folded) {
			if (!_counted(early.frames[0], epoch)) return head;
			if (first <= head + 1) {
				if (replay || lastArrived < head) early.frames = early.frames.filter(frame => /** @type {number} */ (frame.seq) > head);
				return Math.max(head, lastArrived);
			}
		}
		const counted = early.frames.filter(frame => _counted(frame, epoch));
		if (!consecutive) counted.sort((a, b) => /** @type {number} */ (a.seq) - /** @type {number} */ (b.seq));
		// A loader reads its rows after the head, so apply the live run that
		// reaches the head once more. A run that ends below it could undo a
		// deletion in between. A replay contains everything up to its head.
		let last = head;
		if (!replay) {
			for (let i = counted.length - 1; i >= 0; i--) {
				const seq = /** @type {number} */ (counted[i].seq);
				if (seq === last) last--;
				else if (seq < last) break;
			}
		}
		const ordered = [];
		let next = 0;
		for (const frame of early.frames) {
			if (!_counted(frame, epoch)) { ordered.push(frame); continue; }
			const own = counted[next++];
			const seq = /** @type {number} */ (own.seq);
			if (seq <= last) continue;
			if (seq !== last + 1) { _holdAhead(own, seq, Math.max(head, last)); continue; }
			last = seq;
			ordered.push(own);
		}
		early.frames = ordered;
		return Math.max(head, last);
	}

	// The generations of early frames that the answer did not name, and the
	// frames of a keyed view that wait until the server has named them.
	/** @type {Set<number> | null} */
	let earlyEpochs = null;
	/** @type {any[] | null} */
	let holdForeign = null;

	/** Whether the server's buffer answered, and not the application's log. @param {any} response */
	const fromBuffer = (response) => response.applicationSeq !== true && response.replay === true && response.fromSeq !== true;

	return {
		clearHeld,
		forget: _forget,
		retry: _retryResume,
		stop: _stopResume,
		end: _endResume,
		get resuming() { return resuming; },
		/** Whether the last question it may repeat on its own went unanswered too. */
		get exhausted() { return resumeRetries === 3; },
		loaded() {
			resuming = false;
			resumeRetries = 0;
		},
		/** The session ended. */
		reset() {
			_forget();
			holeWait = _HOLE_WAIT_MS;
			askedAfter = Infinity;
			otherEpochs = null;
		},

		/** An event of the server arrived. */
		count() { received++; },
		get versioned() { return version !== undefined; },

		/** @param {any} request @param {boolean} full */
		ask(request, full) {
			asked = received;
			if (!full && version !== undefined) request.version = version;
		},

		/** Take a live event of a stream with a position. @param {any} envelope @returns {boolean} false when the stream shows it as it is */
		receive(envelope) {
			if (at.epoch !== undefined) { _receiveCounted(envelope); return true; }
			return this.repeats(envelope);
		},

		/** Whether an application event is one the stream already has. @param {any} envelope */
		repeats: (envelope) => at.application !== undefined && !_acceptApplication(envelope),

		/** Only frames after the requested cursor can overlap its replay. @param {any} response @param {any} request */
		overlaps: (response, request) => fromBuffer(response) && request.seq !== undefined && early.weight >= 0 &&
			_counted(early.frames[0], response.epoch) && arrivals.read().first <= request.seq,

		/**
		 * Read an answer against the early frames.
		 * @param {any} response
		 * @param {any} request
		 * @param {number} waiting - frames received before the request went out
		 * @param {boolean} moved - the answer is for another topic than the rows
		 * @returns {{ head: any, events: any } | null} null when only a full snapshot helps
		 */
		read(response, request, waiting, moved) {
			const replayAnswer = fromBuffer(response);
			earlyEpochs = holdForeign = null;
			if (moved && (response.replay || response.unchanged || response.delta)) return null;
			// The rows moved on since their version was read and the version did
			// not, or it moved back.
			if (response.unchanged && asked !== covered) return null;
			// A buffer replay that cannot fill the gap is not applied: the
			// stream subscribes again without a cursor and takes the full
			// snapshot. A `delta.fromSeq` answer carries the application's own
			// numbering and is applied as given.
			if (replayAnswer && !_replayContinues(response, request)) return null;
			let head = response.seq;
			const counted = Number.isSafeInteger(response.epoch) && Number.isSafeInteger(head);
			const prevReplayEpoch = at.epoch;
			const { folded, first } = arrivals.read();
			let events = response.data;
			// The loader ran after the request and saw everything before it.
			if (waiting && response.replay !== true) {
				if (!folded) early.frames.splice(0, waiting);
				else if (!counted || !_counted(early.frames[0], response.epoch)) core.resetBuffer();
			}
			if (counted && early.frames.length) {
				// Folding keeps only the end of a run. If the run itself began
				// after a hole, nothing here can fill it.
				if (folded && _counted(early.frames[0], response.epoch) && first > head + 1) {
					return null;
				}
			}
			if (counted) {
				if (prevReplayEpoch !== undefined && prevReplayEpoch !== response.epoch) {
					clearAsking();
					otherEpochs = null;
				}
				_settleEpochs(response.epoch);
			} else {
				clearAsking();
			}
			if (counted && early.frames.length) {
				if ((response.merge || shape.merge) === 'crud') {
					const split = early.frames.findIndex(frame => frame.epoch !== undefined && frame.epoch !== response.epoch && !otherEpochs?.has(frame.epoch));
					if (split !== -1) {
						holdForeign = early.frames.slice(split);
						early.frames.length = split;
					}
				}
				for (const { epoch } of early.frames) {
					if (epoch !== undefined && epoch !== response.epoch) (earlyEpochs ??= new Set()).add(epoch);
				}
				if (earlyEpochs && replayAnswer && !folded && Array.isArray(events)) events = _interleave(events, head, response.epoch);
				if (early.frames.length) head = _orderBuffer(head, response.epoch, replayAnswer);
			}
			return { head, events };
		},

		/**
		 * A whole answer starts the application's numbering over.
		 * @param {any} response
		 * @param {boolean} replaces - it takes the place of any older version too, even without one
		 */
		baseline(response, replaces) {
			if (!response.unchanged && response.delta !== true) {
				at.application = response.applicationSeq;
				if (!(response.applicationSeq === true && response.replay === true)) resetApplication();
				if (at.application !== undefined) appHigh = at.seq;
			}
			if (response.version !== undefined || replaces) {
				version = response.version;
				covered = asked;
			}
		},

		/**
		 * What to apply from an answer that continues the rows.
		 * @param {any} response
		 * @param {any[]} events - as `read` returned them
		 * @returns {Iterable<any>}
		 */
		events(response, events) {
			if (response.delta !== true) {
				if (response.applicationSeq === true) for (const frame of events) if (frame.seq !== undefined) _rememberApplication(frame);
				return events;
			}
			// The rows update what the server has. A displayed optimistic create
			// need not exist there yet, so ask when it is the turn of a row.
			return (function* () {
				for (const item of response.data) {
					yield { event: item._deleted ? 'deleted' : core.index().has(item[shape.key]) ? 'updated' : 'created', data: item };
				}
			})();
		},

		/**
		 * The early frames that a replayed value already includes.
		 * @param {any} response
		 * @returns {((frame: any) => boolean) | null}
		 */
		included(response) {
			const merge = shape.merge;
			let included = null;
			let replacedTo = -1;
			if (fromBuffer(response) && !(Number.isSafeInteger(response.epoch) && Number.isSafeInteger(response.seq)) && (merge === 'latest' || merge === 'set') && Array.isArray(response.data)) {
				included = new Set();
				for (const evt of response.data) {
					if (Number.isSafeInteger(evt.seq) && evt.seq >= 0) {
						included.add(evt.seq);
						if (merge === 'set' && evt.seq > replacedTo) replacedTo = evt.seq;
					}
				}
			}
			return included && ((frame) => included.has(frame.seq) || (replacedTo >= 0 && Number.isSafeInteger(frame.seq) && frame.seq <= replacedTo));
		},

		/** Ask whether the server's buffer started over. @param {number} current */
		askForeign(current) {
			if (holdForeign !== null) {
				for (const frame of holdForeign) {
					if (frame.epoch !== undefined && frame.epoch !== current) _askEpoch(frame.epoch);
					core.bufferBeforeAnswer(frame);
				}
			}
			if (earlyEpochs) for (const epoch of earlyEpochs) _askEpoch(epoch);
		}
	};
}
