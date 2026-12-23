// @ts-check
import { workerData } from 'node:worker_threads';
import { _roomStore } from './room-redis.js';
import { LiveError } from './live-error.js';
import { reportDeploymentFault } from './deployment-error.js';
import { _stripTenantTopic, _isSharedTopic, _stripSharedTopic } from './tenant.js';
import {
	_setMembership, _purgeMembership, _transferMembership, _readRoom, _roomHook, _ownerChangeOf, _versioned, _ownerAnnounced,
	_registerRoomSurfaces, _resetRoomInstancesForTests
} from './room-instances.js';

// Per-room owner role with deterministic succession.
//
// A room with `owner: true` tracks which member currently holds the owner
// role. The first member to join a room claims it; when the owner leaves
// (after the presence grace window), the role passes to the longest-joined
// remaining member; when the room empties, the role clears. Join order is
// the succession order: every member gets a monotonically increasing join
// sequence when it enters the room, and the successor is always the live
// member with the lowest sequence.
//
// Ownership is a property of the room, not of the cluster: it is distinct
// from cluster leadership (configureCron's leader), which elects one
// INSTANCE. The owner is one MEMBER, keyed by the same identity key
// presence uses (the authenticated user id, or a per-connection guest id).
// An authenticated owner therefore survives a reconnect inside the grace
// window; a guest owner does not survive a socket swap - its old identity
// leaves and succession runs, which is the correct self-healing behavior.
//
// Storage:
// - Single instance: a module-local Map (topic -> { owner, seq, members }).
// - Cluster (`platform.redis`): one Redis HASH per topic, key
//   `__live-room-owner:{topic}` with fields
//     'o'       -> current owner identity key
//     'q'       -> join-sequence allocator
//     'j:{key}' -> the member's join sequence
//     'n:{key}' -> number of replicas holding the identity
//   and the bookkeeping room-membership-script.js describes. One script
//   decides every transition, so exactly ONE replica gets each ownership
//   change as its reply. That replica publishes the handoff event and fires
//   the onOwnerChange hook, also when the reply came only on a repeated write.
//
// Determinism: no clock, no RNG, no timers. Sequences come from the local
// counter or Redis HINCRBY; the grace window is presence's (room.js owns
// the timer).

// First-joiner owner delivery, sequenced (not timed).
//
// The first-and-only member of an owner room claims ownership on its DATA
// stream subscribe (`_ownerOnJoin`), while the client's owner value comes from
// the paired `:owner` sub-stream subscribe. Those are two subscribes in one wire
// batch on one socket, resolved by two independent async chains; a value emitted
// off the data-join (a live publish, or a deferred unicast) can reach the socket
// BEFORE the client has registered the `:owner` topic store from that stream's
// subscribe response, and is then dropped - the pre-claim `null` snapshot wins.
// A timer cannot fix this: the subscribe response lags behind its own replay
// round-trips by a variable amount, so no fixed delay orders after it.
//
// The fix SEQUENCES the value into the subscribe response itself: a per-(socket,
// wire-topic) barrier is opened when the data-stream subscribe resolves its
// topic (dispatch, before that item awaits anything further; the paired
// loader's own shared-store read runs first, so the barrier is open by the
// time it looks), the data-join RESOLVES it with the claimed owner, and the
// `:owner` loader AWAITS it and returns that value as its snapshot. The client
// registers the store from a response that already carries the owner - there is
// no racing second frame. A `null` resolution (a late joiner that claimed
// nothing, a reconnect, a hook that threw) makes the loader read the shared
// store instead, so a non-first subscriber still sees the current owner.
//
// Determinism preserved: a plain resolved Promise, no clock/RNG/timer. Keyed in
// a WeakMap by the socket so a disconnect drops any unconsumed barrier for free.
/** @typedef {{ promise: Promise<any>, resolve: (v: any) => void, pending: number, admitted: boolean, settled: boolean }} ClaimSlot */
/** @type {WeakMap<any, Map<string, ClaimSlot>>} */
const _ownerClaimByWs = new WeakMap();

// Per-socket pre-topic admission gates opened synchronously by a room's
// data-stream subscribe before awaiting `__streamFilter` or `__gatePredicate`.
// Paired `:owner` and `:presence` loaders in the same parallel batch wait on
// this gate before reading `_ownerClaimByWs`, so an admitted join always opens
// its per-(ws, topic) claim barrier first while a refused, gated, or throwing
// join releases the gate in `finally` without running `topicFn` or allocating
// a per-topic slot.
/** @type {WeakMap<any, Set<{ promise: Promise<void>, resolve: () => void }>>} */
const _pendingClaimGatesByWs = new WeakMap();

/**
 * Open a per-socket pre-topic claim gate for an entering room data-stream.
 * @param {any} ws
 * @returns {{ promise: Promise<void>, resolve: () => void } | null}
 */
export function _claimGateBegin(ws) {
	if (!ws) return null;
	let set = _pendingClaimGatesByWs.get(ws);
	if (!set) { set = new Set(); _pendingClaimGatesByWs.set(ws, set); }
	let resolve = () => {};
	const promise = new Promise((r) => { resolve = r; });
	const gate = { promise, resolve };
	set.add(gate);
	return gate;
}

/**
 * Release a pre-topic claim gate (idempotent). Called right after opening the
 * per-(ws, topic) claim barriers on admission, or in `finally` on any early
 * exit or throw.
 * @param {any} ws
 * @param {{ promise: Promise<void>, resolve: () => void } | null} gate
 */
export function _claimGateEnd(ws, gate) {
	if (!ws || !gate) return;
	const set = _pendingClaimGatesByWs.get(ws);
	if (set) {
		set.delete(gate);
		if (set.size === 0) _pendingClaimGatesByWs.delete(ws);
	}
	gate.resolve();
}

// The same barrier machinery serves the `:presence` sub-stream's first-joiner
// self delivery: the data-join's presence acquire races the paired `:presence`
// loader inside one parallel subscribe batch (the acquire's shared-roster write
// - delayed further by the owner join's round-trips in an owner room - can land
// AFTER the loader's roster read), and the acquire's live 'join' can hit the
// socket before the client registers the `:presence` store, so the joiner never
// sees itself. Slots are keyed per (socket, wire data topic) with a `\0`
// namespace suffix separating the presence barrier from the owner barrier on
// the same topic (a validated wire topic contains no `\0`).
const _PRESENCE_CLAIM_NS = '\0presence';

function _claimBeginKey(ws, key) {
	if (!ws) return undefined;
	let m = _ownerClaimByWs.get(ws);
	if (!m) { m = new Map(); _ownerClaimByWs.set(ws, m); }
	let slot = m.get(key);
	if (!slot) {
		/** @type {(v: any) => void} */
		let resolve = () => {};
		const promise = new Promise((r) => { resolve = r; });
		slot = { promise, resolve, pending: 0, admitted: false, settled: false };
		m.set(key, slot);
	}
	slot.pending++;
	return slot;
}

/** @param {ClaimSlot | undefined} slot @param {any} value */
function _settleClaimSlot(slot, value) {
	if (slot && !slot.settled) {
		slot.settled = true;
		slot.resolve(value ?? null);
	}
}

function _claimResolveKey(ws, key, value) {
	_settleClaimSlot(_ownerClaimByWs.get(ws)?.get(key), value);
}

/** @param {any} ws @param {string} key @param {ClaimSlot} slot */
function _removeClaimSlot(ws, key, slot) {
	const m = _ownerClaimByWs.get(ws);
	if (m?.get(key) !== slot) return;
	m.delete(key);
	if (m.size === 0) _ownerClaimByWs.delete(ws);
}

/** @param {any} ws @param {string} key @param {ClaimSlot | undefined} slot @param {boolean} admitted */
function _finishClaimKey(ws, key, slot, admitted) {
	if (!slot) return;
	slot.admitted ||= admitted;
	if (--slot.pending === 0) {
		_settleClaimSlot(slot, null);
		if (!slot.admitted) _removeClaimSlot(ws, key, slot);
	}
}

async function _claimAwaitKey(ws, key) {
	for (;;) {
		const gates = ws ? _pendingClaimGatesByWs.get(ws) : undefined;
		if (!gates || gates.size === 0) break;
		await Promise.all([...gates].map((g) => g.promise));
	}
	const slot = _ownerClaimByWs.get(ws)?.get(key);
	if (!slot) return undefined;
	const value = await slot.promise;
	_removeClaimSlot(ws, key, slot);
	return value && value.key != null ? value : undefined;
}

/**
 * Reserve this data subscription's owner/presence claim slots. A concurrent
 * attempt for the same socket and room shares the slots until it settles.
 * @param {any} ws
 * @param {string} topic wire data topic
 * @param {boolean} owner
 * @param {boolean} presence
 */
export function _beginRoomClaims(ws, topic, owner, presence) {
	return {
		topic,
		owner: owner ? _claimBeginKey(ws, topic) : undefined,
		presence: presence ? _presenceClaimBegin(ws, topic) : undefined
	};
}

/** @param {any} ws @param {ReturnType<typeof _beginRoomClaims>} claims @param {boolean} admitted */
export function _finishRoomClaims(ws, { topic, owner, presence }, admitted) {
	_finishClaimKey(ws, topic, owner, admitted);
	_finishClaimKey(ws, topic + _PRESENCE_CLAIM_NS, presence, admitted);
}

/**
 * Resolve the barrier with the claimed owner (first write wins). The data-join
 * calls this with `{ key, reason }` after `_ownerOnJoin`. A late resolution
 * only applies when the subscription still has a claim slot to receive it.
 * @param {any} ws
 * @param {string} topic wire data topic
 * @param {{ key: string, reason: string } | null} value
 */
export function _ownerClaimResolve(ws, topic, value) {
	_claimResolveKey(ws, topic, value);
}

/**
 * The `:owner` loader's read: if a data-join for this socket+room is in flight
 * this batch (barrier opened), await its claimed owner and return it; otherwise
 * (a late/lone subscribe with no fresh claim) return undefined so the caller
 * reads the shared store. Consumes the barrier so a later resubscribe is clean.
 * @param {any} ws
 * @param {string} topic wire data topic
 * @returns {Promise<{ key: string, reason: string } | undefined>}
 */
export async function _ownerClaimAwait(ws, topic) {
	return _claimAwaitKey(ws, topic);
}

/**
 * Reserve the presence self-delivery barrier for a data-stream subscribe.
 * @param {any} ws
 * @param {string} topic wire data topic
 */
export function _presenceClaimBegin(ws, topic) {
	return _claimBeginKey(ws, topic + _PRESENCE_CLAIM_NS);
}

/**
 * Resolve the barrier with the joiner's own roster entry. The data-join calls
 * this with `{ key, data }` the moment the presence payload exists (before the
 * shared-roster acquire lands); dispatch calls it with `null` after the
 * subscribe hook as a settle, so an early-return/throw path never leaves the
 * `:presence` loader waiting.
 * @param {any} ws
 * @param {string} topic wire data topic
 * @param {{ key: string, data: any } | null} value
 */
export function _presenceClaimResolve(ws, topic, value) {
	_claimResolveKey(ws, topic + _PRESENCE_CLAIM_NS, value);
}

/**
 * The `:presence` loader's read: if a data-join for this socket+room is in
 * flight this batch (barrier opened), await its roster entry so the snapshot
 * can carry the joiner's own presence even when the shared-roster write has
 * not landed yet; otherwise (a lone presence viewer with no paired data-join)
 * return undefined so the roster is served as read. Consumes the barrier.
 * @param {any} ws
 * @param {string} topic wire data topic
 * @returns {Promise<{ key: string, data: any } | undefined>}
 */
export async function _presenceClaimAwait(ws, topic) {
	return _claimAwaitKey(ws, topic + _PRESENCE_CLAIM_NS);
}

/**
 * Drop any claim barriers a socket holds for a room's wire data topic - the
 * owner slot and the presence slot. Called when the socket's data-stream
 * subscription for the topic drains: a slot left by a data-join that never
 * paired with a sub-stream subscribe in its own batch must not outlive the
 * membership, or a LATER lone :owner / :presence subscribe on the same socket
 * would consume the stale claim (a departed member injected into the roster,
 * a long-vacated first-claim served as the owner snapshot).
 * @param {any} ws
 * @param {string} topic wire data topic
 */
export function _claimBarriersClear(ws, topic) {
	if (!ws) return;
	const m = _ownerClaimByWs.get(ws);
	if (!m) return;
	m.delete(topic);
	m.delete(topic + _PRESENCE_CLAIM_NS);
	if (m.size === 0) _ownerClaimByWs.delete(ws);
}

/** Number of claim slots (owner and presence) a socket currently holds (tests only). @internal */
export function _claimSlotCountForTests(ws) {
	const m = _ownerClaimByWs.get(ws);
	return m ? m.size : 0;
}

/** Reset all in-flight claim barriers (tests only). @internal */
export function _resetOwnerClaimsForTests() {
	// A WeakMap has no clear(); tests create fresh ws objects per case, so stale
	// entries are unreachable. This exists for symmetry with _resetOwnerForTests.
}

/**
 * Local per-topic owner state of a server without `platform.redis`. `members`
 * maps each identity to its join sequence; `owner` and `seq` carry the role and
 * the allocator.
 * @type {Map<string, { owner: string | null, seq: number, members: Map<string, number>, hook: Function | null }>}
 */
const _ownerRooms = new Map();

// The local map knows only the members whose sockets this thread holds. With
// several I/O workers the members of one room are spread over threads, and
// each thread would name the first member it meets as host. An adapter that
// does not report the I/O workers on their own reports all its workers.
const _ioWorkers = Number.isInteger(workerData?.ioWorkers) ? workerData.ioWorkers : workerData?.totalWorkers;
const _severalIoWorkers = Number.isInteger(_ioWorkers) && _ioWorkers > 1;

/** Reset all owner state (tests only). @internal */
export function _resetOwnerForTests() {
	_ownerRooms.clear();
	_resetRoomInstancesForTests();
}

/** @typedef {{ owner: string | null, previous: string | null, reason: string, version?: number, _hook: Function | null }} OwnerTransition */

/**
 * @param {any} platform @param {string} topic @param {string} key @param {0 | 1} count
 * @param {Function | null | undefined} hook @param {((change: OwnerTransition) => void) | undefined} announce
 */
async function _writeOwner(platform, topic, key, count, hook, announce) {
	const reply = await _setMembership(platform, 'owner', topic, key, count, {
		hook,
		announce: announce && ((reply) => {
			const change = _ownerChangeOf(reply, key, hook ?? _roomHook(platform, topic));
			if (change) announce(change);
		})
	});
	return _ownerChangeOf(reply, key, hook ?? _roomHook(platform, topic));
}

/**
 * Membership join for an owner-tracking room. Called by the room's
 * subscribe hook at the identity's local 0->1 transition (the same point
 * presence acquires). Returns the ownership change this join caused, or
 * null when nothing changed or Redis did not answer.
 * @param {any} platform
 * @param {string} topic wire data topic
 * @param {string} key identity key
 * @param {Function | null | undefined} hook the room's onOwnerChange
 * @param {(change: OwnerTransition) => void} [announce] runs once for the change, also when Redis confirms it only later
 * @returns {Promise<OwnerTransition | null>}
 */
export async function _ownerOnJoin(platform, topic, key, hook, announce) {
	if (_roomStore(platform)) return _writeOwner(platform, topic, key, 1, hook, announce);
	// Without a store that all workers share, no worker can know the one host
	// of a room. Nobody becomes host then, so an owner-only action is refused
	// for everybody instead of running for one member per worker.
	if (_severalIoWorkers) {
		reportDeploymentFault('room-owner-workers', new LiveError('UNAVAILABLE', 'live.room({ owner: true }) needs platform.redis when the server runs several I/O workers (CLUSTER_WORKERS). Each worker would otherwise name a host of its own. Until platform.redis is set no room has a host and ownerOnly actions answer FORBIDDEN.'));
		return null;
	}
	let entry = _ownerRooms.get(topic);
	if (!entry) {
		entry = { owner: null, seq: 0, members: new Map(), hook: hook || null };
		_ownerRooms.set(topic, entry);
	} else if (hook && !entry.hook) {
		entry.hook = hook;
	}
	if (entry.members.has(key)) return null;
	entry.members.set(key, ++entry.seq);
	if (entry.owner !== null && entry.members.has(entry.owner)) return null;
	const change = { owner: key, previous: entry.owner, reason: 'claimed', _hook: entry.hook };
	entry.owner = key;
	announce?.(change);
	return change;
}

/**
 * Membership leave for an owner-tracking room. Called at the identity's
 * final release (grace expiry, rollback, eviction, or forget-purge). A
 * topic or key nobody joined is a no-op, which is what makes the global
 * eviction/purge sweeps safe to route through here. Returns the
 * ownership change this leave caused (succession or vacation), or null.
 * @param {any} platform
 * @param {string} topic wire data topic
 * @param {string} key identity key
 * @param {Function | null} [hook] the room's onOwnerChange, when the caller has it
 * @param {(change: OwnerTransition) => void} [announce]
 * @returns {Promise<OwnerTransition | null>}
 */
export async function _ownerOnLeave(platform, topic, key, hook, announce) {
	if (_roomStore(platform)) return _writeOwner(platform, topic, key, 0, hook ?? _roomHook(platform, topic), announce);
	const entry = _ownerRooms.get(topic);
	if (!entry || !entry.members.delete(key)) return null;
	if (entry.members.size === 0) _ownerRooms.delete(topic);
	if (entry.owner !== key) return null;
	let best = null;
	let bestSeq = Infinity;
	for (const [k, s] of entry.members) {
		if (s < bestSeq || (s === bestSeq && (best === null || k < best))) { best = k; bestSeq = s; }
	}
	entry.owner = best;
	const change = { owner: best, previous: key, reason: best === null ? 'vacated' : 'succeeded', _hook: entry.hook };
	announce?.(change);
	return change;
}

/**
 * Strict, idempotent erasure for a known room. The returned snapshot also lets a
 * retry repair the replay value when a previous attempt committed but its reply
 * was lost, without firing the authoritative succession hook twice.
 * @internal
 * @param {any} platform @param {string} topic @param {string} key
 * @returns {Promise<{ owner: string | null, change: OwnerTransition | null }>}
 */
export async function _ownerPurge(platform, topic, key) {
	if (!_roomStore(platform)) {
		const change = await _ownerOnLeave(platform, topic, key);
		return { owner: change ? change.owner : await _ownerGet(platform, topic), change };
	}
	const hook = _roomHook(platform, topic);
	const reply = await _purgeMembership(platform, 'owner', topic, key);
	return { owner: reply[0] || null, change: _ownerChangeOf(reply, key, hook) };
}

/**
 * Explicit owner handoff: compare-and-set from the current owner to a live
 * member of the room. Returns the change, or null when refused (the caller
 * no longer holds the role, the target is not a member, or self-transfer).
 * @param {any} platform
 * @param {string} topic wire data topic
 * @param {string} from the caller's identity key (must hold the role)
 * @param {string} to the target identity key (must be a member)
 * @param {Function | null} [hook] the room's onOwnerChange
 * @returns {Promise<OwnerTransition | null>}
 */
export async function _ownerTransfer(platform, topic, from, to, hook = null) {
	if (from === to) return null;
	if (_roomStore(platform)) {
		const heard = hook ?? _roomHook(platform, topic);
		try { return _ownerChangeOf(await _transferMembership(platform, topic, from, to, heard), from, heard); }
		catch { return null; }
	}
	const entry = _ownerRooms.get(topic);
	if (!entry || entry.owner !== from || !entry.members.has(to)) return null;
	entry.owner = to;
	return { owner: to, previous: from, reason: 'transferred', _hook: hook ?? entry.hook };
}

/**
 * Read the room's current owner identity key together with whether the Redis
 * read failed (so `:owner` stream loaders can keep existing client state and
 * retry on recovery instead of serving `null` as authoritative).
 * @param {any} platform
 * @param {string} topic wire data topic
 * @param {Function | null} [hook] the room's onOwnerChange: the read can find that the owner's server is gone
 * @returns {Promise<{ owner: string | null, version: number, failed: boolean }>}
 */
export async function _ownerRead(platform, topic, hook) {
	if (_roomStore(platform)) {
		try {
			const [owner, version] = await _readRoom(platform, 'owner', topic, async (redis, hash) => {
				const [o, index, v, changes] = await redis.hmget(hash, 'o', '@', '#', '+');
				return { index, changes, value: v ? [o, v] : [] };
			}, { hook });
			return { owner: owner || null, version: Number(version) || 0, failed: false };
		} catch {
			return { owner: null, version: 0, failed: true };
		}
	}
	const entry = _ownerRooms.get(topic);
	return { owner: entry ? entry.owner : null, version: 0, failed: false };
}

/**
 * Read the room's current owner identity key, or null when the room has
 * none (never claimed, vacated, or a Redis blip - fail closed, never a
 * stale guess).
 * @param {any} platform
 * @param {string} topic wire data topic
 * @param {Function | null} [hook]
 * @returns {Promise<string | null>}
 */
export async function _ownerGet(platform, topic, hook) {
	return (await _ownerRead(platform, topic, hook)).owner;
}

/**
 * Announce an ownership change: publish the handoff event on the room's
 * `:owner` sub-topic (the wire topic is already tenant-prefixed, so the
 * publish must be the raw non-prefixing one) and fire the room's
 * onOwnerChange hook with the LOGICAL topic. Both are fired only by the
 * replica that performed the change, so the announcement is single-fire
 * cluster-wide; the event itself rides the pub/sub bus to every replica's
 * subscribers.
 * @param {string} topic wire data topic
 * @param {string | null | undefined} tenantId
 * @param {OwnerTransition} change
 * @param {(topic: string, event: string, data: any, options?: any) => void} publishFn raw wire publish
 * @param {any} platform
 */
export function _ownerEmit(topic, tenantId, change, publishFn, platform) {
	const value = { key: change.owner, reason: change.reason };
	// Resuming clients get what the replay buffer holds, so no version goes there.
	try { publishFn(topic + ':owner', 'set', platform?.replay ? value : _versioned(platform, value, change.version), { seq: false }); } catch { /* publish best-effort */ }
	_ownerAnnounced(platform, topic, change.owner);
	const hook = change._hook;
	if (typeof hook === 'function') {
		const logical = _isSharedTopic(topic) ? _stripSharedTopic(topic) : _stripTenantTopic(tenantId, topic);
		Promise.resolve().then(() => hook({ topic: logical, owner: change.owner, previous: change.previous, reason: change.reason })).catch(() => { /* app hook must not break the transition */ });
	}
}

_registerRoomSurfaces({
	readOwner: async (/** @type {any} */ platform, /** @type {string} */ topic) => {
		const { owner, version, failed } = await _ownerRead(platform, topic);
		return { value: { key: owner, reason: null }, version, failed };
	}
});
