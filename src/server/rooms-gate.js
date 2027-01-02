// @ts-check
import { _getCtxHelpers } from './ctx.js';
import { _isTenancyEnabled, _resolveTenant } from './tenant.js';
import { _IS_DEV } from './env.js';
import { LiveError } from './live-error.js';
import { types } from 'node:util';
import { monotonicNow, setTimer, clearTimer } from '../shared/runtime.js';
import { hasPlatformCapability } from './platform-contract.js';

// Predicate-based enumeration never uses the shared broadcast. Deltas retain
// channel order, while recipients of one delta authorize independently. A
// stalled predicate denies its recipient after the deadline; the unresolved
// callback still counts against its policy until it actually settles.
//
// Overflow retires that channel's queued work and asks only its active
// viewers for a fresh per-caller snapshot over the adapter's replay-gap
// channel. Other streams and the WebSocket remain usable.

/** @internal Fixed worker limits, exported only for bounded tests. */
export const _ENUM_GATE_LIMITS = Object.freeze({
	maxDeltas: 128,
	maxChannelDeltas: 32,
	maxDeltaBytes: 65536,
	maxRetainedBytes: 1048576,
	maxChannelBytes: 262144,
	maxPredicates: 64,
	maxQueuedPredicates: 1024,
	maxOwnerPredicates: 32,
	maxPredicateBytes: 1048576,
	maxSnapshots: 16,
	maxOwnerSnapshots: 4,
	maxTenantSnapshots: 8,
	maxSnapshotRooms: 1024,
	maxSnapshotBytes: 1048576,
	deltaTimeoutMs: 30000,
	predicateTimeoutMs: 5000
});

/** @type {Map<string, (ctx: any, room: any) => any>} */
export const _enumGates = new Map();
/** @type {Map<string, object>} Current policy identities, without old-generation history. */
const _enumGateOwners = new Map();
/** @type {Map<string, Set<any>>} Policy watches scoped to snapshots still running. */
const _snapshotWatches = new Map();
/** @type {WeakMap<object, Map<string, Set<string>>>} */
let _visByWs = new WeakMap();
/** @type {WeakMap<object, Map<string, { alive: boolean }>>} */
let _subscriptions = new WeakMap();
/** A closed socket can never be re-admitted by a late callback. */
const _retired = new WeakSet();
/** Clear the retired mark when `createTestEnv` reconnects a reused socket. */
export function _unretireEnumSocket(ws) {
	_retired.delete(ws);
}
/** @type {Map<string, any>} */
const _channels = new Map();
const _recovering = new Set();
/** @type {Map<string, { count: number, bytes: number }>} */
const _topicCharges = new Map();
/** @type {Set<any>} Live decisions using the shared worker pool. */
const _predicates = new Set();
/** @type {Set<any>} Recipient waits in admission order, without unbounded promises. */
const _waiting = new Set();
/** @type {Set<any>} Queued and active decisions. */
const _records = new Set();
/** @type {WeakMap<object, Set<any>>} */
const _byOwner = new WeakMap();
// Stranded application promises stay charged to the responsible predicate,
// without pinning a connection, roster, or the worker's shared permits.
/** @type {WeakMap<Function, { count: number, bytes: number, blocked: WeakSet<object> }>} */
const _policies = new WeakMap();
const _ownerSnapshots = new WeakMap();
const _tenantSnapshots = new Map();
const _rosterReads = new WeakMap();
/** One listener per parent signal, even when a delta has many recipients. */
const _parentWatches = new WeakMap();
let _deltaCount = 0, _deltaBytes = 0, _predicateBytes = 0;
let _snapshotBytes = 0;
let _snapshots = 0;
let _walkUnavailableWarned = false;
let _pumping = false;

/** @param {string} topic @param {(ctx: any, room: any) => any} predicate */
export function _registerEnumGate(topic, predicate) {
	const old = _enumGates.get(topic);
	if (old !== predicate) {
		_enumGateOwners.set(topic, {});
		const watches = _snapshotWatches.get(topic);
		if (watches) for (const watch of watches) if (watch.predicate !== predicate) watch.alive = false;
	}
	_enumGates.set(topic, predicate);
	if (old !== undefined && old !== predicate) {
		const channel = _channels.get(topic);
		if (channel) _recover(channel.platform, topic);
	}
}

/** @param {any} ws @param {string} topic */
function _subscription(ws, topic) {
	let topics = _subscriptions.get(ws);
	if (!topics) { topics = new Map(); _subscriptions.set(ws, topics); }
	let token = topics.get(topic);
	if (!token) { token = { alive: true }; topics.set(topic, token); }
	return token;
}

/** @param {any} ws @param {string} topic */
function _visFor(ws, topic) {
	let topics = _visByWs.get(ws);
	if (!topics) { topics = new Map(); _visByWs.set(ws, topics); }
	let shown = topics.get(topic);
	if (!shown) { shown = new Set(); topics.set(topic, shown); }
	return shown;
}

/**
 * Snapshot seeding is a union: a grant delivered while its loader waited must
 * remain known so a subsequent revoke can remove it.
 * @param {any} ws @param {string} topic @param {Iterable<string>} rooms
 */
export function _seedEnumVisibility(ws, topic, rooms) {
	if (_retired.has(ws)) return;
	_subscription(ws, topic);
	const shown = _visFor(ws, topic);
	for (const room of rooms) shown.add(room);
}

/**
 * Called before the ordinary unsubscribe/close drains. Only this subscription's
 * pending decisions are cancelled. Unresolved callbacks retain policy permits.
 * @param {any} ws @param {string} [topic]
 */
export function _releaseEnumVisibility(ws, topic) {
	const topics = _subscriptions.get(ws);
	if (topics) {
		if (topic === undefined) {
			for (const token of topics.values()) token.alive = false;
			_subscriptions.delete(ws);
		} else {
			const token = topics.get(topic);
			if (token) token.alive = false;
			topics.delete(topic);
			if (topics.size === 0) _subscriptions.delete(ws);
		}
	}
	const shown = _visByWs.get(ws);
	if (topic === undefined) _visByWs.delete(ws);
	else if (shown) { shown.delete(topic); if (shown.size === 0) _visByWs.delete(ws); }
	for (const pending of _records) {
		if (pending.ws === ws && (topic === undefined || pending.topic === topic)) _deny(pending);
	}
}

/** @internal A closed connection cannot reappear in a late platform walk. @param {any} ws */
export function _closeEnumVisibility(ws) {
	_retired.add(ws);
	_releaseEnumVisibility(ws);
}

/** @param {any} platform */
function _canWalk(platform) {
	try { if (hasPlatformCapability(platform, 'forEachSubscriber') && hasPlatformCapability(platform, 'send')) return true; } catch { return false; }
	if (_IS_DEV && !_walkUnavailableWarned) {
		_walkUnavailableWarned = true;
		try { console.warn('[svelte-realtime] live.room enumerable(ctx, room): this platform exposes no forEachSubscriber/send, so per-caller lobby deltas are dropped (snapshots still filter). To enable deltas, provide forEachSubscriber and send in the worker platform contract.\n  See: https://svti.me/rooms'); } catch {}
	}
	return false;
}

/**
 * Preserve the original authorization values. JSON projections may omit ACL
 * fields, so they are only used for delivery, after authorization. Application
 * getters and serializers keep their original receivers and trusted semantics.
 *
 * The charge bounds the captured own-data representation and wire JSON. It
 * cannot measure application closures, prototypes or external backing state.
 * @param {any} value
 */
function _copy(value) {
	try {
		const rawArgs = value.args;
		if (Array.isArray(rawArgs) && rawArgs.length > _ENUM_GATE_LIMITS.maxDeltaBytes / 8) return null;
		const args = Array.isArray(rawArgs) ? Object.freeze(Array.prototype.slice.call(rawArgs)) : rawArgs;
		const room = Object.freeze({ topic: value.topic, args, count: value.count, meta: value.meta });
		if (typeof room.topic !== 'string') return null;
		let policyBytes = 0, opaque = false;
		const charge = bytes => {
			policyBytes += bytes;
			if (policyBytes > _ENUM_GATE_LIMITS.maxDeltaBytes) throw null;
		};
		const seen = new Set(), pending = [];
		const capture = item => {
			if (typeof item === 'string') { charge(Buffer.byteLength(item, 'utf8') + 2); return; }
			if (!item || (typeof item !== 'object' && typeof item !== 'function')) { charge(8); return; }
			if (typeof item === 'function') { opaque = true; charge(32); return; }
			if (seen.has(item)) { charge(8); return; }
			// Do not run proxy traps before policy. An opaque card conservatively
			// takes a full representation allowance instead of probing its heap.
			if (types.isProxy(item) || types.isMap(item) || types.isSet(item) || types.isAnyArrayBuffer(item)) {
				opaque = true; charge(32); seen.add(item); return;
			}
			charge(32);
			seen.add(item); pending.push(item);
		};
		capture(room);
		while (pending.length) {
			const original = pending.pop();
			for (const key of Reflect.ownKeys(original)) {
				charge((typeof key === 'string' ? Buffer.byteLength(key, 'utf8') : 8) + 8);
				const descriptor = Object.getOwnPropertyDescriptor(original, key);
				if (!descriptor) throw null;
				if ('value' in descriptor) capture(descriptor.value);
				else charge(32);
			}
		}
		return { room, bytes: opaque ? _ENUM_GATE_LIMITS.maxDeltaBytes : policyBytes };
	} catch { return null; }
}

/** Only an authorized room needs a wire projection. @param {any} copy */
function _wire(copy) {
	if (copy.data) return copy;
	try {
		// A custom serializer can return a much larger projection. Stop traversal
		// before JSON.stringify constructs an unbounded output string.
		let projectedBytes = 0, root = true;
		const members = new WeakMap();
		const json = JSON.stringify(copy.room, function (key, item) {
			const array = Array.isArray(this), kind = typeof item;
			if (kind === 'undefined' || kind === 'function' || kind === 'symbol') {
				if (!array) return item;
			}
			if (root) root = false;
			else {
				const count = members.get(this) || 0;
				members.set(this, count + 1);
				if (count) projectedBytes++;
				if (!array) {
					if (Buffer.byteLength(key, 'utf8') > _ENUM_GATE_LIMITS.maxDeltaBytes) throw null;
					projectedBytes += Buffer.byteLength(JSON.stringify(key), 'utf8') + 1;
				}
			}
			let value = item;
			// Unbox once, as JSON.stringify would after its replacer, so custom
			// conversions are neither bypassed nor invoked again for accounting.
			if (types.isStringObject(item)) value = String(item);
			else if (types.isNumberObject(item)) value = +item;
			else if (types.isBooleanObject(item)) value = Boolean.prototype.valueOf.call(item);
			if (typeof value === 'bigint' || types.isBigIntObject(value)) throw null;
			if (value && typeof value === 'object') { members.set(value, 0); projectedBytes += 2; }
			else {
				if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > _ENUM_GATE_LIMITS.maxDeltaBytes) throw null;
				const token = kind === 'undefined' || kind === 'function' || kind === 'symbol' ? undefined : JSON.stringify(value);
				projectedBytes += token === undefined ? 4 : Buffer.byteLength(token, 'utf8');
			}
			if (projectedBytes > _ENUM_GATE_LIMITS.maxDeltaBytes) throw null;
			return value;
		});
		if (json === undefined) return null;
		const wireBytes = Buffer.byteLength(json, 'utf8');
		if (wireBytes > _ENUM_GATE_LIMITS.maxDeltaBytes) return null;
		const data = JSON.parse(json);
		if (!data || data.topic !== copy.room.topic) return null;
		const stack = [data];
		while (stack.length) {
			const item = stack.pop();
			if (item && typeof item === 'object') {
				Object.freeze(item);
				for (const key of Object.keys(item)) stack.push(item[key]);
			}
		}
		copy.data = data; copy.wireBytes = wireBytes;
		return copy;
	} catch { return null; }
}

/** @param {any} job @param {number} bytes */
function _charge(job, bytes) {
	job.bytes += bytes;
	job.account.bytes += bytes;
	_deltaBytes += bytes;
}

/** @param {any} job */
function _releaseJob(job) {
	if (job.released) return;
	job.released = true;
	_deltaCount--;
	_charge(job, -job.bytes);
	if (--job.account.count === 0) _topicCharges.delete(job.topic);
}

/** @param {any} channel */
function _cancelChannel(channel) {
	channel.cancelled = true;
	if (_channels.get(channel.topic) === channel) _channels.delete(channel.topic);
	for (const job of channel.queue) if (!job.preparing) _releaseJob(job);
	channel.queue.length = 0;
	channel.controller.abort();
}

/** @param {any} platform @param {string} topic @param {any} ws @param {boolean} [member] */
function _requestSnapshot(platform, topic, ws, member = false) {
	if (_retired.has(ws) || (!member && !_stillSubscribed(platform, topic, ws))) return;
	try { platform.send(ws, '__replay:' + topic, 'gap', { lost: 1, jitterMs: 1000 }); } catch {}
}

/** @param {any} platform @param {string} topic */
export function _recoverEnumChannel(platform, topic) {
	_recover(platform, topic);
}

/** @param {any} platform @param {string} topic */
function _recover(platform, topic) {
	if (_recovering.has(topic)) return;
	_recovering.add(topic);
	try {
		const channel = _channels.get(topic);
		const platforms = new Set([platform]);
		if (channel) {
			if (channel.active) platforms.add(channel.active.platform);
			for (const job of channel.queue) platforms.add(job.platform);
			_cancelChannel(channel);
		}
		for (const current of platforms) {
			try { current.forEachSubscriber(topic, ws => _requestSnapshot(current, topic, ws, true)); } catch {}
		}
	} finally { _recovering.delete(topic); }
}

/** @param {any} platform @param {string} topic @param {string} event @param {any} data */
export function _enumGateIntercept(platform, topic, event, data) {
	const predicate = _enumGates.get(topic);
	if (predicate === undefined) return false;
	if (!_canWalk(platform) || _recovering.has(topic)) return true;
	if (typeof event !== 'string') { _recover(platform, topic); return true; }
	let channel = _channels.get(topic);
	const envelopeBytes = Buffer.byteLength(topic, 'utf8') + Buffer.byteLength(event, 'utf8');
	const reservedBytes = envelopeBytes + _ENUM_GATE_LIMITS.maxDeltaBytes;
	let account = _topicCharges.get(topic);
	if (_deltaCount >= _ENUM_GATE_LIMITS.maxDeltas || (account?.count ?? 0) >= _ENUM_GATE_LIMITS.maxChannelDeltas
		|| (account?.bytes ?? 0) + reservedBytes > _ENUM_GATE_LIMITS.maxChannelBytes
		|| _deltaBytes + reservedBytes > _ENUM_GATE_LIMITS.maxRetainedBytes) {
		_recover(platform, topic);
		return true;
	}
	if (!channel) {
		channel = { topic, platform, queue: [], active: null, cancelled: false, controller: new AbortController() };
		_channels.set(topic, channel);
	}
	// Reserve a position and the maximum capture size before calling any
	// application accessor. A nested publish cannot overtake this job or
	// evade the budget while its predecessor is still being prepared.
	if (!account) { account = { count: 0, bytes: 0 }; _topicCharges.set(topic, account); }
	const job = { platform, predicate, topic, event, copy: null, account, bytes: 0, preparing: true, released: false, until: 0 };
	_deltaCount++;
	account.count++;
	_charge(job, reservedBytes);
	channel.queue.push(job);
	let admitted = false;
	try {
		job.until = monotonicNow() + _ENUM_GATE_LIMITS.deltaTimeoutMs;
		const copy = _copy(data);
		if (channel.cancelled) return true;
		if (!copy || _enumGates.get(topic) !== predicate) { _recover(platform, topic); return true; }
		job.copy = copy;
		_charge(job, copy.bytes + envelopeBytes - reservedBytes);
		admitted = true;
	} catch {
		_recover(platform, topic);
	} finally {
		job.preparing = false;
		if (!admitted) _releaseJob(job);
	}
	if (admitted && !channel.active) _drain(channel);
	return true;
}

/** @param {any} platform @param {Array<{topic: string, event: string, data: any, options?: any}>} batch
 * @param {((data: any) => any) | null} [resolve] */
export function _enumGateInterceptBatch(platform, batch, resolve = null) {
	let rest = null;
	for (let i = 0; i < batch.length; i++) {
		const item = batch[i];
		if (item && typeof item.topic === 'string' && _enumGates.has(item.topic)) {
			if (rest === null) rest = batch.slice(0, i);
			_enumGateIntercept(platform, item.topic, item.event, resolve ? resolve(item.data) : item.data);
		} else if (rest !== null) rest.push(item);
	}
	return rest === null ? batch : rest;
}

/** @param {any} channel */
function _drain(channel) {
	if (channel.cancelled) return;
	const first = channel.queue[0];
	if (first?.preparing) return;
	const job = channel.queue.shift();
	if (!job) { if (_channels.get(channel.topic) === channel) _channels.delete(channel.topic); return; }
	if (monotonicNow() >= job.until) { _releaseJob(job); _recover(channel.platform, channel.topic); return; }
	channel.active = job;
	const done = () => { _releaseJob(job); channel.active = null; _drain(channel); };
	const pending = _deliver(channel, job);
	if (pending) pending.then(done, done); else done();
}

/** @param {any} record */
function _releasePredicate(record, detached = false) {
	if (!detached && record.permit) {
		record.permit.count--;
		record.permit.bytes -= record.bytes;
		if (record.detachedOwner) {
			const owner = record.detachedOwner.deref();
			if (owner) record.permit.blocked.delete(owner);
		}
		record.permit = null;
	}
	if (!_records.delete(record)) return;
	if (record.state === 'active') _predicates.delete(record);
	else _waiting.delete(record);
	_predicateBytes -= record.bytes;
	// Reuse the empty set on the next delta. Its weak key follows the socket.
	_byOwner.get(record.owner)?.delete(record);
	if (detached) {
		record.ctx = null; record.room = null; record.predicate = null;
		record.ws = null; record.owner = null; record.policy = null;
		record.busy = null; record.decision = null;
		record.parent = null; record.valid = null; record.onTimeout = null;
	}
	record.state = 'done';
}

/** @param {any} record @param {any} allowed */
function _finishDecision(record, allowed) {
	const resolve = record.resolve;
	if (!resolve) return;
	// A promise can settle after the deadline but before its timer runs.
	if (!record.abandoned && monotonicNow() >= record.until) {
		_expire(record);
		return;
	}
	const valid = record.valid;
	record.resolve = null; record.valid = null; record.onTimeout = null;
	if (record.timer !== null) clearTimer(record.timer);
	record.timer = null;
	if (record.parent) {
		const watch = _parentWatches.get(record.parent);
		if (watch) {
			watch.records.delete(record);
			if (watch.records.size === 0) {
				try { record.parent.removeEventListener('abort', watch.abort); } catch {}
				_parentWatches.delete(record.parent);
			}
		}
	}
	record.parent = null;
	let ok = false;
	try { ok = !!allowed && !record.controller.signal.aborted && valid(); } catch {}
	resolve(ok);
}

/** @param {any} record */
function _deny(record) {
	if (record.abandoned || record.state === 'done') return;
	record.abandoned = true;
	if (record.permit) {
		record.permit.blocked.add(record.owner);
		record.detachedOwner = new WeakRef(record.owner);
	}
	try { record.controller.abort(); } catch {}
	_finishDecision(record, false);
	_releasePredicate(record, true);
	_pump();
}

/** A recipient that never reached authorization needs a fresh snapshot. @param {any} record */
function _expire(record) {
	const timedOut = record.onTimeout;
	record.onTimeout = null;
	if (timedOut) timedOut();
	if (record.busy && !record.snapshot) { try { record.busy(); } catch {} }
	_deny(record);
}

/** @param {any} owner @param {any} policy */
function _runningOwner(owner, policy) {
	const records = _byOwner.get(owner);
	if (records) for (const record of records) if (record.state === 'active' && record.policy === policy) return true;
	return false;
}

/** @param {any} record */
function _waitDecision(record) {
	if (record.decision) return record.decision;
	record.decision = new Promise(resolve => { record.resolve = resolve; });
	if (record.parent) {
		let watch = _parentWatches.get(record.parent);
		if (!watch) {
			watch = { records: new Set(), abort: null };
			const watched = watch;
			const abort = () => { for (const pending of watched.records) _deny(pending); };
			watch.abort = abort;
			_parentWatches.set(record.parent, watch);
			record.parent.addEventListener('abort', watch.abort, { once: true });
		}
		watch.records.add(record);
	}
	record.timer = setTimer(() => _expire(record), Math.max(0, record.until - monotonicNow()));
	return record.decision;
}

/** @param {any} record @returns {boolean | Promise<boolean>} */
function _startPredicate(record) {
	if (record.decision) _waiting.delete(record);
	let permit = _policies.get(record.policy);
	if (!permit) {
		permit = { count: 0, bytes: 0, blocked: new WeakSet() };
		_policies.set(record.policy, permit);
	}
	if (permit.blocked.has(record.owner) || permit.count >= _ENUM_GATE_LIMITS.maxPredicates ||
		permit.bytes + record.bytes > _ENUM_GATE_LIMITS.maxPredicateBytes) {
		try {
			if (record.decision && record.snapshot) record.onTimeout?.();
			else record.busy();
		} finally { _deny(record); }
		return false;
	}
	record.permit = permit;
	permit.count++;
	permit.bytes += record.bytes;
	record.state = 'active'; _predicates.add(record);
	const { ctx, room, predicate } = record;
	record.ctx = null; record.room = null; record.predicate = null;
	let result;
	try {
		result = predicate({ ...ctx, abortSignal: record.controller.signal }, room);
		if (!result || typeof result.then !== 'function') {
			if (!record.abandoned && monotonicNow() >= record.until) _expire(record);
			const allowed = !!result && !record.abandoned && !record.parent?.aborted && record.valid();
			if (record.decision) _finishDecision(record, allowed);
			_releasePredicate(record);
			if (_waiting.size) _pump();
			return allowed;
		}
	} catch {
		_finishDecision(record, false);
		_releasePredicate(record);
		_pump();
		return false;
	}
	const decision = record.abandoned ? false : _waitDecision(record);
	Promise.resolve(result).then(value => {
		_finishDecision(record, value); _releasePredicate(record); _pump();
	}, () => { _finishDecision(record, false); _releasePredicate(record); _pump(); });
	if (record.parent?.aborted || !record.valid || !record.valid()) _deny(record);
	return decision;
}

/** Start bounded recipient waits as real callback permits become available. */
function _pump() {
	if (_pumping) return;
	_pumping = true;
	try {
		for (const record of _waiting) {
			if (_predicates.size >= _ENUM_GATE_LIMITS.maxPredicates) break;
			if (record.parent?.aborted || !record.valid()) { _deny(record); continue; }
			if (monotonicNow() >= record.until) { _expire(record); continue; }
			if (!_runningOwner(record.owner, record.policy)) _startPredicate(record);
		}
	} finally { _pumping = false; }
}

/**
 * A timed-out callback is not replaced by another callback for its owner.
 * Its settlement handlers retain only the small permit record, not a channel
 * queue, room card, snapshot array or delivery continuation.
 * @param {(ctx: any, room: any) => any} predicate @param {any} ctx
 * @param {any} room @param {number} bytes @param {string} topic
 * @param {AbortSignal | undefined} parent @param {number} until
 * @param {() => boolean} valid @param {() => void} busy @param {boolean} [snapshot]
 * @param {(() => void) | null} [onTimeout]
 * @returns {boolean | Promise<boolean>}
 */
function _check(predicate, ctx, room, bytes, topic, parent, until, valid, busy, snapshot = false, onTimeout = null) {
	const owner = ctx.ws || ctx;
	if (parent?.aborted || !valid()) return false;
	if (monotonicNow() >= until) { busy(); return false; }
	let owned = _byOwner.get(owner);
	const start = _predicates.size < _ENUM_GATE_LIMITS.maxPredicates && !_runningOwner(owner, predicate);
	if ((!start && _waiting.size >= _ENUM_GATE_LIMITS.maxQueuedPredicates) || (owned && owned.size >= _ENUM_GATE_LIMITS.maxOwnerPredicates)
		|| _predicateBytes + bytes > _ENUM_GATE_LIMITS.maxPredicateBytes) { busy(); return false; }
	const record = { owner, ws: ctx.ws, topic, bytes, ctx, room, predicate, policy: predicate, controller: new AbortController(), timer: null,
		parent, resolve: null, valid, until, busy, onTimeout, snapshot, decision: null, state: 'queued', abandoned: false, permit: null, detachedOwner: null };
	_records.add(record); _predicateBytes += bytes;
	if (!owned) { owned = new Set(); _byOwner.set(owner, owned); }
	owned.add(record);
	if (start) return _startPredicate(record);
	_waiting.add(record);
	return _waitDecision(record);
}

/** @param {any} platform @param {string} topic @param {any} ws */
function _stillSubscribed(platform, topic, ws) {
	if (_retired.has(ws)) return false;
	try {
		if (typeof ws.isSubscribed === 'function') return ws.isSubscribed(topic);
		let found = false;
		platform.forEachSubscriber(topic, current => { if (current === ws) found = true; });
		return found;
	} catch { return false; }
}

/** @param {any} channel @param {any} job @returns {void | Promise<void>} */
function _deliver(channel, job) {
	try {
		const { platform, predicate, topic, event, copy } = job;
		const { room } = copy;
		const roomTopic = room.topic;
		const wire = () => {
			if (!copy.data) {
				const reservedBytes = _ENUM_GATE_LIMITS.maxDeltaBytes;
				if (job.account.bytes + reservedBytes > _ENUM_GATE_LIMITS.maxChannelBytes || _deltaBytes + reservedBytes > _ENUM_GATE_LIMITS.maxRetainedBytes) {
					_recover(platform, topic);
					return null;
				}
				_charge(job, reservedBytes);
				const projected = _wire(copy);
				if (channel.cancelled) return null;
				if (!projected || copy.wireBytes + Buffer.byteLength(topic, 'utf8') + Buffer.byteLength(event, 'utf8') > reservedBytes) {
					_recover(platform, topic);
					return null;
				}
				_charge(job, copy.wireBytes - reservedBytes);
			}
			return copy.data;
		};
		const helpers = _getCtxHelpers(platform);
		const until = Math.min(job.until, monotonicNow() + _ENUM_GATE_LIMITS.predicateTimeoutMs);
		const waits = [];
		platform.forEachSubscriber(topic, (ws, user) => {
			if (_retired.has(ws) || channel.cancelled) return;
			if (waits.length >= _ENUM_GATE_LIMITS.maxPredicates + _ENUM_GATE_LIMITS.maxQueuedPredicates) {
				_requestSnapshot(platform, topic, ws);
				return;
			}
			const token = _subscription(ws, topic);
			const valid = () => token.alive && !channel.cancelled && _enumGates.get(topic) === predicate && _stillSubscribed(platform, topic, ws);
			const send = allowed => {
				if (!valid()) return;
				const shown = _visFor(ws, topic);
				const sendOrRecover = (event, data) => {
					if (platform.send(ws, topic, event, data) === 2) _requestSnapshot(platform, topic, ws);
				};
				try {
					if (event === 'deleted') { if (shown.delete(roomTopic)) sendOrRecover('deleted', { topic: roomTopic }); }
					else if (allowed) {
						const data = wire();
						if (!data || !valid()) return;
						const first = !shown.has(roomTopic);
						shown.add(roomTopic);
						sendOrRecover(first ? 'created' : event, data);
					} else if (shown.delete(roomTopic)) sendOrRecover('deleted', { topic: roomTopic });
				} catch { _requestSnapshot(platform, topic, ws); }
			};
			if (event === 'deleted') { send(false); return; }
			try {
				const publish = (topic, event, data, options) => helpers.publish(topic, event, data, options, ws);
				const ctx = { user, ws, platform, publish, cursor: null, tenantId: _resolveTenant(user), _publishWire: publish };
				const result = _check(predicate, ctx, room, copy.bytes, topic, channel.controller.signal, until, valid, () => _requestSnapshot(platform, topic, ws));
				if (typeof result === 'boolean') send(result);
				else waits.push(result.then(send));
			} catch { send(false); }
		});
		if (waits.length) return Promise.all(waits).then(() => {}, () => { _recover(job.platform, job.topic); });
	} catch { _recover(job.platform, job.topic); }
}

/**
 * Snapshot filtering shares the callback permits and one five-second budget
 * for the whole caller's snapshot. Unchecked/timed-out rooms remain hidden.
 * @param {any} ctx @param {() => Promise<any[] | Map<any, any>>} readRooms
 * @param {(ctx: any, room: any) => any} predicate @param {string} topic
 * @param {boolean} seed Whether this caller holds a live room-list subscription
 */
export async function _filterEnumSnapshot(ctx, readRooms, predicate, topic, seed = true) {
	const owner = ctx.ws || ctx;
	const tenant = ctx.tenantId ?? null;
	const scoped = tenant !== null || _isTenancyEnabled();
	const held = _ownerSnapshots.get(owner) ?? 0;
	const tenantHeld = scoped ? _tenantSnapshots.get(tenant) ?? 0 : 0;
	if (held >= _ENUM_GATE_LIMITS.maxOwnerSnapshots || tenantHeld >= _ENUM_GATE_LIMITS.maxTenantSnapshots ||
		_snapshots >= _ENUM_GATE_LIMITS.maxSnapshots || _policies.get(predicate)?.blocked.has(owner)) {
		throw new LiveError('UNAVAILABLE', 'Room enumeration authorization is busy; retry');
	}
	_ownerSnapshots.set(owner, held + 1);
	if (scoped) _tenantSnapshots.set(tenant, tenantHeld + 1);
	_snapshots++;
	const watch = { predicate, alive: true };
	let watches = _snapshotWatches.get(topic);
	if (!watches) { watches = new Set(); _snapshotWatches.set(topic, watches); }
	watches.add(watch);
	try {
		const token = ctx.ws ? _subscription(ctx.ws, topic) : null;
		const valid = () => watch.alive && (!token || token.alive) && (!ctx.ws || !_retired.has(ctx.ws))
			&& (!_enumGates.has(topic) || _enumGates.get(topic) === predicate);
		let parent;
		try { parent = ctx.abortSignal; } catch { throw new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry'); }
		const until = monotonicNow() + _ENUM_GATE_LIMITS.predicateTimeoutMs;
		if (parent?.aborted || !valid()) throw new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry');
		// A stalled store must not strand the shared snapshot slot. The read
		// itself remains charged to this policy until it actually finishes.
		const reads = _rosterReads.get(predicate) ?? 0;
		if (reads >= _ENUM_GATE_LIMITS.maxSnapshots) throw new LiveError('UNAVAILABLE', 'Room enumeration authorization is busy; retry');
		_rosterReads.set(predicate, reads + 1);
		const roster = await _readRoster(predicate, readRooms, parent);
		if ((Array.isArray(roster) ? roster.length : roster.size) > _ENUM_GATE_LIMITS.maxSnapshotRooms) throw new LiveError('UNAVAILABLE', 'Room enumeration snapshot exceeds the supported size');
		const rooms = Array.isArray(roster) ? roster : Array.from(roster.values());
		const visible = [];
		let retained = 0, timedOut = false;
		const onTimeout = () => { timedOut = true; };
		try {
			for (const room of rooms) {
				if (timedOut || parent?.aborted || !valid() || monotonicNow() >= until) throw new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry');
				const reservedBytes = _ENUM_GATE_LIMITS.maxDeltaBytes;
				if (_snapshotBytes + reservedBytes > _ENUM_GATE_LIMITS.maxSnapshotBytes) throw new LiveError('UNAVAILABLE', 'Room enumeration snapshot exceeds the supported size');
				_snapshotBytes += reservedBytes; retained += reservedBytes;
				const copy = _copy(room);
				if (!copy) throw new LiveError('UNAVAILABLE', 'Room enumeration card exceeds the supported size');
				const result = _check(predicate, ctx, copy.room, copy.bytes, topic, parent, until, valid,
					() => { throw new LiveError('UNAVAILABLE', 'Room enumeration authorization is busy; retry'); }, true, onTimeout);
				const allowed = typeof result === 'boolean' ? result : await result;
				if (allowed) {
					if (!_wire(copy)) throw new LiveError('UNAVAILABLE', 'Room enumeration card exceeds the supported size');
					if (timedOut || parent?.aborted || !valid() || monotonicNow() >= until) throw new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry');
					const unused = reservedBytes - copy.wireBytes;
					_snapshotBytes -= unused; retained -= unused;
					visible.push(copy.data);
				} else {
					_snapshotBytes -= reservedBytes; retained -= reservedBytes;
				}
			}
			if (timedOut || parent?.aborted || !valid() || monotonicNow() >= until) throw new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry');
			if (seed && ctx.ws) _seedEnumVisibility(ctx.ws, topic, visible.map(room => room.topic));
			return visible;
		} finally { _snapshotBytes -= retained; }
	} finally {
		_snapshots--;
		const remaining = _ownerSnapshots.get(owner) - 1;
		if (remaining) _ownerSnapshots.set(owner, remaining);
		else _ownerSnapshots.delete(owner);
		if (scoped) {
			const left = _tenantSnapshots.get(tenant) - 1;
			if (left) _tenantSnapshots.set(tenant, left);
			else _tenantSnapshots.delete(tenant);
		}
		watches.delete(watch);
		if (watches.size === 0 && _snapshotWatches.get(topic) === watches) _snapshotWatches.delete(topic);
	}
}

/** @internal Test observation contains counts only, never application data. */
export function _enumGateStateForTests() {
	return { deltas: _deltaCount, deltaBytes: _deltaBytes, predicates: _predicates.size, queuedPredicates: _waiting.size, predicateBytes: _predicateBytes, snapshotBytes: _snapshotBytes, snapshots: _snapshots };
}

/** @param {Function} policy @param {Function} read @param {AbortSignal | undefined} signal */
function _readRoster(policy, read, signal) {
	const finish = () => _rosterReads.set(policy, _rosterReads.get(policy) - 1);
	let result;
	try { result = read(); }
	catch (error) { finish(); throw error; }
	return new Promise((resolve, reject) => {
		const timeout = () => {
			cleanup();
			reject(new LiveError('UNAVAILABLE', 'Room enumeration authorization did not complete; retry'));
		};
		const timer = setTimer(timeout, _ENUM_GATE_LIMITS.predicateTimeoutMs);
		const cleanup = () => {
			clearTimer(timer);
			signal?.removeEventListener('abort', timeout);
		};
		Promise.resolve(result).then(
			rooms => { finish(); cleanup(); resolve(rooms); },
			error => { finish(); cleanup(); reject(error); }
		);
		if (signal?.aborted) timeout();
		else signal?.addEventListener('abort', timeout, { once: true });
	});
}

/** @internal Cancel queued decisions when suites clear their registrations. */
export function _clearEnumGatesForTests() {
	_enumGates.clear();
	_enumGateOwners.clear();
	for (const watches of _snapshotWatches.values()) for (const watch of watches) watch.alive = false;
	_snapshotWatches.clear();
	for (const channel of _channels.values()) _cancelChannel(channel);
	for (const pending of _records) _deny(pending);
	_visByWs = new WeakMap(); _subscriptions = new WeakMap();
}
