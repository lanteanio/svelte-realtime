// @ts-check
import { LiveError } from './live-error.js';
import { emitRuntimeFailure } from './runtime-failure.js';

/**
 * Refusals for a publish that cannot be put on the wire.
 *
 * `ctx.publish` hands its event to the adapter in a microtask, the debounced
 * and throttled helpers in a timer. An adapter refuses a name or a value it
 * cannot write by throwing, and at that point there is no caller left to catch
 * it. So the deferred lanes validate names inside the call, and every step
 * that runs later contains and reports whatever still goes wrong.
 */

const NAME_RULE = ' must be a string without quotes, backslashes, control characters or unpaired surrogates';

/** Bounded set of recently accepted valid wire names. */
const MAX_VALID_NAMES = 2048;
/** Never retain unusually long names in the module-wide cache. */
const MAX_CACHED_NAME_LEN = 256;
/** @type {Set<string>} */
const _validNames = new Set();
/** 1-slot fast path for repeat publishes on the same topic or event. */
let _lastTopic = '';
let _lastEvent = '';

/**
 * Whether the adapter can write `name` into an envelope. Matches the adapter's
 * exact `esc()` rule: a string with no code unit below 32, no double quote, no
 * backslash, and no unpaired UTF-16 surrogate.
 * @param {any} name
 * @returns {boolean}
 */
export function _isWireName(name) {
	if (typeof name !== 'string') return false;
	for (let i = 0; i < name.length; i++) {
		const c = name.charCodeAt(i);
		if (c > 34 && c < 0xd800 && c !== 92) continue;
		if (c < 32 || c === 34 || c === 92) return false;
		if (c < 0xd800 || c > 0xdfff) continue;
		if (c > 0xdbff || i + 1 >= name.length) return false;
		const low = name.charCodeAt(i + 1);
		if (low < 0xdc00 || low > 0xdfff) return false;
		i++;
	}
	return true;
}

/**
 * Validate a topic or event name using the exact adapter `esc()` refusal rules
 * (TypeError for non-strings, Error for invalid characters or unpaired
 * surrogates), used by the test platforms so unit and user tests match
 * production adapter behavior.
 * @param {any} name
 */
export function _assertAdapterWireName(name) {
	if (typeof name !== 'string') throw new TypeError('Topic/event names must be strings.');
	for (let i = 0; i < name.length; i++) {
		const c = name.charCodeAt(i);
		if (c > 34 && c < 0xd800 && c !== 92) continue;
		if (c < 32 || c === 34 || c === 92) {
			throw new Error(`Topic/event name contains invalid character at index ${i}. Names must not contain quotes, backslashes, or control characters.`);
		}
		if (c < 0xd800 || c > 0xdfff) continue;
		if (c > 0xdbff || i + 1 >= name.length) {
			throw new Error(`Topic/event name contains an unpaired surrogate at index ${i}. Names must be well-formed Unicode.`);
		}
		const low = name.charCodeAt(i + 1);
		if (low < 0xdc00 || low > 0xdfff) {
			throw new Error(`Topic/event name contains an unpaired surrogate at index ${i}. Names must be well-formed Unicode.`);
		}
		i++;
	}
}

/**
 * Check a changed name and return whether the repeat slot may hold it.
 * @param {any} name
 * @param {boolean} topic
 */
function _checkName(name, topic) {
	if (_validNames.has(name)) return true;
	if (!_isWireName(name)) {
		if (topic) throw new LiveError('INVALID_TOPIC', 'The topic of a publish' + NAME_RULE);
		throw new LiveError('INVALID_EVENT', 'The event name of a publish' + NAME_RULE);
	}
	if (name.length > MAX_CACHED_NAME_LEN) return false;
	if (_validNames.size >= MAX_VALID_NAMES) _validNames.clear();
	// V8 keeps the whole source string alive for a substring of 13 or more code
	// units. Joining two parts gives a name of its own.
	_validNames.add(name.length < 13 ? name : [name[0], name.slice(1)].join(''));
	return true;
}

/**
 * Validate topic and event names before handing a publish to the adapter or
 * queueing it for deferred delivery. Refuses invalid topics with INVALID_TOPIC
 * and invalid event names with INVALID_EVENT, never echoing the raw value.
 * @param {any} topic
 * @param {any} event
 */
export function _assertPublishNames(topic, event) {
	if (topic !== _lastTopic && _checkName(topic, true)) _lastTopic = topic;
	if (event !== _lastEvent && _checkName(event, false)) _lastEvent = event;
}

/**
 * The error for data with no JSON form, or null. Serializes the value, so call
 * it only after a platform refusal has already happened.
 * @param {any} data
 * @returns {LiveError | null}
 */
function _dataRefusal(data) {
	/** @type {unknown} */
	let cause;
	try {
		if (typeof JSON.stringify(data ?? null) === 'string') return null;
	} catch (err) { cause = err; }
	const refusal = new LiveError('VALIDATION', 'The data of a publish has no JSON form (a BigInt, a circular reference, a function or a symbol cannot be sent)');
	if (cause !== undefined) Object.defineProperty(refusal, 'cause', { value: cause, configurable: true, writable: true });
	return refusal;
}

/**
 * Whether an adapter accepts these publish options on the deferred path.
 * Anything else is handed over synchronously inside the call so its refusal
 * reaches the caller.
 * @param {any} options
 */
export function _canDeferOptions(options) {
	if (options === null || typeof options !== 'object') return false;
	const { seq, epoch, onCommit } = options;
	return (seq === undefined || typeof seq === 'boolean' || seq === null || (Number.isSafeInteger(seq) && seq >= 1))
		&& (epoch === undefined || epoch === null || (Number.isInteger(epoch) && epoch >= 0 && epoch <= 0xffffffff))
		&& (onCommit === undefined || typeof onCommit === 'function');
}

/**
 * The error a caller gets for a publish the platform threw on: the stable code
 * when the topic, event name or data is at fault, else the platform's own error.
 * @param {any} err
 * @param {any} topic
 * @param {any} event
 * @param {any} data
 * @returns {any}
 */
export function _publishRefusal(err, topic, event, data) {
	if (err instanceof LiveError) return err;
	try { _assertPublishNames(topic, event); } catch (refusal) { return refusal; }
	return _dataRefusal(data) ?? err;
}

/**
 * Report a publish that failed after its call had returned.
 * @param {'microtask' | 'throttle' | 'debounce' | 'batch' | 'onCommit' | 'startup'} lane
 * @param {unknown} topic
 * @param {unknown} error
 * @param {number} [failed] events of the same step that failed
 * @param {boolean} [others] whether other events of the step were sent
 */
export function _reportDeferredPublish(lane, topic, error, failed = 1, others = true) {
	emitRuntimeFailure({
		component: 'server.publish', event: 'publish.deferred.failed', severity: 'error',
		message: others ? 'A publish failed after its call had returned. The other events were still sent.' : 'A publish failed after its call had returned.',
		attributes: { lane, failed }
	}, { topic, error });
}

/** Whether the batch on its way to the platform is one the ctx.publish queue sends. */
let _queued = false;

/**
 * Send a batch of the ctx.publish queue. The calls that queued it have
 * returned, so whoever sends its events one by one reports a failure.
 * @param {(entries: any[]) => void} send @param {any[]} batch
 */
export function _sendQueued(send, batch) {
	_queued = true;
	try { send(batch); } finally { _queued = false; }
}

/** Read and clear the mark of `_sendQueued`, so that it holds for one batch. */
export function _takeQueued() {
	const queued = _queued;
	_queued = false;
	return queued;
}

/**
 * Send what can be sent of a batch the platform threw on. A platform refuses a
 * batch before it sends any of it, so sending the rest again repeats nothing.
 * Entries that cannot be written are filtered out first, keeping the rest
 * together in one frame; if that still fails, each entry goes alone.
 * @param {Array<{ topic: string, event: string, data: any, options?: any }>} batch
 * @param {unknown} error
 * @param {(entries: any[]) => void} send
 */
export function _sendRemaining(batch, error, send) {
	let failed = 0;
	let topic;
	const fail = (/** @type {any} */ entry, /** @type {unknown} */ err) => {
		if (failed++ === 0) { topic = entry.topic; error = err; }
	};
	if (batch.length === 1) {
		fail(batch[0], _publishRefusal(error, batch[0].topic, batch[0].event, batch[0].data));
	} else {
		let rest = batch.filter((entry) => {
			const refusal = _publishRefusal(null, entry.topic, entry.event, entry.data);
			if (refusal === null) return true;
			fail(entry, refusal);
			return false;
		});
		if (failed > 0 && rest.length > 0) {
			try { send(rest); rest = []; } catch { /* each alone below */ }
		}
		for (const entry of rest) {
			try { send([entry]); } catch (err) { fail(entry, err); }
		}
	}
	if (failed > 0) _reportDeferredPublish('microtask', topic, error, failed);
}
