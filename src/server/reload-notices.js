// @ts-check
// What a page finds in the replay buffer about a reload it missed. The rows of
// a reload are the whole list, which would push the events of the topic out of
// the buffer. So the buffer keeps a short notice under their number instead,
// and a page that has it behind its cursor loads the stream.
import { SOURCE_GAP_EVENT } from '../shared/source-gap.js';
import { monotonicNow } from '../shared/runtime.js';
import { _topicInvalidationWatch } from './state.js';
import { UNSEQUENCED, _platformPublish, _publishView, _resolveCoalesce } from './publish-helpers.js';
import { WRAPPED_FOR_REPLAY, _reportReplayFailure } from './replay-outcome.js';
import { _countsEvents, _isSharedReplay, _wouldReplayPublish } from './replay-routing.js';
import { _beginWrite, _endWrite } from './work-lane.js';

const NOTICE = Object.freeze({ source: 'stream', reason: 'reloaded' });

/**
 * Whether pages come back to this topic with a cursor of the replay buffer.
 * With `delta.fromSeq` the numbers and the log are the application's.
 * @param {any} platform @param {string} topic @param {any} fn
 */
export function _resumesFromBuffer(platform, topic, fn) {
	const replay = platform?.replay;
	if (typeof replay?.publish !== 'function' || typeof replay.read !== 'function' || typeof fn.__delta?.fromSeq === 'function') return false;
	if (!(platform[WRAPPED_FOR_REPLAY] ? fn.__replay : _wouldReplayPublish(platform, topic))) return false;
	return !fn.__coalesceBy && !_resolveCoalesce(topic) && _countsEvents(platform);
}

/** Whether the rows of a reload go out under the number of a notice. A wrapper of the application stores them itself. */
export const _numbersReload = (/** @type {any} */ platform, /** @type {string} */ topic, /** @type {any} */ fn) =>
	!platform?.[WRAPPED_FOR_REPLAY] && _resumesFromBuffer(platform, topic, fn);

/**
 * Store the notice of a reload and answer the options its rows go out with:
 * the number of the notice, or none if the buffer did not take it.
 * @param {any} platform @param {string} topic
 * @returns {any} a promise if the buffer is not in this process
 */
export function _storeNotice(platform, topic) {
	const { replay } = platform;
	/** @type {any} */
	let options = UNSEQUENCED;
	// The buffer can keep this view and tell the pages about a lost event on it.
	const view = _publishView(platform, (/** @type {string} */ name, /** @type {string} */ event, /** @type {any} */ data, /** @type {any} */ given) => {
		if (event !== SOURCE_GAP_EVENT || data?.reason !== NOTICE.reason) return _platformPublish(platform, name, event, data, given);
		if (Number.isSafeInteger(given?.seq)) options = given;
		return true;
	});
	const settled = (/** @type {any} */ result) => {
		if (result?.outcome !== 'committed') _reportReplayFailure(result?.outcome, result?.error);
		return options;
	};
	const failed = (/** @type {any} */ error) => {
		// The application counts the events of this topic itself.
		if (error?.code !== 'REPLAY_SEQ_MODE') _reportReplayFailure(undefined, error);
		return options;
	};
	try {
		const deliver = typeof replay.publishOutcome === 'function' ? replay.publishOutcome : replay.publish;
		const result = deliver.call(replay, view, topic, SOURCE_GAP_EVENT, NOTICE);
		if (typeof result?.then !== 'function') return settled(result);
		const write = _beginWrite();
		return Promise.resolve(result).then(settled, failed).finally(() => _endWrite(write));
	} catch (error) { return failed(error); }
}

/** @typedef {{ seq: number, epoch: number }} Head */

/**
 * The last number before a loader starts. Only a buffer outside of this process
 * can give out numbers whose events are still on their way here.
 * @param {any} platform @param {string} topic
 * @returns {Promise<Head | null> | null}
 */
export function _numberBefore(platform, topic) {
	const { replay } = platform;
	return _isSharedReplay(replay) ? Promise.resolve(replay.read(topic, Number.MAX_SAFE_INTEGER)).then(read =>
		Number.isSafeInteger(read?.seq) && Number.isSafeInteger(read.epoch) ? read : null, () => null) : null;
}

/** The events stored after `head` and before `seq`. @param {any} platform @param {string} topic @param {Head} head @param {number} seq */
export async function _storedBetween(platform, topic, head, seq) {
	try {
		const read = await platform.replay.read(topic, head.seq, head.epoch);
		return read.complete === true ? read.events.filter((/** @type {any} */ entry) => entry.seq < seq && entry.event !== SOURCE_GAP_EVENT) : [];
	} catch { return []; }
}

// A page can be away while nobody else has its topic open, and come back with a
// cursor. Nobody reloads the topic meanwhile, so a trigger only stores the notice.

/** How long a topic is remembered after its last page has left, and how many are. */
const LEFT_MS = 600_000;
const LEFT_MAX = 10_000;
/** @typedef {{ key: string, topic: string, platform: any, at: number, entries: any[] }} LeftTopic */
/** Oldest first. @type {Map<string, LeftTopic>} */
const _left = new Map();

/** @param {LeftTopic} left */
function _drop(left) {
	_left.delete(left.key);
	for (const entry of left.entries) {
		entry.left.delete(left);
		if (entry.left.size === 0 && entry.watchers.length === 0 && _topicInvalidationWatch.get(entry.key) === entry) _topicInvalidationWatch.delete(entry.key);
	}
}

/** @param {string} topic @param {string[]} patterns */
const _leftKey = (topic, patterns) => topic + '\0' + patterns.join('\0');

/** @param {string} topic @param {string[]} patterns @param {any} platform @param {any[]} entries of the invalidation registry */
export function _rememberLeft(topic, patterns, platform, entries) {
	_takeLeft(topic, patterns);
	const left = { key: _leftKey(topic, patterns), topic, platform, at: monotonicNow(), entries };
	_left.set(left.key, left);
	for (const entry of entries) entry.left.add(left);
	for (const oldest of _left.values()) {
		if (_left.size <= LEFT_MAX && left.at - oldest.at < LEFT_MS) break;
		_drop(oldest);
	}
}

/** A page has the topic open again. @param {string} topic @param {string[]} patterns @returns {boolean} whether it was remembered */
export function _takeLeft(topic, patterns) {
	const left = _left.get(_leftKey(topic, patterns));
	if (left !== undefined) _drop(left);
	return left !== undefined && monotonicNow() - left.at < LEFT_MS;
}

/** A trigger for a topic that nobody has open here. @param {LeftTopic} left */
export function _notifyLeft(left) {
	_drop(left);
	if (monotonicNow() - left.at < LEFT_MS) _noteMissed(left.platform, left.topic);
}

/**
 * Pages that come back load the stream. Pages of other servers do so now,
 * because no rows follow this number.
 * @param {any} platform @param {string} topic
 */
export async function _noteMissed(platform, topic) {
	await _storeNotice(platform, topic);
	try { await _platformPublish(platform, topic, SOURCE_GAP_EVENT, NOTICE, { seq: false, jitterMs: 2000 }); }
	catch { /* Those pages ask for the missing number at the next event. */ }
}

/** Tests only. */
export function _resetLeft() { _left.clear(); }
