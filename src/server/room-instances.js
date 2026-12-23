// @ts-check
import { createHash } from 'node:crypto';
import {
	wallEpoch, monotonicNow, randomUuid, setTimer, clearTimer, setIntervalTimer, clearIntervalTimer
} from '../shared/runtime.js';
import { _roomStore, _PRESENCE_KEY_PREFIX, _OWNER_KEY_PREFIX, _ROOMS_KEY_PREFIX } from './room-redis.js';
import { ROOM_MEMBERSHIP, ROOM_LEASES } from './room-membership-script.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import {
	_isOrdered, _onRoomReload, _orderLobby, _forgetLobby, _beginRoomSnapshot, _endRoomSnapshot, _takeDelivered, _forgetDelivered, _publishRoomHere, RELOAD_EVENT
} from './room-order.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _recoverEnumChannel } from './rooms-gate.js';
import { _isSharedTopic, _TENANT_TOPIC_NS } from './tenant.js';
import { _presenceRef, _topicWsCounts } from './state.js';

// What this server contributes to the rooms it shares through Redis.
//
// Rosters, owners and lobbies are one Redis hash each (a "bucket" here). For
// every key this server holds in one, it keeps the count it wants stored and
// writes it as an absolute value, one write per key at a time. A write that
// fails is sent again until Redis confirms it, and what it changed is
// announced then.
//
// Each server has a lease. One command every few seconds prolongs it and tells
// which other servers are alive. When one is gone, the others take its shares
// off the rooms they use. A room nobody uses is cleaned when it is opened again.
//
// A normal stop shortens the lease to the reconnect grace, so visitors who come
// back on another server keep their place and the host role.

const _LEASES_KEY = '__live-inst:leases';
const _CURSOR_CONTROL_PREFIX = '\0cursors:';
const _KEY_PREFIX = { presence: _PRESENCE_KEY_PREFIX, owner: _OWNER_KEY_PREFIX, rooms: _ROOMS_KEY_PREFIX };
const _REFRESH_TTL_MS = 900_000;
const _SHUTDOWN_REDIS_BUDGET_MS = 2_000;
const _PIPELINE_MAX = 512;
/** Rooms looked at side by side. */
const _WIDTH = 64;
/** People who have left, kept for their last write while Redis is away. */
const _LEFT_MAX = 5_000;
/** Unanswered writes of one key whose owner change is still looked for. */
const _ASKED_MAX = 20;
/** Keys one script call looks at when it removes a dead server. */
const _REAP_CHUNK = 200;

const _DEFAULT_TIMING = Object.freeze({
	leaseMs: 45_000, tickMs: 5_000, repairMs: 60_000, shutdownMs: 5_000, retryMs: 1_000, retryMaxMs: 5_000
});
let _timing = { ..._DEFAULT_TIMING };

/**
 * Shorten the timing in tests. Null restores the production values.
 * @internal
 * @param {Partial<typeof _DEFAULT_TIMING> | null} opts
 */
export function _setRoomInstanceTimingForTests(opts) {
	_timing = { ..._DEFAULT_TIMING, ...opts };
}

/** Marker placed on a subscribe ctx when a Redis room read failed during an outage. */
export const _DEGRADED_SNAPSHOT = Symbol('svelte-realtime.degradedSnapshot');

/** @param {any} ctx */
export function _markDegradedSnapshot(ctx) {
	if (ctx && typeof ctx === 'object') ctx[_DEGRADED_SNAPSHOT] = true;
}

/** @typedef {'presence' | 'owner' | 'rooms'} Kind */
/** @typedef {[any, string, string, number, any?]} Reply */
/**
 * Of the changes Redis counted, `seen` reached our viewers. `counted` is the
 * number at the last look, `behind` tells that some were missing then.
 * @typedef {{
 *   kind: Kind, topic: string, name: string, rows: Map<string, Row>,
 *   watched: boolean, checkAt: number, expireAt: number,
 *   isSticky: Function | null, hook: Function | null,
 *   channel: string, hasPredicate: boolean,
 *   reaping: { op: number, dead: string[], host: string } | null, running: { dead: string[], done: Promise<void> } | null,
 *   seen: number | null, counted: number, behind: boolean
 * }} Bucket
 */
/**
 * `sentAs` is the lease the last write ran under, `op` names the wanted state,
 * `asked` the writes without an answer. Redis holds between `low` and `high`.
 * `began` is when the membership began on our clock, when Redis was already at
 * `after`. `since` is when Redis took it, on the clock of Redis. `tries` counts
 * its writes.
 * @typedef {{
 *   bucket: Bucket, key: string, count: number, data: string, fields: (() => HeldFields) | null, stored: HeldFields['stored'] | null, op: number, sentAs: string,
 *   asked: number[], low: number, high: number, began: number, after: number, since: number, tries: number, busy: boolean, restore: boolean, confirmed: boolean,
 *   announce: ((reply: Reply) => void) | null, waiting: Array<(reply: Reply | null) => void>
 * }} Row
 */
/**
 * `refusal` is what Redis answered last. The error itself would keep every row
 * of its write in memory.
 * @typedef {{
 *   id: string, root: any, store: { redis: any, key: (name: string) => string },
 *   leased: boolean, leaseEnds: number, offsets: Array<{ low: number, high: number }>, redisTime: number, alive: Set<string>, aliveAt: number, seenDead: Set<string>, died: boolean, former: Set<string>,
 *   buckets: Map<string, Bucket>, queue: Array<Row | Purge>, dirty: Set<Row>, transfers: Set<Transfer>, reload: Set<Bucket>, signal: Set<Bucket>, announced: Map<string, string | null | undefined>,
 *   ops: number, slot: number, attempts: number, refusal: string, closing: boolean, renewing: boolean, working: boolean,
 *   opening: Promise<void> | null, recovering: Promise<void> | null, timer: any, retryTimer: any
 * }} Instance
 */
/** @typedef {{ id: string, topic: string, from: string, to: string, op: number, hook: Function | null }} Transfer */
/** @typedef {{ purge: true, bucket: Bucket, key: string, op: number, sentAs?: string, resolve: (reply: Reply | null) => void }} Purge */

/** @type {WeakMap<object, Instance>} */
let _instances = new WeakMap();
/** @type {Set<Instance>} */
const _active = new Set();

/** @type {{ readPresence: any, readOwner: any, readRooms: any, emitOwner: any, removeCursor: any }} */
const _surfaces = { readPresence: null, readOwner: null, readRooms: null, emitOwner: null, removeCursor: null };
/** The surfaces import this module, so they hand their half in. @param {Partial<typeof _surfaces>} patch */
export function _registerRoomSurfaces(patch) { Object.assign(_surfaces, patch); }

/**
 * Walk prototype views (`{ __proto__: serverPlatform, requestId }`, bus wraps)
 * to the platform that owns `redis`. Separate mock platforms on one mock Redis
 * stay separate servers.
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

/** @param {any} platform @param {boolean} [create] @returns {Instance | null} */
function _instanceFor(platform, create = true) {
	const root = _platformRoot(platform);
	if (!root) return null;
	let inst = _instances.get(root);
	if (!inst && !create) return null;
	const store = _roomStore(root);
	if (!store) return null;
	if (!inst) {
		inst = {
			id: randomUuid(), root, store, leased: false, leaseEnds: 0, offsets: [], redisTime: 0,
			alive: new Set(), aliveAt: 0, seenDead: new Set(), died: false, former: new Set(),
			buckets: new Map(), queue: [], dirty: new Set(), transfers: new Set(), reload: new Set(), signal: new Set(), announced: new Map(),
			ops: 0, slot: 0, attempts: 0, refusal: '', closing: false, renewing: false, working: false, opening: null, recovering: null, timer: null, retryTimer: null
		};
		_instances.set(root, inst);
	} else if (inst.store.redis !== store.redis) {
		inst.store = store;
		_changeLease(inst);
	}
	return inst;
}

/** @param {Instance} inst @param {Kind} kind @param {string} topic @returns {Bucket} */
function _bucket(inst, kind, topic) {
	const name = _KEY_PREFIX[kind] + topic;
	let bucket = inst.buckets.get(name);
	if (!bucket) {
		const now = wallEpoch();
		bucket = {
			kind, topic, name, rows: new Map(), watched: false, checkAt: _nextCheck(inst, now), expireAt: now + _REFRESH_TTL_MS,
			isSticky: null, hook: null, channel: '', hasPredicate: false, reaping: null, running: null,
			seen: null, counted: 0, behind: false
		};
		inst.buckets.set(name, bucket);
		_start(inst);
	}
	return bucket;
}

/** Spread the checks of many rooms over the ticks of a minute. @param {Instance} inst @param {number} now */
function _nextCheck(inst, now) {
	const slots = Math.max(1, Math.floor(_timing.repairMs / _timing.tickMs));
	return now + _timing.tickMs * (1 + inst.slot++ % slots);
}

/** @param {Instance} inst @param {Bucket} bucket */
function _dropBucket(inst, bucket) {
	inst.buckets.delete(bucket.name);
	inst.reload.delete(bucket);
	inst.signal.delete(bucket);
	if (bucket.channel) _forgetLobby(bucket.channel);
	_forgetDelivered(inst.root, _frameTopic(bucket));
}

// Commands ---------------------------------------------------------------

const _MEMBERSHIP = '__liveRoomMembership2';
const _LEASE = '__liveRoomLeases2';
/** @type {WeakSet<object>} */
const _defined = new WeakSet();

// ioredis sends a defined script once per server and its digest afterwards.
/** @param {any} redis @param {string} name @param {string} lua @param {string} key @param {any[]} args */
function _script(redis, name, lua, key, args) {
	if (!_defined.has(redis) && typeof redis.defineCommand === 'function') {
		redis.defineCommand(_MEMBERSHIP, { numberOfKeys: 1, lua: ROOM_MEMBERSHIP });
		redis.defineCommand(_LEASE, { numberOfKeys: 1, lua: ROOM_LEASES });
		_defined.add(redis);
	}
	return _defined.has(redis) ? [name, key, ...args] : ['eval', lua, 1, key, ...args];
}

/** @param {Instance} inst @param {Bucket} bucket @param {any[]} args */
function _roomCommand(inst, bucket, ...args) {
	return _script(inst.store.redis, _MEMBERSHIP, ROOM_MEMBERSHIP, inst.store.key(bucket.name), [bucket.kind, ...args]);
}

/** @param {any} redis */
const _isCluster = (redis) => Boolean(redis.isCluster) || typeof redis.nodes === 'function';

/**
 * Run commands in order. A failed command answers with its Error. A Redis
 * Cluster has the rooms on different nodes, where a pipeline is not allowed.
 * @param {any} redis @param {any[][]} commands @returns {Promise<any[]>}
 */
async function _run(redis, commands) {
	const replies = [];
	for (let start = 0; start < commands.length && replies.length < commands.length; start += _PIPELINE_MAX) {
		const part = commands.slice(start, start + _PIPELINE_MAX);
		if (_isCluster(redis)) {
			replies.push(...await Promise.all(part.map(([name, ...args]) => Promise.resolve(redis[name](...args)).catch(_asError))));
			continue;
		}
		const pipeline = redis.pipeline();
		for (const [name, ...args] of part) pipeline[name](...args);
		try {
			for (const [error, reply] of await pipeline.exec()) replies.push(error ? _asError(error) : reply);
		} catch (error) {
			while (replies.length < start + part.length) replies.push(_asError(error));
		}
		// Without a connection every part waits for one, so do not try them all.
		if (replies.slice(start).every((reply) => reply instanceof Error)) while (replies.length < commands.length) replies.push(replies[start]);
	}
	return replies;
}
const _asError = (/** @type {unknown} */ error) => error instanceof Error ? error : new Error(String(error));

/** @param {any[]} replies */
function _throwFirst(replies) {
	for (const reply of replies) if (reply instanceof Error) throw reply;
	return replies;
}

// Leases -----------------------------------------------------------------

/** @param {Instance} inst @param {'open' | 'renew' | 'read' | 'drop'} mode @param {number} [ttl] */
async function _lease(inst, mode, ttl = _timing.leaseMs) {
	const { id, store: { redis, key } } = inst;
	const sentAt = monotonicNow();
	const [reply] = _throwFirst(await _run(redis, [_script(redis, _LEASE, ROOM_LEASES, key(_LEASES_KEY), [mode, id, Math.max(1, Math.round(ttl))])]));
	if (mode === 'drop') return;
	inst.alive = new Set(reply[2]);
	inst.aliveAt = wallEpoch();
	inst.redisTime = Number(reply[1]);
	// Redis read its clock between the two. An older sample that says otherwise is
	// from before one of the clocks jumped.
	const sample = { low: inst.redisTime - monotonicNow(), high: inst.redisTime - sentAt };
	inst.offsets = [...inst.offsets.slice(-2).filter(({ low, high }) => high >= sample.low && low <= sample.high), sample];
	const dead = reply[3].filter((/** @type {string} */ id) => !inst.former.has(id));
	if (dead.some((/** @type {string} */ id) => !inst.seenDead.has(id))) inst.died = true;
	inst.seenDead = new Set(dead);
	// The answer can be about an id we have given up meanwhile.
	if (mode === 'read' || id !== inst.id) return;
	if (Number(reply[0]) !== 1) _changeLease(inst);
	else {
		inst.leased = true;
		inst.leaseEnds = Number(reply[1]) + Math.round(ttl);
	}
}

/** @param {Instance} inst @param {string} id */
function _isAlive(inst, id) {
	const age = wallEpoch() - inst.aliveAt;
	return id === inst.id || (inst.alive.has(id) && age >= 0 && age <= _timing.tickMs * 2);
}

/** @param {Instance} inst */
async function _openLease(inst) {
	// The id can change while its lease is being opened.
	while (!inst.leased && !inst.closing) await (inst.opening ??= _lease(inst, 'open').finally(() => { inst.opening = null; }));
}
/** @param {Instance} inst */
const _ensureLease = (inst) => inst.leased ? null : _openLease(inst);

/** The lease ended, so others may take our shares away: go on under a new id. @param {Instance} inst */
function _changeLease(inst) {
	inst.former.add(inst.id);
	inst.id = randomUuid();
	inst.leased = false;
	for (const bucket of inst.buckets.values()) _restoreRows(inst, bucket);
	_retrySoon(inst);
}

/** @param {Instance} inst @param {Bucket} bucket */
function _restoreRows(inst, bucket) {
	for (const row of bucket.rows.values()) if (row.count > 0) _restoreRow(inst, row);
}

/** Write a row again that Redis does not have as we want it. @param {Instance} inst @param {Row} row */
function _restoreRow(inst, row) {
	if (row.confirmed) { row.confirmed = false; row.op = ++inst.ops; }
	row.low = 0;
	row.restore = true;
	inst.dirty.add(row);
	inst.signal.add(row.bucket);
}

/** @param {Bucket} bucket @param {string} key @returns {Row} */
function _newRow(bucket, key) {
	/** @type {Row} */
	const row = {
		bucket, key, count: 0, data: '', fields: null, stored: null, op: 0, sentAs: '', asked: [], low: 0, high: 0, began: 0, after: 0, since: 0, tries: 0,
		busy: false, restore: false, confirmed: false, announce: null, waiting: []
	};
	bucket.rows.set(key, row);
	return row;
}

// Writes -----------------------------------------------------------------

/**
 * Store how much this server contributes to `key`. Resolves with the reply of
 * the script, or null when Redis did not answer; the write is then repeated.
 * `announce` runs once, when the write is confirmed.
 * @param {any} platform @param {Kind} kind @param {string} topic @param {string} key @param {number} count
 * @param {{ data?: string, fields?: () => HeldFields, announce?: ((reply: Reply) => void) | null, channel?: string, hasPredicate?: boolean, isSticky?: Function | null, hook?: Function | null }} [opts]
 * @returns {Promise<Reply | null>}
 */
export function _setMembership(platform, kind, topic, key, count, opts = {}) {
	const inst = _instanceFor(platform);
	if (!inst) return Promise.resolve(null);
	const known = inst.buckets.get(_KEY_PREFIX[kind] + topic)?.rows.get(key);
	if (!known && count === 0) return Promise.resolve(null);
	// The lease of a stopping server ends the memberships it still has.
	if (inst.closing && count >= (known?.count ?? 1)) return Promise.resolve(null);
	const bucket = _bucket(inst, kind, topic);
	_describe(bucket, opts);
	const row = known ?? _newRow(bucket, key);
	if (row.count === 0) {
		row.began = monotonicNow();
		row.after = inst.redisTime;
		row.since = row.tries = 0;
	}
	row.count = count;
	row.low = Math.min(row.low, count);
	row.high = Math.max(row.high, count);
	row.op = ++inst.ops;
	row.confirmed = false;
	row.announce = opts.announce ?? null;
	if (opts.data !== undefined) row.data = opts.data;
	if (opts.fields) row.fields = opts.fields;
	return new Promise((resolve) => {
		row.waiting.push(resolve);
		if (!row.busy) _enqueue(inst, row);
	});
}

/**
 * What to store for a member when Redis has lost it.
 * @param {any} platform @param {Kind} kind @param {string} topic @param {string} key @param {string} data
 */
export function _keepRow(platform, kind, topic, key, data) {
	const row = _instanceFor(platform, false)?.buckets.get(_KEY_PREFIX[kind] + topic)?.rows.get(key);
	if (row) row.data = data;
}

/** @typedef {{ channel?: string, hasPredicate?: boolean, isSticky?: Function | null, hook?: Function | null }} RoomView */
/** @param {Bucket} bucket @param {RoomView} opts */
function _describe(bucket, opts) {
	if (opts.isSticky) bucket.isSticky = opts.isSticky;
	if (opts.hook) bucket.hook = opts.hook;
	if (opts.channel) {
		bucket.channel = opts.channel;
		bucket.hasPredicate = Boolean(opts.hasPredicate);
		_orderLobby(opts.channel);
	}
}

/** @param {Instance} inst @param {Row | Purge} job */
function _enqueue(inst, job) {
	if (!('purge' in job)) job.busy = true;
	inst.queue.push(job);
	if (inst.queue.length === 1) Promise.resolve().then(() => _flush(inst));
}

/**
 * Erase `key` for every server. Rejects unless Redis confirms it.
 * @param {any} platform @param {Kind} kind @param {string} topic @param {string} key @returns {Promise<Reply>}
 */
export async function _purgeMembership(platform, kind, topic, key) {
	const inst = _instanceFor(platform);
	if (!inst) throw new Error('Room storage unavailable');
	const bucket = _bucket(inst, kind, topic);
	const row = bucket.rows.get(key);
	// A repeated write must not bring the name back while the erasure waits.
	if (row) {
		bucket.rows.delete(key);
		inst.dirty.delete(row);
		row.data = '';
		row.announce = null;
		row.fields = null;
	}
	if (row?.busy) await new Promise((resolve) => { row.waiting.push(resolve); });
	const reply = await new Promise((/** @type {(reply: Reply | null) => void} */ resolve) => {
		_enqueue(inst, { purge: true, bucket, key, op: ++inst.ops, resolve });
	});
	if (!bucket.rows.size && !bucket.watched && !bucket.reaping) _dropBucket(inst, bucket);
	if (!reply) throw new Error('Room erasure was not confirmed');
	_digests.delete(key);
	// Who comes back now joins after the erasure.
	inst.redisTime = Math.max(inst.redisTime, Number(reply[4]) + 1);
	return reply;
}

/** Digests of the keys used last. @type {Map<string, string>} */
const _digests = new Map();
/** @param {string} key */
export function _shareField(key) {
	let field = _digests.get(key);
	if (field === undefined) {
		field = 'v:' + createHash('sha1').update(key).digest('hex');
		if (_digests.size >= 10_000) _digests.clear();
		_digests.set(key, field);
	}
	return field;
}

/**
 * When the membership began, on the clock of Redis. Until Redis has taken it,
 * that is an estimate which is never too early: a lease command that took its
 * time to Redis makes it too late, so the best of the last three counts. On a
 * Redis Cluster the room can be on a node whose clock differs from that of the
 * leases, so there is no estimate.
 * @param {Instance} inst @param {Row} row
 */
const _since = (inst, row) => row.since || (inst.offsets.length && !_isCluster(inst.store.redis) ? Math.ceil(Math.max(row.after, row.began + Math.min(...inst.offsets.map(({ high }) => high)))) : '');

/** What the tabs hold of a member. `stored` runs once Redis has it, with the version and the names that did not fit, as JSON. @typedef {{ json: string, stored: (version: number, refused: string) => void }} HeldFields */

/** @param {Instance} inst @param {Row | Purge} job @param {boolean} checked */
function _writeCommand(inst, job, checked) {
	const flag = checked ? 1 : 0;
	if ('purge' in job) return _roomCommand(inst, job.bucket, 'purge', inst.id, job.key, job.op, flag, _shareField(job.key));
	const from = job.sentAs && job.sentAs !== inst.id ? job.sentAs : '';
	const held = job.restore && job.count > 0 && job.fields ? job.fields() : null;
	job.stored = held && held.stored;
	return _roomCommand(inst, job.bucket, 'set', inst.id, job.key, job.count, job.count > 0 ? job.data : '', job.op, from,
		_since(inst, job), flag, _shareField(job.key), job.asked.join(), inst.leased && !_isCluster(inst.store.redis) ? inst.leaseEnds : '', job.since ? 'yes' : job.tries > 1 ? 'maybe' : 'no',
		held ? held.json : '');
}

/** @param {Instance} inst */
async function _flush(inst) {
	const jobs = inst.queue;
	inst.queue = [];
	const sent = jobs.map((job) => {
		if ('purge' in job) return null;
		const state = { op: job.op, count: job.count, began: job.began, announce: job.announce, waiting: job.waiting, retried: job.restore };
		job.tries++;
		if (job.asked.at(-1) !== job.op && job.asked.push(job.op) > _ASKED_MAX) job.asked.shift();
		job.announce = null;
		job.waiting = [];
		return state;
	});
	/** @param {number[]} part @param {boolean} checked @param {boolean} [last] @returns {Promise<number[]>} the jobs that have to wait for a look at the leases */
	const write = async (part, checked, last = false) => {
		const check = [], again = [];
		let { id, leaseEnds } = inst;
		/** @type {any[]} */
		let replies;
		try {
			if (checked) await _sweep(inst, [...new Set(part.map((i) => jobs[i].bucket))]);
			else if (!inst.closing) await _ensureLease(inst);
			({ id, leaseEnds } = inst);
			replies = await _run(inst.store.redis, part.map((i) => _writeCommand(inst, jobs[i], checked)));
		} catch (error) {
			replies = part.map(() => _asError(error));
		}
		for (const [n, i] of part.entries()) {
			const job = jobs[i];
			if (replies[n]?.[1] === 'check') { check.push(i); continue; }
			// Redis got this after the lease it was sent under had ended.
			const late = replies[n]?.[1] === 'late';
			if (late && id === inst.id && leaseEnds === inst.leaseEnds) _changeLease(inst);
			if (late && !last && !inst.closing) { again.push(i); continue; }
			const reply = Array.isArray(replies[n]) && !late ? /** @type {Reply} */ (replies[n]) : null;
			if (replies[n] instanceof Error) inst.refusal = replies[n].message;
			if ('purge' in job) job.resolve(reply);
			else _settle(inst, job, /** @type {any} */ (sent[i]), reply, id);
		}
		return again.length ? [...check, ...await write(again, checked, true)] : check;
	};
	const check = await write([...jobs.keys()], false);
	if (check.length) await write(check, true);
}

/**
 * @param {Instance} inst @param {Row} row
 * @param {{ op: number, count: number, began: number, announce: Row['announce'], waiting: Row['waiting'], retried: boolean }} sent
 * @param {Reply | null} reply @param {string} id
 */
function _settle(inst, row, sent, reply, id) {
	const { bucket } = row;
	const held = bucket.rows.get(row.key) === row;
	const current = row.op === sent.op;
	row.busy = false;
	row.sentAs = id;
	if (!held) {
		// Erased while the write was on its way.
	} else if (!reply) {
		if (current) {
			row.announce = sent.announce;
			row.restore = true;
		}
		inst.dirty.add(row);
		_retrySoon(inst);
	} else if (reply[1] === 'erased') {
		// Unless the person has come back meanwhile, which is written next.
		if (current || row.count === 0) {
			bucket.rows.delete(row.key);
			inst.dirty.delete(row);
		}
	} else {
		row.asked = [];
		if (sent.count > 0 && sent.began === row.began) row.since = Number(reply[4]);
		row.stored?.(reply[3], reply[6]);
		row.low = Math.min(sent.count, row.count);
		row.high = Math.max(sent.count, row.count);
		if (current && (id === inst.id || row.count === 0)) {
			row.confirmed = true;
			row.restore = false;
			inst.dirty.delete(row);
			if (row.count === 0) bucket.rows.delete(row.key);
		} else if (current) {
			// It is written again under the new lease, but announced only now.
			row.op = ++inst.ops;
			row.low = 0;
		}
		// While Redis was away our viewers were told that the member had left.
		if (sent.retried && bucket.kind === 'presence' && row.count === 0 && reply[1] !== 'last') inst.reload.add(bucket);
		if (sent.announce) sent.announce(reply);
		else if (bucket.kind === 'owner') _announceOwner(inst, bucket.topic, bucket.hook, reply, row.key);
	}
	if (held && !current && bucket.rows.get(row.key) === row) _enqueue(inst, row);
	else if (row.waiting.length) for (const resolve of row.waiting.splice(0)) resolve(reply?.[1] === 'erased' ? reply : null);
	if (!bucket.rows.size && !bucket.watched && !inst.reload.has(bucket) && !inst.signal.has(bucket) && inst.buckets.get(bucket.name) === bucket) _dropBucket(inst, bucket);
	for (const resolve of sent.waiting) resolve(reply);
}

/**
 * Change something of a member this server holds. Null when Redis did not take
 * it: the whole member is then written again.
 * @param {any} platform @param {string} topic @param {string} key @param {any[]} command
 * @returns {Promise<Reply | null>}
 */
async function _writeMember(platform, topic, key, ...command) {
	const inst = _instanceFor(platform);
	const row = inst?.buckets.get(_PRESENCE_KEY_PREFIX + topic)?.rows.get(key);
	if (!inst || !row || inst.closing) return null;
	const [name, ...args] = _roomCommand(inst, row.bucket, ...command);
	const reply = await Promise.resolve(inst.store.redis[name](...args)).catch(_asError);
	if (!(reply instanceof Error) && reply[1] !== 'gone') return reply;
	if (reply instanceof Error) inst.refusal = reply.message;
	if (row.bucket.rows.get(key) === row && row.count > 0) {
		_restoreRow(inst, row);
		_retrySoon(inst);
	}
	return null;
}

/**
 * Selection and locks the tabs of this server set ([name, value as JSON, bytes]),
 * released ([name]) or let go of ([name, false]).
 * @param {any} platform @param {string} topic @param {string} key @param {any[][]} changes @param {number} cap
 */
export const _writeFields = (platform, topic, key, changes, cap) =>
	_writeMember(platform, topic, key, 'fields', _instanceFor(platform)?.id, key, _shareField(key), JSON.stringify(changes), cap);

/** @param {any} platform @param {string} topic @param {string} key @param {string} data */
export const _writeData = (platform, topic, key, data) => _writeMember(platform, topic, key, 'data', key, data);

/**
 * Hand the owner role from one member to another. Rejects without an answer. A
 * transfer that Redis made all the same is announced when it answers again.
 * @param {any} platform @param {string} topic @param {string} from @param {string} to @param {Function | null} hook
 * @returns {Promise<Reply>}
 */
export async function _transferMembership(platform, topic, from, to, hook) {
	const inst = _instanceFor(platform);
	if (!inst) throw new Error('Room storage unavailable');
	const transfer = { id: inst.id, topic, from, to, op: ++inst.ops, hook };
	const [reply] = await _run(inst.store.redis, [_transferCommand(inst, transfer, false)]);
	if (!(reply instanceof Error)) return reply;
	inst.refusal = reply.message;
	inst.transfers.add(transfer);
	_retrySoon(inst);
	throw reply;
}

/** @param {Instance} inst @param {Transfer} transfer @param {boolean} ask do not make it, only tell whether it was made */
function _transferCommand({ store: { redis, key } }, { id, topic, from, to, op }, ask) {
	return _script(redis, _MEMBERSHIP, ROOM_MEMBERSHIP, key(_OWNER_KEY_PREFIX + topic), ['owner', 'transfer', from, to, id, op, ask ? 1 : 0]);
}

// Dead servers -----------------------------------------------------------

/** Take servers that are dead at this moment off these buckets. @param {Instance} inst @param {Bucket[]} buckets */
async function _sweep(inst, buckets) {
	const { redis, key } = inst.store;
	const indices = _throwFirst(await _run(redis, buckets.map((bucket) => ['hget', key(bucket.name), '@'])));
	return _sweepIndexed(inst, buckets, indices, true);
}

/**
 * @param {Instance} inst @param {Bucket[]} buckets @param {Array<string | null | undefined>} indices the @ field of each bucket
 * @param {boolean} [now] do not trust what the last tick saw
 */
async function _sweepIndexed(inst, buckets, indices, now = false) {
	const peers = indices.map((raw) => raw ? Object.keys(JSON.parse(raw)) : []);
	// Our own former id goes away by itself while the rows move to the new one.
	const gone = (/** @type {string} */ id) => !_isAlive(inst, id) && !(inst.former.has(id) && inst.dirty.size > 0);
	// The leases are read after the buckets: a server that has just started has
	// its lease before it writes anything.
	const others = peers.some((ids) => ids.some((id) => id !== inst.id));
	if (now ? others : peers.some((ids) => ids.some(gone))) await _lease(inst, 'read');
	const dead = peers.map((ids) => ids.filter(gone));
	await _each(buckets, (bucket, i) => dead[i].length || bucket.reaping ? _reap(inst, bucket, dead[i]) : undefined);
}

/** Go through the items side by side. @template T @param {T[]} items @param {(item: T, i: number) => any} visit */
async function _each(items, visit) {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(_WIDTH, items.length) }, async () => {
		while (next < items.length) await visit(items[next], next++);
	}));
}

/**
 * One at a time in a room: two would announce the same change of host.
 * @param {Instance} inst @param {Bucket} bucket @param {string[]} dead
 */
async function _reap(inst, bucket, dead) {
	for (let run = bucket.running; run; run = bucket.running) {
		await run.done;
		if (dead.every((id) => run.dead.includes(id))) return;
	}
	bucket.running = { dead, done: _reapOnce(inst, bucket, dead).finally(() => { bucket.running = null; }) };
	await bucket.running.done;
}

/** @param {Instance} inst @param {Bucket} bucket @param {string[]} dead */
async function _reapOnce(inst, bucket, dead) {
	const { redis, key } = inst.store;
	const { kind, topic } = bucket;
	const hash = key(bucket.name);
	const [fields, owner] = _throwFirst(await _run(redis, [['hkeys', hash], ['hget', hash, 'o']]));
	// A repeated call carries the same number, so a lost answer comes again.
	const run = bucket.reaping ??= { op: ++inst.ops, dead: [], host: '' };
	run.host ||= owner;
	run.dead = [...new Set([...run.dead, ...dead])];
	const counts = kind === 'owner' ? 'n:' : 'c:';
	const shares = new Set(fields.filter((/** @type {string} */ field) => field.startsWith('v:')));
	const keys = [];
	let host = '';
	for (const field of fields) {
		if (!field.startsWith(counts)) continue;
		const name = field.slice(2), share = _shareField(name);
		if (!shares.delete(share)) continue;
		if (name === owner) host = share + name;
		else keys.push(share + name);
	}
	// What is left lost its public fields to a forget store.
	keys.push(...shares);
	// The host goes last: until then a joiner cannot become host over a member.
	if (host) keys.push(host);
	const deadMap = JSON.stringify(Object.fromEntries(run.dead.map((id) => [id, 1])));
	const commands = [];
	for (let i = 0; i === 0 || i < keys.length; i += _REAP_CHUNK) {
		const final = i + _REAP_CHUNK >= keys.length;
		commands.push(_roomCommand(inst, bucket, 'reap', inst.id, run.op, deadMap, final ? 1 : 0, ...keys.slice(i, i + _REAP_CHUNK)));
	}
	const replies = await _run(redis, commands);
	const cursors = [];
	for (const reply of replies) {
		if (reply instanceof Error) {
			// The change may have been made. Load the list again for everybody.
			inst.signal.add(bucket);
			_retrySoon(inst);
			continue;
		}
		if (kind === 'owner') { if (reply.length) _announceOwner(inst, topic, bucket.hook, reply, run.host); continue; }
		for (const [name, count, data, version] of reply) {
			if (kind === 'rooms') { _announceRoom(inst, bucket, name, count, data, version); continue; }
			if (count) {
				const cleared = Object.fromEntries(JSON.parse(data).map((/** @type {string} */ field) => [field, null]));
				_safePublish(inst.root, topic + ':presence', 'update', _versioned(inst.root, { ...cleared, key: name }, version));
				continue;
			}
			const isCursor = topic.startsWith(_CURSOR_CONTROL_PREFIX);
			const base = isCursor ? topic.slice(_CURSOR_CONTROL_PREFIX.length) : topic;
			if (!isCursor) _safePublish(inst.root, base + ':presence', 'leave', _versioned(inst.root, { key: name }, version));
			if (_surfaces.removeCursor) {
				cursors.push(_surfaces.removeCursor(inst.root, base, name).catch(() => {}));
				if (cursors.length >= 128) await Promise.all(cursors.splice(0));
			}
		}
	}
	if (!replies.some((reply) => reply instanceof Error)) bucket.reaping = null;
	await Promise.all(cursors);
}

/** @param {Instance} inst @param {Bucket} bucket @param {string} name @param {number} count @param {string} data @param {number} version */
function _announceRoom(inst, bucket, name, count, data, version) {
	const channel = bucket.channel;
	if (!channel) return;
	if (!count) return _safePublish(inst.root, channel, 'deleted', _versioned(inst.root, { topic: name }, version));
	let card;
	try { card = JSON.parse(data); } catch { return; }
	_safePublish(inst.root, channel, 'updated', _versioned(inst.root, { topic: name, args: card.args, count, meta: card.meta }, version));
}

/** @param {Instance} inst @param {string} topic @param {Function | null} hook @param {Reply} reply @param {string} previous */
function _announceOwner(inst, topic, hook, reply, previous) {
	const change = _ownerChangeOf(reply, previous, hook);
	if (!change || !_surfaces.emitOwner) return;
	try { _surfaces.emitOwner(inst.root, topic, _tenantOf(topic), change); } catch { /* best-effort */ }
}

/**
 * @param {Reply | null} reply @param {string} previous used when a repeated answer no longer names the former owner
 * @param {Function | null | undefined} hook
 */
export function _ownerChangeOf(reply, previous, hook) {
	if (!reply || !reply[1] || reply[1] === 'erased') return null;
	const former = String(reply[2] || (previous !== reply[0] && previous) || '');
	return { owner: reply[0] || null, previous: former || null, reason: String(reply[1]), version: Number(reply[3]), _hook: hook || null };
}

/** The onOwnerChange of a room this server uses. @param {any} platform @param {string} topic @returns {Function | null} */
export function _roomHook(platform, topic) {
	return _instanceFor(platform, false)?.buckets.get(_OWNER_KEY_PREFIX + topic)?.hook ?? null;
}

/** @param {string} wireTopic */
function _tenantOf(wireTopic) {
	if (_isSharedTopic(wireTopic) || !wireTopic.startsWith(_TENANT_TOPIC_NS)) return null;
	const end = wireTopic.indexOf('/', _TENANT_TOPIC_NS.length);
	return end > _TENANT_TOPIC_NS.length ? wireTopic.slice(_TENANT_TOPIC_NS.length, end) : null;
}

/**
 * Give a frame the version of the change it reports, when this server takes it
 * off again before its own viewers see it.
 * @template {Record<string, any>} T
 * @param {any} platform @param {T} data @param {number | undefined} version
 * @param {'__roomVersion' | '__fieldVersion'} [name] the second for a change Redis does not count @returns {T}
 */
export function _versioned(platform, data, version, name = '__roomVersion') {
	return version && platform && _isOrdered(_platformRoot(platform) ?? platform) ? { ...data, [name]: Number(version) } : data;
}

/** @param {any} platform @param {string} topic @param {string} event @param {any} data */
function _safePublish(platform, topic, event, data) {
	if (typeof platform?.publish !== 'function') return;
	try { _platformPublish(platform, topic, event, data, UNSEQUENCED); } catch { /* best-effort */ }
}

// Watching ---------------------------------------------------------------

/**
 * Keep a surface that this server shows up to date, also without a member here.
 * @param {any} platform @param {Kind} kind @param {string} topic
 * @param {{ channel?: string, hasPredicate?: boolean, isSticky?: Function | null, hook?: Function | null }} [opts]
 */
export function _watchRoom(platform, kind, topic, opts = {}) {
	const inst = _instanceFor(platform);
	if (!inst || inst.closing) return;
	const bucket = _bucket(inst, kind, topic);
	bucket.watched = true;
	_describe(bucket, opts);
}

/** @param {Bucket} bucket */
function _hasViewers({ kind, topic, channel }) {
	if (kind === 'rooms') return Boolean(_topicWsCounts.get(channel)?.size);
	const base = topic.startsWith(_CURSOR_CONTROL_PREFIX) ? topic.slice(_CURSOR_CONTROL_PREFIX.length) : topic;
	return Boolean(_topicWsCounts.get(base)?.size || _topicWsCounts.get(base + ':' + kind)?.size || _topicWsCounts.get(base + ':cursors')?.size);
}

/**
 * Read a surface without the shares of dead servers. `read` gets the Redis
 * client and the key and returns the @ and + fields next to its value.
 * @template T
 * @param {any} platform @param {Kind} kind @param {string} topic
 * @param {(redis: any, hash: string) => Promise<{ index: string | null | undefined, changes: string | null | undefined, value: T }>} read
 * @param {{ hook?: Function | null, channel?: string, hasPredicate?: boolean }} [opts]
 * @returns {Promise<T>}
 */
export async function _readRoom(platform, kind, topic, read, opts = {}) {
	const inst = _instanceFor(platform);
	if (!inst) throw new Error('Room storage unavailable');
	const { redis, key } = inst.store;
	const hash = key(_KEY_PREFIX[kind] + topic);
	const shown = inst.buckets.get(_KEY_PREFIX[kind] + topic);
	const fresh = shown?.seen === null;
	if (fresh) _takeDelivered(inst.root, _frameTopic(shown));
	const first = await read(redis, hash);
	if (fresh) shown.seen ??= Number(first.changes) || 0;
	const ids = first.index ? Object.keys(JSON.parse(first.index)) : [];
	if (inst.closing || ids.every((id) => _isAlive(inst, id))) return first.value;
	// Reading does not keep the surface, so a view that only asks once leaves
	// nothing behind.
	const known = inst.buckets.get(_KEY_PREFIX[kind] + topic);
	const bucket = known ?? _bucket(inst, kind, topic);
	_describe(bucket, opts);
	try { await _sweepIndexed(inst, [bucket], [first.index]); }
	finally { if (!known && !bucket.rows.size && !bucket.watched && !bucket.reaping) _dropBucket(inst, bucket); }
	return (await read(redis, hash)).value;
}

// Timers and recovery ----------------------------------------------------

/** @param {Instance} inst */
function _start(inst) {
	if (inst.closing) return;
	_active.add(inst);
	if (inst.timer) return;
	inst.timer = setIntervalTimer(() => { _tick(inst).catch(() => {}); }, _timing.tickMs);
	inst.timer?.unref?.();
}

/** @param {Instance} inst */
function _stop(inst) {
	if (inst.timer) { clearIntervalTimer(inst.timer); inst.timer = null; }
	if (inst.retryTimer) { clearTimer(inst.retryTimer); inst.retryTimer = null; }
	_active.delete(inst);
}

/** @param {Instance} inst */
async function _tick(inst) {
	if (inst.closing || inst.renewing) return;
	inst.renewing = true;
	try {
		_instanceFor(inst.root);
		for (const bucket of inst.buckets.values()) {
			if (bucket.watched && !_hasViewers(bucket)) bucket.watched = false;
			if (!bucket.watched && !bucket.rows.size && !bucket.reaping) _dropBucket(inst, bucket);
		}
		if (!inst.buckets.size && !inst.queue.length && !inst.transfers.size && !inst.announced.size) {
			_stop(inst);
			if (inst.leased) {
				const drop = _lease(inst, 'drop');
				inst.leased = false;
				inst.id = randomUuid();
				await drop;
			}
			return;
		}
		const holds = inst.leased || [...inst.buckets.values()].some((bucket) => bucket.rows.size > 0);
		await _lease(inst, !holds ? 'read' : inst.leased ? 'renew' : 'open');
	} catch {
		_retrySoon(inst);
		return;
	} finally {
		inst.renewing = false;
	}
	// This can take longer than the lease lasts, so the ticks go on meanwhile.
	if (inst.working) return;
	inst.working = true;
	try {
		if (inst.dirty.size || inst.transfers.size || inst.announced.size) await _recover(inst);
		if (!inst.dirty.size) inst.former.clear();
		const { died } = inst;
		inst.died = false;
		await _check(inst, died);
	} catch {
		_retrySoon(inst);
	} finally {
		inst.working = false;
	}
}

/**
 * Compare the buckets that are due with what Redis has. A part of Redis can
 * lose a room while our lease is on another part and stays.
 * @param {Instance} inst @param {boolean} all
 */
async function _check(inst, all) {
	const { redis, key } = inst.store;
	const now = wallEpoch();
	const due = [];
	for (const bucket of inst.buckets.values()) {
		const early = bucket.checkAt > now + _timing.repairMs * 2;
		const late = bucket.checkAt <= now || early;
		if (!all && !late) continue;
		if (late) bucket.checkAt = now + _timing.repairMs;
		due.push(bucket);
	}
	if (!due.length) return;
	const commands = [];
	const held = due.map((bucket) => {
		let low = 0, high = 0;
		for (const row of bucket.rows.values()) { low += row.low; high += row.high; }
		commands.push(['hmget', key(bucket.name), '@', '+', 'e']);
		return { low, high };
	});
	// Selection and locks are no public fields, so look whether a forget store has
	// deleted the member they belong to.
	const holders = due.filter(({ kind }) => kind === 'presence').flatMap((bucket) => {
		const rows = [...bucket.rows.values()].filter((row) => row.confirmed && row.fields && row.fields().json !== '{}');
		if (rows.length) commands.push(['hmget', key(bucket.name), ...rows.map((row) => 'c:' + row.key)]);
		return rows.length ? [{ bucket, rows }] : [];
	});
	const refresh = due.filter((bucket) => bucket.expireAt <= now || bucket.expireAt > now + _REFRESH_TTL_MS);
	for (const bucket of refresh) commands.push(_roomCommand(inst, bucket, 'keep'));
	const id = inst.id;
	const replies = await _run(redis, commands);
	try { _throwFirst(replies); }
	catch (error) {
		for (const bucket of due) bucket.checkAt = _nextCheck(inst, now);
		throw error;
	}
	for (const bucket of refresh) bucket.expireAt = now + _REFRESH_TTL_MS;
	if (id !== inst.id) return;
	const indices = due.map((_, i) => replies[i][0]);
	const erased = holders.map(({ bucket, rows }, i) => {
		const gone = rows.filter((row, n) => replies[due.length + i][n] === null && row.confirmed && bucket.rows.get(row.key) === row);
		return gone.length ? _roomCommand(inst, bucket, 'reap', id, 0, '{}', 0, ...gone.map((row) => _shareField(row.key) + row.key)) : null;
	}).filter((command) => command !== null);
	if (erased.length) _throwFirst(await _run(redis, erased));
	for (let i = 0; i < due.length; i++) _countChanges(inst, due[i], Number(replies[i][1]) || 0);
	await _each(due.filter((_, i) => {
		const stored = indices[i] ? JSON.parse(indices[i])[id] ?? 0 : 0;
		return stored < held[i].low || stored > held[i].high;
	}), (bucket) => _compare(inst, bucket));
	if (all && inst.root.replay) due.forEach((bucket, i) => { if (bucket.kind === 'owner') _checkReplay(inst, bucket, replies[i][2]); });
	await _sweepIndexed(inst, due, indices);
	if (inst.dirty.size || inst.signal.size || inst.reload.size || inst.announced.size) await _recover(inst);
}

/**
 * A dead server may not have announced its last change of host, and the replay
 * buffer then ends with the one before. Announce the host again.
 * @param {Instance} inst @param {Bucket} bucket @param {string | null | undefined} changes the e field
 */
function _checkReplay(inst, bucket, changes) {
	const [last] = Object.entries(changes ? JSON.parse(changes) : {}).sort((a, b) => b[1][2] - a[1][2]);
	if (!last || _isAlive(inst, last[0]) || inst.announced.has(bucket.topic)) return;
	if (last[1][2] > inst.redisTime - 2 * _timing.leaseMs) inst.announced.set(bucket.topic, undefined);
}

/**
 * A server can die between a change and its announcement, and the bus can lose
 * one. Load the room again when changes are missing in two looks, a tick apart:
 * after the first one they may still be on their way.
 * @param {Instance} inst @param {Bucket} bucket @param {number} counted
 */
function _countChanges(inst, bucket, counted) {
	const topic = _frameTopic(bucket);
	// Owner changes that go through the replay buffer are ordered there.
	const looks = topic && _isOrdered(inst.root) && _topicWsCounts.get(topic)?.size && !(bucket.kind === 'owner' && inst.root.replay);
	if (!looks) { bucket.seen = null; bucket.behind = false; return; }
	const delivered = _takeDelivered(inst.root, topic);
	bucket.seen = bucket.seen === null ? counted : bucket.seen + delivered;
	if (bucket.seen >= counted) {
		bucket.behind = false;
		// More than there are, with nothing new on its way: one came twice.
		if (counted === bucket.counted) bucket.seen = counted;
	} else if (bucket.behind) {
		bucket.behind = false;
		inst.reload.add(bucket);
	} else {
		bucket.behind = true;
		bucket.checkAt = wallEpoch() + _timing.tickMs;
	}
	bucket.counted = counted;
}

/**
 * The sum Redis has for us is not ours. Find the shares that differ: a part of
 * Redis was lost, or a write from a lost connection arrived after newer ones.
 * @param {Instance} inst @param {Bucket} bucket
 */
async function _compare(inst, bucket) {
	const { redis, key } = inst.store;
	const { id } = inst;
	const held = new Map();
	for (const row of bucket.rows.values()) held.set(_shareField(row.key), { row, op: row.confirmed && !row.busy ? row.op : 0 });
	const [all] = _throwFirst(await _run(redis, [['hgetall', key(bucket.name)]]));
	if (id !== inst.id) return;
	const mine = new Map();
	for (const field of Object.keys(all)) {
		const count = field.startsWith('v:') ? JSON.parse(all[field])[id] : 0;
		if (count) mine.set(field, count);
	}
	for (const [share, { row, op }] of held) {
		if (row.op === op && row.confirmed && (mine.get(share) ?? 0) !== row.count) _restoreRow(inst, row);
		mine.delete(share);
	}
	if (!mine.size) return;
	const counts = bucket.kind === 'owner' ? 'n:' : 'c:';
	for (const field of Object.keys(all)) {
		if (!field.startsWith(counts)) continue;
		const name = field.slice(2), share = _shareField(name), count = mine.get(share);
		if (!count || !mine.delete(share) || bucket.rows.has(name)) continue;
		const row = _newRow(bucket, name);
		row.op = ++inst.ops;
		row.high = count;
		_restoreRow(inst, row);
	}
	// A forget store has deleted the public fields of these.
	if (mine.size) _throwFirst(await _run(redis, [_roomCommand(inst, bucket, 'reap', id, 0, '{}', 0, ...mine.keys())]));
}

/** @param {Instance} inst */
function _retrySoon(inst) {
	if (inst.closing || inst.retryTimer) return;
	_start(inst);
	const delay = Math.min(_timing.retryMaxMs, _timing.retryMs * (1 << Math.min(inst.attempts, 4)));
	inst.retryTimer = setTimer(() => {
		inst.retryTimer = null;
		_recover(inst).catch(() => {});
	}, delay);
	inst.retryTimer?.unref?.();
}

/** @param {Instance} inst */
function _recover(inst) {
	return inst.recovering ??= _recoverOnce(inst).finally(() => { inst.recovering = null; });
}

/** @param {Instance} inst */
async function _recoverOnce(inst) {
	if (inst.closing) return;
	try {
		for (let again = inst.dirty.size > 0; again;) {
			again = false;
			await _ensureLease(inst);
			const pending = [];
			for (const row of inst.dirty) {
				// A row whose write began under the old lease needs another one.
				if (row.busy) again = true;
				pending.push(new Promise((resolve) => { row.waiting.push(resolve); if (!row.busy) _enqueue(inst, row); }));
			}
			await Promise.all(pending);
		}
		if (inst.dirty.size) throw new Error('Room memberships are not stored yet');
		const transfers = [...inst.transfers];
		const made = _throwFirst(await _run(inst.store.redis, transfers.map((transfer) => _transferCommand(inst, transfer, true))));
		transfers.forEach((transfer, i) => {
			inst.transfers.delete(transfer);
			_announceOwner(inst, transfer.topic, transfer.hook, made[i], transfer.from);
		});
		const unfinished = [...inst.buckets.values()].filter((bucket) => bucket.reaping);
		if (unfinished.length) await _sweep(inst, unfinished);
		for (const bucket of [...inst.signal]) {
			inst.signal.delete(bucket);
			_askForReload(inst, bucket);
		}
		await _each([...inst.announced], ([topic, owner]) => _settleOwner(inst, topic, owner));
		await _each([...inst.reload], async (bucket) => {
			inst.reload.delete(bucket);
			if (await _reloadViews(inst, bucket)) return;
			inst.reload.add(bucket);
			throw new Error('Room could not be read');
		});
		inst.attempts = 0;
		inst.refusal = '';
	} catch (error) {
		_forgetLeft(inst);
		if (inst.attempts++ === 0) _reportOutage(inst.refusal ? new Error(inst.refusal) : error);
		_retrySoon(inst);
	}
}

/**
 * Redis may still list each of these people, so their last write has to wait. Of
 * a long outage with many visitors only the lease has to be remembered: under
 * the next one the old entries are those of a dead server.
 * @param {Instance} inst
 */
function _forgetLeft(inst) {
	const left = [...inst.dirty].filter((row) => row.count === 0);
	if (left.length <= _LEFT_MAX) return;
	for (const row of left) {
		inst.dirty.delete(row);
		row.bucket.rows.delete(row.key);
	}
	_changeLease(inst);
}

/**
 * The replay buffer has an order of its own, so the last frame can name an older
 * host. Whoever published looks again, and corrects it.
 * @param {any} platform @param {string} topic @param {string | null} owner the host that was announced
 */
export function _ownerAnnounced(platform, topic, owner) {
	const inst = platform?.replay ? _instanceFor(platform) : null;
	if (!inst || inst.closing) return;
	inst.announced.set(topic, owner);
	_retrySoon(inst);
}

/** @param {Instance} inst @param {string} topic @param {string | null | undefined} announced undefined when a dead server had to do it */
async function _settleOwner(inst, topic, announced) {
	const { value: { key: owner }, failed } = await _surfaces.readOwner(inst.root, topic);
	if (failed) throw new Error('Room could not be read');
	if (inst.announced.get(topic) !== announced) return;
	inst.announced.delete(topic);
	if (owner !== announced) _surfaces.emitOwner(inst.root, topic, _tenantOf(topic), { owner, previous: null, reason: null, _hook: null });
}

/** Once per outage. @param {unknown} error */
function _reportOutage(error) {
	const code = /^[A-Z]{2,20}\b/.exec(error instanceof Error ? error.message : '')?.[0];
	emitRuntimeFailure({
		component: 'server.room', event: 'room.store.failed', severity: 'warn',
		message: 'Redis did not take a change of a room. It is sent again until Redis takes it.',
		...(code && { attributes: { code } })
	}, { error });
}

/** The topic a surface's own frames go out on. @param {Bucket} bucket */
function _frameTopic({ kind, topic, channel }) {
	return kind === 'rooms' ? channel : topic.startsWith(_CURSOR_CONTROL_PREFIX) ? '' : topic + ':' + kind;
}

/** Every server loads the surface again for its own viewers. @param {Instance} inst @param {Bucket} bucket */
function _askForReload(inst, bucket) {
	const topic = _frameTopic(bucket);
	if (!topic) return;
	if (_isOrdered(inst.root)) _safePublish(inst.root, topic, RELOAD_EVENT, { __roomVersion: 1 });
	else inst.reload.add(bucket);
}

/** @param {Instance} inst @param {Bucket} bucket @returns {Promise<boolean>} */
async function _reloadViews(inst, bucket) {
	const topic = _frameTopic(bucket);
	if (!topic) return true;
	if (bucket.kind === 'rooms' && bucket.hasPredicate) {
		_recoverEnumChannel(inst.root, topic);
		return true;
	}
	const read = bucket.kind === 'presence' ? _surfaces.readPresence : bucket.kind === 'owner' ? _surfaces.readOwner : _surfaces.readRooms;
	_beginRoomSnapshot(inst.root, topic);
	bucket.seen = null;
	const { value, version, failed } = await read(inst.root, bucket.topic, bucket);
	const later = _endRoomSnapshot(inst.root, topic, failed ? null : version);
	if (failed) return false;
	// Too much went on in the room to put the list right. Take the next one.
	if (!later) { inst.reload.add(bucket); _retrySoon(inst); return true; }
	_publishRoomHere(inst.root, topic, bucket.kind === 'rooms' ? 'refreshed' : 'set', _withLater(bucket.kind, value, later));
	return true;
}

/** @param {Record<string, any>} entry @param {Record<string, any>} fields null clears one @returns {Record<string, any>} */
const _withFields = (entry, fields) => Object.fromEntries(Object.entries({ ...entry, ...fields }).filter(([name, value]) => (value !== null || name === 'data') && name !== '_p' && name !== '_n'));

/** Put what went out while a list was read into the list. @param {Kind} kind @param {any} value @param {Array<{ event: string, data: any }>} later */
function _withLater(kind, value, later) {
	if (!later.length) return value;
	if (kind === 'owner') return later[later.length - 1].data;
	const field = kind === 'presence' ? 'key' : 'topic';
	const rows = new Map(value.map((/** @type {any} */ row) => [row[field], row]));
	for (const { event, data } of later) {
		if (event === 'leave' || event === 'deleted') rows.delete(data[field]);
		else if (event !== 'update') rows.set(data[field], data);
		else if (rows.has(data[field])) rows.set(data[field], _withFields(rows.get(data[field]), data));
	}
	return [...rows.values()];
}

_onRoomReload((platform, topic) => {
	const inst = _instanceFor(platform, false);
	if (!inst || inst.closing) return;
	for (const kind of /** @type {Kind[]} */ (['presence', 'owner'])) {
		if (!topic.endsWith(':' + kind)) continue;
		const bucket = inst.buckets.get(_KEY_PREFIX[kind] + topic.slice(0, -kind.length - 1));
		if (bucket) { inst.reload.add(bucket); _retrySoon(inst); return; }
	}
	for (const bucket of inst.buckets.values()) {
		if (bucket.kind === 'rooms' && bucket.channel === topic) { inst.reload.add(bucket); _retrySoon(inst); }
	}
});

/**
 * A read failed: load the surface again for this server's viewers when Redis answers.
 * @param {any} platform @param {Kind} kind @param {string} topic
 * @param {{ channel?: string, hasPredicate?: boolean, isSticky?: Function | null, hook?: Function | null }} [opts]
 */
export function _reloadLater(platform, kind, topic, opts = {}) {
	const inst = _instanceFor(platform);
	if (!inst || inst.closing) return;
	_watchRoom(platform, kind, topic, opts);
	inst.reload.add(_bucket(inst, kind, topic));
	_retrySoon(inst);
}

// Shutdown ---------------------------------------------------------------

/** @param {any} platform */
export function _isRoomInstanceShuttingDown(platform) {
	return Boolean(_instanceFor(platform, false)?.closing);
}

/**
 * Stop refreshing the lease and let it end after the reconnect grace. Visitors
 * who come back on another server by then keep their place and the host role.
 * @param {any} [platform]
 */
export async function _shutdownRoomInstances(platform) {
	const targets = [..._active].filter((inst) => !platform || inst.root === platform
		|| Object.prototype.isPrototypeOf.call(inst.root, platform));
	await Promise.all(targets.map(async (inst) => {
		inst.closing = true;
		_stop(inst);
		for (const { kind, topic, rows } of inst.buckets.values()) {
			if (kind === 'rooms') continue;
			for (const key of rows.keys()) {
				const refKey = topic + '\0' + key;
				const ref = _presenceRef.get(refKey);
				if (!ref || _platformRoot(ref.platform) !== inst.root) continue;
				if (ref.timer) { clearTimer(ref.timer); ref.timer = null; }
				if (ref.count <= 0) {
					ref.gone = true;
					_presenceRef.delete(refKey);
				}
			}
		}
		if (!inst.leased) return;
		let timer;
		try {
			await Promise.race([
				_lease(inst, 'renew', _timing.shutdownMs),
				new Promise((resolve) => { timer = setTimer(resolve, _SHUTDOWN_REDIS_BUDGET_MS); timer?.unref?.(); })
			]);
		} catch { /* the lease then ends by itself */ }
		finally { if (timer) clearTimer(timer); }
	}));
}

// Tests ------------------------------------------------------------------

/** @internal @param {any} platform */
export function _getRoomInstanceIdForTests(platform) {
	return _instanceFor(platform, false)?.id ?? null;
}

/** Run one tick now, with every bucket due. @internal @param {any} platform */
export async function _tickRoomsForTests(platform) {
	const inst = _instanceFor(platform, false);
	if (!inst) return;
	for (const bucket of inst.buckets.values()) bucket.checkAt = 0;
	await _tick(inst);
	if (inst.retryTimer) { clearTimer(inst.retryTimer); inst.retryTimer = null; }
	await _recover(inst);
}

/** Stop timers and forget all state. Tests and HMR only. @internal */
export function _resetRoomInstancesForTests() {
	for (const inst of _active) _stop(inst);
	_active.clear();
	_instances = new WeakMap();
	_setRoomInstanceTimingForTests(null);
}
