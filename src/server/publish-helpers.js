// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimer, clearTimer, monotonicNow, microtask, wallEpoch } from '../shared/runtime.js';
import { _MAX_TIMER_DELAY_MS } from '../shared/function-timeout.js';
import { isProxy } from 'node:util/types';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { isPage } from '../shared/merge.js';
import { LiveError } from './live-error.js';
import { _assertPublishNames, _publishRefusal, _reportDeferredPublish } from './publish-guard.js';
import { _reactiveHops, _runAtHop, _runAwaited } from './reactive-hops.js';
import { _isAwaited, _workRound } from './work-lane.js';
import { _IS_DEV } from './env.js';
import { state, registry, _topicRedact, _declaredRedact, _declaredStreamTopic, _silentTopicWatch, _declaredCoalesce, _declaredCoalescePattern, _topicTransform, _declaredTransform, _declaredTransformPatterns, _otherTransformOwners, _transformMatches, _topicStaleWatch } from './state.js';
import { _stripAnyTenantTopic, _isSharedTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { _observeSilentTopicPublish } from './dev-warnings.js';
import { _isPromised } from './plain-value.js';
import { createTopicReservations, topicFamily } from './topic-reservations.js';
import { _report } from './reporter.js';
import { _hasRedactingOwners, _ownerCovers, _ownerRedaction } from './topic-owners.js';
import { _observeWrapperPublish } from './replay-outcome.js';
import { heldPublishes, _holdPublish } from './held-publishes.js';

/** Framework frames do not use an adapter worker's local sequence counter. */
export const UNSEQUENCED = Object.freeze({ seq: false });

/** Whether a watchdog waits for events on some topic. */
export const _watchesSilence = () => _topicStaleWatch.size > 0 || _silentTopicWatch.size > 0;

/**
 * Mark a topic as live for its `staleAfterMs` watchdog and for the silent-topic
 * warning of development. Both ask "does this topic receive events", not "did a
 * handler here call ctx.publish", so every event that passes this server
 * reports here, wherever it was published. Two Map.size checks while nothing
 * is armed.
 * @param {string} topic
 */
export function _noteTopicPublish(topic) {
	if (_topicStaleWatch.size > 0) {
		const watch = _topicStaleWatch.get(topic);
		if (watch) watch.lastEventAt = wallEpoch();
	}
	if (_silentTopicWatch.size > 0) _observeSilentTopicPublish(topic);
}

/**
 * The framework-internal publish choke point. Every bare `platform.publish`
 * outside the ctx publish helper (which observes at its own entry) routes
 * through here so the dev watchdog sees the traffic; scripts/check-publish-routing.js
 * pins that no other call site exists.
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {any} [options]
 * @returns {any}
 */
export function _platformPublish(platform, topic, event, data, options) {
	_assertPublishNames(topic, event);
	_noteTopicPublish(topic);
	let result;
	try { result = _sendProjected(platform, topic, event, data, options, true); }
	catch (err) { throw _publishRefusal(err, topic, event, data); }
	if (result !== null && typeof result === 'object') _observeWrapperPublish(platform, result);
	return result;
}

/**
 * On a publish method that projects the rows an application hands it: the
 * same method for a row that was projected already. Every publish of this
 * package takes it, so no row is projected twice. It names its method,
 * because a spy or another wrapper may copy the properties of what it wraps.
 */
const PROJECTED = Symbol('svelte-realtime.projected');

/** @param {any} method @returns {((...args: any[]) => any) | undefined} */
function _projectedEntry(method) {
	const entry = method[PROJECTED];
	return entry !== undefined && entry.method === method ? entry.send : undefined;
}

/** `platform.publish` for a projected row. @param {any} platform @param {string} topic @param {string} event @param {any} data @param {any} [options] @param {boolean} [noted] The caller has just recorded activity on the topic. */
export function _sendProjected(platform, topic, event, data, options, noted = false) {
	const send = _projectedEntry(platform.publish);
	if (send !== undefined) return send(topic, event, data, options, noted);
	return _handOver([{ topic, event, data }], () => platform.publish(topic, event, data, options));
}

/** `platform.publishBatched` for projected rows. @param {any} platform @param {any} messages @param {any} [options] */
export function _sendProjectedBatched(platform, messages, options) {
	const send = _projectedEntry(platform.publishBatched);
	if (send !== undefined) return send(messages, options);
	return _handOver(messages, () => platform.publishBatched(messages, options));
}

/** `platform.batch` for projected rows. @param {any} platform @param {any} messages @param {any} [options] */
export function _sendProjectedBatch(platform, messages, options) {
	const send = _projectedEntry(platform.batch);
	if (send !== undefined) return send(messages, options);
	return _handOver(messages, () => platform.batch(messages, options));
}

// A publish method of the application (a wrapper, a replacement, the platform
// it passed to handleRpc) usually ends in one that projects. While it runs, a
// row it was handed is recognized there: the row itself, or a copy by its
// content. A row it kept back is recognized by content later, for a while: a
// raw row equal to it holds only what clients were about to get.

/**
 * @typedef {{ count: number, sent: number, event: any }} HandedRow
 * @typedef {{ entries: any[], next: number, rows: Map<any, Map<any, HandedRow>> | null, texts: Map<any, Map<string, HandedRow>> | null, outer: Handover | null }} Handover
 */

/** The innermost method of the application that is running with projected rows. @type {Handover | null} */
let _open = null;
/** The row a NOTIFY bridge got last, until the end of this run. @type {Handover | null} */
let _notified = null;
let _notifiedEnds = false;

/** @param {any[]} entries @param {Handover | null} outer @returns {Handover} */
const _handover = (entries, outer) => ({ entries, next: 0, rows: null, texts: null, outer });

/** @param {any} entry */
const _isRow = (entry) => entry != null && _carriesRow(entry.topic, entry.event, entry.data);

/** @param {Handover} handover */
function _handedRows(handover) {
	if (handover.rows !== null) return handover.rows;
	const rows = handover.rows = new Map();
	for (const [i, entry] of handover.entries.entries()) {
		if (!_isRow(entry)) continue;
		let own = rows.get(entry.topic);
		if (own === undefined) rows.set(entry.topic, own = new Map());
		let row = own.get(entry.data);
		if (row === undefined) own.set(entry.data, row = { count: 0, sent: 0, event: entry.event });
		row.count++;
		if (i < handover.next) row.sent++;
	}
	return rows;
}

/** @template T @param {any} messages projected rows @param {() => T} run @returns {T} */
function _handOver(messages, run) {
	if (!_isArray(messages) || (!_hasTransforms() && !_hasRedactors())) return run();
	// The method may change the list, its entries and what they point to.
	const entries = messages.map(entry => (entry == null ? null : { topic: entry.topic, event: entry.event, data: entry.data }));
	const handover = _open = _handover(entries, _open);
	try { return run(); }
	finally {
		_open = handover.outer;
		_keepUnsent(handover);
	}
}

/**
 * What runs while a row goes out, such as `onCommit`, does not belong to the
 * method that sent it.
 * @template T @param {() => T} run @returns {T}
 */
function _apart(run) {
	const open = _open;
	_open = null;
	try { return run(); }
	finally { _open = open; }
}

/** @param {Handover} handover */
function _keepUnsent(handover) {
	if (handover.rows === null) {
		while (handover.next < handover.entries.length && !_isRow(handover.entries[handover.next])) handover.next++;
		if (handover.next === handover.entries.length) return;
	}
	for (const [topic, own] of _handedRows(handover)) {
		for (const [data, row] of own) for (; row.sent < row.count; row.sent++) if (!_giveBack(handover.outer, topic, data)) _expectProjected(topic, row.event, data);
	}
}

/** A method around this one that was handed the same row may still send it. @param {Handover | null} handover @param {string} topic @param {any} data */
function _giveBack(handover, topic, data) {
	for (; handover !== null; handover = handover.outer) {
		const row = _handedRows(handover).get(topic)?.get(data);
		if (row === undefined) continue;
		row.sent--;
		return true;
	}
	return false;
}

/** Whether this is one of the rows, and counts it as sent. @param {Handover} handover @param {string} topic @param {any} data */
function _isHanded(handover, topic, data) {
	if (handover.rows === null) {
		// Most methods pass their rows on in order.
		const { entries } = handover;
		while (handover.next < entries.length && !_isRow(entries[handover.next])) handover.next++;
		const entry = entries[handover.next];
		if (entry !== undefined && entry.topic === topic && entry.data === data) {
			handover.next++;
			return true;
		}
	}
	const own = _handedRows(handover).get(topic);
	if (own === undefined) return false;
	let row = own.get(data);
	if (row === undefined) {
		handover.texts ??= new Map();
		let texts = handover.texts.get(topic);
		if (texts === undefined) {
			handover.texts.set(topic, texts = new Map());
			for (const [handed, entry] of own) {
				const key = _contentKey(topic, handed);
				const same = key === null ? undefined : texts.get(key);
				if (same === undefined) { if (key !== null) texts.set(key, entry); }
				else {
					// Equal rows are counted together.
					same.count += entry.count;
					same.sent += entry.sent;
					own.set(handed, same);
				}
			}
		}
		const key = _contentKey(topic, data);
		row = key === null ? undefined : texts.get(key);
		if (row === undefined) return false;
	}
	row.sent++;
	return true;
}

/** Rows the application kept back, by topic and content, oldest first. @type {Map<string, { count: number, until: number }>} */
const _expected = new Map();
/** What `_expected` may hold, in characters and `_EXPECTED_ENTRY` for each row. A larger row is not kept. */
const _EXPECTED_MAX = 4_000_000;
const _EXPECTED_ENTRY = 100;
/** How long, in milliseconds. */
const _EXPECTED_FOR = 10_000;
let _expectedSize = 0;

/** @param {string} topic @param {any} data @returns {string | null} null when it cannot be sent as JSON */
function _contentKey(topic, data) {
	try {
		const json = JSON.stringify(data);
		return json === undefined ? null : topic + '\n' + json;
	} catch { return null; }
}

/** @internal Tests only. */
export function _resetExpected() {
	_expected.clear();
	_expectedSize = 0;
}

/** @param {string} key */
function _dropExpected(key) {
	_expected.delete(key);
	_expectedSize -= key.length + _EXPECTED_ENTRY;
}

/** @param {any} topic @param {any} event @param {any} data */
function _expectProjected(topic, event, data) {
	if (!_carriesRow(topic, event, data) || !_hasPolicy(topic)) return;
	const key = _contentKey(topic, data);
	if (key === null || key.length > _EXPECTED_MAX) return;
	const count = _expected.get(key)?.count ?? 0;
	if (count !== 0) _dropExpected(key);
	const at = monotonicNow();
	_expected.set(key, { count: count + 1, until: at + _EXPECTED_FOR });
	_expectedSize += key.length + _EXPECTED_ENTRY;
	_dropOldest(at);
}

/** @param {number} at Drop the rows that are too old by then, or too many. */
function _dropOldest(at) {
	for (const [oldest, { until }] of _expected) {
		if (_expectedSize <= _EXPECTED_MAX && until > at) break;
		_dropExpected(oldest);
	}
}

/** Whether this row was projected before it came here. Counts it as arrived. @param {string} topic @param {any} data */
function _wasProjected(topic, data) {
	_dropOldest(monotonicNow());
	const key = _expected.size === 0 ? null : _contentKey(topic, data);
	const entry = key === null ? undefined : _expected.get(key);
	if (entry === undefined) return false;
	if (--entry.count === 0) _dropExpected(/** @type {string} */ (key));
	return true;
}

/** Whether a stream of this name projects or redacts, or may once it is known. @param {string} topic */
function _hasPolicy(topic) {
	try { return (_hasTransforms() && _resolveTransform(topic) != null) || (_hasRedactors() && _resolveRedactor(topic) != null); }
	catch { return true; }
}

/**
 * A database row whose policies are not known yet. The bridge hands it on to
 * the platform, which keeps it until they are.
 */
export class HeldRow {
	/** @param {any} row */
	constructor(row) { this.row = row; }
	/** Only a bus that relays before the platform publishes gets here. */
	toJSON() { throw _policiesMissing(); }
}

/**
 * The row a NOTIFY bridge is about to publish or deliver, or null. If the
 * bridge does not tell the event, a page is told from a row that has columns
 * of these names by its members: a page has rows and controls, nothing else.
 * @param {string} topic @param {any} row @param {string} [event]
 */
export function _projectNotify(topic, row, event) {
	if (heldPublishes !== null) return { data: new HeldRow(row) };
	if (event === undefined) event = isPage(row) && _isArray(row.data) && Object.keys(row).every(key => key === 'data' || key === 'hasMore' || key === 'cursor') ? 'refreshed' : '';
	const data = _projectEvent(topic, event, row);
	if (data === REDACT_DROP) return null;
	// The bridge publishes it next, on a platform the application may have
	// wrapped, or delivers it.
	if (!_hasTransforms() && !_hasRedactors()) return { data };
	if (_notified !== null) _keepUnsent(_notified);
	_notified = _handover([{ topic, event, data }], null);
	if (!_notifiedEnds) {
		_notifiedEnds = true;
		microtask(() => {
			const last = _notified;
			_notifiedEnds = false;
			_notified = null;
			if (last !== null) _keepUnsent(last);
		});
	}
	return { data };
}

/** The bridge delivered its row instead of publishing it. */
export function _noteDelivered() { _notified = null; }

/** The scoped publisher of `platform.topic(name)`. @param {(topic: string, event: string, data: any, options?: any) => any} publish */
export function _topicPublisher(publish) {
	return (/** @type {string} */ name) => ({
		publish: (/** @type {string} */ event, /** @type {any} */ data, /** @type {any} */ options) => publish(name, event, data, options),
		created: (/** @type {any} */ data, /** @type {any} */ options) => publish(name, 'created', data, options),
		updated: (/** @type {any} */ data, /** @type {any} */ options) => publish(name, 'updated', data, options),
		deleted: (/** @type {any} */ data, /** @type {any} */ options) => publish(name, 'deleted', data, options),
		set: (/** @type {any} */ value, /** @type {any} */ options) => publish(name, 'set', value, options),
		increment: (amount = 1, /** @type {any} */ options) => publish(name, 'increment', amount, options),
		decrement: (amount = 1, /** @type {any} */ options) => publish(name, 'decrement', amount, options)
	});
}

const WRAPPED_PLATFORM = Symbol.for('svelte-adapter-uws-extensions.wrapped-platform.v1');

/**
 * An object that takes other methods and hands on the rest of a platform.
 * One of the application can have private fields, so its own methods and
 * getters still run on itself.
 * @param {any} platform
 */
function _viewOf(platform) {
	const view = Object.create(platform);
	if (!isProxy(platform) && Object.getPrototypeOf(platform) === Object.prototype) return view;
	/** @type {WeakMap<Function, Function>} */
	const members = new WeakMap();
	const outer = new Proxy(view, {
		get(own, key) {
			if (Object.hasOwn(own, key)) return own[key];
			const value = platform[key];
			if (typeof value !== 'function') return value;
			let member = members.get(value);
			if (member === undefined) {
				members.set(value, member = new Proxy(value, {
					apply: (method, self, args) => Reflect.apply(method, self === outer ? platform : self, args)
				}));
			}
			return member;
		}
	});
	return outer;
}

/** The platform with another `publish`. @param {any} platform @param {(topic: string, event: string, data: any, options?: any) => any} publish */
export const _publishView = (platform, publish) => Object.defineProperties(_viewOf(platform), {
	publish: { value: publish },
	// State the extensions keep per platform stays with the platform itself.
	[WRAPPED_PLATFORM]: { get: () => platform[WRAPPED_PLATFORM] ?? platform }
});

/** @type {WeakMap<object, any>} */
const _replayViews = new WeakMap();

/** The platform a replay store broadcasts projected rows on, which can be long after this call. @param {any} platform */
export function _replayTarget(platform) {
	if (!_hasTransforms() && !_hasRedactors()) return platform;
	let view = _replayViews.get(platform);
	if (view === undefined) {
		_replayViews.set(platform, view = _publishView(platform, (topic, event, data, options) => _sendProjected(platform, topic, event, data, options)));
	}
	return view;
}

/**
 * What a stream tells about rows the application published on the platform:
 * once per declaration that they do not fit its projection.
 * @typedef {{ key: string | null, reported: boolean }} DirectNote
 */

/** @param {DirectNote | null} note @param {'failed' | 'missing-key'} reason */
function _reportDirect(note, reason) {
	if (note === null || note.reported) return;
	note.reported = true;
	let stream;
	for (const [path, entry] of registry) {
		if ((/** @type {any} */ (entry)?.__lazy ? /** @type {any} */ (entry).__loaded : entry)?.__directNote === note) { stream = path; break; }
	}
	emitOperationalEvent({
		source: 'svelte-realtime', component: 'server.publish', event: 'stream.projection.direct-publish',
		severity: 'warn', dataClass: 'operational',
		message: reason === 'failed'
			? 'The transform or piiRedact of a stream failed on a row published on the platform, and the event was dropped. Pass the original row, not one that is projected already.'
			: 'A row published on the platform lost the key of its stream in transform or piiRedact, so clients cannot match it. Pass the original row, not one that is projected already.',
		attributes: { stream, reason }
	});
}

/** Whether a row had the key before, and not after. @param {any} data @param {any} wire @param {string} key */
function _losesKey(data, wire, key) {
	if (!_isArray(data)) return data?.[key] != null && wire?.[key] == null;
	for (let i = 0; i < data.length; i++) if (data[i]?.[key] != null && wire?.[i]?.[key] == null) return true;
	return false;
}

/**
 * Whether an event replaces a paginated stream with a page object. Its rows
 * are projected like those of the first load, and the page is built again
 * from its controls, so nothing else in it goes out.
 * @param {string} event @param {any} data
 */
export const _isPageEvent = (event, data) => event === 'refreshed' && isPage(data);

/** @param {{ hasMore: any, cursor?: any }} page @param {any} rows projected */
export const _pageOf = (page, rows) => ({ data: rows, hasMore: page.hasMore, cursor: page.cursor });

/**
 * `_projectAndRedactOrDrop` for an event whose name is known.
 * @param {string} topic @param {string} event @param {any} data @param {boolean} [deferred] @param {boolean} [ownedOutput]
 * @param {{ note: DirectNote | null }} [used]
 */
export function _projectEvent(topic, event, data, deferred = true, ownedOutput = false, used) {
	if (!_isPageEvent(event, data)) return _projectAndRedactOrDrop(topic, data, deferred, ownedOutput, used);
	const rows = _projectAndRedactOrDrop(topic, data.data, deferred, ownedOutput, used);
	if (rows === REDACT_DROP) return rows;
	const covered = rows !== data.data || (_hasTransforms() && _resolveTransform(topic, undefined, ownedOutput)) || (_hasRedactors() && _resolveRedactor(topic, ownedOutput));
	return covered ? _pageOf(data, rows) : data;
}

/** Whether a publish of the application carries a row a stream may project. */
const _carriesRow = (/** @type {any} */ topic, /** @type {any} */ event, /** @type {any} */ data) =>
	data != null && _isOwnEvent(topic, event);

/** Whether the application publishes it, not the framework. One without a value still has its place in the order. */
const _isOwnEvent = (/** @type {any} */ topic, /** @type {any} */ event) =>
	typeof topic === 'string' && !topic.startsWith('__') && !(typeof event === 'string' && event.startsWith('__'));

/**
 * What an application hands to `platform.publish` itself, after the stream's
 * transform and redaction, or REDACT_DROP. Like `publish()`, a failure
 * without an `onError` reaches the caller.
 * @param {any} topic @param {any} event @param {any} data
 */
export function _projectDirect(topic, event, data) {
	if (!_carriesRow(topic, event, data)) return data;
	for (let handover = _open; handover !== null; handover = handover.outer) if (_isHanded(handover, topic, data)) return data;
	if (_notified !== null && _isHanded(_notified, topic, data)) return data;
	if (_expected.size !== 0 && _hasPolicy(topic) && _wasProjected(topic, data)) return data;
	// A bus that reports commits hands on a stand-in whose fields are in its JSON.
	if (typeof data.toJSON === 'function' && Object.keys(data).join() === 'toJSON' && _hasPolicy(topic)) data = data.toJSON();
	/** @type {{ note: DirectNote | null }} */
	const used = { note: null };
	let wire;
	try { wire = _projectEvent(topic, event, data, false, false, used); }
	catch (err) {
		_reportDirect(used.note, 'failed');
		throw err;
	}
	const { note } = used;
	if (note !== null && !note.reported) {
		if (wire === REDACT_DROP) _reportDirect(note, 'failed');
		else if (note.key !== null && (_isPageEvent(event, data) ? _losesKey(data.data, wire.data, note.key) : _losesKey(data, wire, note.key))) _reportDirect(note, 'missing-key');
	}
	return wire;
}

/**
 * The same for the entries of a batch. Entries are replaced, never changed,
 * and all are projected before the first one is sent. `kept` receives the
 * places of the entries that go out, once a policy drops one.
 * @param {any} messages @param {number[]} [kept]
 */
export function _projectDirectBatch(messages, kept) {
	if (!Array.isArray(messages) || (!_hasTransforms() && !_hasRedactors())) return messages;
	/** @type {any[] | null} */
	let out = null;
	let dropped = false;
	for (let i = 0; i < messages.length; i++) {
		const entry = messages[i];
		const data = entry == null ? undefined : entry.data;
		const wire = entry == null ? undefined : _projectDirect(entry.topic, entry.event, data);
		if (out === null && wire === data) continue;
		out ??= messages.slice(0, i);
		if (wire === REDACT_DROP) {
			if (kept && !dropped) for (let k = 0; k < i; k++) kept.push(k);
			dropped = true;
			continue;
		}
		if (dropped) kept?.push(i);
		out.push(wire === data ? entry : { ...entry, data: wire });
	}
	return out ?? messages;
}

/** @type {WeakMap<object, any>} */
const _wrapperViews = new WeakMap();

/**
 * Make a platform an application wrapped project the rows it is given before
 * the wrapper sees them. Its publish methods are replaced in place, so the
 * handlers get the wrapper itself. One that cannot be changed, or would pass
 * the change on to the platform behind it, gets a view. Without a policy there
 * is nothing to do, and a wrapper made for each message costs nothing.
 * @param {any} wrapped
 */
export function _projectWrapper(wrapped) {
	if (!state.hasPolicy && !_hasTransforms() && !_hasRedactors()) return wrapped;
	const isRaw = (/** @type {string} */ key) => typeof wrapped[key] === 'function' && _projectedEntry(wrapped[key]) === undefined;
	if (!isRaw('publish') && !isRaw('publishBatched') && !isRaw('batch') && !isRaw('topic')) return wrapped;
	let platform = wrapped;
	if (isProxy(wrapped) || !Object.isExtensible(wrapped) || ['publish', 'publishBatched', 'batch', 'topic'].some(key => Object.getOwnPropertyDescriptor(wrapped, key)?.configurable === false)) {
		platform = _wrapperViews.get(wrapped);
		if (platform === undefined) _wrapperViews.set(wrapped, platform = _viewOf(wrapped));
	}
	/** @param {string} key @param {(method: Function) => Function} project */
	const replace = (key, project) => {
		const method = platform[key];
		if (typeof method !== 'function' || _projectedEntry(method) !== undefined) return;
		Object.defineProperty(platform, key, { value: project(method), writable: true, configurable: true, enumerable: true });
	};
	replace('publish', method => _projecting((topic, event, data, options) =>
		_handOver([{ topic, event, data }], () => method.call(wrapped, topic, event, data, options))));
	const list = (/** @type {Function} */ method) => (/** @type {any} */ messages, /** @type {any} */ options) =>
		_handOver(messages, () => method.call(wrapped, messages, options));
	replace('publishBatched', method => _projectingBatch(list(method)));
	replace('batch', method => _projectingList(list(method)));
	replace('topic', method => _projectingTopic(name => method.call(wrapped, name)));
	return platform;
}

/** @param {any} platform */
export const _isBusWrapper = (platform) => platform?.[WRAPPED_PLATFORM] !== undefined;

/** A platform for `handleRpc` that says it is a bus wrapper. Any other is left as the application made it. @param {any} platform */
export function _projectBusWrapper(platform) {
	return _isBusWrapper(platform) ? _projectWrapper(platform) : platform;
}

/** `platform.topic` of a wrapper, whose helpers may go anywhere. @param {(name: string) => any} scope */
const _projectingTopic = (scope) => _withEntry((/** @type {string} */ name) => {
	const target = scope(name), scoped = Object.create(target);
	const send = (/** @type {string} */ event, /** @type {any} */ data, /** @type {(wire: any) => any} */ pass) => {
		if (heldPublishes !== null && _isOwnEvent(name, event)) return _wait(name, send, [event, data, pass], 1);
		const wire = _projectDirect(name, event, data);
		if (wire === REDACT_DROP) return false;
		return _handOver([{ topic: name, event, data: wire }], () => pass(wire));
	};
	for (const event of ['created', 'updated', 'deleted', 'set', 'increment', 'decrement']) {
		if (typeof target[event] !== 'function') continue;
		const publish = (/** @type {any} */ data, /** @type {any} */ options) => send(event, data, wire => target[event](wire, options));
		scoped[event] = publish;
	}
	if (typeof target.publish === 'function') {
		const publish = (/** @type {string} */ event, /** @type {any} */ data, /** @type {any} */ options) => send(event, data, wire => target.publish(event, wire, options));
		scoped.publish = publish;
	}
	return scoped;
}, scope);

/**
 * `send` for rows of the application, with `send` itself for projected ones.
 * @param {(topic: string, event: string, data: any, options?: any) => any} send
 * @param {boolean} [last] No method of the application comes after it.
 */
export function _projecting(send, last = false) {
	const { name } = send;
	const publish = { [name]: (/** @type {string} */ topic, /** @type {string} */ event, /** @type {any} */ data, /** @type {any} */ options) => {
		if (_hasTransforms() || _hasRedactors()) {
			if (heldPublishes !== null && _isOwnEvent(topic, event)) {
				return _wait(topic, publish, [topic, event, data instanceof HeldRow ? data.row : data, options], 2);
			}
			const wire = _projectDirect(topic, event, data);
			if (wire === REDACT_DROP) return false;
			if (last && _open !== null) return _apart(() => send(topic, event, wire, options));
			data = wire;
		}
		return send(topic, event, data, options);
	} }[name];
	return _withEntry(publish, send);
}

/**
 * @param {(messages: any, options?: any) => any} send
 * @param {boolean} [last]
 * @param {boolean} [receives] Rows from another instance come here too.
 */
export function _projectingBatch(send, last = false, receives = false) {
	const { name } = send;
	const publish = { [name]: (/** @type {any} */ messages, /** @type {any} */ options) => {
		const received = receives && _isReceivedBatch(messages);
		if (heldPublishes !== null && !received && _hasOwnEvents(messages)) return _wait(messages[0]?.topic, publish, [messages, options], 0);
		const list = received ? messages : _projectDirectBatch(messages);
		return last && _open !== null ? _apart(() => send(list, options)) : send(list, options);
	} }[name];
	return _withEntry(publish, send);
}

/**
 * `batch` answers for each entry, so a dropped one keeps its place there.
 * @param {(messages: any, options?: any) => any} send
 * @param {boolean} [last]
 */
export function _projectingList(send, last = false) {
	const pass = (/** @type {any} */ list, /** @type {any} */ options) =>
		(last && _open !== null ? _apart(() => send(list, options)) : send(list, options));
	const { name } = send;
	const publish = { [name]: (/** @type {any} */ messages, /** @type {any} */ options) => {
		if (heldPublishes !== null && _hasOwnEvents(messages)) {
			_wait(messages[0]?.topic, publish, [messages, options], 0);
			return messages.map(() => true);
		}
		/** @type {number[]} */
		const kept = [];
		const list = _projectDirectBatch(messages, kept);
		if (list === messages || list.length === messages.length) return pass(list, options);
		const onCommit = options?.onCommit;
		const results = pass(list, typeof onCommit !== 'function' ? options : {
			...options,
			onCommit: (/** @type {any} */ commit) => onCommit({ ...commit, index: kept[commit.index] })
		});
		if (!Array.isArray(results)) return results;
		const all = new Array(messages.length).fill(false);
		for (let i = 0; i < results.length; i++) all[kept[i]] = results[i];
		return all;
	} }[name];
	return _withEntry(publish, send);
}

/** @param {Function} publish @param {Function} send */
function _withEntry(publish, send) {
	/** @type {any} */ (publish)[PROJECTED] = { method: publish, send };
	return /** @type {any} */ (publish);
}

/** @param {any} messages */
const _isReceivedBatch = (messages) => Array.isArray(messages) && messages.length > 0
	&& messages.every((entry) => entry?.options?.relay === false);

/** `platform.topic` on the publish the platform has at each call. @param {any} platform */
export function _platformTopics(platform) {
	const make = _topicPublisher((topic, event, data, options) => platform.publish(topic, event, data, options));
	/** @type {Map<string, any>} */
	const helpers = new Map();
	const topic = (/** @type {string} */ name) => {
		let helper = helpers.get(name);
		if (helper === undefined) helper = make(name);
		else helpers.delete(name);
		helpers.set(name, helper);
		if (helpers.size > 256) helpers.delete(/** @type {string} */ (helpers.keys().next().value));
		return helper;
	};
	return _withEntry(topic, topic);
}

/**
 * Sentinel returned by `_redactOrDrop` when a topic's piiRedact redactor threw.
 * Fail-closed: the caller MUST NOT publish on this value.
 */
export const REDACT_DROP = Symbol('svti.redact.drop');

const _redactReservations = createTopicReservations();
/** Redactors of the topicMetadata families, by prefix. @type {Map<string, { redact: Function, onError: Function | null }>} */
const _familyRedact = new Map();

/** Whether any publish on this instance can need a redactor. */
export function _hasRedactors() {
	return _topicRedact.size !== 0 || _declaredRedact.size !== 0 || _hasRedactingOwners() || _familyRedact.size !== 0;
}

/**
 * Reserve exact coverage only when the declarations alone would not apply the
 * same policy after the last local subscriber leaves.
 * @param {string} topic
 * @param {Function} redact
 * @param {Function | null} onError
 * @param {import('./topic-reservations.js').TopicCaller} caller
 */
export function _reserveRedactTopic(topic, redact, onError, caller) {
	const isShared = _isSharedTopic(topic);
	const logical = isShared ? topic : _stripAnyTenantTopic(topic);
	const strippedValid = logical !== topic && !logical.startsWith(_SHARED_TOPIC_NS) && !logical.startsWith(_TENANT_TOPIC_NS);
	if (!_declaredRedact.has(topic) && (!strippedValid || !_declaredRedact.has(logical))) {
		const family = topicFamily(logical);
		if (family ? family.piiRedact === redact && (family.onError ?? null) === onError
			: _isUnownedName(logical, isShared) && _ownerCovers(isShared ? logical.slice(_SHARED_TOPIC_NS.length) : logical, isShared, redact, onError)) return null;
	}
	const settle = _redactReservations.reserve(topic, caller);
	if (settle === false) return false;
	return (/** @type {boolean} */ admitted) => {
		settle(admitted);
		if (admitted) _declaredRedact.set(topic, { redact, onError });
	};
}

/** @param {Map<string, import('./topic-reservations.js').TopicFamily>} families */
export function _installRedactFamilies(families) {
	for (const { prefix, piiRedact, onError } of families.values()) {
		if (piiRedact) _familyRedact.set(prefix, { redact: piiRedact, onError: onError ?? null });
	}
	_redactReservations.promoteIdle((name, family) => {
		const old = _declaredRedact.get(name);
		return !!old && old.redact === family.piiRedact && old.onError === (family.onError ?? null) && _declaredRedact.delete(name);
	});
}

/** Reset admitted exact-topic reservations. Tests only. @internal */
export function _resetRedactReservations() {
	_redactReservations.clear();
	_familyRedact.clear();
}

/** Resolve declared coalescing even when the publishing replica has no members. */
export function _resolveCoalesce(topic) {
	if (typeof topic !== 'string') return null;
	const isShared = _isSharedTopic(topic);
	const logical = !isShared && topic.charCodeAt(0) === 64 ? _stripAnyTenantTopic(topic) : topic;
	if (!isShared && (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS))) return null;
	const exact = _declaredCoalesce.get(logical);
	if (exact) return exact;
	if (_declaredCoalescePattern.size === 0 || _declaredStreamTopic.has(logical)) return null;
	for (const entry of _declaredCoalescePattern.values()) {
		if (logical.startsWith(entry.prefix) && entry.verify(logical)) return entry;
	}
	return null;
}

// A writer that already passed the RPC reload barrier can finish while the
// registry is empty. Do not let its old projected topics escape unprotected.
let heldTransforms = null;
let hasProjectionDeclarations = false;
/** Starts loading the modules that declare stream policies, while any is missing. @type {(() => void) | null} */
let missingPolicies = null;
let isPolicyBroken = false;

/** @param {(() => void) | null} load @param {boolean} [isBroken] - one has failed */
export function _holdForPolicies(load, isBroken = false) {
	missingPolicies = load;
	isPolicyBroken = isBroken;
	_refreshProjectionCache();
}

/** @param {any} messages */
const _hasOwnEvents = (messages) => _isArray(messages) && messages.some((entry) => entry != null && _isOwnEvent(entry.topic, entry.event));

/**
 * Hold a publish, and load what it waits for if nothing else does. It takes the
 * call as a function and its arguments: a closure in the caller would cost
 * every publish, also when nothing waits.
 * @param {unknown} topic
 * @param {(...args: any[]) => unknown} send
 * @param {any[]} args
 * @param {number} at - where the data is
 */
export function _wait(topic, send, args, at) {
	_holdPublish(topic, args[at], copy => {
		args[at] = copy;
		return send(...args);
	});
	missingPolicies?.();
	return true;
}

/** Without every policy, nobody can tell whether a name needs a redactor or a transform. */
function _assertPoliciesLoaded() {
	if (missingPolicies === null) return;
	missingPolicies();
	throw _policiesMissing();
}

function _policiesMissing() {
	return new LiveError('UNAVAILABLE', isPolicyBroken
		? 'A live module that may redact or transform did not load, so nothing can be published. The server log names it.'
		: 'The live modules that declare stream policies are not loaded yet. Await realtime().init(ctx), or setCronPlatform(platform) without realtime(), before publishing.');
}

// Recompute on declaration changes so ordinary publishing needs only the
// active map and this flag, including while a dev reload is pending.
export function _refreshProjectionCache() {
	_transformMatches.clear();
	hasProjectionDeclarations = !!(_declaredTransform.size || _declaredTransformPatterns.size || heldTransforms || missingPolicies || heldPublishes);
}

export function _holdTransforms(snapshot) {
	if (!snapshot || !heldTransforms) heldTransforms = snapshot;
	_refreshProjectionCache();
}

export function _hasTransforms() {
	return hasProjectionDeclarations || _topicTransform.size !== 0;
}

function _checkHeldTransform(topic, logical) {
	const snap = heldTransforms;
	if (_topicTransform.has(topic) || snap.declaredTransform.has(logical) ||
		(!snap.declaredStreamTopic.has(logical) && _matchTransform(logical, snap))) {
		throw new LiveError('UNAVAILABLE', 'Stream projection is reloading');
	}
}

/**
 * The wire name identifies an active subscription. Declarations and application
 * selectors use the logical name, which scoped callers already have.
 * @param {string} topic
 * @param {string} [logical]
 * @param {boolean} [ownedOutput]
 */
export function _resolveTransform(topic, logical, ownedOutput = false) {
	if (missingPolicies !== null) _assertPoliciesLoaded();
	if (typeof topic !== 'string') return null;
	if (logical === undefined) logical = topic.charCodeAt(0) === 64 ? _stripAnyTenantTopic(topic) : topic;
	if (heldTransforms) _checkHeldTransform(topic, logical);
	const entry = _lookupTransform(topic, logical, ownedOutput);
	if (entry) {
		const family = topicFamily(logical);
		if (family && (!!entry.projectionReplay !== family.replay || (entry.redact ?? undefined) !== family.piiRedact ||
			(family.piiRedact && (entry.onError ?? undefined) !== family.onError))) {
			throw new LiveError('VALIDATION', 'Projection conflicts with its topicMetadata family');
		}
	}
	return entry;
}

/** @param {string} topic @param {string} logical @param {boolean} ownedOutput */
function _lookupTransform(topic, logical, ownedOutput) {
	const exact = _declaredTransform.size && _declaredTransform.get(logical);
	if (exact) return exact;
	if (_declaredTransformPatterns.size && !ownedOutput && !_declaredStreamTopic.has(logical)) {
		const cached = _transformMatches.get(logical);
		const match = cached === undefined ? _matchTransform(logical) : cached;
		if (match) return match;
	}
	const active = _topicTransform.size ? _topicTransform.get(topic) : null;
	if (!active?.route) return active;
	const registered = registry.get(active.route);
	const entry = (registered?.__lazy ? registered.__loaded : registered)?.__streamProjection;
	return entry?.transform && typeof entry.topic === 'function' && !entry.explicit ? entry : null;
}

/** @param {string} logical @param {any} [snapshot] */
function _matchTransform(logical, snapshot) {
	let match = null;
	let checked = false;
	for (const entry of snapshot?.declaredTransformPatterns ?? _declaredTransformPatterns) {
		if (!logical.startsWith(entry.prefix)) continue;
		checked = true;
		const accepted = entry.verify(logical);
		if (typeof accepted !== 'boolean') {
			if (accepted?.then) Promise.resolve(accepted).catch(() => {});
			throw new TypeError('[svelte-realtime] transformTopic must return a boolean synchronously');
		}
		if (!accepted) continue;
		if (match && match !== entry) throw new Error('[svelte-realtime] Ambiguous stream transform topic. Give each stream a distinct transformTopic.');
		match = entry;
	}
	if (!match) return checked && !snapshot ? _cacheTransform(logical, null) : null;
	// A broad pattern such as room-{id} must not project a neighbouring
	// room-{id}-typing channel. Only probe other owners for a positive match.
	for (const owner of snapshot?.otherTransformOwners ?? _otherTransformOwners) {
		const other = owner.pattern === undefined ? (owner.pattern = owner.resolve()) : owner.pattern;
		if (other && logical.startsWith(other.prefix) && other.verify(logical)) {
			if (match.explicit || match.pattern === other.pattern) throw new Error('[svelte-realtime] transformTopic overlaps another stream or channel');
			return null;
		}
	}
	return snapshot ? match : _cacheTransform(logical, match);
}

// Cache pure selector misses too. Replay can ask about the same logical
// name immediately after a projection decision.
function _cacheTransform(logical, match) {
	if (_transformMatches.size === 1000) _transformMatches.delete(_transformMatches.keys().next().value);
	_transformMatches.set(logical, match);
	return match;
}

/**
 * A selector that misses a real subscription would let a remote publisher
 * send raw data. Check it before joining the underlying transport.
 * @param {any} entry
 * @param {string} logical
 */
export function _checkProjectionOwner(entry, logical) {
	if (!entry?.transform || typeof entry.topic !== 'function') return;
	const match = _resolveTransform(logical, logical);
	if (match === entry) return;
	if (entry.explicit || (match && match.transform !== entry.transform) || _declaredStreamTopic.has(logical) || (entry.verify && entry.verify(logical))) {
		throw new Error('[svelte-realtime] transformTopic does not own the resolved stream topic');
	}
	if (entry.verify && !entry.warned) {
		entry.warned = true;
		console.warn('[svelte-realtime] A resolved stream topic falls outside its inferred transform family. Supply transformTopic for publishers without a local subscription, including other workers.');
	}
}

const _isArray = Array.isArray;

/**
 * Apply a stream's transform function consistently across initial loads,
 * automatic reloads, and live publications: `null` and `undefined` pass
 * through untouched, arrays are projected item by item, and non-array values
 * are projected as a whole.
 * @param {Function} transform
 * @param {any} data
 * @returns {any}
 */
export function _applyTransform(transform, data) {
	if (data == null) return data;
	if (_isArray(data)) {
		const out = new Array(data.length);
		for (let i = 0; i < data.length; i++) out[i] = _transformRow(transform, data[i]);
		return out;
	}
	return _transformRow(transform, data);
}

/**
 * Project one row. A promise reaches the page as an empty row, and a field
 * redactor would turn it into one.
 * @param {Function} transform @param {any} row
 */
export function _transformRow(transform, row) {
	const out = transform(row);
	if (out !== null && typeof out === 'object' && typeof out.then === 'function') {
		_isPromised(out);
		throw new LiveError('VALIDATION', 'Stream transforms must be synchronous');
	}
	return out;
}

/**
 * Project once at the producer, before redaction, replay and relay. Deferred
 * publications have no application caller to catch errors, so drop on error.
 * A dynamic derived output owns its name for this publish. Skip neighbouring
 * factory patterns without permanently registering each user's output topic.
 * `used` receives the note of the stream whose policy applied.
 * @param {string} topic @param {any} data @param {boolean} [deferred] @param {boolean} [ownedOutput]
 * @param {{ note: DirectNote | null }} [used]
 */
export function _projectAndRedactOrDrop(topic, data, deferred = true, ownedOutput = false, used) {
	let entry;
	if (_hasTransforms()) {
		try {
			entry = _resolveTransform(topic, undefined, ownedOutput);
			if (used !== undefined && entry) used.note = entry.note ?? null;
			if (entry) data = _applyTransform(entry.transform, data);
		} catch (error) {
			if (entry?.onError) _report(entry, 'onError', error, null, topic);
			else if (!deferred) throw error;
			return REDACT_DROP;
		}
	}
	return entry?.redact || _hasRedactors() ? _redactOrDrop(topic, data, entry, ownedOutput, used) : data;
}

const _conflictingRedactor = {
	conflict: true,
	redact() { throw new LiveError('VALIDATION', 'Redactor conflicts with its topicMetadata family'); },
	onError: null
};

/**
 * Resolve a topic's piiRedact redactor entry (or null) for a WIRE topic at a
 * publish chokepoint. Checks the subscribe-time `_topicRedact` then the
 * permanent `_declaredRedact`; on a miss, strips the tenant prefix and retries,
 * so a tenant-scoped publish to a static piiRedact topic resolves the logical
 * redactor even with no current subscriber (the subscribe-time entry is
 * refcount-evicted; the declaration-time entry is keyed by the logical topic).
 *
 * Last, on a miss against both exact maps, asks which stream the name belongs
 * to, so a publish to a topic this instance never subscribed to still redacts
 * (the cluster-transient case): the topicMetadata family of its namespace, or
 * the stream with a topic function that makes such names (topic-owners.js). A
 * topic declared as a string belongs to that stream or channel alone.
 *
 * @param {string} topic
 * @returns {{ redact: Function, onError: Function | null } | null}
 */
export function _resolveRedactor(topic, ownedOutput = false) {
	if (typeof topic !== 'string') return null;
	let e = (_topicRedact.size !== 0 && _topicRedact.get(topic)) || (_declaredRedact.size !== 0 && _declaredRedact.get(topic));
	if (e) return e;
	if (topic.charCodeAt(0) !== 64) return _ownedRedactor(topic, false, ownedOutput);
	const isShared = _isSharedTopic(topic);
	const logical = isShared ? topic : _stripAnyTenantTopic(topic);
	if (logical !== topic) {
		if (logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith(_TENANT_TOPIC_NS)) return null;
		e = _topicRedact.get(logical) || _declaredRedact.get(logical);
		if (e) return e;
	}
	return _ownedRedactor(logical, isShared, ownedOutput);
}

/** @param {string} logical @param {boolean} isShared @param {boolean} ownedOutput */
function _ownedRedactor(logical, isShared, ownedOutput) {
	const family = topicFamily(logical);
	if (family?.piiRedact) return _familyRedact.get(family.prefix) ?? null;
	if (ownedOutput || !_isUnownedName(logical, isShared)) return null;
	const owner = _ownerRedaction(isShared ? logical.slice(_SHARED_TOPIC_NS.length) : logical, isShared);
	return owner && family ? _conflictingRedactor : owner;
}

/**
 * Whether only a topic function can own this name. A topic another stream or
 * channel declared as a string keeps its own contract, also while a
 * development reload declares it again.
 * @param {string} logical
 * @param {boolean} isShared
 */
function _isUnownedName(logical, isShared) {
	return (isShared || logical.charCodeAt(0) !== 64 || (!logical.startsWith(_SHARED_TOPIC_NS) && !logical.startsWith(_TENANT_TOPIC_NS))) &&
		(_declaredStreamTopic.size === 0 || !_declaredStreamTopic.has(logical)) && !heldTransforms?.declaredStreamTopic.has(logical);
}

/**
 * Apply a topic's piiRedact redactor for a fire-and-forget egress path
 * (publishThrottled / publishDebounced / batch). Unlike the main `ctx.publish`
 * closure - which throws if a throwing redactor has no `onError` observer -
 * these deferred / trailing-edge paths cannot surface a throw to a caller, so a
 * redactor throw fail-closes by DROPPING the publish (routed to `onError` if
 * set). Returns the redacted data, the original data (no redactor registered),
 * or `REDACT_DROP`.
 *
 * @param {string} topic
 * @param {any} data
 * @param {any} [projection]
 * @param {boolean} [ownedOutput]
 * @returns {any}
 */
export function _redactOrDrop(topic, data, projection, ownedOutput = false, used) {
	const e = projection?.redact ? projection : _resolveRedactor(topic, ownedOutput);
	if (!e) return data;
	if (used !== undefined && used.note === null) used.note = e.note ?? null;
	if (data == null && !e.conflict) return data;
	try {
		return e.redact(data);
	} catch (err) {
		_report(e, 'onError', err, null, topic);
		return REDACT_DROP;
	}
}

// Dev-warn dedup flags for the publish helpers below (one-shot per category).
/** Dev-warn dedup: per-helper bad-args warning. Keys: 'publishThrottled', 'publishDebounced', 'throttle', 'debounce'. */
/** @type {Record<string, boolean>} */
const _publishHelperBadArgsWarned = Object.create(null);
/** Dev-warn dedup: one-time "ctx.skip gate map at capacity" warning. */
let _skipGateCapWarned = false;

// - Throttle / Debounce infrastructure ----------------------------------------

/** Hard cap on throttle/debounce entries to prevent memory exhaustion */
const _THROTTLE_DEBOUNCE_MAX = 5000;

/**
 * A value that waits for its timer. A throttle entry also stays, with nothing
 * held, for the interval after each send. `runInCaller` runs a function in the
 * async context of the first call of the interval, for a trace that is active there.
 * `round` is the oldest stop round of the calls that the held value stands for.
 * @typedef {{ key: string, timer: any, ms: number, held: boolean, round: number, runInCaller?: any, platform: any, topic: string, event: string, data: any }} Deferred
 */
/** @type {Map<string, Deferred>} */
export const _throttles = new Map();

/** @type {Map<string, Deferred>} */
export const _debounces = new Map();

/** @param {string} topic @param {string} event @param {any} data */
function _deferredKey(topic, event, data) {
	return topic + '\0' + event + (data && typeof data === 'object' && data.key !== undefined ? '\0' + data.key : '');
}

/**
 * A longer delay overflows the timer, which then fires after 1 ms.
 * @param {string} helper @param {unknown} ms
 */
function _assertDelay(helper, ms) {
	if (typeof ms !== 'number' || !(ms >= 0 && ms <= _MAX_TIMER_DELAY_MS)) {
		throw new LiveError('INVALID_ARG', 'ctx.' + helper + ': ms must be a number from 0 to ' + _MAX_TIMER_DELAY_MS + ' (got ' + (typeof ms === 'number' ? ms : typeof ms) + ')');
	}
}

/**
 * Send a held value outside the call that published it. It starts a reactive
 * chain of its own, whoever set the timer. A stop waits for what it causes when
 * it waits for the call that published it.
 * @param {'throttle' | 'debounce'} lane @param {Deferred} entry
 */
function _sendDeferred(lane, entry) {
	const { platform, topic, event, data, round } = entry;
	entry.held = false;
	entry.round = Infinity;
	entry.data = undefined;
	const send = () => {
		try { _platformPublish(platform, topic, event, data, UNSEQUENCED); }
		catch (err) { _reportDeferredPublish(lane, topic, err); }
	};
	if (_isAwaited(round)) _runAwaited(send, undefined);
	else if (_reactiveHops() === 0) send();
	else _runAtHop(0, send, undefined);
}

/**
 * Send every held value now and forget all timers, for a process that stops.
 * @returns {boolean} whether the stop waits for what one of them causes
 */
export function _flushDeferredPublishes() {
	/** @type {Array<['throttle' | 'debounce', Deferred]>} */
	const held = [];
	let awaited = false;
	for (const entry of _throttles.values()) {
		clearTimer(entry.timer);
		if (entry.held) held.push(['throttle', entry]);
	}
	for (const entry of _debounces.values()) {
		clearTimer(entry.timer);
		held.push(['debounce', entry]);
	}
	_throttles.clear();
	_debounces.clear();
	for (const [lane, entry] of held) {
		if (_isAwaited(entry.round)) awaited = true;
		_sendDeferred(lane, entry);
	}
	return awaited;
}

/**
 * Throttle a publish to a topic. Sends at most once per `ms` milliseconds.
 * The first value goes out at once and the last value always arrives: a value
 * from inside the interval waits for its end, and the send at that end opens
 * the next interval.
 *
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {number} ms - Throttle interval in milliseconds
 * @param {() => void} [before] - Called before an event that leaves at once
 */
export function _throttlePublish(platform, topic, event, data, ms, before) {
	_assertPublishNames(topic, event);
	_assertDelay('publishThrottled', ms);
	if (heldPublishes !== null) return void _wait(topic, _throttlePublish, [platform, topic, event, data, ms, before], 3);
	_assertPoliciesLoaded();
	const key = _deferredKey(topic, event, data);
	// Uniform PII redaction: redact ONCE here (after the dedup key is taken from
	// the original data) so every egress below - immediate, trailing-edge, and
	// the at-capacity path - and the held value all carry redacted data.
	// Fail-closed: a throwing redactor drops this publish entirely.
	{
		const d = _projectEvent(topic, event, data);
		if (d === REDACT_DROP) return;
		data = d;
	}
	const existing = _throttles.get(key);

	if (!existing) {
		before?.();
		if (_throttles.size >= _THROTTLE_DEBOUNCE_MAX) {
			// At capacity - publish immediately without a trailing-edge timer
			// so data is never silently dropped
			_platformPublish(platform, topic, event, data, UNSEQUENCED);
			return;
		}
		_platformPublish(platform, topic, event, data, UNSEQUENCED);
		/** @type {Deferred} */
		const entry = { key, timer: null, ms, held: false, round: Infinity, platform, topic, event, data: undefined };
		entry.timer = setTimer(_endThrottleInterval, ms, entry);
		_throttles.set(key, entry);
		return;
	}

	// Subsequent calls within the interval - hold for its end
	if (!existing.held) existing.runInCaller = AsyncLocalStorage.snapshot();
	existing.held = true;
	existing.round = Math.min(existing.round, _workRound());
	existing.data = data;
	existing.platform = platform;
	existing.ms = ms;
}

/** @param {Deferred} entry */
function _endThrottleInterval(entry) {
	if (_throttles.get(entry.key) !== entry) return;
	if (!entry.held) {
		_throttles.delete(entry.key);
		return;
	}
	const runInCaller = entry.runInCaller;
	entry.runInCaller = undefined;
	runInCaller(_sendAndWait, entry);
}

/** @param {Deferred} entry */
function _sendAndWait(entry) {
	_sendDeferred('throttle', entry);
	if (_throttles.get(entry.key) === entry) entry.timer = setTimer(_endThrottleInterval, entry.ms, entry);
}

/**
 * Debounce a publish to a topic. Only sends after `ms` milliseconds of silence.
 *
 * @param {import('svelte-adapter-uws').Platform} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {number} ms - Debounce interval in milliseconds
 * @param {() => void} [before] - Called before an event that leaves at once
 */
export function _debouncePublish(platform, topic, event, data, ms, before) {
	_assertPublishNames(topic, event);
	_assertDelay('publishDebounced', ms);
	if (heldPublishes !== null) return void _wait(topic, _debouncePublish, [platform, topic, event, data, ms, before], 3);
	_assertPoliciesLoaded();
	const key = _deferredKey(topic, event, data);
	// Uniform PII redaction (see _throttlePublish): redact once, fail-closed.
	{
		const d = _projectEvent(topic, event, data);
		if (d === REDACT_DROP) return;
		data = d;
	}
	const existing = _debounces.get(key);
	if (existing) {
		clearTimer(existing.timer);
		existing.round = Math.min(existing.round, _workRound());
		existing.platform = platform;
		existing.data = data;
		existing.timer = setTimer(_endDebounce, ms, existing);
		return;
	}

	if (_debounces.size >= _THROTTLE_DEBOUNCE_MAX) {
		// At capacity - publish immediately instead of evicting an active timer
		before?.();
		_platformPublish(platform, topic, event, data, UNSEQUENCED);
		return;
	}

	/** @type {Deferred} */
	const entry = { key, timer: null, ms, held: true, round: _workRound(), platform, topic, event, data };
	entry.timer = setTimer(_endDebounce, ms, entry);
	_debounces.set(key, entry);
}

/** @param {Deferred} entry */
function _endDebounce(entry) {
	if (_debounces.get(entry.key) !== entry) return;
	_debounces.delete(entry.key);
	_sendDeferred('debounce', entry);
}

/**
 * Per-key gate state. Each entry is a setTimeout handle that self-deletes
 * the key when its cooldown window elapses. It shares the cap of `_throttles`
 * and `_debounces`.
 *
 * @type {Map<string, ReturnType<typeof setTimeout>>}
 */
const _skipGates = new Map();

/**
 * Per-key rate gate. Returns `true` to skip the call (key is within its
 * cooldown window), `false` to run it (no entry, or window elapsed). The
 * caller pairs this with an early `return` inside an RPC handler:
 *
 *     export const nudge = live(async (ctx, targetUserId) => {
 *       if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Sign in first');
 *       // A second click within a second sends nothing new.
 *       if (ctx.skip(`nudge:${ctx.user.id}:${targetUserId}`, 1000)) return;
 *       ctx.signal(targetUserId, 'nudge', { from: ctx.user.name });
 *     });
 *
 * A skipped call is dropped and never runs later. A last value (the end of a
 * drag) has to come in a call without the gate; `ctx.publishThrottled` delivers
 * the latest pending value of a series.
 *
 * Pairs with `ctx.shed` semantically (both return `true` to early-return),
 * so call sites read uniformly. Different from `ctx.publishThrottled` /
 * `ctx.publishDebounced` which schedule outbound publishes - `ctx.skip`
 * gates the inbound handler body.
 *
 * **Memory:** capped at `_THROTTLE_DEBOUNCE_MAX` (5000) entries. When the
 * cap is hit, the gate fails open (returns `false`, does NOT stamp a new
 * entry) so a runaway dynamic-key generator (e.g. spraying unique keys to
 * exhaust the map) cannot silently start blocking legitimate calls. The
 * first cap-hit fires a one-shot dev warning so operators see the issue.
 *
 * **Cluster:** state is per-replica. Each replica that received an RPC
 * call evaluates `ctx.skip` against its local map; the gate is a CPU/DB
 * shed, not a cluster-wide ratelimit. For cross-replica gating use
 * `svelte-adapter-uws-extensions/redis/ratelimit`.
 *
 * @param {string} key
 * @param {number} ms
 * @returns {boolean} `true` to skip the call; `false` to run it
 */
export function _skipGate(key, ms) {
	if (typeof key !== 'string') {
		throw new LiveError('INVALID_ARG', 'ctx.skip: key must be a string (got ' + (typeof key) + ')');
	}
	if (typeof ms !== 'number' || !(ms > 0 && ms <= _MAX_TIMER_DELAY_MS)) {
		throw new LiveError('INVALID_ARG', 'ctx.skip: ms must be a positive number up to ' + _MAX_TIMER_DELAY_MS + ' (got ' + String(ms) + ')');
	}
	if (_skipGates.has(key)) return true;
	if (_skipGates.size >= _THROTTLE_DEBOUNCE_MAX) {
		if (_IS_DEV && !_skipGateCapWarned) {
			_skipGateCapWarned = true;
			console.warn(
				'[svelte-realtime] ctx.skip: gate map at capacity (' + _THROTTLE_DEBOUNCE_MAX + ' entries). ' +
				'Falling open - calls are no longer being gated. Check for runaway dynamic-key generation ' +
				'(e.g. unique-per-request keys).\n' +
				'  See: https://svti.me/skip-gate'
			);
		}
		return false;
	}
	_skipGates.set(key, setTimer(() => { _skipGates.delete(key); }, ms));
	return false;
}

/**
 * Dev-only sanity check for `ctx.publishThrottled` / `ctx.publishDebounced`
 * (and the deprecated `ctx.throttle` / `ctx.debounce` aliases). Logs a
 * one-time warning per helper name when args don't match the publish-
 * helper shape `(topic: string, event: string, data: any, ms: number >= 0)`.
 *
 * The misuse pattern is calling `ctx.throttle('move:id', 50)` thinking it
 * gates a handler - it doesn't, it's a 4-arg publish helper. The warning
 * points at `ctx.skip(key, ms)` as the actual gate primitive.
 *
 * Non-string topic or event names are also refused by `_assertPublishNames`
 * with `INVALID_TOPIC` or `INVALID_EVENT`; the dev warning surfaces bad
 * argument shapes (such as a missing interval) at code-change time.
 *
 * @param {string} name - bare helper name (e.g. `'publishThrottled'`)
 * @param {ReadonlyArray<unknown>} args - the call's argument list
 */
export function _checkPublishHelperArgs(name, args) {
	if (!_IS_DEV) return;
	if (_publishHelperBadArgsWarned[name]) return;
	const ok = args.length >= 4
		&& typeof args[0] === 'string'
		&& typeof args[1] === 'string'
		&& typeof args[3] === 'number'
		&& /** @type {number} */ (args[3]) >= 0
		&& Number.isFinite(/** @type {number} */ (args[3]));
	if (ok) return;
	_publishHelperBadArgsWarned[name] = true;
	console.warn(
		'[svelte-realtime] ctx.' + name + ' called with bad args -- expected ' +
		'(topic: string, event: string, data: any, ms: number >= 0). Got ' +
		'argc=' + args.length + ', topic=' + (typeof args[0]) +
		', event=' + (typeof args[1]) +
		', ms=' + (typeof args[3] === 'number' ? String(args[3]) : typeof args[3]) + '. ' +
		'ctx.' + name + ' is a publish helper, not a handler gate. ' +
		'For per-key handler gating use ctx.skip(key, ms); for handler-wide rate ' +
		'limiting use live.rateLimit().\n' +
		'  See: https://svti.me/publish-helper-args'
	);
}
