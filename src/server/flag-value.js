// @ts-check
import { clearTimer, setTimer } from '../shared/runtime.js';
import { _captureReplayWrite, _isSharedReplay } from './replay-routing.js';

/** How long `.get()` answers without reading the shared buffer again. */
const READ_INTERVAL_MS = 10_000;
/** How long a read or a write without an answer keeps the next read from starting. */
const ANSWER_TIMEOUT_MS = 30_000;

/**
 * The value of one flag on this server. `version` grows with every `set` that
 * arrives or is made here, `writes` counts own ones on their way to the buffer.
 * The next read waits for those and for the one before it (`reading`). `follows`
 * tells whether the flag has a replay buffer, `due` whether `.get()` may read it.
 * @typedef {{ value: any, due: boolean, follows: boolean, version: number, writes: number, reading: boolean }} FlagCell
 */

/** @param {any} value @returns {FlagCell} */
export function _createFlagCell(value) {
	return { value, due: false, follows: false, version: 0, writes: 0, reading: false };
}

/**
 * Call `done` once: when `answer` settles, or when it takes too long.
 * @param {Promise<any>} answer @param {(value?: any) => void} done
 */
function onAnswer(answer, done) {
	let timer = setTimer(end, ANSWER_TIMEOUT_MS);
	timer?.unref?.();
	/** @param {any} [value] */
	function end(value) {
		if (timer === null) return;
		clearTimer(timer);
		timer = null;
		done(value);
	}
	answer.then(end, () => end());
}

/** @param {FlagCell} cell @param {any} value */
export function _storeFlag(cell, value) {
	cell.value = value;
	cell.version++;
}

/**
 * Set the value here and publish it. Until the buffer has answered it still
 * holds the previous value, so reads wait for that.
 * @template T
 * @param {FlagCell} cell @param {string} topic @param {any} value @param {() => T} publish
 * @returns {T}
 */
export function _publishFlag(cell, topic, value, publish) {
	_storeFlag(cell, value);
	return _captureReplayWrite(topic, publish, (write) => {
		cell.writes++;
		onAnswer(write, () => { cell.writes--; });
	});
}

/** @param {any} platform */
function sharedBuffer(platform) {
	const replay = platform?.replay;
	return typeof replay?.since === 'function' && _isSharedReplay(replay) ? replay : null;
}

/**
 * The last `set` in a buffer. An application can publish other events on the topic.
 * @param {any} replay @param {string} topic
 * @returns {Promise<{ data: any } | null>}
 */
export async function _latestFlag(replay, topic) {
	const buffered = await replay.since(topic, 0);
	return Array.isArray(buffered) ? buffered.findLast((entry) => entry?.event === 'set' && 'data' in entry) ?? null : null;
}

/** Whether the buffer holds what this value looks like once it is stored. @param {any} value @param {any} stored */
function isStored(value, stored) {
	if (value === stored) return true;
	if (value === null || typeof value !== 'object') return false;
	try { return JSON.stringify(value) === JSON.stringify(stored); } catch { return false; }
}

/** @param {FlagCell} cell */
function expire(cell) { cell.due = cell.follows; }

/**
 * Bring the value in line with the shared buffer now and then, because an event
 * can be missed: while Redis was away, before this server started, or when two
 * servers set the flag at once. Never waits; a later call sees the result.
 * @param {FlagCell} cell @param {string} topic @param {any} platform
 */
export function _refreshFlag(cell, topic, platform) {
	if (!platform || cell.reading || cell.writes > 0) return;
	cell.due = false;
	setTimer(expire, READ_INTERVAL_MS, cell)?.unref?.();
	const replay = sharedBuffer(platform);
	if (!replay) return;
	const { version } = cell;
	cell.reading = true;
	onAnswer(_latestFlag(replay, topic), (last) => {
		cell.reading = false;
		// A set since then is newer than what this read has seen.
		if (last && cell.version === version && !isStored(cell.value, last.data)) cell.value = last.data;
	});
}
