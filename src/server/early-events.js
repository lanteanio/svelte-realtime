// @ts-check
import { emitRuntimeFailure } from './runtime-failure.js';
import { _enterInFlight, _exitInFlight } from './lifecycle.js';
import { _copiedKeys } from './reactive.js';
import { aggregateRegistry, derivedRegistry, effectRegistry, webhookOutRegistry } from './state.js';

// Events published before the live modules have loaded. The generated registry
// queues effects, outbound webhooks, aggregates and derived streams as loaders,
// so their topics are unknown until each module is there. Every event waits here
// meanwhile, and a watcher receives the ones on its topics when it registers.

/** The most events that wait: the default queue length of an effect. */
export const MAX_EVENTS = 10_000;
/** The most data that waits, by a rough count of its characters and fields. */
export const MAX_BYTES = 64 * 1024 * 1024;
/** The most topics. Past this many, the loss of a new one is only counted. */
const MAX_TOPICS = 2 * MAX_EVENTS;

/** @type {Record<string, Map<string, any>>} */
export const WATCHERS = { effect: effectRegistry, webhookOut: webhookOutRegistry, aggregate: aggregateRegistry, derived: derivedRegistry };

/** @typedef {{ order: number, bytes: number, deliver: (only: any) => void }} EarlyEvent */
/** @typedef {{ events: EarlyEvent[], bytes: number, dropped: number }} EarlyTopic */
/** @type {Map<string, EarlyTopic>} */
const _byTopic = new Map();
let _waiting = 0;
let _bytes = 0;
/** Lost events on topics there was no room for. */
let _unnamed = 0;
/** Whether a stop waits for these events, like for a running handler. */
let _held = false;
let _order = 0;
/**
 * The first event each registered watcher has not received yet, should a
 * development reload register it a second time.
 * @type {Map<string, number>}
 */
const _receivedUntil = new Map();
/** The events with a lower `order` were published before the last erasure. */
export let _erasedUntil = 0;

/** An erasure of a user covers the events that wait, too. */
export function _eraseEarly() { _erasedUntil = _order; }

/** @typedef {{ events: EarlyEvent['deliver'][], bytes: number, dropped: number }} GenerationWait */
/** The data that waits for reset generations, of all aggregates together. */
let _generationBytes = 0;

/**
 * Keep an event for the watchers that are not registered yet. When the queue is
 * full, a quiet topic takes the place of the newest events on the busiest one, so
 * a stream of cursor positions cannot crowd out an order.
 * @param {string} topic
 * @param {any} data
 * @param {() => EarlyEvent['deliver']} capture - copies the event, called only when it is kept
 */
export function _keepEarly(topic, data, capture) {
	let kept = _byTopic.get(topic);
	if (!kept) {
		if (_byTopic.size >= MAX_TOPICS) {
			_unnamed++;
			return;
		}
		_byTopic.set(topic, kept = { events: [], bytes: 0, dropped: 0 });
	}
	const bytes = _roughSize(data);
	if (bytes > MAX_BYTES) {
		kept.dropped++;
		return;
	}
	while (_waiting >= MAX_EVENTS || _bytes + bytes > MAX_BYTES) {
		const other = busiest(kept, _waiting >= MAX_EVENTS);
		other.dropped++;
		if (other === kept) return;
		const last = /** @type {EarlyEvent} */ (other.events.pop());
		other.bytes -= last.bytes;
		_bytes -= last.bytes;
		_waiting--;
	}
	kept.events.push({ order: _order++, bytes, deliver: capture() });
	kept.bytes += bytes;
	_bytes += bytes;
	_waiting++;
	if (!_held) _enterInFlight();
	_held = true;
}

/** The topic that gives up an event: the one with most, or `kept` when none has clearly more. @param {EarlyTopic} kept @param {boolean} byCount */
function busiest(kept, byCount) {
	let most = kept;
	if (byCount) {
		if (kept.events.length * _byTopic.size < _waiting) {
			for (const other of _byTopic.values()) if (other.events.length > most.events.length + 1) most = other;
		}
	} else if (kept.bytes * _byTopic.size <= _bytes) {
		for (const other of _byTopic.values()) if (other.bytes > most.bytes) most = other;
	}
	return most;
}

/**
 * About how many bytes the copy of an event takes. An object that is not copied
 * counts with its own fields only: what it points at, such as the connection of
 * a database row, lives without the event. Getters of an object and `toJSON`
 * never run, and the count ends once it is past the limit.
 * @param {any} data
 * @returns {number}
 */
export function _roughSize(data) {
	let bytes = _flatSize(data);
	if (data === null || typeof data !== 'object') return bytes;
	const objects = new Set([data]);
	// The loop also reaches the objects that it adds.
	for (const value of objects) {
		const copied = _copiedKeys(value);
		if (!copied && (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)) continue;
		const keys = copied ?? Object.keys(value);
		const list = copied !== null && Array.isArray(value);
		if (!list) bytes += _keysSize(keys);
		for (let i = 0; i < keys.length; i++) {
			const field = list ? value[i] : Object.getOwnPropertyDescriptor(value, keys[i])?.value;
			bytes += _flatSize(field);
			if (copied && field !== null && typeof field === 'object') objects.add(field);
		}
		if (bytes > MAX_BYTES) break;
	}
	return bytes;
}

/**
 * What the keys of an object take: their characters, and the slots that V8
 * reserves up to the highest number among them. A copy of `{"1023":0}` has
 * 1,551 slots, so many small objects can take a thousand times their JSON.
 * @param {string[]} keys
 */
function _keysSize(keys) {
	let characters = 0;
	for (const key of keys) characters += key.length;
	let slots = 0;
	// Numbers come first, in rising order.
	for (const key of keys) {
		const index = Number(key);
		if (Number.isNaN(index)) break;
		const gap = index - slots;
		if (gap >= 0) slots = index + (index >> 1) + 17;
		// V8 uses a hash table after such a gap, and past 5,000 slots unless most are taken.
		if (gap >= 1024 || slots > 5000) return characters;
	}
	return characters + slots * 8;
}

/** @param {any} value */
function _flatSize(value) {
	if (typeof value === 'string') return 24 + value.length;
	if (value === null || typeof value !== 'object') return 16;
	return 40 + (ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? value.byteLength : 0);
}

/** Whether events wait. */
export function _hasEarly() { return _held; }

/**
 * The events that wait on `topics`, oldest first. Reports the ones there was no
 * room for, once: only now is it known that somebody watches the topic.
 * @param {string} watcher - names the registration
 * @param {string[]} topics
 */
export function _takeEarly(watcher, topics) {
	const from = _receivedUntil.get(watcher) ?? 0;
	_receivedUntil.set(watcher, _order);
	/** @type {EarlyEvent[]} */
	const events = [];
	for (const topic of new Set(topics)) {
		const kept = _byTopic.get(topic);
		if (!kept) continue;
		for (const event of kept.events) if (event.order >= from) events.push(event);
		if (kept.dropped > 0) _reportLostEvents(kept.dropped, topic);
		kept.dropped = 0;
	}
	return events.sort((a, b) => a.order - b.order);
}

/**
 * A development reload registers every watcher again. The ones that were there
 * have received each event so far, the older ones from here.
 */
export function _reloadEarly() {
	for (const [type, registry] of Object.entries(WATCHERS)) {
		for (const path of registry.keys()) _receivedUntil.set(type + ':' + path, _order);
	}
}

/** The watchers that have received some of the events that wait. */
export function _earlyReceivers() { return [..._receivedUntil.keys()]; }

/** Every watcher is registered, so nothing waits any more. */
export function _clearEarly() {
	if (_unnamed > 0) _reportLostEvents(_unnamed);
	_byTopic.clear();
	_receivedUntil.clear();
	_waiting = _bytes = _unnamed = 0;
	if (_held) _exitInFlight();
	_held = false;
}

/** Report what still waits when the server stops before the modules have loaded. */
export function _reportEarlyLost() {
	_unnamed += _waiting;
	for (const kept of _byTopic.values()) _unnamed += kept.dropped;
	_clearEarly();
}

/** Let an aggregate keep the events that come while it reads its reset generation. @param {any} entry */
export function _startGenerationWait(entry) {
	entry._untilGeneration ??= { events: [], bytes: 0, dropped: 0 };
}

/** End that wait and return what was kept. @param {any} entry @returns {GenerationWait | null} */
export function _stopGenerationWait(entry) {
	const kept = entry._untilGeneration ?? null;
	entry._untilGeneration = null;
	if (kept) _generationBytes -= kept.bytes;
	return kept;
}

/** @param {any} entry @param {any} data @param {() => EarlyEvent['deliver']} capture */
export function _keepUntilGeneration(entry, data, capture) {
	const kept = entry._untilGeneration;
	const bytes = _roughSize(data);
	if (kept.events.length >= MAX_EVENTS || _generationBytes + bytes > MAX_BYTES) {
		kept.dropped++;
		return;
	}
	kept.events.push(capture());
	kept.bytes += bytes;
	_generationBytes += bytes;
}

/** @param {number} dropped @param {string} [topic] */
export function _reportLostEvents(dropped, topic) {
	emitRuntimeFailure({
		component: 'server.reactive', event: 'reactive.early-events.dropped', severity: 'error',
		message: 'Events did not reach the watchers of live modules that were still loading.',
		attributes: { dropped }
	}, topic === undefined ? {} : { topic });
}
