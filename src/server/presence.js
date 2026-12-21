// @ts-check
import { _roomRedis, _OWNER_KEY_PREFIX } from './room-redis.js';
import { _presenceByTopic, _presenceRef, state } from './state.js';
import { clearTimer, setTimer } from '../shared/runtime.js';
import { _topicInTenant, _isSharedTopic } from './tenant.js';
import { _sharedParticipantKeyFromAuthKey } from './identity.js';
import { _ownerPurge, _ownerEmit } from './room-owner.js';
import { _maybeReplayPublish, _confirmedReplayPublish, _withReplayTopic } from './replay-routing.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import {
	_registerRoomInstanceOps, _instTrackMemberAcquire, _instTrackMemberRelease,
	_instFenceMemberRelease, _instCompleteFencedMemberRelease, _instRestoreFencedMemberRelease,
	_instScrubMember, _instUpdateMemberData, _reconcileRoomInstances, _isRoomInstanceShuttingDown,
	_INST_FLAG_PRESENCE, _INST_FLAG_CURSOR
} from './room-instances.js';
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
	const store = _roomRedis(platform);
	const redis = store?.redis;
	if (!redis || typeof redis.hget !== 'function') return false;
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
 *   fields: 'c:{userKey}' -> integer (cluster-wide subscriber count)
 *           'd:{userKey}' -> JSON-stringified presence data
 *
 * Cluster semantics:
 * - First replica to take a user's count from 0->1 publishes 'join' (cluster-
 *   wide isFirst). Subsequent replicas just increment.
 * - Last replica to take a user's count from 1->0 publishes 'leave'.
 * - Loader returns the full HGETALL view so any replica's new subscriber sees
 *   all users from all replicas, not just the locally-attached ones.
 *
 * Per-replica refcount (multiple tabs of the same user on the same replica)
 * and grace-timer behavior stay in the existing _presenceRef Map. The cluster
 * helpers only fire at the local 0<->1 transitions, so a quick reconnect
 * burst on a single replica doesn't churn the cluster counter.
 */
const _PRESENCE_KEY_PREFIX = '__live-presence:';
const _PRESENCE_TTL_SEC = 3600;

// Bound on a roster entry's serialized size after a sticky merge:
// the entry is rewritten in full per merge and served verbatim to every
// late joiner, so a client must not grow it without limit. A merge that
// SHRINKS the entry always applies, so a release can never be pinned by
// the cap.
const _PRESENCE_ENTRY_MAX_BYTES = 16384;

/**
 * Cap check for a sticky merge: the merged entry must stay under the byte
 * bound, unless the merge shrinks the entry (a release must always apply).
 *
 * Measure UTF-8 bytes on both storage paths. JS `.length` counts UTF-16 code
 * units, which undercounts multibyte characters and admits oversized entries.
 *
 * @param {string} curJson serialized entry before the merge
 * @param {string} nextJson serialized entry after the merge
 */
function _presenceMergeWithinCap(curJson, nextJson) {
	const nextBytes = Buffer.byteLength(nextJson, 'utf8');
	return nextBytes <= _PRESENCE_ENTRY_MAX_BYTES || nextBytes <= Buffer.byteLength(curJson, 'utf8');
}

// Compare-and-set of a roster entry's data field, gated on the entry still
// being present. KEYS[1] = the roster hash; ARGV = count field, data field,
// the row the merge was computed from, the merged row, the TTL. Returns 0 (and
// writes nothing) when the count field is gone, so a release that lands
// between a read and a write cannot resurrect a phantom data row with no
// count. Returns 1 after writing. Returns `{2, current}` (or `{2}` when the
// field is missing) when the row changed since it was read; the caller merges
// again from `current`.
//
// The merge itself runs in JS, never in Lua: lua-cjson re-encodes a decoded
// row lossily (an empty array becomes `{}`, numbers keep 14 significant
// digits, `/` is escaped), and the row is the application's presence payload.
// JSON.parse then JSON.stringify of a row JSON.stringify wrote gives the same
// bytes back, so only the sticky fields change.
export const _PRESENCE_MERGE_SCRIPT =
	"if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end\n" +
	"local raw = redis.call('HGET', KEYS[1], ARGV[2])\n" +
	"if raw ~= ARGV[3] then if raw then return {2, raw} end return {2} end\n" +
	"redis.call('HSET', KEYS[1], ARGV[2], ARGV[4])\n" +
	"redis.call('EXPIRE', KEYS[1], ARGV[5])\n" +
	"return 1";

// Bound on compare-and-set rounds per merge. Only the member's own writes
// (other tabs on other replicas) race a merge, so this is never reached in
// practice; past it the merge gives up as on a Redis failure.
const _PRESENCE_MERGE_ATTEMPTS = 8;

/** Why a sticky merge refused the delta's new values. */
export const _PRESENCE_REFUSED_CAP = 'the roster entry would exceed ' + _PRESENCE_ENTRY_MAX_BYTES + ' bytes serialized';
export const _PRESENCE_REFUSED_PAYLOAD = 'selection and lock fields need an object presence payload';

/**
 * Apply a presence delta into a fresh fast-mode object without `delete`
 * (avoiding V8 dictionary-mode transitions on presence payloads). Fields named
 * `__proto__`, `constructor` or `prototype` are not carried into the result,
 * the same names the roster lift leaves out.
 * @param {Record<string, any>} src
 * @param {Record<string, any>} delta
 * @param {boolean} stamps
 * @returns {Record<string, any>}
 */
function _applyPresenceDelta(src, delta, stamps) {
	/** @type {Record<string, any>} */
	const next = {};
	for (const k of Object.keys(src)) {
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		if (Object.prototype.hasOwnProperty.call(delta, k)) {
			if (delta[k] == null) continue;
			if (stamps) {
				next[k] = delta[k];
				continue;
			}
		}
		next[k] = src[k];
	}
	if (stamps) {
		for (const k of Object.keys(delta)) {
			if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
			if (delta[k] == null || Object.prototype.hasOwnProperty.call(src, k)) continue;
			next[k] = delta[k];
		}
	}
	return next;
}

/**
 * Merge a sticky delta into a serialized roster row. With `stamps` false only
 * the releases apply. Returns the merged row, or the refusal reason: the cap,
 * or a payload that is not a plain object (a string, number, array or null
 * has nowhere to carry a field; the row is left as it is).
 * @param {string} raw
 * @param {Record<string, any>} delta
 * @param {boolean} [stamps]
 * @returns {{ row: string, refused: string | null }}
 */
function _mergePresenceRow(raw, delta, stamps = true) {
	let cur;
	try { cur = JSON.parse(raw); } catch { cur = null; }
	if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) {
		return { row: raw, refused: stamps && _hasStamp(delta) ? _PRESENCE_REFUSED_PAYLOAD : null };
	}
	const next = _applyPresenceDelta(cur, delta, stamps);
	const row = JSON.stringify(next);
	if (!stamps || _presenceMergeWithinCap(raw, row)) return { row, refused: null };
	return { row: _mergePresenceRow(raw, delta, false).row, refused: _PRESENCE_REFUSED_CAP };
}

/** @param {Record<string, any>} delta */
function _hasStamp(delta) {
	for (const k of Object.keys(delta)) if (delta[k] != null) return true;
	return false;
}

/**
 * Bump the cluster-wide count for (topic, key). Returns isFirst=true when
 * this acquire took the count from 0 to 1 cluster-wide, signaling that the
 * caller should publish a 'join' event. Falls through to a no-op stub when
 * platform.redis is missing (single-replica dev path).
 * @param {any} platform
 * @param {string} topic
 * @param {string} key
 * @param {any} data
 * @param {{ skipInstanceTrack?: boolean, isSticky?: Function | null, strict?: boolean }} [opts]
 */
export async function _clusterPresenceAcquire(platform, topic, key, data, opts = {}) {
	const store = _roomRedis(platform);
	const redis = store?.redis;
	if (!redis || typeof redis.hincrby !== 'function') return { isFirst: true };
	const hKey = store.key(_PRESENCE_KEY_PREFIX + topic);
	const countField = 'c:' + key;
	const dataField = 'd:' + key;
	const isCursor = topic.startsWith(_CURSOR_CONTROL_PREFIX);
	const flag = isCursor ? _INST_FLAG_CURSOR : _INST_FLAG_PRESENCE;
	let serialized;
	try { serialized = JSON.stringify(data); } catch { serialized = 'null'; }
	try {
		// Write the data field BEFORE bumping the count. A concurrent
		// `_clusterPresenceList` (e.g. the same user's own :presence stream
		// loader racing the data stream's acquire) reads data fields only;
		// if HINCRBY ran first the loader could observe a count without a
		// data field and return an empty roster, missing the user's own
		// entry. Writing data first guarantees the loader sees the entry
		// as soon as the count is visible.
		//
		// Never over a live member's row, though: the sticky fields (selection,
		// locks) are merged into it, and a second tab landing on another
		// replica would erase them. The first acquirer's payload stands while
		// the member stays, as it does for a second tab on one replica.
		const wrote = typeof redis.hsetnx === 'function'
			? await redis.hsetnx(hKey, dataField, serialized)
			: (await redis.hset(hKey, dataField, serialized), 1);
		const count = await redis.hincrby(hKey, countField, 1);
		if (count === 1) {
			// A fresh member. A row this acquire did not write is left from an
			// earlier membership whose delete failed, sticky fields and all.
			if (!wrote) { try { await redis.hset(hKey, dataField, serialized); } catch { /* best-effort after hincrby */ } }
			try { await redis.expire(hKey, _PRESENCE_TTL_SEC); } catch { /* best-effort */ }
			if (!opts.skipInstanceTrack) {
				await _instTrackMemberAcquire(platform, topic, key, flag, {
					data, cursorPublisher: isCursor, isSticky: opts.isSticky ?? null
				});
			}
			return { isFirst: true };
		}
		// Refresh TTL on activity so the hash doesn't expire under a busy room.
		try { await redis.expire(hKey, _PRESENCE_TTL_SEC); } catch { /* best-effort */ }
		if (!opts.skipInstanceTrack) {
			await _instTrackMemberAcquire(platform, topic, key, flag, {
				data, cursorPublisher: isCursor, isSticky: opts.isSticky ?? null
			});
		}
		return { isFirst: false };
	} catch (err) {
		if (opts.strict) throw err;
		if (!opts.skipInstanceTrack) {
			await _instTrackMemberAcquire(platform, topic, key, flag, {
				data, cursorPublisher: isCursor, isSticky: opts.isSticky ?? null, failed: true
			});
		}
		// Redis blip: treat as first so we publish a join. Worst case a duplicate
		// 'join' merges idempotently by key on the client.
		return { isFirst: true };
	}
}

/**
 * Decrement the cluster-wide count for (topic, key). Returns isLast=true when
 * this release took the count from 1 to 0 cluster-wide, signaling that the
 * caller should publish a 'leave' event. Falls through to isLast=true when
 * platform.redis is missing (single-replica dev path treats every grace-timer
 * expiry as the final leave).
 * @param {any} platform
 * @param {string} topic
 * @param {string} key
 * @param {{ skipInstanceTrack?: boolean, strict?: boolean }} [opts]
 */
export async function _clusterPresenceRelease(platform, topic, key, opts = {}) {
	const store = _roomRedis(platform);
	const redis = store?.redis;
	if (!redis || typeof redis.hincrby !== 'function') return { isLast: true };
	const hKey = store.key(_PRESENCE_KEY_PREFIX + topic);
	const countField = 'c:' + key;
	const dataField = 'd:' + key;
	const isCursor = topic.startsWith(_CURSOR_CONTROL_PREFIX);
	const flag = isCursor ? _INST_FLAG_CURSOR : _INST_FLAG_PRESENCE;
	/** @type {{ status: 'skip' | 'claimed' | 'fenced' | 'error', instId?: string, error?: unknown }} */
	let fence = { status: 'skip' };
	if (!opts.skipInstanceTrack) {
		fence = await _instFenceMemberRelease(platform, topic, key, flag);
		if (fence.status === 'fenced') return { isLast: false, fenced: true };
		if (fence.status === 'error') {
			if (opts.strict) throw fence.error;
			await _instTrackMemberRelease(platform, topic, key, flag, { failed: true });
			return { isLast: true };
		}
	}
	let canonicalCommitted = false;
	try {
		const count = await redis.hincrby(hKey, countField, -1);
		canonicalCommitted = true;
		if (count <= 0) {
			try { await redis.hdel(hKey, countField, dataField); } catch { /* best-effort after hincrby */ }
			if (fence.status === 'claimed') await _instCompleteFencedMemberRelease(platform, topic, key, flag, /** @type {string} */ (fence.instId));
			else if (!opts.skipInstanceTrack) await _instTrackMemberRelease(platform, topic, key, flag);
			return { isLast: true };
		}
		if (fence.status === 'claimed') await _instCompleteFencedMemberRelease(platform, topic, key, flag, /** @type {string} */ (fence.instId));
		else if (!opts.skipInstanceTrack) await _instTrackMemberRelease(platform, topic, key, flag);
		return { isLast: false };
	} catch (err) {
		if (!canonicalCommitted) {
			if (fence.status === 'claimed') {
				await _instRestoreFencedMemberRelease(platform, topic, key, flag, /** @type {string} */ (fence.instId));
			}
			if (opts.strict) throw err;
			if (!opts.skipInstanceTrack) await _instTrackMemberRelease(platform, topic, key, flag, { failed: true });
			// Redis blip: assume last so we publish a leave. A late observer reading
			// HGETALL might still see the stale field until the next acquire or
			// recovery resync reconciles it.
			return { isLast: true };
		}
		if (opts.strict) throw err;
		return { isLast: true };
	}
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
	ref.row = null;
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
		ref.row = null;
		ref.cursorKey = null;
		ref.cursorTopic = null;
		ref.erasure ??= { presenceDone: false, ownerDone: false, ownerUnconfirmed: false, pending: null };
		_instScrubMember(ref.platform || platform, storageTopic, matchKey);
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
						const store = _roomRedis(storagePlatform);
						const redis = store?.redis;
						if (redis && typeof redis.hincrby === 'function') {
							// HDEL is idempotent even if Redis applied a previous attempt
							// whose response never reached this process.
							const count = await redis.hdel(store.key(_PRESENCE_KEY_PREFIX + storageTopic), 'c:' + key, 'd:' + key);
							if (!Number.isSafeInteger(count) || count < 0) throw new Error('Presence erasure was not confirmed');
							await _instTrackMemberRelease(storagePlatform, storageTopic, key, cursorPublisher ? _INST_FLAG_CURSOR : _INST_FLAG_PRESENCE, { strict: true });
						}
						if (!cursorPublisher) await publish(topic + ':presence', 'leave', { key }, UNSEQUENCED);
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
							});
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
 * Read the cluster-wide presence roster for a topic together with whether the
 * Redis read failed (so stream loaders can keep existing client state and retry
 * on recovery instead of serving an empty roster as authoritative).
 * @param {any} platform
 * @param {string} topic
 * @returns {Promise<{ list: Array<{ key: string, data: any }>, failed: boolean }>}
 */
export async function _clusterPresenceRead(platform, topic) {
	const store = _roomRedis(platform);
	const redis = store?.redis;
	if (!redis || typeof redis.hgetall !== 'function') {
		const roster = _presenceByTopic.get(topic);
		const out = [];
		if (roster) {
			for (const [key, ref] of roster) {
				if (ref.data != null) out.push({ key, data: ref.data });
			}
		}
		return { list: out, failed: false };
	}
	const hKey = store.key(_PRESENCE_KEY_PREFIX + topic);
	try {
		await _reconcileRoomInstances(platform, topic);
		const all = await redis.hgetall(hKey);
		const out = [];
		for (const field of Object.keys(all)) {
			if (field.length < 3 || field[0] !== 'd' || field[1] !== ':') continue;
			const key = field.slice(2);
			try { out.push({ key, data: JSON.parse(all[field]) }); }
			catch { /* skip corrupt entry */ }
		}
		return { list: out, failed: false };
	} catch {
		return { list: [], failed: true };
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
 * Merge a sticky presence delta into both roster stores so either snapshot
 * path (the in-memory _presenceRef iteration or the Redis 'd:'+key JSON field)
 * reflects it for a late joiner. A null delta value deletes the field, which is
 * the release path: releaseLock sends `{ 'lock:<k>': null }` and clearing a
 * selection sends `{ selection: null }`.
 *
 * The caller publishes the forward `update` frame only after the merge completes, so
 * it can leave out what the roster refused. Two refusals exist: the merged
 * entry is capped at `_PRESENCE_ENTRY_MAX_BYTES` serialized, and sticky fields
 * sit beside the presence payload's own fields, so a payload that is not a
 * plain object takes none. Either way the delta keeps only its releases
 * (removing fields never grows an entry, so a release can never be pinned by
 * the cap) and the merge returns the reason; the caller then withholds
 * the delta's new values from the frame, so live members and late joiners
 * agree. An entry only exists once presence has been set, so a missing entry
 * (no live roster row) is a no-op: there is nothing to stamp the field onto. A
 * Redis failure resolves null: the frame still goes out, as it would with no
 * roster to agree with.
 *
 * With `platform.redis` wired the Redis row is the roster late joiners read,
 * so its decision governs and the local copy follows it.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {string} key
 * @param {Record<string, any>} delta
 * @returns {string | null | Promise<string | null>} why the delta's new values were refused, or null
 */
export function _clusterPresenceMerge(platform, topic, key, delta) {
	const store = _roomRedis(platform);
	const redis = store?.redis;
	const refKey = topic + '\0' + key;
	// Same test `_clusterPresenceList` uses to pick the roster it serves.
	if (!redis || typeof redis.hgetall !== 'function') return _localPresenceMerge(refKey, delta, true);
	return _mergeRedisPresenceRoster(redis, store.key(_PRESENCE_KEY_PREFIX + topic), key, delta, refKey);
}

/**
 * Keep the local merge synchronous; only shared storage introduces a lifetime gap.
 * @param {any} redis
 * @param {string} hKey
 * @param {string} key
 * @param {Record<string, any>} delta
 * @param {string} refKey
 * @returns {Promise<string | null>}
 */
async function _mergeRedisPresenceRoster(redis, hKey, key, delta, refKey) {
	const ref = _presenceRef.get(refKey);
	const result = await _redisPresenceMerge(redis, hKey, key, delta, ref, refKey);
	// A reconnect reads this copy. Follow the accepted Redis row, including
	// other replicas' fields and cap decisions, only for this membership.
	if (ref && !ref.gone && _presenceRef.get(refKey) === ref) {
		if (result?.row !== undefined) {
			try {
				ref.data = JSON.parse(result.row);
				const sep = refKey.lastIndexOf('\0');
				if (sep > 0) _instUpdateMemberData(ref.platform, refKey.slice(0, sep), refKey.slice(sep + 1), ref.data);
			} catch { /* keep the last valid payload */ }
		} else {
			_localPresenceMerge(refKey, delta, true);
		}
	}
	return result?.refused ?? null;
}

/**
 * Merge into the in-process roster entry. With `stamps` false only the
 * releases apply. Returns why the delta's new values were refused, or null.
 * @param {string} refKey
 * @param {Record<string, any>} delta
 * @param {boolean} stamps
 * @returns {string | null}
 */
function _localPresenceMerge(refKey, delta, stamps) {
	const ref = _presenceRef.get(refKey);
	if (!ref || ref.data == null) return null;
	const data = ref.data;
	if (typeof data !== 'object' || Array.isArray(data)) {
		return stamps && _hasStamp(delta) ? _PRESENCE_REFUSED_PAYLOAD : null;
	}
	const next = _applyPresenceDelta(data, delta, stamps);
	if (!stamps) { ref.data = next; return null; }
	let nextJson, curJson;
	// `?? null` / `?? ''`: JSON.stringify RETURNS undefined (it does not throw)
	// for a value whose toJSON yields undefined, and Buffer.byteLength would
	// then throw out of the merge.
	try { nextJson = JSON.stringify(next) ?? null; } catch { nextJson = null; }
	try { curJson = JSON.stringify(data) ?? ''; } catch { curJson = ''; }
	if (nextJson !== null && _presenceMergeWithinCap(curJson, nextJson)) {
		ref.data = next;
		return null;
	}
	_localPresenceMerge(refKey, delta, false);
	return _PRESENCE_REFUSED_CAP;
}

/**
 * Merge into the Redis roster row ('d:'+key JSON field). Returns the accepted
 * row and any refusal reason (its releases still apply), or null without a row.
 * @param {any} redis
 * @param {string} hKey
 * @param {string} key
 * @param {Record<string, any>} delta
 * @param {any} ref the local membership that issued this merge
 * @param {string} refKey
 * @returns {Promise<{ row: string, refused: string | null } | null>}
 */
async function _redisPresenceMerge(redis, hKey, key, delta, ref, refKey) {
	const dataField = 'd:' + key;
	const countField = 'c:' + key;
	// Preferred path: a compare-and-set gated on the count field, so a
	// concurrent release cannot leave a phantom data row behind and a
	// concurrent merge from another replica is never overwritten.
	if (typeof redis.eval === 'function') {
		try {
			// The row this replica last wrote or saw for the member saves the
			// read on the usual path; a stale one costs one more round.
			let raw = ref && typeof ref.row === 'string' ? ref.row : await redis.hget(hKey, dataField);
			for (let attempt = 0; attempt < _PRESENCE_MERGE_ATTEMPTS; attempt++) {
				if (ref && (ref.gone || _presenceRef.get(refKey) !== ref)) return null;
				if (raw == null) return null; // no live entry yet: nothing to carry the field
				const { row, refused } = _mergePresenceRow(raw, delta);
				// Even an unchanged row or a refusal must validate the cached
				// input: another replica may have added, removed or replaced fields.
				const res = await redis.eval(
					_PRESENCE_MERGE_SCRIPT, 1, hKey, countField, dataField,
					raw, row, String(_PRESENCE_TTL_SEC)
				);
				if (Array.isArray(res)) {
					raw = res.length > 1 ? String(res[1]) : null;
					continue;
				}
				if (ref && !ref.gone && _presenceRef.get(refKey) === ref) {
					ref.row = Number(res) === 1 ? row : null;
				}
				return Number(res) === 1 ? { row, refused } : null;
			}
			return null;
		} catch { return null; }
	}
	// Fallback for a redis without scripting: read, merge, then re-check the
	// count still exists right before the write to narrow the same race.
	if (typeof redis.hget !== 'function') return null;
	try {
		const raw = await redis.hget(hKey, dataField);
		if (raw == null) return null; // no live entry yet: nothing to carry the field
		const { row, refused } = _mergePresenceRow(raw, delta);
		if (row === raw) return { row, refused };
		if (typeof redis.hexists === 'function' && !(await redis.hexists(hKey, countField))) return null;
		if (ref && (ref.gone || _presenceRef.get(refKey) !== ref)) return null;
		await redis.hset(hKey, dataField, row);
		try { await redis.expire(hKey, _PRESENCE_TTL_SEC); } catch { /* best-effort */ }
		return { row, refused };
	} catch { return null; }
}

_registerRoomInstanceOps({
	presenceAcquire: _clusterPresenceAcquire,
	presenceRelease: _clusterPresenceRelease,
	presenceRead: _clusterPresenceRead,
	presenceRosterEntry: _presenceRosterEntry,
	removeCursorIfDeparted: _removeCursorIfDeparted,
	ownerReplayPublisher: _ownerReplayPublisher
});
