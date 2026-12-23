// @ts-check
import { wallEpoch } from '../shared/runtime.js';
import { _releasedElsewhere } from './member-fields.js';

// Two servers can publish their changes of one room in another order than Redis
// made them: the older one then arrives last, and every client keeps it. Each
// change therefore carries the version Redis gave it in `__roomVersion`. The
// server that hands frames to its own viewers drops the older one and takes the
// field off.

/** Asks every server to load the surface again for its own viewers. */
export const RELOAD_EVENT = 'resync';
const KEEP_MS = 60_000;
/** Changes kept while a list is being read. */
const LOG_MAX = 1000;

/**
 * `newest` is the newest version delivered, `loaded` the one of the last list.
 * `keys` holds the last version per member or room, negative when it left.
 * `early` holds the newest data of rooms whose opening has not arrived yet.
 * `log` collects what is delivered while a list is being read.
 * @typedef {{
 *   newest: number, loaded: number, keys: Map<string, number>, sweptAt: number, at: number,
 *   early: Map<string, any>, log: Array<{ version: number, event: string, data: any }> | null
 * }} Marks
 */
/** @type {WeakMap<object, Map<string, Marks>>} platform -> wire topic -> versions delivered lately, least recent first */
let _marks = new WeakMap();
/** @type {WeakMap<object, Map<string, number>>} platform -> wire topic -> changes delivered since the last look */
let _delivered = new WeakMap();
/** Lobby channels this process serves. */
/** @type {Set<string>} */
const _lobbies = new Set();
let _hasLobbies = false;
/** Platforms whose local delivery runs through `_orderRoomFrame`. */
const _ordered = new WeakSet();
/** @type {((platform: any, topic: string) => void) | null} */
let _reload = null;

/** @param {(platform: any, topic: string) => void} reload */
export function _onRoomReload(reload) { _reload = reload; }
/** @type {((platform: any, topic: string, key: string, data: any, version: number) => void) | null} */
let _newerData = null;
/** @param {NonNullable<typeof _newerData>} take gets the data of a member's newest tab, whichever server has it */
export function _onNewerData(take) { _newerData = take; }
/** @type {((platform: any, topic: string, event: string, data: any) => void) | null} */
let _publishHere = null;
/** @param {(platform: any, topic: string, event: string, data: any) => void} publish */
export function _installLocalRoomPublish(publish) { _publishHere = publish; }
/** Publish to the viewers on this server only. @param {any} platform @param {string} topic @param {string} event @param {any} data */
export function _publishRoomHere(platform, topic, event, data) {
	try { _publishHere?.(platform, topic, event, data); } catch { /* best-effort */ }
}

/** @param {string} channel */
export function _orderLobby(channel) { _lobbies.add(channel); _hasLobbies = true; }
/** @param {string} channel */
export function _forgetLobby(channel) { _lobbies.delete(channel); _hasLobbies = _lobbies.size > 0; }
/** @param {object} platform */
export function _orderPlatform(platform) { _ordered.add(platform); }
/** @param {any} platform */
export function _isOrdered(platform) { return _ordered.has(platform); }

/** @param {object} platform @param {string} topic @param {number} version @returns {Marks} */
function _mark(platform, topic, version) {
	const now = wallEpoch();
	let topics = _marks.get(platform);
	if (!topics) _marks.set(platform, topics = new Map());
	let marks = topics.get(topic);
	if (marks) topics.delete(topic);
	// Redis started again on a machine whose clock is behind.
	if (!marks || version < marks.newest - KEEP_MS) marks = { newest: 0, loaded: 0, keys: new Map(), sweptAt: now, at: now, early: new Map(), log: marks?.log ?? null };
	marks.at = now;
	topics.set(topic, marks);
	if (version > marks.newest) marks.newest = version;
	for (const [name, old] of topics) {
		if (now - old.at < KEEP_MS && now >= old.at) break;
		topics.delete(name);
	}
	return marks;
}

/** How many changes were delivered since the last call. @param {object} platform @param {string} topic */
export function _takeDelivered(platform, topic) {
	let topics = _delivered.get(platform);
	if (!topics) _delivered.set(platform, topics = new Map());
	const count = topics.get(topic) ?? 0;
	topics.set(topic, 0);
	return count;
}
/** @param {object} platform @param {string} topic */
function _count(platform, topic) {
	const count = _delivered.get(platform)?.get(topic);
	if (count !== undefined) _delivered.get(platform)?.set(topic, count + 1);
}
/** @param {object} platform @param {string} topic */
export function _forgetDelivered(platform, topic) { _delivered.get(platform)?.delete(topic); }

/** Collect the changes that are delivered from now on. @param {object} platform @param {string} topic */
export function _beginRoomSnapshot(platform, topic) {
	_mark(platform, topic, _marks.get(platform)?.get(topic)?.newest ?? 0).log = [];
}

/**
 * The changes delivered since `_beginRoomSnapshot` that a list read at `version`
 * lacks, or null when there were too many. Older changes are dropped from now on.
 * @param {object} platform @param {string} topic @param {number | null} version null: the list could not be read
 */
export function _endRoomSnapshot(platform, topic, version) {
	const before = _marks.get(platform)?.get(topic);
	const log = before?.log;
	if (!log) return null;
	before.log = null;
	if (version === null) return null;
	const marks = _mark(platform, topic, version);
	marks.loaded = version;
	marks.keys.clear();
	marks.early.clear();
	const later = log.filter((change) => change.version > version);
	for (const { version: at, event, data } of later) {
		if (event !== 'update') marks.keys.set(_keyOf(topic, data), _left(event) ? -at : at);
		else for (const name of Object.keys(data)) if (name !== 'key') marks.keys.set(data.key + '\0' + name, at);
	}
	return later;
}

/** @param {string} topic @param {any} data */
const _keyOf = (topic, data) => topic.endsWith(':presence') ? data.key : data.topic ?? '';
/** @param {string} event */
const _left = (event) => event === 'leave' || event === 'deleted';

/** Runs for every publish, so the last letter decides for most topics. @param {any} topic */
export function _isRoomTopic(topic) {
	if (typeof topic !== 'string') return false;
	const last = topic.charCodeAt(topic.length - 1);
	return (last === 101 && topic.endsWith(':presence')) || (last === 114 && topic.endsWith(':owner')) || (_hasLobbies && _lobbies.has(topic));
}

/**
 * What to do with a frame on a room topic: null for one without a version.
 * `stale` frames are not for clients any more, `reload` was a request.
 * @param {any} platform
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @returns {{ event: string, data: any, stale: boolean, reload: boolean } | null}
 */
export function _orderRoomFrame(platform, topic, event, data) {
	if (data === null || typeof data !== 'object' || (typeof data.__roomVersion !== 'number' && typeof data.__fieldVersion !== 'number')) return null;
	if (event === 'update') return _orderFields(platform, topic, data);
	if (event === RELOAD_EVENT) {
		_reload?.(platform, topic);
		return { event, data, stale: true, reload: true };
	}
	const { __roomVersion: version, ...rest } = data;
	_count(platform, topic);
	const key = _keyOf(topic, data);
	const marks = _mark(platform, topic, version);
	const last = marks.keys.get(key) ?? 0;
	if (version <= marks.loaded || version <= Math.abs(last)) {
		// A client takes no update of a room it does not know. Open it now, as it is by now.
		const newest = event === 'created' ? marks.early.get(key) : undefined;
		return { event, data: newest ?? rest, stale: !newest || !marks.early.delete(key), reload: false };
	}
	marks.keys.set(key, _left(event) ? -version : version);
	if (event === 'updated' && (last <= 0 || marks.early.has(key))) marks.early.set(key, rest);
	else marks.early.delete(key);
	if (marks.log && marks.log.push({ version, event, data: rest }) > LOG_MAX) marks.log = null;
	_sweepKeys(marks, version);
	return { event, data: rest, stale: false, reload: false };
}

/** @param {Marks} marks @param {number} version */
function _sweepKeys(marks, version) {
	if (Math.abs(marks.at - marks.sweptAt) <= KEEP_MS) return;
	for (const [name, old] of marks.keys) if (Math.abs(old) < version - KEEP_MS) { marks.keys.delete(name); marks.early.delete(name); }
	marks.sweptAt = marks.at;
}

/**
 * The fields of a member change one by one, and not each change is counted.
 * @param {any} platform @param {string} topic @param {any} data
 */
function _orderFields(platform, topic, data) {
	const { __roomVersion, __fieldVersion, ...rest } = data;
	const version = __roomVersion ?? __fieldVersion;
	if (__roomVersion !== undefined) _count(platform, topic);
	const marks = _mark(platform, topic, version);
	const member = marks.keys.get(data.key) ?? 0;
	let stale = version <= marks.loaded || version < -member;
	if (!stale) {
		stale = true;
		for (const name of Object.keys(rest)) {
			if (name === 'key' || name === '_p' || name === '_n') continue;
			const key = data.key + '\0' + name;
			if (version <= (marks.keys.get(key) ?? 0)) { delete rest[name]; continue; }
			marks.keys.set(key, version);
			stale = false;
			if (name === 'data') _newerData?.(platform, topic.slice(0, -9), data.key, data.data, version);
			if (__fieldVersion !== undefined && rest[name] === null) _releasedElsewhere(topic.slice(0, -9) + '\0' + data.key, name, version);
		}
		if (!stale && marks.log && marks.log.push({ version, event: 'update', data: rest }) > LOG_MAX) marks.log = null;
	}
	_sweepKeys(marks, version);
	return { event: 'update', data: rest, stale, reload: false };
}

/** @internal */
export function _resetRoomOrderForTests() {
	_marks = new WeakMap();
	_delivered = new WeakMap();
	_lobbies.clear();
	_hasLobbies = false;
}
