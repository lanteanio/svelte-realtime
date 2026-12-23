// @ts-check
import { clearTimer, setTimer } from '../shared/runtime.js';
import { _presenceRef, _topicWsCounts } from './state.js';

// Typing, selection and locks of a room member belong to the tab that set them.
//
// They sit on the member's roster entry, which all tabs of a user share. So the
// member remembers which tab holds which value, the newest last. When a tab has
// left the room, what it held goes to the tab that set it before, or is
// cleared. With platform.redis the same list is kept per server in Redis, see
// room-membership-script.js.

/** What a tab that lost its connection has to come back in, like a member. */
const GRACE_MS = 5000;

/**
 * One stay of a connection in a room. A connection that comes back to the room
 * gets a new one, and what it held before still ends. `open` until the
 * connection leaves, `ended` once it cannot come back any more.
 * @typedef {{ release: () => void, timer: any, open: boolean, ended: boolean }} Holder
 */
/** `version` is the one of its last write to Redis. @typedef {{ holder: Holder, value: any, bytes: number, version?: number }} Held */

/** @type {WeakMap<object, Map<string, Holder>>} connection -> member -> its stay */
const _stays = new WeakMap();
/** Rooms a connection has left last, so a send that was on its way still counts as one from there. */
const LEFT_MAX = 16;
/** Connection -> members it was, or null once it is closed. @type {WeakMap<object, Set<string> | null>} */
const _left = new WeakMap();
/**
 * Whether the connection has left the room. Nothing would end what it sets now.
 * @param {any} ws @param {string} wireTopic @param {string} key
 */
export function _hasLeft(ws, wireTopic, key) {
	const left = ws ? _left.get(ws) : undefined;
	return left !== undefined && (left === null || left.has(wireTopic + '\0' + key)) && !_topicWsCounts.get(wireTopic)?.has(ws);
}
/** @param {any} ws @param {string} refKey */
function _noteLeft(ws, refKey) {
	let left = _left.get(ws);
	if (left === null) return;
	if (!left) _left.set(ws, left = new Set());
	left.delete(refKey);
	left.add(refKey);
	if (left.size > LEFT_MAX) left.delete(/** @type {string} */ (left.values().next().value));
}

/** The stay of a connection, once it has one. @param {any} ws @param {string} refKey */
export const _stayOf = (ws, refKey) => _stays.get(ws)?.get(refKey);

/**
 * @param {any} ws @param {string} refKey
 * @param {(holder: Holder) => void} release runs once the stay has ended for good
 * @returns {Holder}
 */
export function _beginStay(ws, refKey, release) {
	let stays = _stays.get(ws);
	if (!stays) _stays.set(ws, stays = new Map());
	/** @type {Holder} */
	const stay = { release: () => { stay.ended = true; release(stay); }, timer: null, open: true, ended: false };
	stays.set(refKey, stay);
	return stay;
}

/**
 * Not before the member itself has let go of the connection: when that was the
 * last one, only the 'leave' goes out.
 * @param {Holder} holder @param {boolean} wait
 */
function _end(holder, wait) {
	holder.open = false;
	holder.timer = setTimer(holder.release, wait ? GRACE_MS : 0);
	holder.timer?.unref?.();
}

/**
 * The connection has left the room, and may come back.
 * @param {any} ws @param {string} refKey
 */
export function _endStay(ws, refKey) {
	if (ws) _noteLeft(ws, refKey);
	const stays = ws && _stays.get(ws);
	const holder = stays?.get(refKey);
	if (!holder) return;
	stays.delete(refKey);
	_end(holder, true);
}

/** The connection is closed. @param {any} ws @param {boolean} wait */
export function _endStays(ws, wait) {
	_left.set(ws, null);
	const stays = _stays.get(ws);
	if (!stays) return;
	_stays.delete(ws);
	for (const holder of stays.values()) _end(holder, wait);
}

/** For a call without a connection: what it sets stays until the member leaves. @type {Holder} */
export const _NO_TAB = Object.freeze({ release() {}, timer: null, open: true, ended: false });

/** Room for `"name":value,` in the entry. @param {string} name @param {string} json */
export const _fieldBytes = (name, json) => Buffer.byteLength(JSON.stringify(name)) + Buffer.byteLength(json) + 2;

/**
 * Note that `holder` set the field. Returns how to take that back.
 * @param {any} member @param {string} name @param {Held} held @returns {() => void}
 */
export function _hold(member, name, held) {
	const fields = member.fields ??= new Map();
	const before = fields.get(name);
	const after = before && !(before.length === 1 && before[0].holder === held.holder)
		? [...before.filter((/** @type {Held} */ other) => other.holder !== held.holder), held] : [held];
	fields.set(name, after);
	return () => {
		if (fields.get(name) !== after) return;
		if (before) fields.set(name, before);
		else fields.delete(name);
	};
}

/**
 * Who is typing is not stored, so a member only remembers the tabs.
 * @param {any} member @param {Holder} holder @param {boolean} on off ends it for all tabs of the user
 */
export function _setTyping(member, holder, on) {
	if (!on) member.typing = null;
	else if (!member.typing) member.typing = [holder];
	else if (!member.typing.includes(holder)) member.typing.push(holder);
}

/**
 * What a field takes in the entry. When the newest tab closes, the value of an
 * older one comes back, so the largest of them counts.
 * @param {Held[]} list
 */
export const _sizeOf = (list) => list.length === 1 ? list[0].bytes : Math.max(...list.map(({ bytes }) => bytes));

/** @param {any} a @param {any} b */
const _same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * Take a holder off every field. A field that somebody else still holds goes
 * back to that value.
 * @param {any} member @param {Holder} holder
 * @returns {{ typing: boolean, changes: Array<{ name: string, held: Held | null, bytes: number }> }} the fields that change
 */
export function _letGo(member, holder) {
	/** @type {Array<{ name: string, held: Held | null, bytes: number }>} */
	const changes = [];
	const at = member.typing ? member.typing.indexOf(holder) : -1;
	if (at >= 0) member.typing.splice(at, 1);
	const typing = at >= 0 && !member.typing.length;
	if (typing) member.typing = null;
	if (member.fields) for (const [name, list] of member.fields) {
		const last = list[list.length - 1];
		const left = list.filter((/** @type {Held} */ held) => held.holder !== holder);
		if (left.length === list.length) continue;
		if (left.length) member.fields.set(name, left);
		else member.fields.delete(name);
		if (!left.length) changes.push({ name, held: null, bytes: 0 });
		else if (last.holder === holder && !_same(last.value, left[left.length - 1].value)) changes.push({ name, held: left[left.length - 1], bytes: _sizeOf(left) });
	}
	return { typing, changes };
}

/**
 * A tab on some server has released the field for all tabs of the user. What
 * was stored before must not come back with a later write of the whole member.
 * What is still on its way to Redis comes after the release.
 * @param {string} refKey @param {string} name @param {number} version of the release
 */
export function _releasedElsewhere(refKey, name, version) {
	const fields = _presenceRef.get(refKey)?.fields, list = fields?.get(name);
	if (!list) return;
	const left = list.filter((/** @type {Held} */ held) => !(/** @type {number} */ (held.version) < version));
	if (left.length) fields.set(name, left);
	else fields.delete(name);
}

/** Put the newest value of each field into an entry. @template T @param {T} entry @param {any} member @returns {T} */
export function _addHeld(entry, member) {
	if (member.fields) for (const [name, list] of member.fields) /** @type {any} */ (entry)[name] = list[list.length - 1].value;
	return entry;
}

/**
 * The same for Redis: name -> [value as JSON, bytes]. `stored` notes the version
 * once Redis has them. A member can hold more than `max` bytes after an outage.
 * What Redis had before goes first, and the rest is let go of, because the next
 * outage would add to it.
 * @param {any} member @param {number} max
 */
export function _heldForRedis(member, max) {
	/** @type {Record<string, [string, number]>} */
	const out = {};
	/** @type {Held[]} */
	const sent = [];
	/** @type {Array<[string, Held[]]>} */
	const over = [];
	if (member?.fields) for (const known of [true, false]) for (const [name, list] of member.fields) {
		const held = list[list.length - 1], bytes = _sizeOf(list);
		if ((held.version !== undefined) !== known) continue;
		if (bytes > max) { over.push([name, list]); continue; }
		max -= bytes;
		out[name] = [JSON.stringify(held.value), bytes];
		sent.push(...list);
	}
	return {
		json: JSON.stringify(out),
		stored(/** @type {number} */ version) {
			for (const held of sent) held.version = version;
			for (const [name, list] of over) if (member.fields?.get(name) === list) member.fields.delete(name);
		}
	};
}

/** Stays that ended while no tab was left. The member came back, so they end now. @param {any} member */
export function _releaseEnded(member) {
	const ended = new Set(member.typing?.filter((/** @type {Holder} */ holder) => holder.ended));
	if (member.fields) for (const list of member.fields.values()) for (const { holder } of list) if (holder.ended) ended.add(holder);
	for (const holder of ended) holder.release();
}

/** Whether `member` is still the one in the room. @param {string} refKey @param {any} member */
export const _isCurrent = (refKey, member) => !member.gone && !member.erasure && _presenceRef.get(refKey) === member;

/** Forget the timers of a member that is gone. @param {any} member */
export function _dropFields(member) {
	for (const holder of member.typing ?? []) if (holder.timer) clearTimer(holder.timer);
	if (member.fields) for (const list of member.fields.values()) for (const { holder } of list) if (holder.timer) clearTimer(holder.timer);
	member.fields = member.typing = null;
}
