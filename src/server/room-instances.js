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

// Co-locate alive, held, and reap keys for one instance on the same Redis Cluster
// hash slot via `{<instId>}` so multi-key Lua fencing scripts never hit CROSSSLOT.
/** @param {string} id */
function _instAliveKey(id) { return _INST_ALIVE_PREFIX + '{' + id + '}'; }
/** @param {string} id */
function _instHeldKey(id) { return _INST_HELD_PREFIX + '{' + id + '}'; }
/** @param {string} id */
function _instReapKey(id) { return _INST_REAP_PREFIX + '{' + id + '}'; }

// Same-slot Lua 5.1 scripts (pure arithmetic, no bit library dependency).
// Never combine per-instance keys with canonical room hashes in one script.
const _FENCE_MEMBER_RELEASE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 1 then
  return -1
end
local raw = redis.call('HGET', KEYS[3], ARGV[1])
if not raw then
  return 0
end
local p, o, c = 0, 0, 0
local mp, mo, mc = string.match(raw, '^v2:(%d+):(%d+):(%d+)$')
if mp then
  p = tonumber(mp) or 0
  o = tonumber(mo) or 0
  c = tonumber(mc) or 0
else
  local n = tonumber(raw) or 0
  p = n % 2
  o = math.floor(n / 2) % 2
  c = math.floor(n / 4) % 2
end
local flag = tonumber(ARGV[2]) or 0
if flag == 1 then
  if p <= 0 then return 0 end
  p = p - 1
elseif flag == 2 then
  if o <= 0 then return 0 end
  o = o - 1
elseif flag == 4 then
  if c <= 0 then return 0 end
  c = c - 1
else
  return 0
end
if p <= 0 and o <= 0 and c <= 0 then
  redis.call('HDEL', KEYS[3], ARGV[1])
else
  local enc
  if p <= 1 and o <= 1 and c <= 1 then
    enc = tostring(p + o * 2 + c * 4)
  else
    enc = 'v2:' .. tostring(p) .. ':' .. tostring(o) .. ':' .. tostring(c)
  end
  redis.call('HSET', KEYS[3], ARGV[1], enc)
  redis.call('EXPIRE', KEYS[3], tonumber(ARGV[3]))
end
return 1
`;

const _RESTORE_MEMBER_LEDGER_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local raw = redis.call('HGET', KEYS[3], ARGV[1])
local p, o, c = 0, 0, 0
if raw then
  local mp, mo, mc = string.match(raw, '^v2:(%d+):(%d+):(%d+)$')
  if mp then
    p = tonumber(mp) or 0
    o = tonumber(mo) or 0
    c = tonumber(mc) or 0
  else
    local n = tonumber(raw) or 0
    p = n % 2
    o = math.floor(n / 2) % 2
    c = math.floor(n / 4) % 2
  end
end
local flag = tonumber(ARGV[2]) or 0
if flag == 1 then p = p + 1
elseif flag == 2 then o = o + 1
elseif flag == 4 then c = c + 1
else return 0 end
local enc
if p <= 1 and o <= 1 and c <= 1 then
  enc = tostring(p + o * 2 + c * 4)
else
  enc = 'v2:' .. tostring(p) .. ':' .. tostring(o) .. ':' .. tostring(c)
end
redis.call('HSET', KEYS[3], ARGV[1], enc)
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[3]))
return 1
`;

const _FENCE_ROOM_RELEASE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 1 then
  return -1
end
local raw = redis.call('HGET', KEYS[3], ARGV[1])
local cur = tonumber(raw) or 0
if cur <= 0 then
  return 0
end
local step = tonumber(ARGV[2]) or 1
if step < 1 then step = 1 end
local claim = cur < step and cur or step
local nextVal = cur - claim
if nextVal <= 0 then
  redis.call('HDEL', KEYS[3], ARGV[1])
else
  redis.call('HSET', KEYS[3], ARGV[1], tostring(nextVal))
  redis.call('EXPIRE', KEYS[3], tonumber(ARGV[3]))
end
return claim
`;

const _WRITE_HELD_IF_ALIVE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('HSET', KEYS[3], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[3]))
return 1
`;

const _RESTORE_ROOM_LEDGER_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local raw = redis.call('HGET', KEYS[3], ARGV[1])
local cur = tonumber(raw) or 0
local add = tonumber(ARGV[2]) or 0
if add <= 0 then return 0 end
redis.call('HSET', KEYS[3], ARGV[1], tostring(cur + add))
redis.call('EXPIRE', KEYS[3], tonumber(ARGV[3]))
return 1
`;

const _CHECK_ALIVE_UNREAPED_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 and redis.call('EXISTS', KEYS[2]) == 0 then
  return 1
end
return 0
`;

const _CLAIM_REAP_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return -1
end
local ok = redis.call('SET', KEYS[2], '1', 'PX', tonumber(ARGV[1]), 'NX')
if ok then
  return 1
end
return 0
`;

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
 *   erased: boolean,
 *   ledgerMissingFlags?: number,
 *   ledgerMissingInstId?: string | null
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
 *   hasPredicate: boolean,
 *   ledgerMissingCount?: number,
 *   ledgerMissingInstId?: string | null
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
 *   inFlightMemberFences: Map<string, { instId: string, p: number, o: number, c: number }>,
 *   inFlightRoomFences: Map<string, { instId: string, count: number }>,
 *   inFlightLedgerOps: number,
 *   pendingReapIds: Set<string>,
 *   peerAliveUntil: Map<string, number>,
 *   watchedRooms: Map<string, { topic: string, isSticky: Function | null }>,
 *   watchedDirs: Map<string, { enumId: string, channel: string, hasPredicate: boolean }>,
 *   pendingRecovery: Map<string, { kind: 'presence' | 'owner' | 'rooms', topic: string, enumId?: string, channel?: string, isSticky?: Function | null, hasPredicate?: boolean }>,
 *   recoveryAttempts: number,
 *   heartbeatTimer: any,
 *   reconcileTimer: any,
 *   recoveryTimer: any,
 *   reaping: Set<string>,
 *   scriptlessQueue: Promise<any>,
 *   mgetCrossSlot: boolean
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
			inFlightMemberFences: new Map(),
			inFlightRoomFences: new Map(),
			inFlightLedgerOps: 0,
			pendingReapIds: new Set(),
			peerAliveUntil: new Map(),
			watchedRooms: new Map(),
			watchedDirs: new Map(),
			pendingRecovery: new Map(),
			recoveryAttempts: 0,
			heartbeatTimer: null,
			reconcileTimer: null,
			recoveryTimer: null,
			reaping: new Set(),
			scriptlessQueue: Promise.resolve(),
			mgetCrossSlot: false
		};
		_instancesByRoot.set(root, inst);
	} else if (inst.store.redis !== store.redis) {
		inst.store = store;
		inst.leases = _supportsRoomLeases(store.redis);
		inst.mgetCrossSlot = false;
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
	if (!_needsHeartbeat(inst)) {
		if (inst.heartbeatTimer) {
			clearIntervalTimer(inst.heartbeatTimer);
			inst.heartbeatTimer = null;
		}
		// Once heartbeat stops, Redis may expire our alive lease before the next join.
		// Reset aliveEnsured and rotate inst.id when no resync or in-flight fence/adjust
		// references the old id so wake-up always creates a fresh lease cleanly.
		if (
			inst.aliveEnsured
			&& !inst.resyncPromise
			&& inst.inFlightLedgerOps === 0
			&& inst.inFlightMemberFences.size === 0
			&& inst.inFlightRoomFences.size === 0
			&& inst.inFlightRoomAdjusts.size === 0
		) {
			inst.aliveEnsured = false;
			inst.id = randomUuid();
		}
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
	await _setKeyPx(redis, key(_instAliveKey(inst.id)), '1', _leaseTtlMs);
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
	const heldKey = key(_instHeldKey(inst.id));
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
	inst.inFlightLedgerOps++;
	try {
		await _ensureAlive(inst);
		const attemptInstId = inst.id;
		const { redis, key } = inst.store;
		const roomKey = key(_INST_ROOM_PREFIX + storageTopic);
		const counts = _memberLedgerCountsFor(inst, mapKey);
		const wroteAlive = await _writeHeldMemberIfAlive(inst, redis, key, attemptInstId, mapKey, counts.p, counts.o, counts.c);
		if (!wroteAlive) {
			_markLeaseDead(inst, attemptInstId);
			const postEntry = inst.heldMembers.get(mapKey);
			if (postEntry && (postEntry.flags & flag)) {
				postEntry.canonicalFlags |= flag;
			}
			await _ensureAlive(inst);
			const nextCounts = _memberLedgerCountsFor(inst, mapKey);
			const freshHeldKey = key(_instHeldKey(inst.id));
			await _writeMemberLedger(redis, freshHeldKey, 'm:' + mapKey, nextCounts.p, nextCounts.o, nextCounts.c);
			if (nextCounts.p > 0 || nextCounts.o > 0 || nextCounts.c > 0) {
				await redis.expire(freshHeldKey, _ledgerTtlSec);
			}
			const liveAfterRotate = inst.heldMembers.get(mapKey);
			if (liveAfterRotate) {
				liveAfterRotate.ledgerMissingFlags = 0;
				liveAfterRotate.ledgerMissingInstId = null;
			}
			if (_hasHeldMemberInTopic(inst, storageTopic)) {
				await redis.hset(roomKey, inst.id, '1');
				await redis.expire(roomKey, _ledgerTtlSec);
			}
		} else {
			const liveEntry = inst.heldMembers.get(mapKey);
			if (liveEntry) {
				liveEntry.ledgerMissingFlags = 0;
				liveEntry.ledgerMissingInstId = null;
			}
			if (inst.id === attemptInstId && _hasHeldMemberInTopic(inst, storageTopic)) {
				await redis.hset(roomKey, attemptInstId, '1');
				await redis.expire(roomKey, _ledgerTtlSec);
			}
		}
	} catch {
		const liveEntry = inst.heldMembers.get(mapKey);
		if (liveEntry) {
			liveEntry.ledgerMissingFlags = (liveEntry.ledgerMissingFlags || 0) | flag;
			liveEntry.ledgerMissingInstId = inst.id;
		}
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	} finally {
		inst.inFlightLedgerOps--;
		_maybeIdleStop(inst);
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
 * Serialize scriptless per-instance ledger mutations when `redis.eval` is unavailable
 * (e.g. minimal Redis mocks in unit tests) so concurrent owner + presence releases
 * on the same `m:<topic>\0<userId>` field never suffer a lost read-modify-write update.
 * @template T
 * @param {InstanceRecord} inst
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function _withScriptlessLedgerLock(inst, fn) {
	const next = inst.scriptlessQueue.then(fn, fn);
	inst.scriptlessQueue = next.catch(() => {});
	return next;
}

/** @param {any} redis @param {string} heldKey @param {string} field */
async function _readHashField(redis, heldKey, field) {
	if (typeof redis.hget === 'function') return redis.hget(heldKey, field);
	const all = await redis.hgetall(heldKey);
	return all && Object.hasOwn(all, field) ? all[field] : null;
}

/**
 * Effective Redis ledger counts for one member, subtracting any fenced release
 * claims currently in flight for `inst.id` so concurrent ledger writers never
 * restore a count that was already decremented in `held:{inst.id}`.
 * @param {InstanceRecord} inst
 * @param {string} mapKey
 */
function _memberLedgerCountsFor(inst, mapKey) {
	const counts = _memberLedgerCounts(inst.heldMembers.get(mapKey), inst.pendingMemberReleases.get(mapKey));
	const inflight = inst.inFlightMemberFences.get(mapKey);
	if (inflight && inflight.instId === inst.id) {
		return {
			p: Math.max(0, counts.p - inflight.p),
			o: Math.max(0, counts.o - inflight.o),
			c: Math.max(0, counts.c - inflight.c)
		};
	}
	return counts;
}

/**
 * Effective Redis ledger count for one room directory entry, subtracting any
 * fenced release claims currently in flight for `inst.id`.
 * @param {InstanceRecord} inst
 * @param {string} mapKey
 */
function _roomLedgerCountFor(inst, mapKey) {
	const raw = (inst.heldRooms.get(mapKey)?.canonicalCount || 0)
		+ (inst.pendingRoomReleases.get(mapKey)?.count || 0);
	const inflight = inst.inFlightRoomFences.get(mapKey);
	if (inflight && inflight.instId === inst.id) {
		return Math.max(0, raw - inflight.count);
	}
	return raw;
}

/** @param {InstanceRecord} inst @param {string} mapKey @param {string} instId @param {number} flag */
function _addInFlightMemberFence(inst, mapKey, instId, flag) {
	let rec = inst.inFlightMemberFences.get(mapKey);
	if (!rec || rec.instId !== instId) {
		rec = { instId, p: 0, o: 0, c: 0 };
		inst.inFlightMemberFences.set(mapKey, rec);
	}
	if (flag === _INST_FLAG_PRESENCE) rec.p++;
	else if (flag === _INST_FLAG_OWNER) rec.o++;
	else if (flag === _INST_FLAG_CURSOR) rec.c++;
}

/** @param {InstanceRecord} inst @param {string} mapKey @param {string} instId @param {number} flag */
function _releaseInFlightMemberFence(inst, mapKey, instId, flag) {
	const rec = inst.inFlightMemberFences.get(mapKey);
	if (!rec || rec.instId !== instId) return;
	if (flag === _INST_FLAG_PRESENCE && rec.p > 0) rec.p--;
	else if (flag === _INST_FLAG_OWNER && rec.o > 0) rec.o--;
	else if (flag === _INST_FLAG_CURSOR && rec.c > 0) rec.c--;
	if (rec.p <= 0 && rec.o <= 0 && rec.c <= 0) inst.inFlightMemberFences.delete(mapKey);
}

/** @param {InstanceRecord} inst @param {string} mapKey @param {string} instId @param {number} amount */
function _addInFlightRoomFence(inst, mapKey, instId, amount) {
	if (amount <= 0) return;
	let rec = inst.inFlightRoomFences.get(mapKey);
	if (!rec || rec.instId !== instId) {
		rec = { instId, count: 0 };
		inst.inFlightRoomFences.set(mapKey, rec);
	}
	rec.count += amount;
}

/** @param {InstanceRecord} inst @param {string} mapKey @param {string} instId @param {number} amount */
function _releaseInFlightRoomFence(inst, mapKey, instId, amount) {
	const rec = inst.inFlightRoomFences.get(mapKey);
	if (!rec || rec.instId !== instId) return;
	rec.count = Math.max(0, rec.count - Math.max(0, amount));
	if (rec.count <= 0) inst.inFlightRoomFences.delete(mapKey);
}

/**
 * Rotate away from an expired or reaped instance lease immediately so no
 * subsequent acquire writes into a dead `held:{deadId}` ledger.
 * @param {InstanceRecord} inst
 * @param {string} deadInstId
 */
function _markLeaseDead(inst, deadInstId) {
	if (inst.id !== deadInstId) return;
	if (inst.aliveEnsured) inst.pendingReapIds.add(deadInstId);
	inst.aliveEnsured = false;
	inst.pendingMemberReleases.clear();
	inst.pendingRoomReleases.clear();
	inst.inFlightMemberFences.clear();
	inst.inFlightRoomFences.clear();
	inst.id = randomUuid();
	for (const entry of inst.heldMembers.values()) {
		entry.canonicalFlags = 0;
		entry.ledgerMissingFlags = 0;
		entry.ledgerMissingInstId = null;
	}
	for (const entry of inst.heldRooms.values()) {
		entry.canonicalCount = 0;
		entry.ledgerMissingCount = 0;
		entry.ledgerMissingInstId = null;
	}
	_markNeedsResync(inst);
	_ensureTimers(inst);
	_scheduleRecoveryTimer(inst);
}

/**
 * Write a member ledger field only while `alive:{instId}` exists and `reap:{instId}` does not.
 * Returns `false` if the lease is already dead or being reaped.
 * @param {InstanceRecord} inst
 * @param {any} redis
 * @param {(name: string) => string} key
 * @param {string} instId
 * @param {string} mapKey
 * @param {number} p
 * @param {number} o
 * @param {number} c
 * @returns {Promise<boolean>}
 */
async function _writeHeldMemberIfAlive(inst, redis, key, instId, mapKey, p, o, c) {
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'm:' + mapKey;
	if (p <= 0 && o <= 0 && c <= 0) {
		if (typeof redis.eval === 'function') {
			return (Number(await redis.eval(_CHECK_ALIVE_UNREAPED_LUA, 2, aliveKey, reapKey)) || 0) === 1;
		}
		return (await redis.get(aliveKey)) !== null && (await redis.get(reapKey)) === null;
	}
	const enc = _encodeMemberLedger(p, o, c);
	if (typeof redis.eval === 'function') {
		return (Number(await redis.eval(_WRITE_HELD_IF_ALIVE_LUA, 3, aliveKey, reapKey, heldKey, field, enc, String(_ledgerTtlSec))) || 0) === 1;
	}
	return _withScriptlessLedgerLock(inst, async () => {
		if ((await redis.get(aliveKey)) === null) return false;
		if ((await redis.get(reapKey)) !== null) return false;
		await redis.hset(heldKey, field, enc);
		await redis.expire(heldKey, _ledgerTtlSec);
		return true;
	});
}

/**
 * Write a room-directory ledger field only while `alive:{instId}` exists and `reap:{instId}` does not.
 * Returns `false` if the lease is already dead or being reaped.
 * @param {InstanceRecord} inst
 * @param {any} redis
 * @param {(name: string) => string} key
 * @param {string} instId
 * @param {string} mapKey
 * @param {number} count
 * @returns {Promise<boolean>}
 */
async function _writeHeldRoomIfAlive(inst, redis, key, instId, mapKey, count) {
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'r:' + mapKey;
	if (typeof redis.eval === 'function') {
		return (Number(await redis.eval(_WRITE_HELD_IF_ALIVE_LUA, 3, aliveKey, reapKey, heldKey, field, String(count), String(_ledgerTtlSec))) || 0) === 1;
	}
	return _withScriptlessLedgerLock(inst, async () => {
		if ((await redis.get(aliveKey)) === null) return false;
		if ((await redis.get(reapKey)) !== null) return false;
		await redis.hset(heldKey, field, String(count));
		await redis.expire(heldKey, _ledgerTtlSec);
		return true;
	});
}

/**
 * Forget one flag of a member whose release was answered under `instId`.
 * The owner and the presence release of a member run side by side, so the lease
 * may have been rotated since. The member is gone all the same: a flag kept
 * here would be written back by every resync for as long as this instance
 * lives. If a resync already wrote it under the new lease, queue its release.
 * @param {InstanceRecord} inst
 * @param {string} instId
 * @param {string} mapKey
 * @param {number} flag
 */
function _dropDepartedFlag(inst, instId, mapKey, flag) {
	const entry = inst.heldMembers.get(mapKey);
	if (!entry) return;
	if (inst.id !== instId && (entry.canonicalFlags & flag)) {
		_queuePendingMemberRelease(inst, mapKey, entry, {
			p: flag === _INST_FLAG_PRESENCE ? 1 : 0,
			o: flag === _INST_FLAG_OWNER ? 1 : 0,
			c: flag === _INST_FLAG_CURSOR ? 1 : 0
		});
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	}
	entry.flags &= ~flag;
	entry.canonicalFlags &= ~flag;
	if (entry.ledgerMissingFlags) entry.ledgerMissingFlags &= ~flag;
	if (entry.flags === 0) inst.heldMembers.delete(mapKey);
}

/**
 * Atomically check that this instance's lease is alive and unreaped and claim
 * one release decrement from `held:{inst.id}` BEFORE touching a canonical
 * presence/owner/cursor hash. Prevents post-reap double-decrement after a
 * network partition exceeds the instance lease TTL.
 *
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {number} flag
 * @returns {Promise<{ status: 'skip' | 'claimed' | 'fenced' | 'error', instId?: string, error?: unknown }>}
 */
export async function _instFenceMemberRelease(platform, storageTopic, userId, flag) {
	const inst = _instanceFor(platform, false);
	if (!inst || !inst.leases || inst.shuttingDown) return { status: 'skip' };
	const mapKey = storageTopic + '\0' + userId;
	if (!inst.aliveEnsured && !inst.heldMembers.has(mapKey) && !inst.pendingMemberReleases.has(mapKey)) {
		return { status: 'skip' };
	}
	const instId = inst.id;
	const { redis, key } = inst.store;
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'm:' + mapKey;
	let claimed = 0;
	let reservedMissing = false;
	try {
		if (typeof redis.eval === 'function') {
			claimed = Number(await redis.eval(_FENCE_MEMBER_RELEASE_LUA, 3, aliveKey, reapKey, heldKey, field, String(flag), String(_ledgerTtlSec))) || 0;
		} else {
			claimed = await _withScriptlessLedgerLock(inst, async () => {
				if ((await redis.get(aliveKey)) === null) return -1;
				if ((await redis.get(reapKey)) !== null) return -1;
				const raw = await _readHashField(redis, heldKey, field);
				if (!raw) return 0;
				const counts = _decodeMemberLedger(String(raw));
				if (flag === _INST_FLAG_PRESENCE) {
					if (counts.p <= 0) return 0;
					counts.p--;
				} else if (flag === _INST_FLAG_OWNER) {
					if (counts.o <= 0) return 0;
					counts.o--;
				} else if (flag === _INST_FLAG_CURSOR) {
					if (counts.c <= 0) return 0;
					counts.c--;
				} else {
					return 0;
				}
				await _writeMemberLedger(redis, heldKey, field, counts.p, counts.o, counts.c);
				if (counts.p > 0 || counts.o > 0 || counts.c > 0) {
					await redis.expire(heldKey, _ledgerTtlSec);
				}
				return 1;
			});
		}
		if (claimed === 0) {
			// If an earlier acquire wrote canonical Redis but its ledger write blipped
			// under this exact still-alive, unreaped lease, synchronously reserve the
			// missing flag before verifying the lease so concurrent releases cannot double-bypass.
			const entry = inst.heldMembers.get(mapKey);
			if (entry && ((entry.ledgerMissingFlags || 0) & flag) && entry.ledgerMissingInstId === instId) {
				entry.ledgerMissingFlags = (entry.ledgerMissingFlags || 0) & ~flag;
				if (!entry.ledgerMissingFlags) entry.ledgerMissingInstId = null;
				reservedMissing = true;
				let aliveUnreaped = 0;
				if (typeof redis.eval === 'function') {
					aliveUnreaped = Number(await redis.eval(_CHECK_ALIVE_UNREAPED_LUA, 2, aliveKey, reapKey)) || 0;
				} else {
					aliveUnreaped = ((await redis.get(aliveKey)) !== null && (await redis.get(reapKey)) === null) ? 1 : 0;
				}
				if (aliveUnreaped === 1) {
					_addInFlightMemberFence(inst, mapKey, instId, flag);
					return { status: 'claimed', instId };
				}
				claimed = -1;
			}
		}
	} catch (error) {
		if (reservedMissing) {
			const entry = inst.heldMembers.get(mapKey);
			if (entry && inst.id === instId) {
				entry.ledgerMissingFlags = (entry.ledgerMissingFlags || 0) | flag;
				entry.ledgerMissingInstId = instId;
			}
		}
		return { status: 'error', error };
	}
	if (claimed > 0) {
		_addInFlightMemberFence(inst, mapKey, instId, flag);
		return { status: 'claimed', instId };
	}

	// Fenced: lease expired, peer is reaping/already reaped this instance, or
	// field absent from ledger. Drop this departed flag locally and, if the lease
	// itself is dead/reaped (claimed < 0), rotate `inst.id` immediately so future
	// acquires never write into the dead `held:{instId}` ledger.
	_dropDepartedFlag(inst, instId, mapKey, flag);
	if (claimed < 0) {
		_markLeaseDead(inst, instId);
	} else {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	}
	return { status: 'fenced' };
}

/**
 * Complete local bookkeeping after a fenced member release committed in canonical Redis.
 * The Redis `held` ledger was already decremented atomically by `_instFenceMemberRelease`.
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {number} flag
 * @param {string} instId
 */
export async function _instCompleteFencedMemberRelease(platform, storageTopic, userId, flag, instId) {
	const inst = _instanceFor(platform, false);
	if (!inst || inst.shuttingDown) return;
	const mapKey = storageTopic + '\0' + userId;
	_releaseInFlightMemberFence(inst, mapKey, instId, flag);
	_dropDepartedFlag(inst, instId, mapKey, flag);
	if (!inst.leases) return;
	inst.inFlightLedgerOps++;
	try {
		if (inst.id === instId && !_hasHeldMemberInTopic(inst, storageTopic)) {
			const { redis, key } = inst.store;
			await redis.hdel(key(_INST_ROOM_PREFIX + storageTopic), instId);
		}
	} catch {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	} finally {
		inst.inFlightLedgerOps--;
		_maybeIdleStop(inst);
	}
}

/**
 * Best-effort restore of a member ledger flag when canonical Redis release threw
 * after `_instFenceMemberRelease` decremented `held:{instId}`. Gated on
 * `EXISTS alive == 1 AND EXISTS reap == 0` so a dead/reaped ledger is never resurrected.
 * @param {any} platform
 * @param {string} storageTopic
 * @param {string} userId
 * @param {number} flag
 * @param {string} instId
 */
export async function _instRestoreFencedMemberRelease(platform, storageTopic, userId, flag, instId) {
	const inst = _instanceFor(platform, false);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	const mapKey = storageTopic + '\0' + userId;
	_releaseInFlightMemberFence(inst, mapKey, instId, flag);
	if (inst.id !== instId) return;
	const { redis, key } = inst.store;
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'm:' + mapKey;
	try {
		if (typeof redis.eval === 'function') {
			await redis.eval(_RESTORE_MEMBER_LEDGER_LUA, 3, aliveKey, reapKey, heldKey, field, String(flag), String(_ledgerTtlSec));
		} else {
			await _withScriptlessLedgerLock(inst, async () => {
				if ((await redis.get(aliveKey)) === null) return;
				if ((await redis.get(reapKey)) !== null) return;
				const raw = await _readHashField(redis, heldKey, field);
				const counts = _decodeMemberLedger(raw ? String(raw) : undefined);
				if (flag === _INST_FLAG_PRESENCE) counts.p++;
				else if (flag === _INST_FLAG_OWNER) counts.o++;
				else if (flag === _INST_FLAG_CURSOR) counts.c++;
				else return;
				await _writeMemberLedger(redis, heldKey, field, counts.p, counts.o, counts.c);
				await redis.expire(heldKey, _ledgerTtlSec);
			});
		}
	} catch { /* best-effort; recovery resync reconciles */ }
}

/**
 * Atomically fence a room-directory release against `alive:{id}`, `reap:{id}`,
 * and `held:{id}` before decrementing the canonical `__live-rooms:<enumId>` hash.
 * @param {any} platform
 * @param {string} enumId
 * @param {string} dataTopic
 * @param {number} amount
 * @returns {Promise<{ status: 'skip' | 'claimed' | 'fenced' | 'error', claimed?: number, instId?: string, error?: unknown }>}
 */
export async function _instFenceRoomRelease(platform, enumId, dataTopic, amount) {
	const inst = _instanceFor(platform, false);
	if (!inst || !inst.leases || inst.shuttingDown) return { status: 'skip' };
	const mapKey = enumId + '\0' + dataTopic;
	if (!inst.aliveEnsured && !inst.heldRooms.has(mapKey) && !inst.pendingRoomReleases.has(mapKey)) {
		return { status: 'skip' };
	}
	const step = Math.max(1, Math.trunc(amount));
	const instId = inst.id;
	const { redis, key } = inst.store;
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'r:' + mapKey;
	let claimed = 0;
	let reservedMissing = 0;
	try {
		if (typeof redis.eval === 'function') {
			claimed = Number(await redis.eval(_FENCE_ROOM_RELEASE_LUA, 3, aliveKey, reapKey, heldKey, field, String(step), String(_ledgerTtlSec))) || 0;
		} else {
			claimed = await _withScriptlessLedgerLock(inst, async () => {
				if ((await redis.get(aliveKey)) === null) return -1;
				if ((await redis.get(reapKey)) !== null) return -1;
				const raw = await _readHashField(redis, heldKey, field);
				const cur = parseInt(raw ? String(raw) : '0', 10) || 0;
				if (cur <= 0) return 0;
				const take = Math.min(cur, step);
				const nextVal = cur - take;
				if (nextVal <= 0) await redis.hdel(heldKey, field);
				else {
					await redis.hset(heldKey, field, String(nextVal));
					await redis.expire(heldKey, _ledgerTtlSec);
				}
				return take;
			});
		}
		if (claimed === 0) {
			const entry = inst.heldRooms.get(mapKey);
			const missing = entry && entry.ledgerMissingInstId === instId ? (entry.ledgerMissingCount || 0) : 0;
			if (entry && missing > 0) {
				reservedMissing = Math.min(step, missing);
				entry.ledgerMissingCount = missing - reservedMissing;
				if (entry.ledgerMissingCount <= 0) {
					entry.ledgerMissingCount = 0;
					entry.ledgerMissingInstId = null;
				}
				let aliveUnreaped = 0;
				if (typeof redis.eval === 'function') {
					aliveUnreaped = Number(await redis.eval(_CHECK_ALIVE_UNREAPED_LUA, 2, aliveKey, reapKey)) || 0;
				} else {
					aliveUnreaped = ((await redis.get(aliveKey)) !== null && (await redis.get(reapKey)) === null) ? 1 : 0;
				}
				if (aliveUnreaped === 1) {
					_addInFlightRoomFence(inst, mapKey, instId, reservedMissing);
					return { status: 'claimed', claimed: reservedMissing, instId };
				}
				claimed = -1;
			}
		}
	} catch (error) {
		if (reservedMissing > 0) {
			const entry = inst.heldRooms.get(mapKey);
			if (entry && inst.id === instId) {
				entry.ledgerMissingCount = (entry.ledgerMissingCount || 0) + reservedMissing;
				entry.ledgerMissingInstId = instId;
			}
		}
		return { status: 'error', error };
	}
	if (claimed > 0) {
		_addInFlightRoomFence(inst, mapKey, instId, claimed);
		return { status: 'claimed', claimed, instId };
	}
	if (claimed < 0) {
		_markLeaseDead(inst, instId);
	} else {
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	}
	return { status: 'fenced', instId };
}

/**
 * Best-effort restore of a room-directory ledger count when canonical release failed
 * after `_instFenceRoomRelease` decremented `held:{instId}`.
 * @param {any} platform
 * @param {string} enumId
 * @param {string} dataTopic
 * @param {number} amount
 * @param {string} instId
 */
export async function _instRestoreFencedRoomRelease(platform, enumId, dataTopic, amount, instId) {
	const inst = _instanceFor(platform, false);
	if (!inst || !inst.leases || inst.shuttingDown) return;
	const add = Math.max(0, Math.trunc(amount));
	const mapKey = enumId + '\0' + dataTopic;
	_releaseInFlightRoomFence(inst, mapKey, instId, add);
	if (inst.id !== instId || add <= 0) return;
	const { redis, key } = inst.store;
	const aliveKey = key(_instAliveKey(instId));
	const reapKey = key(_instReapKey(instId));
	const heldKey = key(_instHeldKey(instId));
	const field = 'r:' + mapKey;
	try {
		if (typeof redis.eval === 'function') {
			await redis.eval(_RESTORE_ROOM_LEDGER_LUA, 3, aliveKey, reapKey, heldKey, field, String(add), String(_ledgerTtlSec));
		} else {
			await _withScriptlessLedgerLock(inst, async () => {
				if ((await redis.get(aliveKey)) === null) return;
				if ((await redis.get(reapKey)) !== null) return;
				const raw = await _readHashField(redis, heldKey, field);
				const cur = parseInt(raw ? String(raw) : '0', 10) || 0;
				await redis.hset(heldKey, field, String(cur + add));
				await redis.expire(heldKey, _ledgerTtlSec);
			});
		}
	} catch { /* best-effort; recovery resync reconciles */ }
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
	const counts = _memberLedgerCountsFor(inst, mapKey);
	const instId = inst.id;
	inst.inFlightLedgerOps++;
	try {
		const { redis, key } = inst.store;
		const heldKey = key(_instHeldKey(instId));
		await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
		if (counts.p === 0 && counts.o === 0 && counts.c === 0) {
			if (inst.id === instId && !_hasHeldMemberInTopic(inst, storageTopic)) {
				await redis.hdel(key(_INST_ROOM_PREFIX + storageTopic), instId);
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
		inst.inFlightLedgerOps--;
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
 * @param {{ channel: string, args?: any[], meta?: any, hasPredicate?: boolean, failed?: boolean, delta?: number, fenced?: boolean, alreadyFenced?: boolean, fencedInstId?: string, fencedClaimed?: number }} meta
 */
export async function _instTrackRoomDir(platform, enumId, dataTopic, localCount, meta) {
	const inst = _instanceFor(platform);
	if (!inst || inst.shuttingDown) return;
	const mapKey = enumId + '\0' + dataTopic;
	const prev = inst.heldRooms.get(mapKey);
	if (meta.fenced) {
		const rotated = Boolean(meta.fencedInstId && inst.id !== meta.fencedInstId);
		if (localCount > 0) {
			const nextArgs = meta.args !== undefined ? meta.args : (prev ? prev.args : []);
			const nextMeta = meta.meta !== undefined ? meta.meta : (prev ? prev.meta : undefined);
			inst.heldRooms.set(mapKey, {
				enumId, dataTopic,
				channel: meta.channel,
				args: nextArgs,
				meta: nextMeta,
				count: localCount,
				canonicalCount: rotated && prev ? prev.canonicalCount : 0,
				hasPredicate: Boolean(meta.hasPredicate),
				ledgerMissingCount: rotated ? prev?.ledgerMissingCount : 0,
				ledgerMissingInstId: rotated ? prev?.ledgerMissingInstId : null
			});
			inst.watchedDirs.set(enumId, { enumId, channel: meta.channel, hasPredicate: Boolean(meta.hasPredicate) });
		} else {
			inst.heldRooms.delete(mapKey);
			if (rotated && prev && prev.canonicalCount > 0) {
				const prevPend = inst.pendingRoomReleases.get(mapKey);
				inst.pendingRoomReleases.set(mapKey, {
					enumId, dataTopic, channel: meta.channel,
					count: (prevPend ? prevPend.count : 0) + prev.canonicalCount
				});
			}
		}
		if (inst.leases) {
			_markNeedsResync(inst);
			_ensureTimers(inst);
			_scheduleRecoveryTimer(inst);
		}
		return;
	}
	if (meta.alreadyFenced && meta.fencedInstId) {
		const releaseAmount = typeof meta.fencedClaimed === 'number'
			? meta.fencedClaimed
			: (typeof meta.delta === 'number' ? Math.abs(meta.delta) : 1);
		_releaseInFlightRoomFence(inst, mapKey, meta.fencedInstId, releaseAmount);
	}
	const staleFencedCompletion = Boolean(meta.alreadyFenced && meta.fencedInstId && inst.id !== meta.fencedInstId);
	const prevCanonical = prev ? prev.canonicalCount : 0;
	let nextCanonical = prevCanonical;
	if (!meta.failed && !staleFencedCompletion) {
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
			hasPredicate: Boolean(meta.hasPredicate),
			ledgerMissingCount: prev?.ledgerMissingCount,
			ledgerMissingInstId: prev?.ledgerMissingInstId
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
	if (meta.alreadyFenced) {
		inst.inFlightLedgerOps++;
		try {
			if (inst.id === meta.fencedInstId && !_hasHeldRoomInDir(inst, enumId)) {
				const { redis, key } = inst.store;
				await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + enumId), meta.fencedInstId);
			}
		} catch {
			_markNeedsResync(inst);
			_ensureTimers(inst);
			_scheduleRecoveryTimer(inst);
		} finally {
			inst.inFlightLedgerOps--;
			if (localCount <= 0) _maybeIdleStop(inst);
		}
		return;
	}
	const acquiredDelta = (!meta.failed && typeof meta.delta === 'number' && meta.delta > 0)
		? meta.delta
		: (!meta.failed && meta.delta === undefined && localCount > 0 ? localCount : 0);
	inst.inFlightLedgerOps++;
	try {
		const { redis, key } = inst.store;
		const dirKey = key(_INST_ROOMS_DIR_PREFIX + enumId);
		const initialLedger = _roomLedgerCountFor(inst, mapKey);
		if (initialLedger > 0) await _ensureAlive(inst);
		const attemptInstId = inst.id;
		const ledgerCount = _roomLedgerCountFor(inst, mapKey);
		if (ledgerCount > 0) {
			if (!inst.aliveEnsured) await _ensureAlive(inst);
			const activeInstId = inst.id;
			const wroteAlive = await _writeHeldRoomIfAlive(inst, redis, key, activeInstId, mapKey, ledgerCount);
			if (!wroteAlive) {
				_markLeaseDead(inst, activeInstId);
				if (acquiredDelta > 0) {
					const postRoom = inst.heldRooms.get(mapKey);
					if (postRoom) {
						postRoom.canonicalCount += acquiredDelta;
					} else {
						const prevPend = inst.pendingRoomReleases.get(mapKey);
						inst.pendingRoomReleases.set(mapKey, {
							enumId, dataTopic, channel: meta.channel,
							count: (prevPend ? prevPend.count : 0) + acquiredDelta
						});
					}
				}
				const freshCount = _roomLedgerCountFor(inst, mapKey);
				if (freshCount > 0) {
					await _ensureAlive(inst);
					const freshHeldKey = key(_instHeldKey(inst.id));
					await redis.hset(freshHeldKey, 'r:' + mapKey, String(freshCount));
					await redis.expire(freshHeldKey, _ledgerTtlSec);
					const curRoom = inst.heldRooms.get(mapKey);
					if (curRoom) {
						curRoom.ledgerMissingCount = 0;
						curRoom.ledgerMissingInstId = null;
					}
					if (_hasHeldRoomInDir(inst, enumId)) {
						await redis.hset(dirKey, inst.id, '1');
						await redis.expire(dirKey, _ledgerTtlSec);
					}
				}
			} else {
				const curRoom = inst.heldRooms.get(mapKey);
				if (curRoom) {
					curRoom.ledgerMissingCount = 0;
					curRoom.ledgerMissingInstId = null;
				}
				if (inst.id === activeInstId) {
					if (_hasHeldRoomInDir(inst, enumId)) {
						await redis.hset(dirKey, activeInstId, '1');
						await redis.expire(dirKey, _ledgerTtlSec);
					} else {
						await redis.hdel(dirKey, activeInstId);
					}
				}
			}
		} else {
			await redis.hdel(key(_instHeldKey(attemptInstId)), 'r:' + mapKey);
			if (inst.id === attemptInstId && !_hasHeldRoomInDir(inst, enumId)) {
				await redis.hdel(dirKey, attemptInstId);
			}
		}
	} catch {
		const curRoom = inst.heldRooms.get(mapKey);
		if (curRoom && acquiredDelta > 0) {
			curRoom.ledgerMissingCount = (curRoom.ledgerMissingInstId === inst.id ? (curRoom.ledgerMissingCount || 0) : 0) + acquiredDelta;
			curRoom.ledgerMissingInstId = inst.id;
		}
		_markNeedsResync(inst);
		_ensureTimers(inst);
		_scheduleRecoveryTimer(inst);
	} finally {
		inst.inFlightLedgerOps--;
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
	const keys = toQuery.map(id => key(_instAliveKey(id)));
	let states;
	if (typeof redis.mget === 'function' && (!inst.mgetCrossSlot || keys.length === 1)) {
		try {
			states = await redis.mget(...keys);
		} catch (err) {
			const msg = String(/** @type {any} */ (err)?.message || '');
			if (keys.length > 1 && (msg.includes('CROSSSLOT') || msg.toLowerCase().includes('same slot'))) {
				inst.mgetCrossSlot = true;
				states = await Promise.all(keys.map(k => redis.get(k)));
			} else {
				throw err;
			}
		}
	} else {
		states = await Promise.all(keys.map(k => redis.get(k)));
	}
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
	const aliveKey = key(_instAliveKey(deadId));
	const reapKey = key(_instReapKey(deadId));
	let won = false;
	try {
		if (typeof redis.eval === 'function') {
			const claim = Number(await redis.eval(_CLAIM_REAP_LUA, 2, aliveKey, reapKey, String(_REAP_LOCK_TTL_MS))) || 0;
			if (claim === -1) {
				inst.peerAliveUntil.set(deadId, wallEpoch() + _aliveCacheMs());
				return { reaped: false, roomKeys: reapedRoomKeys };
			}
			inst.peerAliveUntil.delete(deadId);
			won = claim === 1;
		} else {
			const alive = await redis.get(aliveKey);
			if (alive !== null) {
				inst.peerAliveUntil.set(deadId, wallEpoch() + _aliveCacheMs());
				return { reaped: false, roomKeys: reapedRoomKeys };
			}
			inst.peerAliveUntil.delete(deadId);
			won = (await _setKeyPx(redis, reapKey, '1', _REAP_LOCK_TTL_MS, true)) === 'OK';
		}
		if (!won) return { reaped: false, roomKeys: reapedRoomKeys };
		const heldKey = key(_instHeldKey(deadId));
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
		inst.mgetCrossSlot = false;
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
	const resyncInstId = inst.id;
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
			if (inst.id !== resyncInstId) return { wrote, dirty: true };
			const counts = _memberLedgerCountsFor(inst, mapKey);
			await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
			cur.ledgerMissingFlags = 0;
			cur.ledgerMissingInstId = null;
			wrote = true;
			if (isLive(inst.heldMembers.get(mapKey), _presenceRef.get(mapKey))) {
				_safeOwnerEmit(inst, entry.topic, change);
			}
		} else {
			_queuePendingMemberRelease(inst, mapKey, entry, { o: 1 });
			dirty = true;
			if (inst.id !== resyncInstId) return { wrote, dirty: true };
			const counts = _memberLedgerCountsFor(inst, mapKey);
			await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
			wrote = true;
		}
	}

	if (inst.id !== resyncInstId) return { wrote, dirty: true };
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
				if (inst.id !== resyncInstId) return { wrote, dirty: true };
				const counts = _memberLedgerCountsFor(inst, mapKey);
				await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
				cur.ledgerMissingFlags = 0;
				cur.ledgerMissingInstId = null;
				wrote = true;
				const liveNow = inst.heldMembers.get(mapKey);
				if (isLive(liveNow, _presenceRef.get(mapKey)) && res?.isFirst && data != null && !liveNow.cursorPublisher && _ops.presenceRosterEntry) {
					_safePublish(inst.root, liveNow.topic + ':presence', 'join', _ops.presenceRosterEntry(liveNow.userId, data, liveNow.isSticky));
				}
			} else {
				const comp = (missingPres & _INST_FLAG_PRESENCE) ? { p: 1 } : { c: 1 };
				_queuePendingMemberRelease(inst, mapKey, entry, comp);
				dirty = true;
				if (inst.id !== resyncInstId) return { wrote, dirty: true };
				const counts = _memberLedgerCountsFor(inst, mapKey);
				await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
				wrote = true;
			}
		}
	}

	if (inst.id !== resyncInstId) return { wrote, dirty: true };
	if (recorded) {
		const inflight = inst.inFlightMemberFences.get(mapKey);
		if (inflight && inflight.instId === inst.id) {
			dirty = true;
		} else {
			const desired = _memberLedgerCountsFor(inst, mapKey);
			const desiredStr = (desired.p || desired.o || desired.c)
				? _encodeMemberLedger(desired.p, desired.o, desired.c)
				: undefined;
			if (recorded['m:' + mapKey] !== desiredStr) {
				await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, desired.p, desired.o, desired.c);
				if (desiredStr) wrote = true;
			}
			const liveAfter = inst.heldMembers.get(mapKey);
			if (liveAfter && inst.id === resyncInstId) {
				liveAfter.ledgerMissingFlags = 0;
				liveAfter.ledgerMissingInstId = null;
			}
		}
	}
	if (inst.id !== resyncInstId) return { wrote, dirty: true };
	const roomKey = key(_INST_ROOM_PREFIX + entry.storageTopic);
	if (_hasHeldMemberInTopic(inst, entry.storageTopic)) {
		await redis.hset(roomKey, resyncInstId, '1');
		await redis.expire(roomKey, _ledgerTtlSec);
	} else {
		await redis.hdel(roomKey, resyncInstId);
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
		const aliveKey = key(_instAliveKey(inst.id));
		const kept = inst.aliveEnsured ? await _setKeyTtl(redis, aliveKey, _leaseTtlMs) : 0;
		if (kept === 1) {
			const resyncInstId = inst.id;
			const heldKey = key(_instHeldKey(resyncInstId));
			const recorded = await redis.hgetall(heldKey);

			// Step 1: Reconcile held members (skipping erased/departed refs whose
			// in-flight release or erasure owns the canonical Redis decrement).
			for (const [mapKey, entry] of [...inst.heldMembers]) {
				if (inst.id !== resyncInstId) { dirty = true; break; }
				const out = await _reconcileHeldMember(inst, redis, key, heldKey, mapKey, entry, recorded);
				if (out.dirty) dirty = true;
			}

			// Step 2: Drain failed member releases strictly (per-flag integer counts).
			for (const [mapKey, pend] of [...inst.pendingMemberReleases]) {
				if (inst.id !== resyncInstId) { dirty = true; break; }
				while (pend.o > 0 && _ops.ownerReleaseRemote) {
					if (inst.id !== resyncInstId) { dirty = true; break; }
					const change = await _ops.ownerReleaseRemote(inst.root, pend.topic, pend.userId, { strict: true });
					if (inst.id !== resyncInstId) { dirty = true; break; }
					pend.o--;
					const counts = _memberLedgerCountsFor(inst, mapKey);
					await _writeMemberLedger(redis, heldKey, 'm:' + mapKey, counts.p, counts.o, counts.c);
					_safeOwnerEmit(inst, pend.topic, change);
				}
				while ((pend.p > 0 || pend.c > 0) && _ops.presenceRelease) {
					if (inst.id !== resyncInstId) { dirty = true; break; }
					const hadPresence = pend.p > 0;
					const res = await _ops.presenceRelease(inst.root, pend.storageTopic, pend.userId, { skipInstanceTrack: true, strict: true });
					if (inst.id !== resyncInstId) { dirty = true; break; }
					if (pend.p > 0) pend.p--;
					else pend.c--;
					const counts = _memberLedgerCountsFor(inst, mapKey);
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
				if (inst.id !== resyncInstId) { dirty = true; break; }
				if (pend.p === 0 && pend.o === 0 && pend.c === 0) {
					inst.pendingMemberReleases.delete(mapKey);
					if (!_hasHeldMemberInTopic(inst, pend.storageTopic)) {
						await redis.hdel(key(_INST_ROOM_PREFIX + pend.storageTopic), resyncInstId);
					}
				}
			}

			// Step 3: Drain failed room-directory releases strictly.
			for (const [mapKey, pend] of [...inst.pendingRoomReleases]) {
				if (inst.id !== resyncInstId) { dirty = true; break; }
				if (pend.count > 0 && _ops.roomsReleaseBy) {
					const res = await _ops.roomsReleaseBy(inst.root, pend.enumId, pend.dataTopic, pend.count, { skipInstanceTrack: true, strict: true });
					if (inst.id !== resyncInstId) { dirty = true; break; }
					inst.pendingRoomReleases.delete(mapKey);
					const rem = _roomLedgerCountFor(inst, mapKey);
					if (rem === 0) await redis.hdel(heldKey, 'r:' + mapKey);
					else await redis.hset(heldKey, 'r:' + mapKey, String(rem));
					if (res) {
						if (res.isLast) _safePublish(inst.root, pend.channel, 'deleted', { topic: pend.dataTopic });
						else _safePublish(inst.root, pend.channel, 'updated', { topic: pend.dataTopic, args: res.args, count: res.count, meta: res.meta });
					}
				} else {
					inst.pendingRoomReleases.delete(mapKey);
				}
				if (inst.id !== resyncInstId) { dirty = true; break; }
				if (!_hasHeldRoomInDir(inst, pend.enumId)) {
					await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + pend.enumId), resyncInstId);
				}
			}

			// Step 4: Clean any orphaned ledger fields absent from local held state
			// (e.g. a canonical release succeeded earlier, only its ledger HDEL failed).
			for (const field of Object.keys(recorded)) {
				if (inst.id !== resyncInstId) { dirty = true; break; }
				if (field.startsWith('m:')) {
					const mapKey = field.slice(2);
					if (inst.heldMembers.has(mapKey) || inst.pendingMemberReleases.has(mapKey)) continue;
					await redis.hdel(heldKey, field);
					const sep = mapKey.lastIndexOf('\0');
					if (sep > 0) {
						const storageTopic = mapKey.slice(0, sep);
						if (inst.id === resyncInstId && !_hasHeldMemberInTopic(inst, storageTopic)) {
							await redis.hdel(key(_INST_ROOM_PREFIX + storageTopic), resyncInstId);
						}
					}
				} else if (field.startsWith('r:')) {
					const mapKey = field.slice(2);
					if (inst.heldRooms.has(mapKey) || inst.pendingRoomReleases.has(mapKey)) continue;
					await redis.hdel(heldKey, field);
					const sep = mapKey.lastIndexOf('\0');
					if (sep > 0) {
						const rosterId = mapKey.slice(0, sep);
						if (inst.id === resyncInstId && !_hasHeldRoomInDir(inst, rosterId)) {
							await redis.hdel(key(_INST_ROOMS_DIR_PREFIX + rosterId), resyncInstId);
						}
					}
				}
			}

			// Step 5: Reconcile held room directory counts using canonicalCount so
			// ledger-only write failures never double-increment canonical Redis.
			for (const [mapKey, entry] of [...inst.heldRooms]) {
				if (inst.id !== resyncInstId) { dirty = true; break; }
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
					if (res?.fenced) {
						dirty = true;
						break;
					}
					if (delta < 0 && res?.fencedInstId) {
						const releaseAmount = typeof res.fencedClaimed === 'number'
							? res.fencedClaimed
							: (res.decremented || 0);
						_releaseInFlightRoomFence(inst, mapKey, res.fencedInstId, releaseAmount);
					}
					const actualNeg = delta < 0 ? -(res?.fencedClaimed ?? -delta) : 0;
					if (delta < 0 && -actualNeg < -delta) dirty = true;
					const netDelta = delta > 0 ? Math.max(0, delta - absorbed) : actualNeg;
					if (inst.id === resyncInstId) {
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
						if (!(delta < 0 && res?.fencedInstId === resyncInstId)) {
							const ledgerCount = _roomLedgerCountFor(inst, mapKey);
							if (ledgerCount > 0) await redis.hset(heldKey, 'r:' + mapKey, String(ledgerCount));
							else await redis.hdel(heldKey, 'r:' + mapKey);
							if (cur) {
								cur.ledgerMissingCount = 0;
								cur.ledgerMissingInstId = null;
							}
						} else if (cur && (cur.ledgerMissingCount || 0) > 0) {
							dirty = true;
						}
					} else {
						dirty = true;
					}
					if (res) {
						if (res.isLast) _safePublish(inst.root, entry.channel, 'deleted', { topic: entry.dataTopic });
						else _safePublish(inst.root, entry.channel, res.isFirst ? 'created' : 'updated', {
							topic: entry.dataTopic, args: res.args, count: res.count, meta: res.meta
						});
					}
				} else {
					const inflight = inst.inFlightRoomFences.get(mapKey);
					if (inflight && inflight.instId === inst.id) {
						dirty = true;
					} else {
						const cur = inst.heldRooms.get(mapKey);
						const ledgerCount = _roomLedgerCountFor(inst, mapKey);
						const recCount = parseInt(recorded['r:' + mapKey] || '0', 10) || 0;
						if (recCount !== ledgerCount) {
							if (ledgerCount > 0) await redis.hset(heldKey, 'r:' + mapKey, String(ledgerCount));
							else await redis.hdel(heldKey, 'r:' + mapKey);
						}
						if (cur) {
							cur.ledgerMissingCount = 0;
							cur.ledgerMissingInstId = null;
						}
					}
				}
				if (inst.id === resyncInstId) {
					const dirKey = key(_INST_ROOMS_DIR_PREFIX + entry.enumId);
					if (_hasHeldRoomInDir(inst, entry.enumId)) {
						await redis.hset(dirKey, resyncInstId, '1');
						await redis.expire(dirKey, _ledgerTtlSec);
					} else {
						await redis.hdel(dirKey, resyncInstId);
					}
				}
			}

			// Step 6: Finish reaping any previously rotated instance ids.
			for (const oldId of [...inst.pendingReapIds]) {
				if (oldId === inst.id) { inst.pendingReapIds.delete(oldId); continue; }
				await _reapDeadInstance(inst, oldId);
				inst.pendingReapIds.delete(oldId);
			}

			if (inst.id === resyncInstId && _hasHeldOrPending(inst)) {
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
		inst.inFlightMemberFences.clear();
		inst.inFlightRoomFences.clear();
		inst.id = randomUuid();
		for (const entry of inst.heldMembers.values()) {
			entry.canonicalFlags = 0;
			entry.ledgerMissingFlags = 0;
			entry.ledgerMissingInstId = null;
		}
		for (const entry of inst.heldRooms.values()) {
			entry.canonicalCount = 0;
			entry.ledgerMissingCount = 0;
			entry.ledgerMissingInstId = null;
		}
		const hasLiveHold = inst.heldMembers.size > 0 || inst.heldRooms.size > 0;
		if (hasLiveHold) {
			await _setKeyPx(redis, key(_instAliveKey(inst.id)), '1', _leaseTtlMs);
			inst.aliveEnsured = true;
		} else {
			inst.aliveEnsured = false;
		}
		const heldKey = key(_instHeldKey(inst.id));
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
				const ledgerCount = _roomLedgerCountFor(inst, mapKey);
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
		const kept = await _setKeyTtl(redis, key(_instAliveKey(inst.id)), _leaseTtlMs);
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
		const aliveKey = key(_instAliveKey(inst.id));
		let timer;
		try {
			await Promise.race([
				(async () => {
					// Never resurrect an expired lease during shutdown: a peer may
					// already be reaping or have reaped this instance id.
					await _setKeyTtl(redis, aliveKey, _shutdownTtlMs);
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
