// @ts-check
import { _roomStore, _OWNER_KEY_PREFIX, _PRESENCE_KEY_PREFIX } from './room-redis.js';
import { _presenceByTopic, _presenceRef, state } from './state.js';
import { clearTimer, setTimer } from '../shared/runtime.js';
import { _topicInTenant, _isSharedTopic } from './tenant.js';
import { _sharedParticipantKeyFromAuthKey } from './identity.js';
import { _ownerPurge, _ownerEmit } from './room-owner.js';
import { _maybeReplayPublish, _confirmedReplayPublish, _withReplayTopic } from './replay-routing.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import {
	_setMembership, _purgeMembership, _readRoom, _keepRow, _writeFields, _writeData, _shareField, _versioned, _registerRoomSurfaces, _isRoomInstanceShuttingDown
} from './room-instances.js';
import { ENTRY_MAX_BYTES } from './room-membership-script.js';
import { _onNewerData } from './room-order.js';
import { _dropFields, _endStays, _fieldBytes, _addHeld, _sizeOf, _heldForRedis, _hold, _letGo } from './member-fields.js';
import { hasPlatformCapability } from './platform-contract.js';
import * as adapterConnection from 'svelte-adapter-uws/connection';

// Cursor-only publishers have their own lifetime. A reserved control topic keeps
// their counters separate from data membership while sharing the bounded ref map.
const _cursorPublishers = new WeakMap();
const _cursorClosedWs = new WeakSet();
/** Clear closed-socket presence marks when `createTestEnv` reconnects a reused socket. */
export function _reopenCursorSocket(ws) {
	_cursorClosedWs.delete(ws);
	_immediatePresenceClose.delete(ws);
}
const _immediatePresenceClose = new WeakSet();
const _holdCloseCodes = new Set([1000, 1001, 1005, 1006, 1011, 1012, 1014]);
const _adapterMayHold = /** @type {{ mayHoldAfterClose?: (ctx: { code?: number, leave?: boolean }) => boolean }} */ (
	/** @type {unknown} */ (adapterConnection)
).mayHoldAfterClose;
const _CURSOR_CONTROL_PREFIX = '\0cursors:';
const _cursorControlTopic = topic => _CURSOR_CONTROL_PREFIX + topic;
/** Maximum distinct cursor-only topics a single WebSocket may track in `_presenceRef`. */
const _MAX_CURSOR_PUBLISHERS_PER_SOCKET = 64;

async function _presenceIdentityActive(platform, topic, key, includeOwner = false) {
	const ref = _presenceRef.get(topic + '\0' + key);
	if (ref && !ref.gone) return true;
	const store = _roomStore(platform);
	if (!store) return false;
	const { redis } = store;
	try {
		if (Number(await redis.hget(store.key(_PRESENCE_KEY_PREFIX + topic), 'c:' + key)) > 0) return true;
		return includeOwner && Number(await redis.hget(store.key(_OWNER_KEY_PREFIX + topic), 'n:' + key)) > 0;
	}
	catch { return false; }
}

/** Whether a separate cursor-only publisher still owns this identity. */
export function _cursorPublisherActive(platform, topic, key) {
	return _presenceIdentityActive(platform, _cursorControlTopic(topic), key);
}

/**
 * Remove the sample only after both independent identity lifetimes depart.
 * Always send the idempotent removal at that boundary: a cursor-only publisher
 * on another replica may have departed first and lost its control row to cleanup
 * or expiry. This member's config cannot prove that peers hold no cursor sample.
 */
export async function _removeCursorIfDeparted(platform, topic, key, publish) {
	if (await _presenceIdentityActive(platform, topic, key, true)) return;
	if (await _cursorPublisherActive(platform, topic, key)) return;
	// An independent lifetime may join while either Redis read is pending.
	// Recheck both local refs at the final synchronous publish boundary.
	const member = _presenceRef.get(topic + '\0' + key);
	const publisher = _presenceRef.get(_cursorControlTopic(topic) + '\0' + key);
	if ((member && !member.gone) || (publisher && !publisher.gone)) return;
	if (publish) publish(topic + ':cursors', 'remove', { key }, UNSEQUENCED);
	else _platformPublish(platform, topic + ':cursors', 'remove', { key }, UNSEQUENCED);
}

/** Retire a standalone publisher without draining data membership or ownership. */
export function _retireCursorPublisher(refKey, ref, platform) {
	const sep = refKey.lastIndexOf('\0');
	const topic = ref.cursorTopic ?? refKey.slice(_CURSOR_CONTROL_PREFIX.length, sep);
	const key = ref.cursorKey ?? refKey.slice(sep + 1);
	return _retirePresenceRef(refKey, ref, async () => {
		const { isLast } = await _clusterPresenceRelease(platform, _cursorControlTopic(topic), key);
		if (isLast) await _removeCursorIfDeparted(platform, topic, key);
	});
}

function _releaseCursorPublisher(platform, topic, ref, hold = true) {
	const key = ref.cursorKey, refKey = _cursorControlTopic(topic) + '\0' + key;
	if (key == null || ref.erasure || ref.leaving || _presenceRef.get(refKey) !== ref) return;
	if (--ref.count > 0) return;
	if (_isRoomInstanceShuttingDown(platform)) {
		if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
		if (_presenceRef.get(refKey) === ref) _presenceRef.delete(refKey);
		ref.gone = true;
		return;
	}
	const release = () => _retireCursorPublisher(refKey, ref, platform).catch(() => {});
	if (hold) ref.timer = setTimer(release, 5000);
	else release();
}

/** Track the first cursor-only publish; subsequent samples stay synchronous. */
export function _trackCursorPublisher(ctx, topic, key) {
	if (ctx.ws && _cursorClosedWs.has(ctx.ws)) return false;
	const held = ctx.ws && _cursorPublishers.get(ctx.ws)?.get(topic);
	if (held && held.cursorKey === key && !held.gone && !held.joining) return true;
	return _trackCursorPublisherSlow(ctx, topic, key);
}

// Keep deferred-acquire closures off the synchronous sample path.
function _trackCursorPublisherSlow(ctx, topic, key) {
	const ws = ctx.ws;
	if (!ws || !ctx.platform) return true;
	if (_cursorClosedWs.has(ws)) return false;
	let slots = _cursorPublishers.get(ws);
	const held = slots?.get(topic);
	if (held && held.cursorKey === key && !held.gone) {
		return held.joining ? held.joining.then(() => !held.gone && slots.get(topic) === held && !_cursorClosedWs.has(ws)) : true;
	}
	if (slots && !held && slots.size >= _MAX_CURSOR_PUBLISHERS_PER_SOCKET) {
		for (const [t, r] of slots) {
			if (r.gone) slots.delete(t);
		}
		if (slots.size >= _MAX_CURSOR_PUBLISHERS_PER_SOCKET) return false;
	}
	const controlTopic = _cursorControlTopic(topic), refKey = controlTopic + '\0' + key;
	let ref = _presenceRef.get(refKey);
	if (ref?.erasure) return false;
	if (ref?.leaving) return ref.leaving.then(() => _trackCursorPublisher(ctx, topic, key));
	// Reserve at least 75% of `_presenceRef` for presence/ownership rooms when
	// the cap allows partitioning, so cursor-only floods cannot starve them.
	const maxCursorRefs = state.maxPresenceRef >= 4 ? Math.floor(state.maxPresenceRef / 4) : state.maxPresenceRef;
	if (!ref && (_presenceRef.size >= state.maxPresenceRef || _presenceRef.cursorPublisherCount >= maxCursorRefs)) return false;
	if (!slots) { slots = new Map(); _cursorPublishers.set(ws, slots); }
	if (held) _releaseCursorPublisher(ctx.platform, topic, held);
	if (ref) {
		ref.count++;
		if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
	} else {
		ref = { count: 1, timer: null, data: null, platform: ctx.platform, cursors: true, cursorPublisher: true, cursorKey: key, cursorTopic: topic, joining: null, gone: false };
		_presenceRef.set(refKey, ref);
		ref.joining = _clusterPresenceAcquire(ctx.platform, controlTopic, key, null).then(() => { ref.joining = null; });
	}
	slots.set(topic, ref);
	return ref.joining ? ref.joining.then(() => !ref.gone && slots.get(topic) === ref && !_cursorClosedWs.has(ws)) : true;
}

/** Release a cursor-only publisher slot when a socket unsubscribes from its last room topic. */
export function _releaseCursorPublisherTopic(ws, topic, platform) {
	const slots = ws && _cursorPublishers.get(ws);
	if (!slots) return;
	const base = topic.endsWith(':cursors') ? topic.slice(0, -8) : topic;
	const held = slots.get(base);
	if (!held) return;
	if (typeof ws.isSubscribed === 'function') {
		try {
			if (ws.isSubscribed(base) || ws.isSubscribed(base + ':cursors')) return;
		} catch { /* closing native handle */ }
	}
	slots.delete(base);
	if (slots.size === 0) _cursorPublishers.delete(ws);
	_releaseCursorPublisher(platform, base, held, false);
}

/** Record close semantics before any room membership callback starts to drain. */
export function _closeCursorPublishers(ws, platform, ctx) {
	const hold = _adapterMayHold ? _adapterMayHold(ctx) : ctx?.leave !== true && _holdCloseCodes.has(ctx?.code);
	if (!hold) _immediatePresenceClose.add(ws);
	_cursorClosedWs.add(ws);
	_endStays(ws, hold);
	const slots = _cursorPublishers.get(ws);
	if (!slots) return;
	_cursorPublishers.delete(ws);
	for (const [topic, ref] of slots) _releaseCursorPublisher(platform, topic, ref, hold);
	slots.clear();
}

export function _isImmediatePresenceClose(ws) {
	return _immediatePresenceClose.has(ws);
}

/**
 * Direct handle to the in-memory presence-ref map for tests that need to seed
 * or inspect a roster entry without driving a full socket subscribe. Not part
 * of the public surface.
 * @internal
 * @returns {Map<string, { count: number, timer: ReturnType<typeof setTimeout> | null, data: any, joining?: Promise<void> | null }>}
 */
export function _presenceRefForTest() {
	return _presenceRef;
}

/**
 * Cluster-shared presence-ref store. Used by `live.room({ presence })` when
 * `platform.redis` is wired by the host app (extensions client or raw
 * ioredis-shaped client). Falls back to the in-process
 * `_presenceRef` Map when absent, preserving zero-config dev behavior.
 *
 * Storage layout (one Redis HASH per topic):
 *   key:    `__live-presence:{topic}`
 *   fields: 'c:{userKey}' -> number of replicas holding the identity
 *           'd:{userKey}' -> JSON-stringified presence data
 *   and the bookkeeping room-membership-script.js describes.
 *
 * Cluster semantics:
 * - The replica that adds an identity first publishes 'join', and its payload
 *   stands while the identity stays. The one that takes the last contribution
 *   away publishes 'leave', also when it cleans up after a dead replica.
 * - Loader returns the full HGETALL view so any replica's new subscriber sees
 *   all users from all replicas, not just the locally-attached ones.
 *
 * Per-replica refcount (multiple tabs of the same user on the same replica)
 * and grace-timer behavior stay in the existing _presenceRef Map. The cluster
 * helpers only fire at the local 0<->1 transitions, so a quick reconnect
 * burst on a single replica doesn't churn the shared count.
 */
/** Why the roster refused a selection or a lock. */
export const _PRESENCE_REFUSED_CAP = 'the roster entry would exceed ' + ENTRY_MAX_BYTES + ' bytes serialized';
export const _PRESENCE_REFUSED_PAYLOAD = 'selection and lock fields need an object presence payload';

/** @typedef {{ version?: number }} PresenceChange */

/**
 * Hold (topic, key) for this replica. `announce` runs when the identity is new
 * in the cluster, so its 'join' has to go out; it can run again after a Redis
 * failure, when the write is confirmed. Without `platform.redis` this replica
 * is the whole cluster, and while Redis is away its own viewers still have to
 * see the arrival. `differs` runs when Redis has the identity already, with
 * other data.
 * @param {any} platform
 * @param {string} topic
 * @param {string} key
 * @param {any} data
 * @param {{ row?: string, isSticky?: Function | null, announce?: (change: PresenceChange) => void, differs?: () => void }} [opts]
 * @returns {Promise<{ isFirst: boolean }>}
 */
export async function _clusterPresenceAcquire(platform, topic, key, data, { row = JSON.stringify(data ?? null), isSticky, announce, differs } = {}) {
	const reply = await _setMembership(platform, 'presence', topic, key, 1, {
		data: row, isSticky, fields: () => {
			const member = _presenceRef.get(topic + '\0' + key);
			return _heldForRedis(member, ENTRY_MAX_BYTES - (member ? _entryOverhead(member) : 0));
		},
		announce: announce && ((reply) => {
			if (reply[1] === 'first') announce({ version: reply[3] });
			else if (reply[2] !== row) differs?.();
		})
	});
	if (!reply) announce?.({});
	return { isFirst: !reply || reply[1] === 'first' };
}

/**
 * Let go of (topic, key). `announce` runs when no replica holds the identity
 * any more, so its 'leave' has to go out, with the same exceptions as above.
 * @param {any} platform
 * @param {string} topic
 * @param {string} key
 * @param {{ announce?: (change: PresenceChange) => void, stays?: (cleared: string[], version: number) => void }} [opts]
 * `stays` runs when another replica holds the identity, with the fields nobody holds any more.
 * @returns {Promise<{ isLast: boolean }>}
 */
export async function _clusterPresenceRelease(platform, topic, key, { announce, stays } = {}) {
	const reply = await _setMembership(platform, 'presence', topic, key, 0, {
		announce: announce && ((reply) => {
			if (reply[1] === 'last') announce({ version: reply[3] });
			else stays?.(reply[5] ? JSON.parse(reply[5]) : [], reply[3]);
		})
	});
	if (!reply) announce?.({});
	return { isLast: !reply || reply[1] === 'last' };
}

/**
 * Build the `:owner` publish closure that routes an ownership change through the
 * replay buffer. Purges can run on a worker that never had an owner subscriber.
 * Route the known owner event through replay for this publish so a resumer
 * cannot recover an erased owner. Shared by presence purge and `live.forget`.
 * @param {any} platform
 * @param {boolean} [confirmed] Require replay and bare publication acknowledgement.
 * @returns {((wireTopic: string, event: string, data: any) => any) | null}
 */
export function _ownerReplayPublisher(platform, confirmed = false) {
	if (!platform) return null;
	return (wireTopic, event, data) => {
		const replayed = platform.replay && _withReplayTopic(wireTopic, () => confirmed
			? _confirmedReplayPublish(platform, wireTopic, event, data)
			: _maybeReplayPublish(platform, wireTopic, event, data));
		return replayed || _platformPublish(platform, wireTopic, event, data, UNSEQUENCED);
	};
}

/**
 * Keep a departing ref discoverable until its asynchronous release settles.
 * It grants no membership and serves no payload. A concurrent erasure can take
 * ownership of the ref instead of losing the only known Redis cleanup target.
 * @internal
 */
export function _retirePresenceRef(refKey, ref, release) {
	if (ref.leaving) return ref.leaving;
	ref.gone = true;
	ref.data = null;
	_dropFields(ref);
	ref.cursorKey = null;
	ref.cursorTopic = null;
	ref.count = 0;
	ref.retire = null;
	if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
	ref.leaving = Promise.resolve().then(async () => {
		if (ref.joining) await ref.joining;
		await release();
	}).finally(() => {
		if (!ref.erasure && _presenceRef.get(refKey) === ref) _presenceRef.delete(refKey);
	});
	return ref.leaving;
}

/**
 * Right-to-erasure: remove a user's presence and owner identity in every known
 * room in this tenant. Scrub payloads and invalidate membership before awaiting
 * storage. Failed refs remain as tombstones in the existing bounded ref map;
 * neither disconnect nor reconnect may consume them before a confirmed retry.
 * Remote-only rooms still require the configured durable erasure store.
 * @param {any} platform
 * @param {string | null} tenantId
 * @param {string} userId
 * @param {((wireTopic: string, event: string, data: any, options?: any) => void) | null} [publishLeave]
 * @returns {Promise<number>} refs whose cleanup was confirmed
 */
export async function _purgePresenceUser(platform, tenantId, userId, publishLeave) {
	if (typeof userId !== 'string' || userId.length === 0) return 0;
	const sharedUserId = _sharedParticipantKeyFromAuthKey(tenantId, userId);
	const targets = [];
	// Mark every target synchronously: a later ref's grace timer must not erase
	// its retry ownership while an earlier ref waits for Redis.
	for (const [refKey, ref] of _presenceRef) {
		const sep = refKey.lastIndexOf('\0');
		if (sep < 0) continue;
		const entryKey = refKey.slice(sep + 1);
		const storageTopic = refKey.slice(0, sep);
		const cursorPublisher = !!ref.cursorPublisher;
		const topic = cursorPublisher ? storageTopic.slice(_CURSOR_CONTROL_PREFIX.length) : storageTopic;
		const isShared = _isSharedTopic(topic);
		const matchKey = isShared ? sharedUserId : userId;
		if (entryKey !== matchKey) continue;
		if (!isShared && !_topicInTenant(tenantId, topic)) continue;
		if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
		ref.retire = null;
		ref.gone = true;
		ref.count = 0;
		ref.data = null;
		_dropFields(ref);
		ref.cursorKey = null;
		ref.cursorTopic = null;
		ref.erasure ??= { presenceDone: false, ownerDone: false, ownerUnconfirmed: false, pending: null };
		targets.push({ refKey, ref, topic, storageTopic, cursorPublisher, key: matchKey });
	}
	let removed = 0;
	let failed = false;
	for (const { refKey, ref, topic, storageTopic, cursorPublisher, key } of targets) {
		const progress = ref.erasure;
		if (!progress.pending) {
			progress.pending = Promise.resolve().then(async () => {
				if (ref.joining) await ref.joining;
				// A failed best-effort departure does not confirm erasure. Wait for
				// it to settle, then let the strict idempotent cleanup below retry.
				if (ref.leaving) await ref.leaving.catch(() => {});
				const storagePlatform = ref.platform || platform;
				const publishPlatform = platform || ref.platform;
				const publish = publishLeave || (publishPlatform && hasPlatformCapability(publishPlatform, 'publish')
					? (wireTopic, event, data, options) => _platformPublish(publishPlatform, wireTopic, event, data, options) : null);
				if (!publish) throw new Error('Presence erasure has no publication platform');
				const ownerPublish = publishLeave || _ownerReplayPublisher(publishPlatform, true);
				let incomplete = false;
				if (!progress.presenceDone) {
					try {
						const erased = _roomStore(storagePlatform) ? await _purgeMembership(storagePlatform, 'presence', storageTopic, key) : null;
						if (!cursorPublisher) await publish(topic + ':presence', 'leave', _versioned(publishPlatform, { key }, erased?.[3]), UNSEQUENCED);
						await publish(topic + ':cursors', 'remove', { key }, UNSEQUENCED);
						progress.presenceDone = true;
					} catch { incomplete = true; }
				}
				if (cursorPublisher) progress.ownerDone = true;
				if (!progress.ownerDone) {
					try {
						const { owner, change } = await _ownerPurge(storagePlatform, topic, key);
						const announcement = change || (progress.ownerUnconfirmed ? {
							owner, previous: null, reason: owner === null ? 'vacated' : 'succeeded', _hook: null
						} : null);
						if (announcement) {
							// A new change needs its own row. After an earlier committed
							// change only live delivery of the current owner is outstanding.
							if (change) progress.ownerUnconfirmed = true;
							const send = progress.ownerUnconfirmed === 'delivery' ? publish : ownerPublish;
							let published;
							_ownerEmit(topic, tenantId, announcement, (wireTopic, event, data, options) => {
								published = Promise.resolve().then(() => send(wireTopic, event, data, options));
							}, publishPlatform);
							const receipt = await published;
							if (receipt?.outcome && receipt.outcome !== 'committed') {
								if (receipt.persisted === true) progress.ownerUnconfirmed = 'delivery';
								// A retention failure may have stopped before live delivery.
								if (!(receipt.outcome === 'retention-failed' && receipt.persisted === true && receipt.broadcasted === true)) {
									throw new Error('Replay publication was not confirmed');
								}
							}
						}
						progress.ownerDone = true;
					} catch { progress.ownerUnconfirmed ||= true; incomplete = true; }
				}
				if (incomplete) throw new Error('Presence or owner erasure could not be confirmed');
				if (_presenceRef.get(refKey) === ref) _presenceRef.delete(refKey);
			}).finally(() => { progress.pending = null; });
		}
		try { await progress.pending; removed++; } catch { failed = true; }
	}
	if (failed) throw new Error('Presence erasure could not be confirmed for every room');
	return removed;
}

/**
 * A roster entry as a subscriber sees it. A room's sticky fields (a
 * multiplayer room's declared selection and locks) are persisted inside the
 * stored payload, but a live field update puts them on the entry beside
 * `data`, which is where the room view reads them, so an entry served from
 * the roster lifts them out to the same place. `isSticky` is the room's own
 * test; a room without one gets `{ key, data }` untouched. Allocates only
 * when the payload carries a sticky field.
 * @param {string} key
 * @param {any} data
 * @param {((field: string) => boolean) | null | undefined} isSticky
 * @returns {Record<string, any>}
 */
export function _presenceRosterEntry(key, data, isSticky) {
	if (!isSticky || data === null || typeof data !== 'object' || Array.isArray(data)) return { key, data };
	const keys = Object.keys(data);
	let hasSticky = false;
	for (let i = 0; i < keys.length; i++) {
		if (isSticky(keys[i])) { hasSticky = true; break; }
	}
	if (!hasSticky) return { key, data };
	/** @type {Record<string, any>} */
	const entry = {};
	/** @type {Record<string, any>} */
	const payload = {};
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		if (isSticky(k)) {
			entry[k] = data[k];
		} else {
			payload[k] = data[k];
		}
	}
	entry.key = key;
	entry.data = payload;
	return entry;
}

/**
 * A row of the stored roster as a subscriber sees it.
 * @param {Record<string, any>} row @param {((field: string) => boolean) | null | undefined} isSticky
 */
export function _rosterRow(row, isSticky) {
	const entry = _presenceRosterEntry(row.key, row.data, isSticky);
	for (const name in row) if (name !== 'key' && name !== 'data') entry[name] = row[name];
	return entry;
}

/**
 * Read the cluster-wide presence roster for a topic together with whether the
 * Redis read failed (so stream loaders can keep existing client state and retry
 * on recovery instead of serving an empty roster as authoritative).
 * @param {any} platform
 * @param {string} topic
 * @returns {Promise<{ list: Array<{ key: string, data: any, [field: string]: any }>, version: number, failed: boolean }>} selection and locks sit beside `data`
 */
export async function _clusterPresenceRead(platform, topic) {
	if (!_roomStore(platform)) {
		const roster = _presenceByTopic.get(topic);
		const list = [];
		if (roster) {
			for (const [key, ref] of roster) {
				if (ref.data != null) list.push(_addHeld({ key, data: ref.data }, ref));
			}
		}
		return { list, version: 0, failed: false };
	}
	try {
		const all = await _readRoom(platform, 'presence', topic, async (redis, hash) => {
			const value = await redis.hgetall(hash);
			return { index: value['@'], changes: value['+'], value: value['#'] ? value : {} };
		});
		const list = [];
		const hasFields = Object.keys(all).some((field) => field.startsWith('f:'));
		for (const field of Object.keys(all)) {
			if (field.length < 3 || field[0] !== 'd' || field[1] !== ':') continue;
			const key = field.slice(2);
			try {
				/** @type {Record<string, any>} */
				const row = { key, data: JSON.parse(all[field]) };
				const held = hasFields && all['f:' + _shareField(key).slice(2)];
				if (held) {
					const fields = JSON.parse(held);
					for (const name in fields) row[name] = JSON.parse(fields[name][0]);
				}
				list.push(/** @type {any} */ (row));
			} catch { /* skip corrupt entry */ }
		}
		return { list, version: Number(all['#']) || 0, failed: false };
	} catch {
		return { list: [], version: 0, failed: true };
	}
}

/**
 * Return the cluster-wide presence roster for a topic as `[{key, data}, ...]`,
 * the payloads as stored. Falls through to the local topic roster
 * when platform.redis is missing.
 */
export async function _clusterPresenceList(platform, topic) {
	return (await _clusterPresenceRead(platform, topic)).list;
}


/**
 * Set or release selection and locks of a member, for the tab `holder`. A null
 * releases the field for every tab of the user. The caller publishes the frame
 * only after this, so it can leave out what the roster refused: values that make
 * the entry too large, or any value beside data that is no plain object. A
 * release always applies.
 * @param {any} platform @param {string} topic @param {string} key
 * @param {Record<string, any>} delta @param {import('./member-fields.js').Holder} holder
 * @returns {FieldWrite | Promise<FieldWrite>}
 */
export function _setMemberFields(platform, topic, key, delta, holder) {
	const member = _presenceRef.get(topic + '\0' + key);
	if (!member || member.data == null) return _APPLIED;
	const plain = typeof member.data === 'object' && !Array.isArray(member.data);
	const shared = Boolean(_roomStore(platform));
	const before = _entryBytes(member, shared);
	/** @type {string | null} */
	let refused = null;
	let changes = /** @type {any[][]} */ ([]);
	const undo = [], set = /** @type {import('./member-fields.js').Held[]} */ ([]);
	for (const name of Object.keys(delta)) {
		if (delta[name] == null) {
			member.fields?.delete(name);
			changes.push([name]);
		} else if (!plain) refused = _PRESENCE_REFUSED_PAYLOAD;
		else {
			const json = JSON.stringify(delta[name]), bytes = _fieldBytes(name, json);
			/** @type {import('./member-fields.js').Held} */
			const held = { holder, value: delta[name], bytes };
			undo.push(_hold(member, name, held));
			set.push(held);
			changes.push([name, json, _sizeOf(/** @type {Map<string, any>} */ (member.fields).get(name))]);
		}
	}
	// Redis decides about the rest, because it knows the fields of the other
	// servers. While it does not answer, this server must not collect more either.
	const after = _entryBytes(member, shared);
	if (after > ENTRY_MAX_BYTES && after > before) {
		for (const back of undo.splice(0)) back();
		set.length = 0;
		refused = _PRESENCE_REFUSED_CAP;
	}
	if (!shared) return refused ? { refused } : _APPLIED;
	if (refused === _PRESENCE_REFUSED_CAP) changes = changes.filter((change) => change.length === 1);
	if (!changes.length) return { refused };
	return _writeFields(platform, topic, key, changes, ENTRY_MAX_BYTES).then((reply) => {
		if (reply?.[1] !== 'refused') {
			if (reply) for (const held of set) held.version = reply[3];
			return { refused, version: reply?.[3] };
		}
		for (const back of undo) back();
		return { refused: _PRESENCE_REFUSED_CAP, version: reply[3] };
	});
}
/** @typedef {{ refused: string | null, version?: number }} FieldWrite */
/** @type {FieldWrite} */
const _APPLIED = Object.freeze({ refused: null });

/** @param {any} member @returns {number} */
const _dataBytes = (member) => member.bytes ??= Buffer.byteLength(JSON.stringify(member.data) ?? 'null');
/** What the entry takes beside its fields. No comma after the last one of an entry without other data. @param {any} member */
const _entryOverhead = (member) => _dataBytes(member) === 2 ? 1 : member.bytes;

/**
 * What the entry takes with its selection and locks.
 * @param {any} member @param {boolean} pending only the fields Redis has not confirmed
 */
function _entryBytes(member, pending) {
	let bytes = _dataBytes(member);
	if (member.fields) for (const list of member.fields.values()) {
		if (!pending || list[list.length - 1].version === undefined) bytes += _sizeOf(list);
	}
	// No comma after the last field of an entry without other data.
	return bytes > 2 && member.bytes === 2 ? bytes - 1 : bytes;
}

/**
 * A tab has left the room for good: clear what only it held.
 * @param {any} platform @param {string} topic @param {string} key
 * @param {any} member @param {import('./member-fields.js').Holder} holder
 * @returns {Promise<{ fields: Record<string, any>, version?: number } | null>} the fields that change for the viewers
 */
export async function _releaseMemberFields(platform, topic, key, member, holder) {
	const { typing, changes } = _letGo(member, holder);
	if (!typing && !changes.length) return null;
	/** @type {Record<string, any>} */
	const fields = typing ? { typing: null } : {};
	for (const { name, held } of changes) fields[name] = held ? held.value : null;
	if (!_roomStore(platform) || !changes.length) return { fields };
	const reply = await _writeFields(platform, topic, key,
		changes.map(({ name, held, bytes }) => held ? [name, JSON.stringify(held.value), bytes, true] : [name, false]), ENTRY_MAX_BYTES);
	if (!reply) return { fields };
	// A tab on another server can still hold it, or has set it since. When the
	// older values are too large together, Redis keeps what it had.
	const changed = reply[2] ? JSON.parse(reply[2]) : [];
	for (const { name, held } of changes) if (!changed.includes(name) || (held && reply[1] === 'refused')) delete fields[name];
	return Object.keys(fields).length ? { fields, version: reply[3] } : null;
}

/**
 * Give a member the data of a newer connection. Selection and locks stay.
 * @param {any} platform @param {string} topic @param {string} key @param {{ data: any, row: string }} next
 * @returns {Promise<{ version?: number } | null | undefined>} null when the roster shows this data already, undefined when Redis did not take it
 */
export async function _clusterPresenceReplace(platform, topic, key, { data, row }) {
	const member = _presenceRef.get(topic + '\0' + key);
	if (!member) return null;
	const same = JSON.stringify(member.data) === row;
	member.data = data;
	member.bytes = undefined;
	if (!_roomStore(platform)) return same ? null : {};
	_keepRow(platform, 'presence', topic, key, row);
	const reply = await _writeData(platform, topic, key, row);
	if (!reply) return undefined;
	return reply[0] ? { version: reply[3] } : null;
}

// A server whose tab is older must not bring its data back after an outage. A
// frame of our own can arrive after a newer tab has joined here, so it is no news.
_onNewerData((platform, topic, key, data, version) => {
	const member = _presenceRef.get(topic + '\0' + key), row = JSON.stringify(data);
	if (!member || member.data == null || version <= member.sent || JSON.stringify(member.data) === row) return;
	member.data = data;
	member.bytes = undefined;
	member.newest = null;
	_keepRow(platform, 'presence', topic, key, row);
});

_registerRoomSurfaces({
	readPresence: async (/** @type {any} */ platform, /** @type {string} */ topic, /** @type {{ isSticky: any }} */ { isSticky }) => {
		const { list, version, failed } = await _clusterPresenceRead(platform, topic);
		return { value: isSticky ? list.map((entry) => _rosterRow(entry, isSticky)) : list, version, failed };
	},
	removeCursor: _removeCursorIfDeparted,
	emitOwner(/** @type {any} */ platform, /** @type {string} */ topic, /** @type {string | null} */ tenantId, /** @type {any} */ change) {
		const publish = _ownerReplayPublisher(platform);
		if (publish) _ownerEmit(topic, tenantId, change, publish, platform);
	}
});
