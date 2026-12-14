// @ts-check
import {
	wallEpoch, randomUuid, setTimer, clearTimer, setIntervalTimer, clearIntervalTimer
} from '../shared/runtime.js';
import { _roomRedis } from './room-redis.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import { _recoverEnumChannel } from './rooms-gate.js';
import { _isSharedTopic, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS } from './tenant.js';
import { _presenceRef, _topicWsCounts } from './state.js';

// Per-instance lease and membership tracking for multi-instance rooms.
//
// Each server instance owns a unique instance id and a short-lived Redis lease
// key (`__live-inst:alive:<id>`), refreshed on a background heartbeat. Its held
// room memberships (presence, owner, cursors, and room-directory counts) are
// mirrored in `__live-inst:held:<id>` and indexed per room/directory under
// `__live-inst:room:<topic>` and `__live-inst:rooms:<enumId>`.
//
// Keeping these keys outside `__live-presence:` and `__live-room-owner:` keeps
// durable erasure scans (`createForgetStore`) and per-room hash shapes intact
// while giving presence, ownership, and `rooms()` one unified liveness source:
//
// - Graceful shutdown sets a 5-second TTL on the instance lease instead of
//   releasing immediately (preserving host ownership during rolling deploys)
//   or leaving entries forever after the process exits.
// - Hard crash (SIGKILL) lets the 45-second lease expire on its own even in
//   busy rooms where other visitors keep renewing the shared room hash.
// - Surviving instances reap expired peers once via an atomic `SET NX` claim,
//   updating the dead ledger per field as each canonical release commits so an
//   interrupted reap can retry safely without double-decrementing.
// - After a Redis outage or restart, each instance re-syncs its live local
//   memberships idempotently and pushes fresh snapshots to subscribers whose
//   reads failed during the outage.

const _INST_ALIVE_PREFIX = '__live-inst:alive:';
const _INST_HELD_PREFIX = '__live-inst:held:';
const _INST_ROOM_PREFIX = '__live-inst:room:';
const _INST_ROOMS_DIR_PREFIX = '__live-inst:rooms:';
const _INST_REAP_PREFIX = '__live-inst:reap:';
const _CURSOR_CONTROL_PREFIX = '\0cursors:';
const _ENUM_TOPIC_PREFIX = 'rooms-enum:';

export const _INST_FLAG_PRESENCE = 1;
export const _INST_FLAG_OWNER = 2;
export const _INST_FLAG_CURSOR = 4;

/** Marker placed on a subscribe ctx when a Redis room read failed during an outage. */
export const _DEGRADED_SNAPSHOT = Symbol('svelte-realtime.degradedSnapshot');

const _REAP_LOCK_TTL_MS = 300_000;
const _SHUTDOWN_REDIS_BUDGET_MS = 2_000;

let _ledgerTtlSec = 600;
let _ledgerRefreshMs = 180_000;
let _leaseTtlMs = 45_000;
let _heartbeatMs = 15_000;
let _shutdownTtlMs = 5_000;
let _reconcileMs = 5_000;
let _recoveryBaseMs = 1_000;
let _recoveryMaxMs = 5_000;

/**
 * Override lease/heartbeat/reconcile/recovery/ledger intervals in tests.
 * Pass null to restore production defaults.
 * @internal
 */
export function _setRoomInstanceTimingForTests(opts) {
	if (!opts) {
		_ledgerTtlSec = 600;
		_ledgerRefreshMs = 180_000;
		_leaseTtlMs = 45_000;
		_heartbeatMs = 15_000;
		_shutdownTtlMs = 5_000;
		_reconcileMs = 5_000;
		_recoveryBaseMs = 1_000;
		_recoveryMaxMs = 5_000;
		return;
	}
	if (typeof opts.ledgerTtlSec === 'number') _ledgerTtlSec = opts.ledgerTtlSec;
	if (typeof opts.ledgerRefreshMs === 'number') _ledgerRefreshMs = opts.ledgerRefreshMs;
	if (typeof opts.leaseTtlMs === 'number') _leaseTtlMs = opts.leaseTtlMs;
	if (typeof opts.heartbeatMs === 'number') _heartbeatMs = opts.heartbeatMs;
	if (typeof opts.shutdownTtlMs === 'number') _shutdownTtlMs = opts.shutdownTtlMs;
	if (typeof opts.reconcileMs === 'number') _reconcileMs = opts.reconcileMs;
	if (typeof opts.recoveryBaseMs === 'number') _recoveryBaseMs = opts.recoveryBaseMs;
	if (typeof opts.recoveryMaxMs === 'number') _recoveryMaxMs = opts.recoveryMaxMs;
}

/** Short-lived positive alive cache window (always strictly below shutdown and lease TTLs). */
function _aliveCacheMs() {
	return Math.min(2_500, Math.max(50, Math.floor(Math.min(_leaseTtlMs, _shutdownTtlMs) / 2)));
}

/**
 * Encode per-flag member counts into a compact ledger string. Single-count
 * memberships keep the plain integer bitmask format ('1'..'7'); counts > 1
 * (e.g. a rejoin before an earlier failed release drained) use 'v2:p:o:c'.
 * @param {number} p
 * @param {number} o
 * @param {number} c
 */
function _encodeMemberLedger(p, o, c) {
	if (p <= 1 && o <= 1 && c <= 1) {
		return String((p ? _INST_FLAG_PRESENCE : 0) | (o ? _INST_FLAG_OWNER : 0) | (c ? _INST_FLAG_CURSOR : 0));
	}
	return 'v2:' + p + ':' + o + ':' + c;
}

/**
 * Decode a member ledger string into per-flag integer counts.
 * @param {string | undefined} raw
 * @returns {{ p: number, o: number, c: number }}
 */
function _decodeMemberLedger(raw) {
	if (!raw) return { p: 0, o: 0, c: 0 };
	if (raw.startsWith('v2:')) {
		const parts = raw.slice(3).split(':');
		return {
			p: Math.max(0, parseInt(parts[0] || '0', 10) || 0),
			o: Math.max(0, parseInt(parts[1] || '0', 10) || 0),
			c: Math.max(0, parseInt(parts[2] || '0', 10) || 0)
		};
	}
	const n = parseInt(raw, 10) || 0;
	return {
		p: (n & _INST_FLAG_PRESENCE) ? 1 : 0,
		o: (n & _INST_FLAG_OWNER) ? 1 : 0,
		c: (n & _INST_FLAG_CURSOR) ? 1 : 0
	};
}

/** @param {HeldMemberEntry | undefined} entry @param {{ p: number, o: number, c: number } | undefined} pend */
function _memberLedgerCounts(entry, pend) {
	const cf = entry ? entry.canonicalFlags : 0;
	return {
		p: ((cf & _INST_FLAG_PRESENCE) ? 1 : 0) + (pend ? pend.p : 0),
		o: ((cf & _INST_FLAG_OWNER) ? 1 : 0) + (pend ? pend.o : 0),
		c: ((cf & _INST_FLAG_CURSOR) ? 1 : 0) + (pend ? pend.c : 0)
	};
}

/** @param {any} redis @param {string} heldKey @param {string} field @param {number} p @param {number} o @param {number} c */
async function _writeMemberLedger(redis, heldKey, field, p, o, c) {
	if (p <= 0 && o <= 0 && c <= 0) await redis.hdel(heldKey, field);
	else await redis.hset(heldKey, field, _encodeMemberLedger(p, o, c));
}

/** @type {any} */
const _ops = {
	presenceAcquire: null,
	presenceRelease: null,
	presenceRead: null,
	presenceRosterEntry: null,
	removeCursorIfDeparted: null,
	ownerReplayPublisher: null,
	ownerJoinRemote: null,
	ownerReleaseRemote: null,
	ownerReleaseLocalOnly: null,
	ownerRead: null,
	ownerEmit: null,
	roomsAdjust: null,
	roomsReleaseBy: null,
	roomsRead: null
};

/** @param {Partial<typeof _ops>} patch */
export function _registerRoomInstanceOps(patch) {
	Object.assign(_ops, patch);
}

/** @param {any} redis */
export function _supportsRoomLeases(redis) {
	return Boolean(
		redis
		&& typeof redis.get === 'function'
		&& typeof redis.set === 'function'
		&& typeof redis.del === 'function'
		&& typeof redis.hgetall === 'function'
		&& typeof redis.hset === 'function'
		&& typeof redis.hdel === 'function'
		&& typeof redis.expire === 'function'
	);
}

/**
 * Walk prototype views (`{ __proto__: serverPlatform, requestId }`, bus wraps)
 * to the base server platform owning `redis`. Separate mock platforms sharing
 * one mock Redis in tests stay distinct roots with distinct instance ids.
 * @param {any} platform
 */
export function _platformRoot(platform) {
	if (!platform || typeof platform !== 'object') return null;
	const redis = platform.redis;
	if (!redis) return null;
	let cur = platform;
	for (;;) {
		const proto = Object.getPrototypeOf(cur);
		if (!proto || proto === Object.prototype || proto.redis !== redis) return cur;
		cur = proto;
	}
}

/** @param {string} wireTopic */
function _tenantFromWireTopic(wireTopic) {
	if (!wireTopic || _isSharedTopic(wireTopic) || !wireTopic.startsWith(_TENANT_TOPIC_NS)) return null;
	const end = wireTopic.indexOf('/', _TENANT_TOPIC_NS.length);
	return end > _TENANT_TOPIC_NS.length ? wireTopic.slice(_TENANT_TOPIC_NS.length, end) : null;
}

/** @param {string} rosterId */
function _enumChannelFromRosterId(rosterId) {
	if (rosterId.startsWith(_SHARED_TOPIC_NS)) {
		return _SHARED_TOPIC_NS + _ENUM_TOPIC_PREFIX + rosterId.slice(_SHARED_TOPIC_NS.length);
	}
	const sep = rosterId.indexOf('\0');
	if (sep > 0) {
		return _TENANT_TOPIC_NS + rosterId.slice(0, sep) + '/' + _ENUM_TOPIC_PREFIX + rosterId.slice(sep + 1);
	}
	return _ENUM_TOPIC_PREFIX + rosterId;
}

/** @param {any} redis @param {string} key @param {number} ttlMs */
async function _setKeyTtl(redis, key, ttlMs) {
	const ms = Math.max(1, Math.round(ttlMs));
	if (typeof redis.pexpire === 'function') return redis.pexpire(key, ms);
	return redis.expire(key, Math.max(1, Math.ceil(ms / 1000)));
}

/** @param {any} redis @param {string} key @param {string} val @param {number} ttlMs @param {boolean} [nx] */
async function _setKeyPx(redis, key, val, ttlMs, nx = false) {
	const ms = Math.max(1, Math.round(ttlMs));
	if (nx) return redis.set(key, val, 'PX', ms, 'NX');
	return redis.set(key, val, 'PX', ms);
}

/** Best-effort live publication that never aborts storage reaping or recovery. */
function _safePublish(platform, topic, event, data) {
	if (!platform || typeof platform.publish !== 'function') return;
	try { _platformPublish(platform, topic, event, data, UNSEQUENCED); } catch { /* best-effort */ }
}

/** Best-effort owner event publication that never aborts storage reaping or recovery. */
function _safeOwnerEmit(inst, topic, change) {
	if (!change || !_ops.ownerEmit || !_ops.ownerReplayPublisher) return;
	if (!inst.root || (typeof inst.root.publish !== 'function' && !inst.root.replay)) return;
	try {
		const ownerPublish = _ops.ownerReplayPublisher(inst.root);
		if (ownerPublish) _ops.ownerEmit(topic, _tenantFromWireTopic(topic), change, ownerPublish);
	} catch { /* best-effort */ }
}

/**
 * @typedef {{
 *   storageTopic: string,
 *   topic: string,
 *   userId: string,
 *   flags: number,
 *   canonicalFlags: number,
 *   data: any,
 *   cursorPublisher: boolean,
 *   isSticky: Function | null,
 *   erased: boolean
 * }} HeldMemberEntry
 */

/**
 * @typedef {{
 *   storageTopic: string,
 *   topic: string,
 *   userId: string,
 *   p: number,
 *   o: number,
 *   c: number,
 *   cursorPublisher: boolean
 * }} PendingMemberRelease
 */

/**
 * @typedef {{
 *   enumId: string,
 *   dataTopic: string,
 *   channel: string,
 *   args: any[],
 *   meta: any,
 *   count: number,
 *   canonicalCount: number,
 *   hasPredicate: boolean
 * }} HeldRoomEntry
 */

/**
 * @typedef {{
 *   id: string,
 *   root: any,
 *   store: { redis: any, key: (name: string) => string },
 *   leases: boolean,
 *   shuttingDown: boolean,
 *   needsResync: boolean,
 *   resyncEpoch: number,
 *   aliveEnsured: boolean,
 *   resyncing: boolean,
 *   resyncPromise: Promise<void> | null,
 *   reconciling: boolean,
 *   ledgerRefreshAt: number,
 *   heldMembers: Map<string, HeldMemberEntry>,
 *   pendingMemberReleases: Map<string, PendingMemberRelease>,
 *   heldRooms: Map<string, HeldRoomEntry>,
 *   pendingRoomReleases: Map<string, { enumId: string, dataTopic: string, channel: string, count: number }>,
 *   inFlightRoomAdjusts: Map<string, number>,
 *   pendingReapIds: Set<string>,
 *   peerAliveUntil: Map<string, number>,
 *   watchedRooms: Map<string, { topic: string, isSticky: Function | null }>,
 *   watchedDirs: Map<string, { enumId: string, channel: string, hasPredicate: boolean }>,
 *   pendingRecovery: Map<string, { kind: 'presence' | 'owner' | 'rooms', topic: string, enumId?: string, channel?: string, isSticky?: Function | null, hasPredicate?: boolean }>,
 *   recoveryAttempts: number,
 *   heartbeatTimer: any,
 *   reconcileTimer: any,
 *   recoveryTimer: any,
 *   reaping: Set<string>
 * }} InstanceRecord
 */

/** @type {WeakMap<object, InstanceRecord>} */
let _instancesByRoot = new WeakMap();
/** @type {Set<InstanceRecord>} */
const _activeInstances = new Set();

/**
 * Get or create the per-instance room state for `platform`.
 * @param {any} platform
 * @param {boolean} [create]
 * @returns {InstanceRecord | null}
 */
function _instanceFor(platform, create = true) {
	const root = _platformRoot(platform);
	if (!root) return null;
	const store = _roomRedis(root);
	if (!store?.redis) return null;
	let inst = _instancesByRoot.get(root);
	if (!inst) {
		if (!create) return null;
		inst = {
			id: randomUuid(),
			root,
			store,
			leases: _supportsRoomLeases(store.redis),
			shuttingDown: false,
			needsResync: false,
			resyncEpoch: 0,
			aliveEnsured: false,
			resyncing: false,
			resyncPromise: null,
			reconciling: false,
			ledgerRefreshAt: 0,
			heldMembers: new Map(),
			pendingMemberReleases: new Map(),
			heldRooms: new Map(),
			pendingRoomReleases: new Map(),
			inFlightRoomAdjusts: new Map(),
			pendingReapIds: new Set(),
			peerAliveUntil: new Map(),
			watchedRooms: new Map(),
			watchedDirs: new Map(),
			pendingRecovery: new Map(),
			recoveryAttempts: 0,
			heartbeatTimer: null,
			reconcileTimer: null,
			recoveryTimer: null,
			reaping: new Set()
		};
		_instancesByRoot.set(root, inst);
	} else if (inst.store.redis !== store.redis) {
		inst.store = store;
		inst.leases = _supportsRoomLeases(store.redis);
	} else {
		inst.store = store;
	}
	return inst;
}

/** @param {any} platform */
export function _getRoomInstanceIdForTests(platform) {
	return _instanceFor(platform, false)?.id ?? null;
}

/** @param {any} platform */
export function _isRoomInstanceShuttingDown(platform) {
	const inst = _instanceFor(platform, false);
	return Boolean(inst && inst.leases && inst.shuttingDown);
}

/** @param {any} ctx */
export function _markDegradedSnapshot(ctx) {
	if (ctx && typeof ctx === 'object') ctx[_DEGRADED_SNAPSHOT] = true;
}

/** @param {InstanceRecord} inst */
function _stopTimers(inst) {
	if (inst.heartbeatTimer) { clearIntervalTimer(inst.heartbeatTimer); inst.heartbeatTimer = null; }
	if (inst.reconcileTimer) { clearIntervalTimer(inst.reconcileTimer); inst.reconcileTimer = null; }
	if (inst.recoveryTimer) { clearTimer(inst.recoveryTimer); inst.recoveryTimer = null; }
}

/** @param {InstanceRecord} inst */
function _markNeedsResync(inst) {
	inst.resyncEpoch++;
	inst.needsResync = true;
}

/** @param {InstanceRecord} inst */
function _hasHeldOrPending(inst) {
	return inst.heldMembers.size > 0 || inst.heldRooms.size > 0
		|| inst.pendingMemberReleases.size > 0 || inst.pendingRoomReleases.size > 0
		|| inst.pendingReapIds.size > 0;
}

/** Keep lease alive while we hold state OR still have an uncleaned ledger needing resync. */
function _needsHeartbeat(inst) {
	return _hasHeldOrPending(inst) || (inst.needsResync && inst.aliveEnsured);
}

/** @param {InstanceRecord} inst */
function _hasActiveState(inst) {
	return _needsHeartbeat(inst)
		|| inst.needsResync
		|| inst.watchedRooms.size > 0 || inst.watchedDirs.size > 0
		|| inst.pendingRecovery.size > 0;
}

/** @param {InstanceRecord} inst */
function _ensureTimers(inst) {
	if (inst.shuttingDown) return;
	_activeInstances.add(inst);
	if (inst.leases && _needsHeartbeat(inst) && !inst.heartbeatTimer) {
		const timer = setIntervalTimer(() => { _onHeartbeat(inst).catch(() => {}); }, _heartbeatMs);
		timer?.unref?.();
		inst.heartbeatTimer = timer;
	}
	if (inst.leases && (_hasHeldOrPending(inst) || inst.watchedRooms.size > 0 || inst.watchedDirs.size > 0) && !inst.reconcileTimer) {
		const timer = setIntervalTimer(() => { _onReconcileTick(inst).catch(() => {}); }, _reconcileMs);
		timer?.unref?.();
		inst.reconcileTimer = timer;
	}
}

/** @param {InstanceRecord} inst */
function _maybeIdleStop(inst) {
	if (!_needsHeartbeat(inst) && inst.heartbeatTimer) {
		clearIntervalTimer(inst.heartbeatTimer);
		inst.heartbeatTimer = null;
	}
	if (!_hasActiveState(inst)) {
		_stopTimers(inst);
		_activeInstances.delete(inst);
	}
}

/** @param {InstanceRecord} inst */
async function _ensureAlive(inst) {
	if (!inst.leases || inst.shuttingDown) return false;
	if (inst.aliveEnsured) return true;
	const { redis, key } = inst.store;
	await _setKeyPx(redis, key(_INST_ALIVE_PREFIX + inst.id), '1', _leaseTtlMs);
	inst.aliveEnsured = true;
	inst.ledgerRefreshAt = wallEpoch();
	return true;
}

/** @param {InstanceRecord} inst @param {string} storageTopic */
function _hasHeldMemberInTopic(inst, storageTopic) {
	for (const entry of inst.heldMembers.values()) {
		if (entry.storageTopic === storageTopic) return true;
	}
	for (const pend of inst.pendingMemberReleases.values()) {
		if (pend.storageTopic === storageTopic) return true;
	}
	return false;
}

/** @param {InstanceRecord} inst @param {string} enumId */
function _hasHeldRoomInDir(inst, enumId) {
	for (const entry of inst.heldRooms.values()) {
		if (entry.enumId === enumId) return true;
	}
	for (const pend of inst.pendingRoomReleases.values()) {
		if (pend.enumId === enumId) return true;
	}
	return false;
}

/** Refresh TTL on this instance's held ledger and all active room/dir participant indices. */
async function _refreshLedgerTtls(inst) {
	const { redis, key } = inst.store;
	const heldKey = key(_INST_HELD_PREFIX + inst.id);
	const roomTopics = new Set();
	for (const entry of inst.heldMembers.values()) roomTopics.add(entry.storageTopic);
	for (const pend of inst.pendingMemberReleases.values()) roomTopics.add(pend.storageTopic);
	const dirIds = new Set();
	for (const entry of inst.heldRooms.values()) dirIds.add(entry.enumId);
	for (const pend of inst.pendingRoomReleases.values()) dirIds.add(pend.enumId);
	if (roomTopics.size === 0 && dirIds.size === 0) return;
	await redis.expire(heldKey, _ledgerTtlSec);
	for (const st of roomTopics) await redis.expire(key(_INST_ROOM_PREFIX + st), _ledgerTtlSec);
	for (const dir of dirIds) await redis.expire(key(_INST_ROOMS_DIR_PREFIX + dir), _ledgerTtlSec);
	inst.ledgerRefreshAt = wallEpoch();
}

/**
 * Synchronously scrub cached payload and mark erased before any async erasure
 * Redis I/O starts so an intervening recovery pass can never resurrect PII.
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 */
export function _instScrubMember(platform, storageTopic, userId) {
	const inst = _instanceFor(platform, false);
	if (!inst) return;
	const mapKey = storageTopic + '\0' + userId;
	const entry = inst.heldMembers.get(mapKey);
	if (entry) {
		entry.data = null;
		entry.erased = true;
	}
}

/**
 * Record a presence, owner, or cursor membership held by this instance.
 * Called after acquiring in the canonical room hash (or when acquire failed
 * during an outage so the membership is re-synced on recovery).
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {number} flag
 * @param {{ data?: any, cursorPublisher?: boolean, isSticky?: Function | null, failed?: boolean }} [meta]
 */
export async function _instTrackMemberAcquire(platform, storageTopic, userId, flag, meta = {}) {
	const inst = _instanceFor(platform);
	if (!inst || inst.shuttingDown) return;
	const isCursorControl = meta.cursorPublisher || storageTopic.startsWith(_CURSOR_CONTROL_PREFIX);
	const topic = isCursorControl ? storageTopic.slice(_CURSOR_CONTROL_PREFIX.length) : storageTopic;
	const mapKey = storageTopic + '\0' + userId;
	let entry = inst.heldMembers.get(mapKey);
	if (!entry) {
		entry = {
			storageTopic, topic, userId,
			flags: flag,
			canonicalFlags: meta.failed ? 0 : flag,
			data: meta.data ?? null,
			cursorPublisher: isCursorControl,
			isSticky: meta.isSticky ?? null,
			erased: false
		};
		inst.heldMembers.set(mapKey, entry);
	} else {
		entry.flags |= flag;
		if (!meta.failed) entry.canonicalFlags |= flag;
		entry.erased = false;
		if (meta.data !== undefined) entry.data = meta.data;
		if (meta.isSticky) entry.isSticky = meta.isSticky;
	}
	const watched = inst.watchedRooms.get(storageTopic);
	if (!watched) inst.watchedRooms.set(storageTopic, { topic: storageTopic, isSticky: isCursorControl ? null : entry.isSticky });
	else if (!isCursorControl && entry.isSticky && !watched.isSticky) watched.isSticky = entry.isSticky;
	if (!inst.leases) return;
	_ensureTimers(inst);
	if (meta.failed) {
		_markNeedsResync(inst);
		_scheduleRecoveryTimer(inst);
		return;
	}
	try {
		await _ensureAlive(inst);
		const { redis, key } = inst.store;
		const heldKey = key(_INST_HELD_PREFIX + inst.id);
		const roomKey = key(_INST_ROOM_PREFIX + storageTopic);
		const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
		await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
		await redis.expire(heldKey, _ledgerTtlSec);
		if (_hasHeldMemberInTopic(inst, storageTopic)) {
			await redis.hset(roomKey, inst.id, '1');
			await redis.expire(roomKey, _ledgerTtlSec);
		}
	} catch {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	}
}

/**
 * Update cached sticky payload for a held member so outage resync keeps sticky fields.
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {any} data
 */
export function _instUpdateMemberData(platform, storageTopic, userId, data) {
	const inst = _instanceFor(platform, false);
	if (!inst) return;
	const entry = inst.heldMembers.get(storageTopic + '\0' + userId);
	if (entry && !entry.erased) entry.data = data;
}

/**
 * Release a presence, owner, or cursor membership flag held by this instance.
 * When `meta.failed` is true, increments the per-flag count in `pendingMemberReleases`
 * so repeated failed leaves and concurrent flag releases never lose decrements.
 * When `meta.strict` is true (right-to-erasure), propagates Redis ledger errors.
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {number} flag
 * @param {{ failed?: boolean, strict?: boolean }} [meta]
 */
export async function _instTrackMemberRelease(platform, storageTopic, userId, flag, meta = {}) {
	const inst = _instanceFor(platform, false);
	if (!inst || (inst.shuttingDown && !meta.strict)) return;
	const isCursorControl = storageTopic.startsWith(_CURSOR_CONTROL_PREFIX);
	const topic = isCursorControl ? storageTopic.slice(_CURSOR_CONTROL_PREFIX.length) : storageTopic;
	const mapKey = storageTopic + '\0' + userId;
	const entry = inst.heldMembers.get(mapKey);
	const canonicalReleased = entry ? (entry.canonicalFlags & flag) : 0;
	if (entry) {
		entry.flags &= ~flag;
		entry.canonicalFlags &= ~flag;
		if (entry.flags === 0) inst.heldMembers.delete(mapKey);
	}
	if (meta.failed) {
		if (canonicalReleased !== 0) {
			let pend = inst.pendingMemberReleases.get(mapKey);
			if (!pend) {
				pend = { storageTopic, topic, userId, p: 0, o: 0, c: 0, cursorPublisher: isCursorControl };
				inst.pendingMemberReleases.set(mapKey, pend);
			}
			if (canonicalReleased & _INST_FLAG_PRESENCE) pend.p++;
			if (canonicalReleased & _INST_FLAG_OWNER) pend.o++;
			if (canonicalReleased & _INST_FLAG_CURSOR) pend.c++;
		}
		if (!inst.leases) return;
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
		return;
	}
	// Strict erasure (HDEL) wipes all counts for the erased flag.
	if (meta.strict) {
		const pend = inst.pendingMemberReleases.get(mapKey);
		if (pend) {
			if (flag & _INST_FLAG_PRESENCE) pend.p = 0;
			if (flag & _INST_FLAG_OWNER) pend.o = 0;
			if (flag & _INST_FLAG_CURSOR) pend.c = 0;
			if (pend.p === 0 && pend.o === 0 && pend.c === 0) inst.pendingMemberReleases.delete(mapKey);
		}
	}
	if (!inst.leases) return;
	if (!entry && !meta.strict) return;
	const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
	try {
		const { redis, key } = inst.store;
		const heldKey = key(_INST_HELD_PREFIX + inst.id);
		await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
		if (counts.p === 0 && counts.o === 0 && counts.c === 0) {
			if (!_hasHeldMemberInTopic(inst, storageTopic)) {
				await redis.hdel(key(_INST_ROOM_PREFIX + storageTopic), inst.id);
			}
		} else {
			await redis.expire(heldKey, _ledgerTtlSec);
		}
	} catch (err) {
		if (meta.strict) throw err;
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	} finally {
		_maybeIdleStop(inst);
	}
}

/**
 * Record this instance's current local subscriber count for one enumerable room.
 * Preserves previously recorded `args` and `meta` whenever `meta.args` or
 * `meta.meta` is undefined (such as on transient release failure).
 * @param {any} platform
 * @param {string} enumId
 * @param {string} dataTopic
 * @param {number} localCount
 * @param {{ channel: string, args?: any[], meta?: any, hasPredicate?: boolean, failed?: boolean, delta?: number }} meta
 */
export async function _instTrackRoomDir(platform, enumId, dataTopic, localCount, meta) {
	const inst = _instanceFor(platform);
	if (!inst || inst.shuttingDown) return;
	const mapKey = enumId + '\0' + dataTopic;
	const prev = inst.heldRooms.get(mapKey);
	const prevCanonical = prev ? prev.canonicalCount : 0;
	let nextCanonical = prevCanonical;
	if (!meta.failed) {
		if (typeof meta.delta === 'number') {
			const raw = prevCanonical + meta.delta;
			nextCanonical = Math.max(0, raw);
			if (raw < 0 && inst.inFlightRoomAdjusts.has(mapKey)) {
				inst.inFlightRoomAdjusts.set(mapKey, (inst.inFlightRoomAdjusts.get(mapKey) || 0) + (-raw));
			}
		} else {
			nextCanonical = Math.max(0, localCount);
		}
	}
	if (localCount > 0) {
		const nextArgs = meta.args !== undefined ? meta.args : (prev ? prev.args : []);
		const nextMeta = meta.meta !== undefined ? meta.meta : (prev ? prev.meta : undefined);
		inst.heldRooms.set(mapKey, {
			enumId, dataTopic,
			channel: meta.channel,
			args: nextArgs,
			meta: nextMeta,
			count: localCount,
			canonicalCount: nextCanonical,
			hasPredicate: Boolean(meta.hasPredicate)
		});
		inst.watchedDirs.set(enumId, { enumId, channel: meta.channel, hasPredicate: Boolean(meta.hasPredicate) });
	} else {
		inst.heldRooms.delete(mapKey);
		if (nextCanonical > 0) {
			const prevPend = inst.pendingRoomReleases.get(mapKey);
			inst.pendingRoomReleases.set(mapKey, {
				enumId, dataTopic, channel: meta.channel,
				count: (prevPend ? prevPend.count : 0) + nextCanonical
			});
		}
	}
	if (!inst.leases) return;
	if (localCount > 0 || nextCanonical > 0) _ensureTimers(inst);
	const outOfSync = meta.failed || nextCanonical !== localCount || inst.pendingRoomReleases.has(mapKey);
	if (outOfSync) {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
		if (meta.failed) return;
	}
	try {
		const { redis, key } = inst.store;
		const dirKey = key(_INST_ROOMS_DIR_PREFIX + enumId);
		const initialLedger = (inst.heldRooms.get(mapKey)?.canonicalCount || 0)
			+ (inst.pendingRoomReleases.get(mapKey)?.count || 0);
		if (initialLedger > 0) await _ensureAlive(inst);
		const heldKey = key(_INST_HELD_PREFIX + inst.id);
		const ledgerCount = (inst.heldRooms.get(mapKey)?.canonicalCount || 0)
			+ (inst.pendingRoomReleases.get(mapKey)?.count || 0);
		if (ledgerCount > 0) {
			if (!inst.aliveEnsured) await _ensureAlive(inst);
			const activeHeldKey = key(_INST_HELD_PREFIX + inst.id);
			await redis.hset(activeHeldKey, 'r:' + mapKey, String(ledgerCount));
			await redis.expire(activeHeldKey, _ledgerTtlSec);
			if (_hasHeldRoomInDir(inst, enumId)) {
				await redis.hset(dirKey, inst.id, '1');
				await redis.expire(dirKey, _ledgerTtlSec);
			} else {
				await redis.hdel(dirKey, inst.id);
			}
		} else {
			await redis.hdel(heldKey, 'r:' + mapKey);
			if (!_hasHeldRoomInDir(inst, enumId)) {
				await redis.hdel(dirKey, inst.id);
			}
		}
	} catch {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	} finally {
		if (localCount <= 0) _maybeIdleStop(inst);
	}
}

/**
 * Watch a room topic so periodic reconciliation reaps dead peer instances even
 * when this instance has only passive viewers (no room members of its own).
 * @param {any} platform
 * @param {string} topic
 * @param {Function | null} [isSticky]
 */
export function _instWatchRoom(platform, topic, isSticky = null) {
	const inst = _instanceFor(platform);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	const prev = inst.watchedRooms.get(topic);
	if (!prev) inst.watchedRooms.set(topic, { topic, isSticky });
	else if (isSticky && !prev.isSticky) prev.isSticky = isSticky;
	_ensureTimers(inst);
}

/**
 * Watch a room directory so periodic reconciliation updates counts when a peer dies.
 * @param {any} platform
 * @param {string} enumId
 * @param {string} channel
 * @param {boolean} [hasPredicate]
 */
export function _instWatchDir(platform, enumId, channel, hasPredicate = false) {
	const inst = _instanceFor(platform);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	inst.watchedDirs.set(enumId, { enumId, channel, hasPredicate });
	_ensureTimers(inst);
}

/**
 * Check a deduplicated set of peer instance ids against Redis, memoizing
 * positive alive results for a short window so join bursts and large room
 * counts scale with O(peers) instead of O(rooms * peers).
 * @param {InstanceRecord} inst
 * @param {string[]} peerIds
 * @returns {Promise<string[]>} peer ids whose lease key is absent
 */
async function _findDeadPeers(inst, peerIds) {
	if (peerIds.length === 0) return [];
	const nowMs = wallEpoch();
	const maxCacheMs = _aliveCacheMs();
	/** @type {string[]} */
	const toQuery = [];
	for (const id of peerIds) {
		const until = inst.peerAliveUntil.get(id);
		if (until !== undefined && nowMs < until && until <= nowMs + maxCacheMs) continue;
		toQuery.push(id);
	}
	if (toQuery.length === 0) return [];
	const { redis, key } = inst.store;
	const keys = toQuery.map(id => key(_INST_ALIVE_PREFIX + id));
	const states = typeof redis.mget === 'function'
		? await redis.mget(...keys)
		: await Promise.all(keys.map(k => redis.get(k)));
	const cacheUntil = wallEpoch() + maxCacheMs;
	/** @type {string[]} */
	const dead = [];
	for (let i = 0; i < toQuery.length; i++) {
		if (states[i] === null || states[i] === undefined) {
			inst.peerAliveUntil.delete(toQuery[i]);
			dead.push(toQuery[i]);
		} else {
			inst.peerAliveUntil.set(toQuery[i], cacheUntil);
		}
	}
	if (inst.peerAliveUntil.size > 64) {
		const cutoff = wallEpoch();
		for (const [id, exp] of inst.peerAliveUntil) {
			if (exp <= cutoff) inst.peerAliveUntil.delete(id);
		}
	}
	return dead;
}

/**
 * Reap a single dead instance whose lease key has expired in Redis.
 * Uses an atomic `SET NX` claim so at most one surviving instance executes
 * the decrements and publishes the leave / succession / directory deltas.
 * Each field is updated/deleted from the dead instance's ledger immediately
 * after its canonical Redis release commits, so a mid-reap Redis failure can
 * safely release the claim lock and retry without double-decrementing.
 * @param {InstanceRecord} inst
 * @param {string} deadId
 * @param {{ roomTopics?: Iterable<string>, dirIds?: Iterable<string> }} [origin]
 * @returns {Promise<{ reaped: boolean, roomKeys: Set<string> }>}
 */
async function _reapDeadInstance(inst, deadId, origin = {}) {
	/** @type {Set<string>} */
	const reapedRoomKeys = new Set();
	if (!inst.leases || inst.shuttingDown || inst.reaping.has(deadId)) {
		return { reaped: false, roomKeys: reapedRoomKeys };
	}
	inst.reaping.add(deadId);
	const { redis, key } = inst.store;
	const reapKey = key(_INST_REAP_PREFIX + deadId);
	let won = false;
	try {
		const alive = await redis.get(key(_INST_ALIVE_PREFIX + deadId));
		if (alive !== null) {
			inst.peerAliveUntil.set(deadId, wallEpoch() + _aliveCacheMs());
			return { reaped: false, roomKeys: reapedRoomKeys };
		}
		inst.peerAliveUntil.delete(deadId);
		won = (await _setKeyPx(redis, reapKey, '1', _REAP_LOCK_TTL_MS, true)) === 'OK';
		if (!won) return { reaped: false, roomKeys: reapedRoomKeys };
		const heldKey = key(_INST_HELD_PREFIX + deadId);
		const held = await redis.hgetall(heldKey);
		const heldFields = Object.keys(held);
		/** @type {Set<string>} */
		const roomTopics = new Set();
		/** @type {Set<string>} */
		const dirIds = new Set();
		if (origin.roomTopics) for (const rt of origin.roomTopics) roomTopics.add(rt);
		if (origin.dirIds) for (const d of origin.dirIds) dirIds.add(d);

		for (const field of heldFields) {
			if (field.startsWith('m:')) {
				const rest = field.slice(2);
				const sep = rest.lastIndexOf('\0');
				if (sep <= 0) {
					await redis.hdel(heldKey, field);
					continue;
				}
				const storageTopic = rest.slice(0, sep);
				const userId = rest.slice(sep + 1);
				const counts = _decodeMemberLedger(held[field]);
				roomTopics.add(storageTopic);
				const isCursorControl = storageTopic.startsWith(_CURSOR_CONTROL_PREFIX);
				const topic = isCursorControl ? storageTopic.slice(_CURSOR_CONTROL_PREFIX.length) : storageTopic;
				// Run owner succession BEFORE presence leave so clients reacting to
				// the leave already observe the successor. Commit ledger progress
				// right after each canonical Redis step so retry never double-decrements.
				while (counts.o > 0 && _ops.ownerReleaseRemote) {
					const change = await _ops.ownerReleaseRemote(inst.root, topic, userId, { strict: true });
					counts.o--;
					await _writeMemberLedger(redis, heldKey, field, counts.p, counts.o, counts.c);
					_safeOwnerEmit(inst, topic, change);
				}
				while ((counts.p > 0 || counts.c > 0) && _ops.presenceRelease) {
					const hadPresence = counts.p > 0;
					const res = await _ops.presenceRelease(inst.root, storageTopic, userId, { skipInstanceTrack: true, strict: true });
					if (counts.p > 0) counts.p--;
					else counts.c--;
					await _writeMemberLedger(redis, heldKey, field, counts.p, counts.o, counts.c);
					if (res?.isLast) {
						if (hadPresence && !isCursorControl) {
							_safePublish(inst.root, topic + ':presence', 'leave', { key: userId });
						}
						if (_ops.removeCursorIfDeparted) {
							try { await _ops.removeCursorIfDeparted(inst.root, topic, userId); } catch { /* best-effort */ }
						}
					}
				}
				if (counts.p > 0 || counts.o > 0 || counts.c > 0) {
					await redis.hdel(heldKey, field);
				}
			} else if (field.startsWith('r:')) {
				const rest = field.slice(2);
				const sep = rest.lastIndexOf('\0');
				if (sep <= 0) {
					await redis.hdel(heldKey, field);
					continue;
				}
				const rosterId = rest.slice(0, sep);
				const dataTopic = rest.slice(sep + 1);
				const deadCount = parseInt(held[field], 10) || 0;
				dirIds.add(rosterId);
				if (deadCount > 0 && _ops.roomsReleaseBy) {
					const res = await _ops.roomsReleaseBy(inst.root, rosterId, dataTopic, deadCount, { skipInstanceTrack: true, strict: true });
					await redis.hdel(heldKey, field);
					reapedRoomKeys.add(rosterId + '\0' + dataTopic);
					if (res) {
						const channel = _enumChannelFromRosterId(rosterId);
						if (res.isLast) {
							_safePublish(inst.root, channel, 'deleted', { topic: dataTopic });
						} else {
							_safePublish(inst.root, channel, 'updated', {
								topic: dataTopic, args: res.args, count: res.count, meta: res.meta
							});
						}
					}
				} else {
					await redis.hdel(heldKey, field);
				}
			}
		}
		for (const rt of roomTopics) {
			try { await redis.hdel(key(_INST_ROOM_PREFIX + rt), deadId); } catch { /* best-effort */ }
		}
		for (const dir of dirIds) {
			try { await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + dir), deadId); } catch { /* best-effort */ }
		}
		try { await redis.del(heldKey); } catch { /* best-effort */ }
		return { reaped: heldFields.length > 0, roomKeys: reapedRoomKeys };
	} catch (err) {
		if (won) {
			try { await redis.del(reapKey); } catch { /* best-effort */ }
		}
		throw err;
	} finally {
		inst.reaping.delete(deadId);
	}
}

/**
 * Reconcile any dead instances participating in `storageTopic`.
 * Propagates Redis errors so read callers can detect an outage.
 * @param {any} platform
 * @param {string} storageTopic
 */
export async function _reconcileRoomInstances(platform, storageTopic) {
	const inst = _instanceFor(platform);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	const { redis, key } = inst.store;
	const participants = await redis.hgetall(key(_INST_ROOM_PREFIX + storageTopic));
	const peers = Object.keys(participants).filter(id => id !== inst.id);
	if (peers.length === 0) return;
	const dead = await _findDeadPeers(inst, peers);
	for (const deadId of dead) {
		await _reapDeadInstance(inst, deadId, { roomTopics: [storageTopic] });
	}
}

/**
 * Reconcile any dead instances participating in enumerable directory `enumId`.
 * Propagates Redis errors so read callers can detect an outage.
 * @param {any} platform
 * @param {string} enumId
 */
export async function _reconcileDirInstances(platform, enumId) {
	const inst = _instanceFor(platform);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	const { redis, key } = inst.store;
	const participants = await redis.hgetall(key(_INST_ROOMS_DIR_PREFIX + enumId));
	const peers = Object.keys(participants).filter(id => id !== inst.id);
	if (peers.length === 0) return;
	const dead = await _findDeadPeers(inst, peers);
	for (const deadId of dead) {
		await _reapDeadInstance(inst, deadId, { dirIds: [enumId] });
	}
}

/** Sync `inst.store` from `inst.root.redis` so runtime client swaps take effect immediately. */
function _syncStore(inst) {
	const latest = _roomRedis(inst.root);
	if (!latest?.redis) return false;
	if (inst.store.redis !== latest.redis) {
		inst.store = latest;
		inst.leases = _supportsRoomLeases(latest.redis);
	} else {
		inst.store = latest;
	}
	return inst.leases;
}

/**
 * Re-sync this instance's held memberships to Redis after an outage or restart.
 * Idempotent and resumable: every canonical write updates `canonicalFlags` /
 * `canonicalCount` and the Redis ledger immediately so a mid-resync blip never
 * double-increments or drops remaining entries.
 * @param {InstanceRecord} inst
 */
async function _resyncInstance(inst) {
	if (inst.resyncPromise) return inst.resyncPromise;
	if (!_syncStore(inst) || inst.shuttingDown) return;
	const run = _runResyncInstance(inst);
	inst.resyncPromise = run;
	try {
		return await run;
	} finally {
		if (inst.resyncPromise === run) inst.resyncPromise = null;
	}
}

/**
 * Queue a compensating pending member release when a canonical acquire lands
 * concurrently with a member leave or erasure.
 * @param {InstanceRecord} inst
 * @param {string} mapKey
 * @param {HeldMemberEntry} entry
 * @param {{ p?: number, o?: number, c?: number }} delta
 */
function _queuePendingMemberRelease(inst, mapKey, entry, delta) {
	let pend = inst.pendingMemberReleases.get(mapKey);
	if (!pend) {
		pend = {
			storageTopic: entry.storageTopic,
			topic: entry.topic,
			userId: entry.userId,
			p: 0, o: 0, c: 0,
			cursorPublisher: entry.cursorPublisher
		};
		inst.pendingMemberReleases.set(mapKey, pend);
	}
	if (delta.p) pend.p += delta.p;
	if (delta.o) pend.o += delta.o;
	if (delta.c) pend.c += delta.c;
}

/**
 * Reconcile a single held member entry against canonical Redis, re-checking
 * live membership and erasure state after every async boundary so concurrent
 * leaves or `live.forget` calls never resurrect PII or leak canonical counts.
 * @param {InstanceRecord} inst
 * @param {any} redis
 * @param {(name: string) => string} key
 * @param {string} heldKey
 * @param {string} mapKey
 * @param {HeldMemberEntry} entry
 * @param {Record<string, string> | null} recorded
 * @returns {Promise<{ wrote: boolean, dirty: boolean }>}
 */
async function _reconcileHeldMember(inst, redis, key, heldKey, mapKey, entry, recorded) {
	let wrote = false;
	let dirty = false;
	const isLive = (cur, ref) => Boolean(cur && !cur.erased && !(ref && (ref.gone || ref.erasure)));

	let cur = inst.heldMembers.get(mapKey);
	let ref = _presenceRef.get(mapKey);
	if (!isLive(cur, ref)) return { wrote, dirty };

	const missingOwner = (cur.flags & ~cur.canonicalFlags & _INST_FLAG_OWNER) !== 0;
	if (missingOwner && _ops.ownerJoinRemote) {
		const change = await _ops.ownerJoinRemote(inst.root, cur.topic, cur.userId, { strict: true });
		cur = inst.heldMembers.get(mapKey);
		ref = _presenceRef.get(mapKey);
		if (isLive(cur, ref) && (cur.flags & _INST_FLAG_OWNER) && !(cur.canonicalFlags & _INST_FLAG_OWNER)) {
			cur.canonicalFlags |= _INST_FLAG_OWNER;
			const counts = _memberLedgerCounts(cur, inst.pendingMemberReleases.get(mapKey));
			await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
			wrote = true;
			if (isLive(inst.heldMembers.get(mapKey), _presenceRef.get(mapKey))) {
				_safeOwnerEmit(inst, entry.topic, change);
			}
		} else {
			_queuePendingMemberRelease(inst, mapKey, entry, { o: 1 });
			dirty = true;
			const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
			await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
			wrote = true;
		}
	}

	cur = inst.heldMembers.get(mapKey);
	ref = _presenceRef.get(mapKey);
	if (isLive(cur, ref)) {
		const missingPres = cur.flags & ~cur.canonicalFlags & (_INST_FLAG_PRESENCE | _INST_FLAG_CURSOR);
		if (missingPres && _ops.presenceAcquire) {
			const data = ref && ref.data !== undefined ? ref.data : cur.data;
			const res = await _ops.presenceAcquire(inst.root, cur.storageTopic, cur.userId, data, { skipInstanceTrack: true, strict: true });
			cur = inst.heldMembers.get(mapKey);
			ref = _presenceRef.get(mapKey);
			if (isLive(cur, ref) && (cur.flags & missingPres) && !(cur.canonicalFlags & missingPres)) {
				cur.canonicalFlags |= (cur.flags & missingPres);
				const counts = _memberLedgerCounts(cur, inst.pendingMemberReleases.get(mapKey));
				await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
				wrote = true;
				const liveNow = inst.heldMembers.get(mapKey);
				if (isLive(liveNow, _presenceRef.get(mapKey)) && res?.isFirst && data != null && !liveNow.cursorPublisher && _ops.presenceRosterEntry) {
					_safePublish(inst.root, liveNow.topic + ':presence', 'join', _ops.presenceRosterEntry(liveNow.userId, data, liveNow.isSticky));
				}
			} else {
				const comp = (missingPres & _INST_FLAG_PRESENCE) ? { p: 1 } : { c: 1 };
				_queuePendingMemberRelease(inst, mapKey, entry, comp);
				dirty = true;
				const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
				await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
				wrote = true;
			}
		}
	}

	if (recorded) {
		const desired = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
		const desiredStr = (desired.p || desired.o || desired.c)
			? _encodeMemberLedger(desired.p, desired.o, desired.c)
			: undefined;
		if (recorded['m:' + mapKey] !== desiredStr) {
			await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, desired.p, desired.o, desired.c);
			if (desiredStr) wrote = true;
		}
	}
	const roomKey = key(_INST_ROOM_PREFIX + entry.storageTopic);
	if (_hasHeldMemberInTopic(inst, entry.storageTopic)) {
		await redis.hset(roomKey, inst.id, '1');
		await redis.expire(roomKey, _ledgerTtlSec);
	} else {
		await redis.hdel(roomKey, inst.id);
	}
	return { wrote, dirty };
}

/** @param {InstanceRecord} inst */
async function _runResyncInstance(inst) {
	if (!_syncStore(inst) || inst.shuttingDown || inst.resyncing) return;
	inst.resyncing = true;
	const { redis, key } = inst.store;
	const startEpoch = inst.resyncEpoch;
	let dirty = false;
	try {
		const aliveKey = key(_INST_ALIVE_PREFIX + inst.id);
		const kept = inst.aliveEnsured ? await _setKeyTtl(redis, aliveKey, _leaseTtlMs) : 0;
		if (kept === 1) {
			const heldKey = key(_INST_HELD_PREFIX + inst.id);
			const recorded = await redis.hgetall(heldKey);

			// Step 1: Reconcile held members (skipping erased/departed refs whose
			// in-flight release or erasure owns the canonical Redis decrement).
			for (const [mapKey, entry] of [...inst.heldMembers]) {
				const out = await _reconcileHeldMember(inst, redis, key, heldKey, mapKey, entry, recorded);
				if (out.dirty) dirty = true;
			}

			// Step 2: Drain failed member releases strictly (per-flag integer counts).
			for (const [mapKey, pend] of [...inst.pendingMemberReleases]) {
				while (pend.o > 0 && _ops.ownerReleaseRemote) {
					const change = await _ops.ownerReleaseRemote(inst.root, pend.topic, pend.userId, { strict: true });
					pend.o--;
					const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), pend);
					await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
					_safeOwnerEmit(inst, pend.topic, change);
				}
				while ((pend.p > 0 || pend.c > 0) && _ops.presenceRelease) {
					const hadPresence = pend.p > 0;
					const res = await _ops.presenceRelease(inst.root, pend.storageTopic, pend.userId, { skipInstanceTrack: true, strict: true });
					if (pend.p > 0) pend.p--;
					else pend.c--;
					const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), pend);
					await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
					if (res?.isLast) {
						if (hadPresence && !pend.cursorPublisher) {
							_safePublish(inst.root, pend.topic + ':presence', 'leave', { key: pend.userId });
						}
						if (_ops.removeCursorIfDeparted) {
							try { await _ops.removeCursorIfDeparted(inst.root, pend.topic, pend.userId); } catch { /* best-effort */ }
						}
					}
				}
				if (pend.p === 0 && pend.o === 0 && pend.c === 0) {
					inst.pendingMemberReleases.delete(mapKey);
					if (!_hasHeldMemberInTopic(inst, pend.storageTopic)) {
						await redis.hdel(key(_INST_ROOM_PREFIX + pend.storageTopic), inst.id);
					}
				}
			}

			// Step 3: Drain failed room-directory releases strictly.
			for (const [mapKey, pend] of [...inst.pendingRoomReleases]) {
				if (pend.count > 0 && _ops.roomsReleaseBy) {
					const res = await _ops.roomsReleaseBy(inst.root, pend.enumId, pend.dataTopic, pend.count, { skipInstanceTrack: true, strict: true });
					inst.pendingRoomReleases.delete(mapKey);
					const rem = inst.heldRooms.get(mapKey)?.canonicalCount || 0;
					if (rem === 0) await redis.hdel(heldKey, 'r:' + mapKey);
					else await redis.hset(heldKey, 'r:' + mapKey, String(rem));
					if (res) {
						if (res.isLast) _safePublish(inst.root, pend.channel, 'deleted', { topic: pend.dataTopic });
						else _safePublish(inst.root, pend.channel, 'updated', { topic: pend.dataTopic, args: res.args, count: res.count, meta: res.meta });
					}
				} else {
					inst.pendingRoomReleases.delete(mapKey);
				}
				if (!_hasHeldRoomInDir(inst, pend.enumId)) {
					await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + pend.enumId), inst.id);
				}
			}

			// Step 4: Clean any orphaned ledger fields absent from local held state
			// (e.g. a canonical release succeeded earlier, only its ledger HDEL failed).
			for (const field of Object.keys(recorded)) {
				if (field.startsWith('m:')) {
					const mapKey = field.slice(2);
					if (inst.heldMembers.has(mapKey) || inst.pendingMemberReleases.has(mapKey)) continue;
					await redis.hdel(heldKey, field);
					const sep = mapKey.lastIndexOf('\0');
					if (sep > 0) {
						const storageTopic = mapKey.slice(0, sep);
						if (!_hasHeldMemberInTopic(inst, storageTopic)) {
							await redis.hdel(key(_INST_ROOM_PREFIX + storageTopic), inst.id);
						}
					}
				} else if (field.startsWith('r:')) {
					const mapKey = field.slice(2);
					if (inst.heldRooms.has(mapKey) || inst.pendingRoomReleases.has(mapKey)) continue;
					await redis.hdel(heldKey, field);
					const sep = mapKey.lastIndexOf('\0');
					if (sep > 0) {
						const rosterId = mapKey.slice(0, sep);
						if (!_hasHeldRoomInDir(inst, rosterId)) {
							await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + rosterId), inst.id);
						}
					}
				}
			}

			// Step 5: Reconcile held room directory counts using canonicalCount so
			// ledger-only write failures never double-increment canonical Redis.
			for (const [mapKey, entry] of [...inst.heldRooms]) {
				const delta = entry.count - entry.canonicalCount;
				if (delta !== 0 && _ops.roomsAdjust) {
					inst.inFlightRoomAdjusts.set(mapKey, 0);
					let res;
					let absorbed = 0;
					try {
						res = await _ops.roomsAdjust(inst.root, entry.enumId, entry.dataTopic, delta, entry.args, entry.meta, { strict: true });
					} finally {
						absorbed = inst.inFlightRoomAdjusts.get(mapKey) || 0;
						inst.inFlightRoomAdjusts.delete(mapKey);
					}
					const netDelta = delta > 0 ? Math.max(0, delta - absorbed) : delta;
					const cur = inst.heldRooms.get(mapKey);
					if (cur) {
						cur.canonicalCount = Math.max(0, cur.canonicalCount + netDelta);
					} else {
						const prevPend = inst.pendingRoomReleases.get(mapKey);
						const nextPend = Math.max(0, (prevPend ? prevPend.count : 0) + netDelta);
						if (nextPend > 0) {
							inst.pendingRoomReleases.set(mapKey, {
								enumId: entry.enumId, dataTopic: entry.dataTopic, channel: entry.channel,
								count: nextPend
							});
							dirty = true;
						} else if (prevPend) {
							inst.pendingRoomReleases.delete(mapKey);
						}
					}
					const ledgerCount = (cur?.canonicalCount || 0) + (inst.pendingRoomReleases.get(mapKey)?.count || 0);
					if (ledgerCount > 0) await redis.hset(heldKey, 'r:' + mapKey, String(ledgerCount));
					else await redis.hdel(heldKey, 'r:' + mapKey);
					if (res) {
						if (res.isLast) _safePublish(inst.root, entry.channel, 'deleted', { topic: entry.dataTopic });
						else _safePublish(inst.root, entry.channel, res.isFirst ? 'created' : 'updated', {
							topic: entry.dataTopic, args: res.args, count: res.count, meta: res.meta
						});
					}
				} else {
					const cur = inst.heldRooms.get(mapKey);
					const ledgerCount = (cur?.canonicalCount || 0) + (inst.pendingRoomReleases.get(mapKey)?.count || 0);
					const recCount = parseInt(recorded['r:' + mapKey] || '0', 10) || 0;
					if (recCount !== ledgerCount) {
						if (ledgerCount > 0) await redis.hset(heldKey, 'r:' + mapKey, String(ledgerCount));
						else await redis.hdel(heldKey, 'r:' + mapKey);
					}
				}
				const dirKey = key(_INST_ROOMS_DIR_PREFIX + entry.enumId);
				if (_hasHeldRoomInDir(inst, entry.enumId)) {
					await redis.hset(dirKey, inst.id, '1');
					await redis.expire(dirKey, _ledgerTtlSec);
				} else {
					await redis.hdel(dirKey, inst.id);
				}
			}

			// Step 6: Finish reaping any previously rotated instance ids.
			for (const oldId of [...inst.pendingReapIds]) {
				await _reapDeadInstance(inst, oldId);
				inst.pendingReapIds.delete(oldId);
			}

			if (_hasHeldOrPending(inst)) {
				await redis.expire(heldKey, _ledgerTtlSec);
				inst.ledgerRefreshAt = wallEpoch();
			}
			if (dirty || inst.resyncEpoch !== startEpoch) {
				inst.needsResync = true;
				_scheduleRecoveryTimer(inst);
			} else {
				inst.needsResync = false;
			}
			return;
		}

		// Lease was lost (Redis restarted empty or outage exceeded lease TTL).
		// Record previous id for reaping BEFORE rotating, clear pending release
		// deltas (the old ledger reap or empty Redis supersedes them), then write
		// every live entry step-by-step so a mid-resync blip resumes cleanly on
		// the `kept === 1` branch with zero double-increment.
		if (inst.aliveEnsured) inst.pendingReapIds.add(inst.id);
		inst.pendingMemberReleases.clear();
		inst.pendingRoomReleases.clear();
		inst.id = randomUuid();
		for (const entry of inst.heldMembers.values()) entry.canonicalFlags = 0;
		for (const entry of inst.heldRooms.values()) entry.canonicalCount = 0;
		await _setKeyPx(redis, key(_INST_ALIVE_PREFIX + inst.id), '1', _leaseTtlMs);
		inst.aliveEnsured = true;
		const heldKey = key(_INST_HELD_PREFIX + inst.id);
		let wroteLedger = false;
		/** @type {Array<{ mapKey: string, channel: string, event: string, payload: any }>} */
		const roomDeltas = [];

		for (const [mapKey, entry] of [...inst.heldMembers]) {
			const ref = _presenceRef.get(mapKey);
			if (entry.erased || (ref && (ref.gone || ref.erasure))) {
				inst.heldMembers.delete(mapKey);
				continue;
			}
			const out = await _reconcileHeldMember(inst, redis, key, heldKey, mapKey, entry, null);
			if (out.wrote) wroteLedger = true;
			if (out.dirty) dirty = true;
		}
		for (const [mapKey, entry] of [...inst.heldRooms]) {
			const delta = entry.count;
			if (delta <= 0) continue;
			if (_ops.roomsAdjust) {
				inst.inFlightRoomAdjusts.set(mapKey, 0);
				let res;
				let absorbed = 0;
				try {
					res = await _ops.roomsAdjust(inst.root, entry.enumId, entry.dataTopic, delta, entry.args, entry.meta, { strict: true });
				} finally {
					absorbed = inst.inFlightRoomAdjusts.get(mapKey) || 0;
					inst.inFlightRoomAdjusts.delete(mapKey);
				}
				const netDelta = Math.max(0, delta - absorbed);
				const cur = inst.heldRooms.get(mapKey);
				if (cur) {
					cur.canonicalCount += netDelta;
				} else if (netDelta > 0) {
					const prevPend = inst.pendingRoomReleases.get(mapKey);
					inst.pendingRoomReleases.set(mapKey, {
						enumId: entry.enumId, dataTopic: entry.dataTopic, channel: entry.channel,
						count: (prevPend ? prevPend.count : 0) + netDelta
					});
					dirty = true;
				}
				const ledgerCount = (cur?.canonicalCount || 0) + (inst.pendingRoomReleases.get(mapKey)?.count || 0);
				if (ledgerCount > 0) {
					await redis.hset(heldKey, 'r:' + mapKey, String(ledgerCount));
					wroteLedger = true;
				} else {
					await redis.hdel(heldKey, 'r:' + mapKey);
				}
				if (res) {
					roomDeltas.push({
						mapKey,
						channel: entry.channel,
						event: res.isFirst ? 'created' : 'updated',
						payload: { topic: entry.dataTopic, args: res.args, count: res.count, meta: res.meta }
					});
				}
			}
			const dirKey = key(_INST_ROOMS_DIR_PREFIX + entry.enumId);
			if (_hasHeldRoomInDir(inst, entry.enumId)) {
				await redis.hset(dirKey, inst.id, '1');
				await redis.expire(dirKey, _ledgerTtlSec);
			} else {
				await redis.hdel(dirKey, inst.id);
			}
		}
		if (wroteLedger) {
			await redis.expire(heldKey, _ledgerTtlSec);
		}
		inst.ledgerRefreshAt = wallEpoch();

		/** @type {Set<string>} */
		const reapedRoomKeys = new Set();
		for (const oldId of [...inst.pendingReapIds]) {
			if (oldId === inst.id) { inst.pendingReapIds.delete(oldId); continue; }
			const outcome = await _reapDeadInstance(inst, oldId);
			for (const rk of outcome.roomKeys) reapedRoomKeys.add(rk);
			inst.pendingReapIds.delete(oldId);
		}
		// Only suppress room deltas for rooms whose previous ledger entry just
		// emitted an authoritative updated/deleted delta; newly opened rooms
		// during the partition still publish their created/updated delta.
		for (const d of roomDeltas) {
			if (!reapedRoomKeys.has(d.mapKey)) {
				_safePublish(inst.root, d.channel, d.event, d.payload);
			}
		}
		if (dirty || inst.resyncEpoch !== startEpoch) {
			inst.needsResync = true;
			_scheduleRecoveryTimer(inst);
		} else {
			inst.needsResync = false;
		}
	} finally {
		inst.resyncing = false;
	}
}

/** @param {InstanceRecord} inst */
async function _onHeartbeat(inst) {
	if (!_syncStore(inst) || inst.shuttingDown) return;
	if (!_needsHeartbeat(inst)) {
		_maybeIdleStop(inst);
		return;
	}
	try {
		if (
			inst.needsResync || !inst.aliveEnsured || inst.pendingReapIds.size > 0
			|| inst.pendingMemberReleases.size > 0 || inst.pendingRoomReleases.size > 0
		) {
			await _resyncInstance(inst);
			if (!_needsHeartbeat(inst)) _maybeIdleStop(inst);
			return;
		}
		const { redis, key } = inst.store;
		const kept = await _setKeyTtl(redis, key(_INST_ALIVE_PREFIX + inst.id), _leaseTtlMs);
		if (kept === 0) {
			await _resyncInstance(inst);
			if (!_needsHeartbeat(inst)) _maybeIdleStop(inst);
			return;
		}
		const elapsed = wallEpoch() - inst.ledgerRefreshAt;
		if (elapsed >= _ledgerRefreshMs || elapsed < 0) {
			await _refreshLedgerTtls(inst);
		}
	} catch {
		_markNeedsResync(inst);
		_scheduleRecoveryTimer(inst);
	}
}

/** @param {InstanceRecord} inst */
async function _onReconcileTick(inst) {
	if (!_syncStore(inst) || inst.shuttingDown || inst.reconciling) return;
	inst.reconciling = true;
	const { redis, key } = inst.store;
	try {
		/** @type {Map<string, { roomTopics: Set<string>, dirIds: Set<string> }>} */
		const peerOrigins = new Map();
		const recordPeer = (id, roomTopic, dirId) => {
			let entry = peerOrigins.get(id);
			if (!entry) {
				entry = { roomTopics: new Set(), dirIds: new Set() };
				peerOrigins.set(id, entry);
			}
			if (roomTopic) entry.roomTopics.add(roomTopic);
			if (dirId) entry.dirIds.add(dirId);
		};

		for (const [storageTopic] of [...inst.watchedRooms]) {
			const isCursorControl = storageTopic.startsWith(_CURSOR_CONTROL_PREFIX);
			const baseTopic = isCursorControl ? storageTopic.slice(_CURSOR_CONTROL_PREFIX.length) : storageTopic;
			const active = _hasHeldMemberInTopic(inst, storageTopic)
				|| (_topicWsCounts.get(baseTopic)?.size ?? 0) > 0
				|| (_topicWsCounts.get(baseTopic + ':presence')?.size ?? 0) > 0
				|| (_topicWsCounts.get(baseTopic + ':owner')?.size ?? 0) > 0
				|| (_topicWsCounts.get(baseTopic + ':cursors')?.size ?? 0) > 0;
			if (!active) { inst.watchedRooms.delete(storageTopic); continue; }
			try {
				const participants = await redis.hgetall(key(_INST_ROOM_PREFIX + storageTopic));
				for (const id of Object.keys(participants)) {
					if (id !== inst.id) recordPeer(id, storageTopic, null);
				}
			} catch {
				_markNeedsResync(inst);
				_ensureTimers(inst);
				_scheduleRecoveryTimer(inst);
				return;
			}
		}
		for (const [enumId, dir] of [...inst.watchedDirs]) {
			const active = _hasHeldRoomInDir(inst, enumId)
				|| (_topicWsCounts.get(dir.channel)?.size ?? 0) > 0;
			if (!active) { inst.watchedDirs.delete(enumId); continue; }
			try {
				const participants = await redis.hgetall(key(_INST_ROOMS_DIR_PREFIX + enumId));
				for (const id of Object.keys(participants)) {
					if (id !== inst.id) recordPeer(id, null, enumId);
				}
			} catch {
				_markNeedsResync(inst);
				_ensureTimers(inst);
				_scheduleRecoveryTimer(inst);
				return;
			}
		}
		if (peerOrigins.size > 0) {
			try {
				const dead = await _findDeadPeers(inst, [...peerOrigins.keys()]);
				for (const deadId of dead) {
					await _reapDeadInstance(inst, deadId, peerOrigins.get(deadId));
				}
			} catch {
				_markNeedsResync(inst);
				_ensureTimers(inst);
				_scheduleRecoveryTimer(inst);
				return;
			}
		}
	} finally {
		inst.reconciling = false;
		_maybeIdleStop(inst);
	}
}

/** @param {InstanceRecord} inst */
function _scheduleRecoveryTimer(inst) {
	if (inst.shuttingDown || inst.recoveryTimer) return;
	_activeInstances.add(inst);
	const delay = Math.min(_recoveryMaxMs, _recoveryBaseMs * (1 << Math.min(inst.recoveryAttempts, 4)));
	const timer = setTimer(() => {
		inst.recoveryTimer = null;
		_flushRecovery(inst).catch(() => {});
	}, delay);
	timer?.unref?.();
	inst.recoveryTimer = timer;
}

/**
 * Schedule a retry for a room surface whose Redis read failed during an outage.
 * Once Redis answers again, this instance re-syncs its held memberships and
 * pushes the authoritative list/owner/directory to all connected subscribers.
 * @param {any} platform
 * @param {{ kind: 'presence' | 'owner' | 'rooms', topic: string, enumId?: string, channel?: string, isSticky?: Function | null, hasPredicate?: boolean }} target
 */
export function _scheduleRoomRecovery(platform, target) {
	const inst = _instanceFor(platform);
	if (!inst || inst.shuttingDown) return;
	const recKey = target.kind + '\0' + (target.enumId ?? target.topic);
	inst.pendingRecovery.set(recKey, target);
	if (inst.leases) _markNeedsResync(inst);
	_ensureTimers(inst);
	_scheduleRecoveryTimer(inst);
}

/** @param {InstanceRecord} inst */
async function _flushRecovery(inst) {
	if (inst.shuttingDown) return;
	_syncStore(inst);
	let stillFailing = false;
	if (inst.leases && (inst.needsResync || (!inst.aliveEnsured && _hasHeldOrPending(inst)))) {
		try {
			await _resyncInstance(inst);
		} catch {
			stillFailing = true;
		}
	}
	if (!stillFailing && !(inst.leases && inst.needsResync) && inst.pendingRecovery.size > 0) {
		for (const [recKey, target] of [...inst.pendingRecovery]) {
			try {
				if (target.kind === 'presence' && _ops.presenceRead) {
					const res = await _ops.presenceRead(inst.root, target.topic);
					if (res.failed) { stillFailing = true; continue; }
					inst.pendingRecovery.delete(recKey);
					const roster = target.isSticky && _ops.presenceRosterEntry
						? res.list.map(e => _ops.presenceRosterEntry(e.key, e.data, target.isSticky))
						: res.list;
					_safePublish(inst.root, target.topic + ':presence', 'set', roster);
				} else if (target.kind === 'owner' && _ops.ownerRead) {
					const res = await _ops.ownerRead(inst.root, target.topic);
					if (res.failed) { stillFailing = true; continue; }
					inst.pendingRecovery.delete(recKey);
					const ownerPublish = _ops.ownerReplayPublisher?.(inst.root);
					if (ownerPublish) {
						try { ownerPublish(target.topic + ':owner', 'set', { key: res.owner, reason: null }, UNSEQUENCED); } catch { /* best-effort */ }
					}
				} else if (target.kind === 'rooms' && _ops.roomsRead && target.enumId && target.channel) {
					const res = await _ops.roomsRead(inst.root, target.enumId);
					if (res.failed || res.list === null) { stillFailing = true; continue; }
					inst.pendingRecovery.delete(recKey);
					if (target.hasPredicate) {
						_recoverEnumChannel(inst.root, target.channel);
					} else {
						_safePublish(inst.root, target.channel, 'refreshed', res.list);
					}
				} else {
					inst.pendingRecovery.delete(recKey);
				}
			} catch {
				stillFailing = true;
			}
		}
	}
	if (stillFailing || inst.pendingRecovery.size > 0 || (inst.leases && inst.needsResync)) {
		inst.recoveryAttempts++;
		_scheduleRecoveryTimer(inst);
	} else {
		inst.recoveryAttempts = 0;
		_maybeIdleStop(inst);
	}
}

/**
 * Graceful shutdown: stop refreshing this instance's lease and shorten its
 * Redis TTL to the 5-second reconnect grace window so memberships end cleanly
 * if visitors do not reconnect, while visitors who reconnect to another
 * instance within 5 seconds keep their place and host role.
 * @param {any} [platform]
 */
export async function _shutdownRoomInstances(platform) {
	/** @type {InstanceRecord[]} */
	const targets = [];
	if (platform) {
		const inst = _instanceFor(platform, false);
		if (inst) targets.push(inst);
		else {
			for (const active of _activeInstances) {
				if (active.root === platform || Object.prototype.isPrototypeOf.call(active.root, platform)) {
					targets.push(active);
				}
			}
		}
	} else {
		for (const inst of _activeInstances) targets.push(inst);
	}
	await Promise.all(targets.map(async (inst) => {
		inst.shuttingDown = true;
		_stopTimers(inst);
		_activeInstances.delete(inst);
		_syncStore(inst);
		// Clear local grace timers belonging to this shutting-down instance so
		// they neither fire late nor race the 5-second Redis lease expiry.
		for (const [mapKey, entry] of inst.heldMembers) {
			const ref = _presenceRef.get(mapKey);
			if (ref && _platformRoot(ref.platform) === inst.root) {
				if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
				if (ref.count <= 0) {
					ref.gone = true;
					_presenceRef.delete(mapKey);
					if ((entry.flags & _INST_FLAG_OWNER) && _ops.ownerReleaseLocalOnly) {
						_ops.ownerReleaseLocalOnly(entry.topic, entry.userId);
					}
				}
			}
		}
		if (!inst.leases) return;
		if (!_hasHeldOrPending(inst) && !inst.aliveEnsured) return;
		const { redis, key } = inst.store;
		const aliveKey = key(_INST_ALIVE_PREFIX + inst.id);
		let timer;
		try {
			await Promise.race([
				(async () => {
					const updated = await _setKeyTtl(redis, aliveKey, _shutdownTtlMs);
					if (updated === 0 && _hasHeldOrPending(inst)) {
						await _setKeyPx(redis, aliveKey, '1', _shutdownTtlMs);
					}
				})(),
				new Promise(resolve => {
					timer = setTimer(resolve, _SHUTDOWN_REDIS_BUDGET_MS);
					timer?.unref?.();
				})
			]);
		} catch { /* best-effort during shutdown */ }
		finally { if (timer) clearTimer(timer); }
	}));
}

/**
 * Force an immediate reconcile pass for tests (bypasses alive cache and timers).
 * @internal
 * @param {any} platform
 */
export async function _reconcileRoomInstanceNowForTests(platform) {
	const inst = _instanceFor(platform, false);
	if (inst) {
		inst.peerAliveUntil.clear();
		await _onReconcileTick(inst);
	}
}

/**
 * Force an immediate heartbeat pass for tests.
 * @internal
 * @param {any} platform
 */
export async function _heartbeatRoomInstanceNowForTests(platform) {
	const inst = _instanceFor(platform, false);
	if (inst) await _onHeartbeat(inst);
}

/**
 * Force an immediate recovery/resync pass for tests.
 * @internal
 * @param {any} platform
 */
export async function _flushRoomRecoveryNowForTests(platform) {
	const inst = _instanceFor(platform, false);
	if (inst) {
		if (inst.recoveryTimer) { clearTimer(inst.recoveryTimer); inst.recoveryTimer = null; }
		await _flushRecovery(inst);
	}
}

/**
 * Stop timers and clear all per-instance room state. Tests / HMR only.
 * @internal
 */
export function _resetRoomInstancesForTests() {
	for (const inst of _activeInstances) _stopTimers(inst);
	_activeInstances.clear();
	_instancesByRoot = new WeakMap();
	_setRoomInstanceTimingForTests(null);
}
