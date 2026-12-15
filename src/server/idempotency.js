// @ts-check
import { now as runtimeNow, monotonicNow, setTimer, clearTimer } from '../shared/runtime.js';
import { assert } from '../shared/assert.js';
import { state as serverState } from './state.js';
import { LiveError } from './live-error.js';
import { _wrapperPath } from './registration.js';
import { _RPC_DISCONNECTED, _RPC_DEADLINE, _LOCKED_CTX } from './rpc-admission.js';
import { _assertRpcWrapperTarget, _copyUploadMeta, ROUTE_WRAPPER } from './stream-declaration.js';
import { _tenantKey, _isTenancyEnabled } from './tenant.js';
import { _getAuthenticatedId } from './identity.js';
import { _workOrigin } from './ctx.js';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

// Reserved keys for the cached-value envelope that carries the request
// fingerprint. Every committed entry is wrapped with `_ENV: 1` so user results
// that happen to carry these keys are wrapped rather than mistaken for the
// envelope. Legacy two-key entries without `_ENV` are still recognized on read.
const _ENV = '__srk_idem_env';
const _FP = '__srk_idem_fp';
const _VAL = '__srk_idem_v';

const _FINGERPRINT_MAX_NODES = 100000;
const _FINGERPRINT_MAX_BYTES = 16 * 1024 * 1024;

// Forget-tombstone grace window (ms). A commit is dropped when its slot was
// acquired at-or-before the user's last purge PLUS this window - not merely
// at-or-before it. Acquire and purge times are sub-ms MONOTONIC stamps, so
// without an explicit grace a duplicate re-acquiring microseconds after the
// purge would slip past and re-cache the erased user. 1000ms reproduces the
// coarse ~1s over-drop the old 1Hz cached-wall clock produced implicitly (a
// duplicate re-acquiring within the same wall tick as the purge was dropped).
const _IDEMPOTENCY_FORGET_GRACE_MS = 1000;

const _OWN_SHARE = 1;
const _SHARED_LIMIT = 2;

/**
 * Stream a deterministic canonical representation of `root` directly into a
 * SHA-256 hash: object keys are sorted so payloads differing only in key order
 * fingerprint identically. Uses an explicit heap stack with bounded node and
 * byte budgets (no JS call-stack recursion), and rejects circular references
 * and detached binary buffers.
 * @param {any} root
 * @returns {string}
 */
function _hashStable(root) {
	let nodes = 0;
	let bytes = 0;
	const hash = createHash('sha256');
	/** @type {Set<object>} */
	const active = new Set();
	/** @type {Array<{ kind: 0, obj: any[], index: number } | { kind: 1, obj: Record<string, any>, keys: string[], index: number }>} */
	const stack = [];

	/** @param {string} chunk */
	const writeStr = (chunk) => {
		bytes += chunk.length;
		if (bytes > _FINGERPRINT_MAX_BYTES) throw new Error('maximum byte budget exceeded');
		hash.update(chunk);
	};

	/**
	 * @param {string} tag
	 * @param {Uint8Array} view
	 */
	const writeBytes = (tag, view) => {
		bytes += tag.length + view.byteLength + 16;
		if (bytes > _FINGERPRINT_MAX_BYTES) throw new Error('maximum byte budget exceeded');
		hash.update(tag);
		hash.update(String(view.byteLength));
		hash.update(':');
		hash.update(view);
		hash.update(';');
	};

	/** @param {any} v */
	const emit = (v) => {
		if (++nodes > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
		if (v === null || typeof v !== 'object') {
			if (typeof v === 'symbol' || typeof v === 'function') throw new Error('unsupported value type');
			const s = JSON.stringify(v);
			writeStr(s === undefined ? 'null' : s);
			return;
		}
		if (v instanceof ArrayBuffer) {
			if (v.detached) throw new Error('detached ArrayBuffer');
			writeBytes('#ab:', new Uint8Array(v));
			return;
		}
		if (ArrayBuffer.isView(v)) {
			if (v.buffer instanceof ArrayBuffer && v.buffer.detached) throw new Error('detached buffer view');
			const tag = v instanceof Uint8Array ? '#u8:' : '#view:' + (v.constructor?.name || 'View') + ':';
			writeBytes(tag, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
			return;
		}
		if (v instanceof Date) {
			writeStr('#date:' + (Number.isNaN(v.getTime()) ? 'NaN' : v.toISOString()) + ';');
			return;
		}
		if (v instanceof Map || v instanceof Set || v instanceof RegExp) {
			throw new Error('unsupported object type');
		}
		if (active.has(v)) throw new Error('circular reference');
		if (Array.isArray(v)) {
			if (nodes + v.length > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
			active.add(v);
			writeStr('[');
			stack.push({ kind: 0, obj: v, index: 0 });
			return;
		}
		const keys = Object.keys(v);
		if (nodes + keys.length > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
		keys.sort();
		active.add(v);
		writeStr('{');
		stack.push({ kind: 1, obj: v, keys, index: 0 });
	};

	emit(root);
	while (stack.length > 0) {
		const frame = stack[stack.length - 1];
		if (frame.kind === 0) {
			if (frame.index >= frame.obj.length) {
				writeStr(']');
				active.delete(frame.obj);
				stack.pop();
				continue;
			}
			if (frame.index > 0) writeStr(',');
			emit(frame.obj[frame.index++]);
		} else {
			if (frame.index >= frame.keys.length) {
				writeStr('}');
				active.delete(frame.obj);
				stack.pop();
				continue;
			}
			if (frame.index > 0) writeStr(',');
			const key = frame.keys[frame.index++];
			writeStr(JSON.stringify(key) + ':');
			emit(frame.obj[key]);
		}
	}
	return hash.digest('hex').slice(0, 32);
}

/**
 * Detect whether a cached store value is an internal fingerprint envelope.
 * New entries carry strictly `{ _ENV: 1, _FP, _VAL? }`; legacy pre-tag entries
 * carry strictly `{ _FP, _VAL? }`. Validating against `Object.keys(cached)`
 * ensures only own enumerable keys are accepted and extra/non-enumerable keys
 * cannot forge or collide with an envelope.
 * @param {any} cached
 * @returns {boolean}
 */
function _isIdempotencyEnvelope(cached) {
	if (cached === null || typeof cached !== 'object' || Array.isArray(cached)) return false;
	const keys = Object.keys(cached);
	if (!keys.includes(_FP) || typeof cached[_FP] !== 'string') return false;
	if (keys.includes(_ENV)) {
		return cached[_ENV] === 1 && (keys.length === 2 || (keys.length === 3 && keys.includes(_VAL)));
	}
	return keys.length === 1 || (keys.length === 2 && keys.includes(_VAL));
}

/**
 * Fingerprint the request args so a replayed idempotency key carrying a
 * DIFFERENT payload is caught (a typed error) instead of silently returning the
 * first request's cached result. Fails closed with `INVALID_REQUEST` when args
 * cannot be canonically serialized (for example, exceeding the node/byte
 * budget, circular references, or unsupported values).
 * @param {any[]} args
 * @returns {string}
 */
function _fingerprintArgs(args) {
	try {
		return _hashStable(args);
	} catch {
		throw new LiveError('INVALID_REQUEST', 'idempotency request arguments could not be fingerprinted');
	}
}

/**
 * Non-privileged, stable fingerprint of a caller's authenticated identity, folded
 * into the cache key so a client-supplied idempotency key cannot become an
 * authz-bypass. Hashed (not the raw id) so the user id never lands in a Redis /
 * Postgres key or a slow-log; fixed length so the key budget is bounded. A string
 * input cannot make `createHash` throw, so this always returns a segment for an
 * authenticated user (fail-closed: identity scoping is never silently skipped).
 * @param {string} id
 * @returns {string}
 */
function _fingerprintIdentity(id) {
	return createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
}

/** @type {{ acquire: (key: string, ttlSec: number) => Promise<any> } | null} */
let _defaultIdempotencyStore = null;

/**
 * Lazy in-process idempotency store. Three-state acquire matching the contract
 * of `createIdempotencyStore` from svelte-adapter-uws-extensions, so swapping
 * the default for a multi-instance backend is a one-line change.
 * Bounds cached results plus running keys by maxEntries; lazy-sweeps expired
 * records every 30s or when needed for admission.
 *
 * Capacity is charged to the caller that created a slot: its tenant, and within
 * the tenant its principal (the authenticated identity, the connection for an
 * anonymous caller, or one bucket for server-side calls with neither). A tenant
 * may hold a tenth of the store and a principal a tenth of its tenant's share,
 * and the last tenth of each level is kept for holders below a hundredth of it.
 * Anonymous connections share the space before both reserves. A reconnect
 * keeps access to existing results but cannot claim a new reserved slot.
 * Cron jobs and alarms are charged to pools of their own beside the store, so
 * callers cannot crowd them out. The alarm pool is divided between tenants the
 * same way, since rooms (and so alarms) follow visitor activity.
 *
 * Only a principal at its own share gives up a result, and only one whose key
 * is its own (from the client envelope). A key from `keyFrom` may be shared by
 * design, so another caller may still retry it; it is never given up. Every other
 * limit refuses the new key, so no caller's traffic can evict a result another
 * caller may retry.
 */
export function _createInMemoryIdempotencyStore({ maxEntries = 10000 } = {}) {
	const tenantLimit = Math.min(1000, maxEntries);
	const reserve = Math.min(1000, Math.floor(maxEntries / 10));
	const reserveLimit = Math.min(100, reserve);
	// Pools beside the store for work the server scheduled itself.
	const pools = { cron: { limit: Math.max(1, reserve), count: 0 }, alarm: { limit: Math.max(1, reserve), count: 0 } };
	const tenantCounts = new Map();
	/**
	 * @typedef {{ pkey: string, tenant: string | null, pool: { limit: number, count: number } | null, count: number, cachedCount: number, byTtl: Map<number, Set<string>>, running: Map<number, number>, runningOwn: number, results: Set<string> }} Principal
	 * byTtl: its committed keys by TTL, each set in commit (so expiry) order;
	 * running: how many of its calls on keys it cannot give up still run, by
	 * TTL; runningOwn: how many on keys it can; results: the keys it may give up.
	 */
	/** @type {Map<string, Principal>} */
	const principals = new Map();
	/** @type {Map<string, Principal>} cache key -> owning principal */
	const keyOwners = new Map();
	/** @type {Map<string, { value: any, expiresAt: number }>} */
	const results = new Map();
	/** @type {Map<string, Promise<any>>} */
	const inflight = new Map();
	// Right-to-erasure reverse index. Idempotency cache keys are opaque
	// (RPC path + tenant + a sha256 identity fingerprint), so `live.forget`
	// cannot find a user's keys by substring without risking a collision miss
	// or an over-delete - a security hole. Instead the store records, for each
	// committed key, the tenant-scoped user key it belongs to (supplied by the
	// caller via `acquire`'s `meta.user`), so forget can drop exactly that
	// user's entries. The inverse map keeps every single-key drop (sweep,
	// expiry, commit, abort) O(1) so the index never leaks
	// references to already-evicted keys. A user record also pins the latest
	// erasure stamp while any acquired slot or duplicate waiter is active; an
	// empty key set must therefore survive until its last active arrival settles.
	/** @type {Map<string, { keys: Set<string>, active: number, purgedAt: number | undefined }>} */
	const userKeys = new Map();
	/** @type {Map<string, string>} cache key -> tenant-scoped user key */
	const keyUser = new Map();
	// Forget tombstones: the most recent purge time per tenant-scoped user key,
	// stamped in MONOTONIC time (step-immune, sub-ms). A slot acquired at-or-before
	// its user's last purge (plus the grace window) must NOT cache on commit
	// - otherwise an idempotent RPC that was already in flight when `live.forget`
	// ran would re-cache the forgotten user's freshly-computed result for the
	// full TTL (a residual-PII window invisible to a purge that scans only
	// already-committed keys). Monotonic time closes an NTP-backward-step hole a
	// wall stamp carried: a backward wall step could drag the purge time below the
	// in-flight acquire time and let the commit through. The explicit grace window
	// reproduces the coarse ~1s over-drop the old cached-wall clock gave implicitly
	// (a duplicate re-acquiring in the same wall tick as the purge was dropped),
	// now that both stamps are sub-ms. Recent tombstones are swept after 30s;
	// active arrivals retain their shared purge stamp until they settle, even when
	// a handler or a duplicate waiter outlives that sweep.
	/** @type {Map<string, number>} tenant-scoped user key -> last purge monotonic ms */
	const purgedAt = new Map();
	let lastSweep = runtimeNow();
	let nextExpiry = Infinity;

	function _releaseCapacity(key) {
		const owner = keyOwners.get(key);
		if (!owner) return;
		keyOwners.delete(key);
		owner.results.delete(key);
		for (const [ttl, keys] of owner.byTtl) {
			if (!keys.delete(key)) continue;
			owner.cachedCount--;
			if (keys.size === 0) owner.byTtl.delete(ttl);
			break;
		}
		if (--owner.count === 0 && principals.get(owner.pkey) === owner) principals.delete(owner.pkey);
		if (owner.pool) { owner.pool.count--; return; }
		const count = tenantCounts.get(owner.tenant) - 1;
		if (count === 0) tenantCounts.delete(owner.tenant);
		else tenantCounts.set(owner.tenant, count);
	}

	// Admission pressure: 0 admits, _OWN_SHARE means the principal holds its whole
	// share, _SHARED_LIMIT means a store, tenant or reserve limit applies.
	function _pressure(tenant, pkey, pool, principal) {
		// Without a tenant resolver there is no tenant boundary to divide the
		// store by, so an app that never configures one keeps all of it. With a
		// resolver, callers it leaves unscoped stay one capped bucket so they
		// cannot crowd out resolved tenants.
		const whole = tenant === null && !_isTenancyEnabled();
		const held = principals.get(pkey)?.count || 0;
		// Cron is bounded by its pool only. The alarm pool is divided between
		// tenants like the store: a tenth each, and its last tenth kept for
		// tenants holding below a hundredth.
		if (pool === pools.cron) return pool.count >= pool.limit ? _SHARED_LIMIT : 0;
		if (pool === pools.alarm) {
			if (pool.count >= pool.limit) return _SHARED_LIMIT;
			if (whole) return 0;
			const tenth = Math.max(1, Math.floor(pool.limit / 10));
			if (held >= tenth) return _OWN_SHARE;
			return pool.count >= pool.limit - tenth && held >= Math.max(1, Math.floor(pool.limit / 100)) ? _SHARED_LIMIT : 0;
		}
		const share = whole ? maxEntries : tenantLimit;
		if (held >= Math.max(1, Math.floor(share / 10))) return _OWN_SHARE;
		const used = results.size + inflight.size - pools.cron.count - pools.alarm.count;
		// A connection can replace one of its own results above without
		// growing the store. A new guest slot must stay out of both reserves.
		if (used >= maxEntries || (used >= maxEntries - reserve && principal[0] === 'c')) return _SHARED_LIMIT;
		const count = tenantCounts.get(tenant) || 0;
		const inReserve = used >= maxEntries - reserve && count >= reserveLimit;
		if (whole ? inReserve && tenantCounts.size > (count > 0 ? 1 : 0) : count >= tenantLimit || inReserve) return _SHARED_LIMIT;
		// The same reserve one level down: principals inside the tenant's share.
		if (count >= share - Math.floor(share / 10) && (principal[0] === 'c' || held >= Math.max(1, Math.floor(share / 100)))) return _SHARED_LIMIT;
		return 0;
	}

	function _recordCapacity(outcome) {
		serverState.metricsInstruments?.idempotencyCapacity?.inc({ outcome });
	}

	// Milliseconds until the earliest of a principal's results can expire: a
	// cached one, or the result of a running call committed now. That is the
	// soonest its share can admit a key it cannot replace, unless a running call
	// fails first. None while a call on a key of its own runs: once committed it
	// can be replaced, so a retry soon may be admitted. Each TTL's keys sit in
	// commit order, which is expiry order while the wall clock does not step
	// back, so this reads one key per distinct TTL; a backward step only makes
	// the hint approximate.
	function _retryAfter(owner, now) {
		if (!owner || owner.runningOwn > 0) return undefined;
		let first = Infinity;
		for (const keys of owner.byTtl.values()) {
			const entry = results.get(keys.values().next().value);
			if (entry && entry.expiresAt < first) first = entry.expiresAt;
		}
		for (const ttl of owner.running.keys()) if (now + ttl < first) first = now + ttl;
		return first === Infinity ? undefined : Math.max(0, Math.ceil(first - now));
	}

	function _retainUser(idemUser) {
		if (idemUser === null) return null;
		let user = userKeys.get(idemUser);
		if (!user) {
			user = { keys: new Set(), active: 0, purgedAt: purgedAt.get(idemUser) };
			userKeys.set(idemUser, user);
		}
		user.active++;
		return user;
	}
	function _releaseUser(idemUser, user) {
		if (user && --user.active === 0 && user.keys.size === 0) userKeys.delete(idemUser);
	}

	function _indexAdd(cacheKey, idemUser, user) {
		if (!user) return;
		keyUser.set(cacheKey, idemUser);
		user.keys.add(cacheKey);
	}
	function _indexDrop(cacheKey) {
		const idemUser = keyUser.get(cacheKey);
		if (idemUser === undefined) return;
		keyUser.delete(cacheKey);
		const user = userKeys.get(idemUser);
		if (user) {
			user.keys.delete(cacheKey);
			if (user.keys.size === 0 && user.active === 0) userKeys.delete(idemUser);
		}
	}

	function _sweepResults(now) {
		nextExpiry = Infinity;
		for (const [key, entry] of results) {
			if (entry.expiresAt <= now) { results.delete(key); _indexDrop(key); _releaseCapacity(key); }
			else if (entry.expiresAt < nextExpiry) nextExpiry = entry.expiresAt;
		}
	}

	function _acquireSlot(key, ttlSec, idemUser, activeUser, acquiredAt, tenant, principal, pool, ownKey) {
		// A result that expired while this caller waited on its running sibling
		// still holds its slot; drop it so the key is not charged twice.
		if (results.has(key)) { results.delete(key); _indexDrop(key); _releaseCapacity(key); }
		// A validated tenant id has no NUL, so the first NUL ends it.
		const pkey = (tenant ?? '') + '\0' + principal;
		if (_pressure(tenant, pkey, pool, principal)) {
			const now = runtimeNow();
			// Reclaim expired results on pressure, even before the periodic sweep.
			// A full cache of live results rejects between expiries without walking
			// it: a refusal reads at most one key per distinct TTL of the caller.
			if (now >= nextExpiry) _sweepResults(now);
			const pressure = _pressure(tenant, pkey, pool, principal);
			if (pressure) {
				// A caller at its own share swaps its own oldest result for the new
				// key, which leaves every level exactly as full as before. Any other
				// limit is pressure from other callers, and giving up a result there
				// would let their traffic re-run this caller's effect on retry.
				const own = pressure === _OWN_SHARE ? principals.get(pkey) : undefined;
				const oldest = own && own.results.size > 0 ? own.results.values().next().value : undefined;
				if (oldest === undefined) {
					_releaseUser(idemUser, activeUser);
					_recordCapacity('rejected');
					if (pressure === _OWN_SHARE) {
						const retryAfter = _retryAfter(principals.get(pkey), now);
						if (retryAfter === undefined) throw new LiveError('IDEMPOTENCY_CAPACITY', 'This caller holds its whole share of the idempotency store; the handler has not run. Retry shortly: a call of its own that is still running can be replaced once it finishes.');
						throw new LiveError('IDEMPOTENCY_CAPACITY', 'This caller holds its whole share of the idempotency store and none of it can be replaced; the handler has not run. Retry after retryAfter milliseconds, when the first of its results can expire.', { retryAfter });
					}
					throw new LiveError('IDEMPOTENCY_CAPACITY', 'The idempotency store is full; the handler has not run. Retry after capacity becomes available.');
				}
				results.delete(oldest);
				_indexDrop(oldest);
				_releaseCapacity(oldest);
				_recordCapacity('replaced');
			}
		}
		let resolveInflight;
		let rejectInflight;
		const promise = new Promise((res, rej) => { resolveInflight = res; rejectInflight = rej; });
		// Suppress unhandled-rejection logs when there are no waiters at the
		// moment a handler aborts. Real awaiters attach their own handlers
		// via `await inflight.get(key)`.
		promise.catch(() => {});
		inflight.set(key, promise);
		let owner = principals.get(pkey);
		if (!owner) { owner = { pkey, tenant, pool, count: 0, cachedCount: 0, byTtl: new Map(), running: new Map(), runningOwn: 0, results: new Set() }; principals.set(pkey, owner); }
		owner.count++;
		keyOwners.set(key, owner);
		if (pool) pool.count++;
		else tenantCounts.set(tenant, (tenantCounts.get(tenant) || 0) + 1);

		let settled = false;
		const ttlMs = ttlSec * 1000;
		const runningOwner = owner;
		if (ownKey) runningOwner.runningOwn++;
		else runningOwner.running.set(ttlMs, (runningOwner.running.get(ttlMs) || 0) + 1);
		const stopRunning = () => {
			if (ownKey) { runningOwner.runningOwn--; return; }
			const left = runningOwner.running.get(ttlMs) - 1;
			if (left > 0) runningOwner.running.set(ttlMs, left);
			else runningOwner.running.delete(ttlMs);
		};
		return {
			acquired: true,
			async commit(value) {
				if (settled) return;
				settled = true;
				stopRunning();
				// Drop the cache write if this user was purged at-or-after this
				// slot was acquired (within the grace window): the request was in
				// flight when live.forget ran, so caching its result would
				// resurrect the forgotten user. Both stamps are MONOTONIC so a
				// backward wall step cannot let the commit through; the grace
				// window also drops a duplicate that re-acquires just after the
				// purge, matching the old cached-wall over-drop.
				const tomb = activeUser?.purgedAt;
				const forgotten = tomb !== undefined && tomb + _IDEMPOTENCY_FORGET_GRACE_MS >= acquiredAt;
				if (ttlMs > 0 && !forgotten) {
					const expiresAt = runtimeNow() + ttlMs;
					results.set(key, { value, expiresAt });
					if (expiresAt < nextExpiry) nextExpiry = expiresAt;
					_indexAdd(key, idemUser, activeUser);
					const owner = keyOwners.get(key);
					if (owner) {
						let keys = owner.byTtl.get(ttlMs);
						if (!keys) owner.byTtl.set(ttlMs, keys = new Set());
						keys.add(key);
						owner.cachedCount++;
						if (ownKey) owner.results.add(key);
					}
				}
				inflight.delete(key);
				if (!results.has(key)) _releaseCapacity(key);
				_releaseUser(idemUser, activeUser);
				if (resolveInflight) resolveInflight({ value });
			},
			async abort() {
				if (settled) return;
				settled = true;
				stopRunning();
				inflight.delete(key);
				_releaseCapacity(key);
				_releaseUser(idemUser, activeUser);
				_indexDrop(key);
				if (rejectInflight) rejectInflight(new Error('ABORTED'));
			}
		};
	}

	return {
		async acquire(key, ttlSec, meta) {
			const now = runtimeNow();
			// Snapshot the acquire time at ARRIVAL (MONOTONIC), before the inflight
			// wait loop below. A duplicate that parks waiting for an in-flight sibling
			// must keep its true arrival time as `acquiredAt`: if it re-stamped after
			// the wait, a duplicate that arrived BEFORE a concurrent live.forget but
			// re-ran after it (once the racing sibling was dropped) would slip past the
			// tombstone drop and re-cache the erased user. Reading it here, next to the
			// wall `now`, mirrors how the dead-letter store threads its true start time.
			const acquiredAt = monotonicNow();
			if (now - lastSweep >= 30000) {
				lastSweep = now;
				_sweepResults(now);
				// Drop old recent-arrival tombstones. Active arrivals hold a
				// separate shared stamp through their handler or duplicate wait,
				// so this sweep cannot permit a late erased result to be cached.
				// Tombstone times are MONOTONIC, so age them against monotonicNow()
				// (never the wall `now` above - mixing domains would mis-drop a
				// tombstone across an NTP step).
				const monoCutoff = monotonicNow() - 30000;
				for (const [u, t] of purgedAt) {
					if (t < monoCutoff) purgedAt.delete(u);
				}
			}
			const cached = results.get(key);
			if (cached) {
				if (cached.expiresAt > now) return { result: cached.value };
				results.delete(key);
				_indexDrop(key);
				_releaseCapacity(key);
			}
			// Pin before waiting: duplicates keep the purge stamp belonging to their
			// arrival even when the original handler finishes after the lazy sweep.
			// The tenant-scoped user key this committed result belongs to, if the
			// caller is authenticated (forget reverse index). Anonymous calls pass
			// no user and stay unindexed. `meta` carries the raw { user, tenant } so
			// a durable backend can denormalize them into separate columns; the
			// in-memory index folds them into one key matching live.forget.
			const idemUser = meta && typeof meta.user === 'string' ? _tenantKey(meta.tenant, meta.user) : null;
			const activeUser = _retainUser(idemUser);
			while (inflight.has(key)) {
				let settled;
				try { settled = await inflight.get(key); } catch { settled = undefined; }
				if (settled !== undefined) {
					_releaseUser(idemUser, activeUser);
					return { result: settled.value };
				}
				const re = results.get(key);
				if (re && re.expiresAt > runtimeNow()) {
					_releaseUser(idemUser, activeUser);
					return { result: re.value };
				}
			}
			// The principal capacity is charged to: the authenticated identity, else
			// the anonymous caller's connection, else cron or the tenant's alarms,
			// else one bucket for the remaining calls (server-side loads, actions).
			const connection = meta?.connection;
			const origin = meta?.origin;
			const principal = meta?.user != null ? 'u:' + String(meta.user) : connection != null ? 'c:' + connection
				: origin === 'cron' ? 's' : origin === 'alarm' ? 'a' : 'd';
			// Only an envelope key from an identified caller or a connection is
			// that caller's own; the other buckets hold callers that cannot be told
			// apart, and a keyFrom key may be shared on purpose.
			const ownKey = meta?.shared === false && (principal[0] === 'u' || principal[0] === 'c');
			// Cron work spans tenants; alarms keep their room's tenant.
			const pool = principal === 's' ? pools.cron : principal === 'a' ? pools.alarm : null;
			return _acquireSlot(key, ttlSec, idemUser, activeUser, acquiredAt, pool === pools.cron ? null : meta?.tenant ?? null, principal, pool, ownKey);
		},
		/**
		 * Right-to-erasure: drop every cached + in-flight entry recorded under a
		 * tenant-scoped user key. Returns the number of cached results removed.
		 * @param {string} idemUser tenant-scoped user key (`_tenantKey(tenantId, userId)`)
		 * @returns {number}
		 */
		purgeUser(idemUser) {
			// Tombstone first: any commit for this user that races this purge (a
			// request already in flight when forget ran) is dropped on commit, so
			// it cannot re-cache the erased user. Recorded even when the user has
			// no committed keys yet - the in-flight request may commit moments later.
			// MONOTONIC (step-immune, sub-ms): a backward wall step could otherwise
			// stamp the purge below an in-flight acquire and let the commit through,
			// re-caching the erased user's PII for the full TTL.
			const stamp = monotonicNow();
			purgedAt.set(idemUser, stamp);
			const user = userKeys.get(idemUser);
			if (!user) return 0;
			user.purgedAt = stamp;
			let n = 0;
			for (const k of user.keys) {
				if (results.delete(k)) n++;
				inflight.delete(k);
				_releaseCapacity(k);
				keyUser.delete(k);
			}
			user.keys.clear();
			if (user.active === 0) userKeys.delete(idemUser);
			return n;
		}
	};
}

// Durable stores report a held slot rather than parking the caller. Bound the
// entire follow-up wait, including a slow store read, without touching its owner.
function _waitPendingIdempotency(store, key, ttlSec, meta) {
	return new Promise((resolve, reject) => {
		let settled = false, pollTimer = null, delay = 10;
		const timeout = setTimer(() => finish(undefined, new LiveError('IDEMPOTENCY_IN_PROGRESS', 'The original request is still in progress; retry with the same idempotency key.')), 5000);
		function finish(slot, error) {
			if (settled) return;
			settled = true;
			clearTimer(timeout);
			if (pollTimer !== null) clearTimer(pollTimer);
			if (arguments.length > 1) reject(error); else resolve(slot);
		}
		async function poll() {
			pollTimer = null;
			try {
				const slot = await store.acquire(key, ttlSec, meta);
				if (settled) {
					// A timed-out read may have won an unused slot after its former
					// owner aborted. No handler ran here, so release only that slot.
					if (slot?.acquired) { try { await slot.abort(); } catch {} }
					return;
				}
				if (!slot?.pending) { finish(slot); return; }
				pollTimer = setTimer(poll, delay);
				delay = Math.min(delay * 2, 250);
			} catch (error) { finish(undefined, error); }
		}
		pollTimer = setTimer(poll, delay);
		delay *= 2;
	});
}

// Anonymous callers are charged per connection: a stable small number per socket.
/** @type {WeakMap<object, number>} */
const _connectionIds = new WeakMap();
let _nextConnectionId = 0;
function _connectionId(ws) {
	if (ws === null || typeof ws !== 'object') return null;
	let id = _connectionIds.get(ws);
	if (id === undefined) { id = ++_nextConnectionId; _connectionIds.set(ws, id); }
	return id;
}

function _getDefaultIdempotencyStore() {
	if (_defaultIdempotencyStore) return _defaultIdempotencyStore;
	_defaultIdempotencyStore = _createInMemoryIdempotencyStore();
	return _defaultIdempotencyStore;
}

/**
 * Reset the default in-process idempotency store. Tests only.
 * @internal
 */
export function _resetIdempotencyStore() {
	_defaultIdempotencyStore = null;
}

/**
 * Right-to-erasure for the default in-process idempotency store: drop every
 * cached + in-flight entry recorded under a tenant-scoped user key. No-op when
 * no default store has been created yet, or when the active store predates the
 * reverse index (a custom/durable store handles its own erasure through the
 * `live.forget` store seam). Called by the forget descriptor table.
 * @param {string} idemUser tenant-scoped user key (`_tenantKey(tenantId, userId)`)
 * @returns {number} cached results removed
 * @internal
 */
export function _purgeIdempotencyUser(idemUser) {
	const store = /** @type {any} */ (_defaultIdempotencyStore);
	if (!store || typeof store.purgeUser !== 'function') return 0;
	return store.purgeUser(idemUser);
}

function _recordLockEvent(status) {
	serverState.metricsInstruments?.lockEvents?.inc({ status });
}
function _countLockWaiters(delta) {
	serverState.lockWaiterCount += delta;
	serverState.metricsInstruments?.lockWaiters?.set?.(serverState.lockWaiterCount);
}

/** Bounded per-key FIFO; expiration removes a waiting node in constant time. */
function _createInMemoryLock() {
	/** @type {Map<string, any>} */
	const states = new Map();

	function unlink(state, waiter) {
		if (!waiter.queued) return;
		if (waiter.previous) waiter.previous.next = waiter.next;
		else state.head = waiter.next;
		if (waiter.next) waiter.next.previous = waiter.previous;
		else state.tail = waiter.previous;
		waiter.previous = waiter.next = null;
		waiter.queued = false;
		state.count--;
		if (waiter.timer !== null) { clearTimer(waiter.timer); waiter.timer = null; }
		_countLockWaiters(-1);
	}

	function advance(key, state) {
		const waiter = state.head;
		if (waiter) {
			assert(typeof waiter.resolve === 'function' && typeof waiter.reject === 'function', 'realtime/lock.waiter.shape', { hasResolve: typeof waiter.resolve === 'function', hasReject: typeof waiter.reject === 'function' });
			unlink(state, waiter);
			_recordLockEvent('acquired');
			runHead(key, state, waiter.fn).then(waiter.resolve, waiter.reject);
			return;
		}
		state.running = false;
		if (states.get(key) === state) states.delete(key);
	}

	async function runHead(key, state, fn) {
		try { return await fn(); }
		finally { advance(key, state); }
	}

	return {
		withLock(key, fn, opts) {
			if (typeof key !== 'string' || key.length === 0) return Promise.reject(new Error('lock: key must be a non-empty string'));
			if (typeof fn !== 'function') return Promise.reject(new Error('lock: fn must be a function'));
			const maxWaitMs = opts?.maxWaitMs;
			const maxWaiters = opts?.maxWaitersPerKey ?? 1000;
			let state = states.get(key);
			if (!state) {
				state = { running: true, head: null, tail: null, count: 0 };
				states.set(key, state);
				return runHead(key, state, fn);
			}
			if (state.count >= maxWaiters) {
				_recordLockEvent('queue_full');
				return Promise.reject(new LiveError('LOCK_QUEUE_FULL', 'The lock waiter queue is full; the handler has not run. Retry after capacity becomes available.'));
			}
			return new Promise((resolve, reject) => {
				const waiter = { fn, resolve, reject, timer: null, queued: true, previous: state.tail, next: null };
				if (state.tail) state.tail.next = waiter;
				else state.head = waiter;
				state.tail = waiter;
				state.count++;
				_countLockWaiters(1);
				_recordLockEvent('queued');
				if (maxWaitMs != null) {
					waiter.timer = setTimer(() => {
						if (!waiter.queued) return;
						waiter.timer = null;
						unlink(state, waiter);
						_recordLockEvent('wait_timeout');
						const err = new LiveError('LOCK_TIMEOUT', 'lock: timed out after ' + maxWaitMs + 'ms waiting for the lock', { params: { key, maxWaitMs } });
						/** @type {any} */ (err).key = key;
						/** @type {any} */ (err).maxWaitMs = maxWaitMs;
						reject(err);
					}, maxWaitMs);
				}
			});
		},
		held(key) { return states.has(key); },
		size() { return states.size; },
		clear() {
			for (const state of states.values()) while (state.head) {
				const waiter = state.head;
				unlink(state, waiter);
				waiter.reject(new LiveError('LOCK_CLEARED', 'lock: cleared'));
			}
			states.clear();
		}
	};
}

/**
 * Per-async-call storage mapping a locked context object to its active lock
 * signal slot so parallel or nested locks sharing the same context each read
 * their own signal without wrapping the context in a Proxy.
 * @type {AsyncLocalStorage<Map<object, LockSlot>>}
 */
const _lockScope = new AsyncLocalStorage();

/**
 * Tracks active temporary `lockSignal` accessor installations on extensible
 * contexts so nested/parallel locks restore the original descriptor only when
 * the last active lock on that context exits.
 * @type {WeakMap<object, { count: number, prevDesc: PropertyDescriptor | undefined, hasOwn: boolean, getter: () => any }>}
 */
const _installedContexts = new WeakMap();

class LockSlot {
	#outer;
	#lease;
	#deadline;
	/** @type {AbortSignal | undefined} */
	#signal;
	#hasOverride = false;
	#override;

	/**
	 * @param {any} outer
	 * @param {any} lease
	 * @param {AbortSignal | undefined} deadline
	 */
	constructor(outer, lease, deadline) {
		this.#outer = outer;
		this.#lease = lease;
		this.#deadline = deadline;
	}

	read() {
		if (this.#hasOverride) return this.#override;
		if (this.#signal !== undefined) return this.#signal;
		const signals = [];
		if (this.#outer instanceof AbortSignal) signals.push(this.#outer);
		if (this.#lease instanceof AbortSignal) signals.push(this.#lease);
		if (this.#deadline) signals.push(this.#deadline);
		return (this.#signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals));
	}

	/** @param {any} value */
	write(value) {
		this.#hasOverride = true;
		this.#override = value;
	}
}

/**
 * Read the fallback `lockSignal` value when accessed outside an active lock
 * scope (for example if a handler froze/sealed `ctx` while the temporary
 * accessor was installed). Starts prototype lookup at `Object.getPrototypeOf(owner)`
 * so child objects inheriting from `owner` never re-enter the same getter.
 * @param {object} owner
 * @param {object} receiver
 * @param {PropertyDescriptor | undefined} prevDesc
 * @param {boolean} hasOwn
 * @param {{ hasValue: boolean, value: any }} box
 */
function _readFallbackSignal(owner, receiver, prevDesc, hasOwn, box) {
	if (hasOwn && prevDesc) {
		if ('get' in prevDesc) return prevDesc.get ? prevDesc.get.call(receiver) : undefined;
		return box.hasValue ? box.value : prevDesc.value;
	}
	const proto = Object.getPrototypeOf(owner);
	return proto ? Reflect.get(proto, 'lockSignal', receiver) : undefined;
}

/**
 * Build a non-Proxy prototype-preserving copy for an already non-extensible
 * context (or one with a non-configurable `lockSignal`) so `instanceof`,
 * non-enumerable properties, `batch`, `Object.freeze`, `structuredClone`, and
 * concurrent lock isolation keep working without a Proxy.
 * @param {any} ctx
 * @param {LockSlot} slot
 */
function _copiedLockedContext(ctx, slot) {
	const proto = Object.getPrototypeOf(ctx);
	const rawDescs = Object.getOwnPropertyDescriptors(ctx);
	const prevLockDesc = rawDescs.lockSignal;
	const enumerable = prevLockDesc ? Boolean(prevLockDesc.enumerable) : false;
	delete rawDescs.lockSignal;
	const copy = Object.create(proto, rawDescs);
	const original = ctx[_LOCKED_CTX] ?? ctx;
	Object.defineProperty(copy, _LOCKED_CTX, {
		value: original,
		enumerable: false,
		configurable: false,
		writable: false
	});
	Object.defineProperty(copy, 'lockSignal', {
		get() { return slot.read(); },
		set(value) { slot.write(value); },
		enumerable,
		configurable: true
	});
	if (!Object.isExtensible(ctx)) Object.preventExtensions(copy);
	return copy;
}

/**
 * Install the ALS-backed configurable accessor for `lockSignal` on `ctx` and
 * return its getter identity so nested calls and exit cleanup can detect user
 * deletion or redefinition.
 * @param {object} ctx
 * @param {PropertyDescriptor | undefined} savedDesc
 * @param {boolean} savedHasOwn
 */
function _installLockAccessor(ctx, savedDesc, savedHasOwn) {
	const enumerable = savedDesc ? Boolean(savedDesc.enumerable) : false;
	const box = { hasValue: false, value: savedHasOwn && savedDesc && !('get' in savedDesc) ? savedDesc.value : undefined };
	const getter = function () {
		const active = _lockScope.getStore()?.get(ctx);
		if (active) return active.read();
		return _readFallbackSignal(ctx, this, savedDesc, savedHasOwn, box);
	};
	Object.defineProperty(ctx, 'lockSignal', {
		get: getter,
		set(value) {
			const active = _lockScope.getStore()?.get(ctx);
			if (active) {
				active.write(value);
				return;
			}
			if (savedHasOwn && savedDesc) {
				if ('set' in savedDesc) {
					if (savedDesc.set) savedDesc.set.call(this, value);
				} else if (savedDesc.writable) {
					box.hasValue = true;
					box.value = value;
				}
				return;
			}
			const proto = Object.getPrototypeOf(ctx);
			if (proto) Reflect.set(proto, 'lockSignal', value, this);
		},
		enumerable,
		configurable: true
	});
	return getter;
}

/**
 * Execute `run(lockedCtx, slot)` with `lockSignal` exposed on the context
 * without wrapping ordinary contexts in a Proxy. Extensible contexts are
 * passed directly (preserving private fields, `Object.freeze`/`Object.seal`,
 * and `structuredClone`), with `AsyncLocalStorage` isolating nested or
 * concurrent locks on the same context.
 * @template T
 * @param {any} ctx
 * @param {any} lease
 * @param {AbortSignal | undefined} deadline
 * @param {(locked: any, slot: LockSlot) => Promise<T> | T} run
 * @returns {Promise<T>}
 */
async function _withLockedContext(ctx, lease, deadline, run) {
	if (ctx == null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
		return await run(ctx, new LockSlot(undefined, lease, deadline));
	}
	const outer = ctx.lockSignal;
	const slot = new LockSlot(outer, lease, deadline);
	const ownDesc = Object.getOwnPropertyDescriptor(ctx, 'lockSignal');

	// Already non-extensible or non-configurable `lockSignal` (even if writable,
	// so concurrent locks cannot clobber each other's signal): use a non-Proxy
	// prototype-preserving copy instead of mutating `ctx`.
	if ((!ownDesc && !Object.isExtensible(ctx)) || (ownDesc && !ownDesc.configurable)) {
		const copy = _copiedLockedContext(ctx, slot);
		return await run(copy, slot);
	}

	// Ordinary extensible context (including LiveCallContext, plain objects, and
	// class instances with private fields): install a single configurable
	// non-enumerable ALS-backed accessor on `ctx` itself.
	let rec = _installedContexts.get(ctx);
	if (!rec) {
		const hasOwn = ownDesc !== undefined;
		const getter = _installLockAccessor(ctx, ownDesc, hasOwn);
		rec = { count: 0, prevDesc: ownDesc, hasOwn, getter };
		_installedContexts.set(ctx, rec);
	} else if (ownDesc?.get !== rec.getter) {
		// A running handler deleted or replaced `ctx.lockSignal`; reinstall so
		// nested or concurrent locks still expose their signal.
		const hasOwn = ownDesc !== undefined;
		rec.prevDesc = ownDesc;
		rec.hasOwn = hasOwn;
		rec.getter = _installLockAccessor(ctx, ownDesc, hasOwn);
	}
	rec.count++;
	const parentMap = _lockScope.getStore();
	const nextMap = new Map(parentMap);
	nextMap.set(ctx, slot);
	try {
		return await _lockScope.run(nextMap, () => run(ctx, slot));
	} finally {
		rec.count--;
		if (rec.count === 0) {
			_installedContexts.delete(ctx);
			const current = Object.getOwnPropertyDescriptor(ctx, 'lockSignal');
			if (current && current.configurable && current.get === rec.getter) {
				if (rec.hasOwn && rec.prevDesc) Object.defineProperty(ctx, 'lockSignal', rec.prevDesc);
				else delete ctx.lockSignal;
			}
		}
	}
}

// Rejecting a caller cannot release mutual exclusion around work that is still
// running. The lock callback settles only with the handler, even after abort.
function _withLockDeadline(lock, key, invoke, ctx, opts, maxExecutionMs) {
	return new Promise((resolve, reject) => {
		const held = lock.withLock(key, async lease => {
			const controller = new AbortController();
			return _withLockedContext(ctx, lease, controller.signal, async (locked, slot) => {
				slot.read().throwIfAborted();
				const timer = setTimer(() => {
					const error = new LiveError('LOCK_EXECUTION_TIMEOUT', 'The lock execution deadline elapsed; the handler must stop through ctx.lockSignal.');
					_recordLockEvent('execution_timeout');
					reject(error);
					controller.abort(error);
				}, maxExecutionMs);
				try { return await invoke(locked); }
				finally { clearTimer(timer); }
			});
		}, opts);
		Promise.resolve(held).then(resolve, reject);
	});
}
/** @type {ReturnType<typeof _createInMemoryLock> | null} */
let _defaultLock = null;

function _getDefaultLock() {
	if (_defaultLock) return _defaultLock;
	_defaultLock = _createInMemoryLock();
	return _defaultLock;
}

/**
 * Reset the default in-process lock. Tests only.
 * @internal
 */
export function _resetLock() {
	if (_defaultLock) _defaultLock.clear();
	_defaultLock = null;
}

/**
 * Allowed config-object fields per wrapper. Kept in sync with the JSDoc of
 * each wrapper's config parameter; any unknown field at the call site
 * throws with a "did you mean..." hint mapped from `_*_CONFIG_HINTS`.
 *
 * Why this matters: `live.idempotent` uses `keyFrom` while `live.lock` uses
 * `key`; without unknown-field validation, a caller mirroring the other
 * helper's shape would silently fall through to the default code path
 * (idempotent: no key -> bypass cache; lock: no key -> different error).
 * Either way the caller's intended one-per-key guarantee silently breaks.
 * The hint table converts a 20-min debug into a 2-second eye-scan.
 */
const _IDEMPOTENT_CONFIG_FIELDS = ['keyFrom', 'store', 'ttlSeconds', 'ttl'];
const _IDEMPOTENT_CONFIG_HINTS = {
	key: "live.lock uses 'key' but live.idempotent uses 'keyFrom' (the names diverged historically)"
};
const _LOCK_CONFIG_FIELDS = ['key', 'lock', 'maxWaitMs', 'maxWaitersPerKey', 'maxExecutionMs'];
const _LOCK_CONFIG_HINTS = {
	keyFrom: "live.idempotent uses 'keyFrom' but live.lock uses 'key' (which accepts a string OR a function)"
};

/**
 * Throw on any field in `cfg` not in `allowed`. Suggestions from `hints`
 * (when present) include a one-line cross-helper note for the common
 * "I mirrored the wrong helper's shape" case.
 *
 * @param {string} helperName e.g. 'live.idempotent'
 * @param {Record<string, any>} cfg The user's config object.
 * @param {string[]} allowed
 * @param {Record<string, string>} hints
 */
function _assertConfigShape(helperName, cfg, allowed, hints) {
	for (const k of Object.keys(cfg)) {
		if (allowed.includes(k)) continue;
		const hint = hints[k];
		const suffix = hint ? ' Hint: ' + hint + '.' : '';
		throw new Error(
			'[svelte-realtime] ' + helperName + ": unknown config field '" + k +
			"'. Allowed: " + allowed.join(', ') + '.' + suffix
		);
	}
}

/**
 * Wrap an RPC handler with idempotency: identical calls (by key) return the
 * cached result without re-running the handler. Composes with live(),
 * live.validated(), live.rateLimit(), etc.
 *
 * The key is derived from `config.keyFrom(ctx, ...args)` if provided, otherwise
 * from the client envelope's `idempotencyKey` (set via the client's
 * `rpc.with({ idempotencyKey })` helper). When neither is present, the call
 * runs as if the wrapper were absent.
 *
 * The cache slot is automatically isolated by RPC path and by the connection's
 * tenant, so the same key across different RPCs or tenants never collides. When
 * the key comes from the client ENVELOPE (no `keyFrom`), it is ALSO isolated by
 * the caller's authenticated identity, so one user can never receive another
 * user's cached result by sending the same key - a client-controlled key is not
 * an authz bypass. The `keyFrom` path is app-owned: encode `ctx.user` into the
 * returned key yourself for per-user idempotency, or omit it for a deliberately
 * shared slot. Anonymous envelope keys are isolated into a separate segment
 * from authenticated callers (while still shared among anonymous callers), and
 * envelope keys containing ASCII control characters are rejected with
 * `INVALID_REQUEST`.
 *
 * Only successful results are cached. A throwing handler aborts the slot so
 * the next caller re-runs. Reusing the same key with a DIFFERENT request
 * payload throws `LiveError('IDEMPOTENCY_KEY_REUSED')` rather than silently
 * returning the first call's result (a true idempotent retry must carry the
 * same body); the framework fingerprints the request args to detect this.
 *
 * The default in-process store holds up to 10,000 running keys and cached
 * results, divided between tenants and, inside a tenant, between identities
 * (anonymous callers per connection), with separate pools for cron and alarms.
 * New guest slots cannot use the last tenth of the store or a tenant's share.
 * A caller holding its whole identity share replaces its own oldest result for
 * a client envelope key; a `keyFrom` key may be shared and is never replaced.
 * At any other limit, or with nothing of its own to give up, a new key gets
 * `LiveError('IDEMPOTENCY_CAPACITY')` before the handler runs. Another caller's
 * traffic never evicts a cached result.
 * Pending durable slots are polled for up to five seconds, then return
 * retryable `IDEMPOTENCY_IN_PROGRESS`; retry the same key and payload.
 * Waiting never cancels the original owner.
 * For multi-instance deployments,
 * pass `store: createIdempotencyStore(redis)` from svelte-adapter-uws-extensions.
 *
 * @param {{ keyFrom?: (ctx: any, ...args: any[]) => string | null | undefined, store?: { acquire: (key: string, ttlSec: number) => Promise<any> }, ttlSeconds?: number, ttl?: number }} config
 * @param {Function} fn Handler function (ctx, ...args)
 * @returns {Function}
 */
const _liveIdempotent = function idempotent(config, fn) {
	_assertRpcWrapperTarget('live.idempotent()', fn);
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.idempotent(config, fn) requires a handler function');
	}
	const cfg = config || {};
	_assertConfigShape('live.idempotent', cfg, _IDEMPOTENT_CONFIG_FIELDS, _IDEMPOTENT_CONFIG_HINTS);
	if (cfg.keyFrom !== undefined && typeof cfg.keyFrom !== 'function') {
		throw new Error('[svelte-realtime] live.idempotent: keyFrom must be a function');
	}
	if (cfg.store !== undefined && (cfg.store === null || typeof cfg.store.acquire !== 'function')) {
		throw new Error('[svelte-realtime] live.idempotent: store must implement acquire(key, ttlSec)');
	}
	const { ttlSeconds, ttl } = cfg;
	if (ttlSeconds !== undefined && (!Number.isInteger(ttlSeconds) || ttlSeconds < 0)) {
		throw new Error('[svelte-realtime] live.idempotent: ttlSeconds must be a non-negative integer number of seconds');
	}
	if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 0)) {
		throw new Error('[svelte-realtime] live.idempotent: ttl must be a non-negative integer number of seconds');
	}
	if (ttlSeconds !== undefined && ttl !== undefined && ttlSeconds !== ttl) {
		throw new Error('[svelte-realtime] live.idempotent: ttlSeconds and ttl must agree when both are set');
	}
	const ttlSec = ttlSeconds ?? ttl ?? 172800;
	const keyFrom = cfg.keyFrom || null;
	const customStore = cfg.store || null;

	const bind = (/** @type {Function} */ target) => async function idempotentWrapper(ctx, ...args) {
		const userKey = keyFrom ? keyFrom(ctx, ...args) : ctx._idempotencyKey;
		if (!userKey) return target(ctx, ...args);
		// Cap key length at 256 bytes - matches isValidWireTopic and
		// keeps the cache key from growing into a per-attacker memory
		// pressure or a Redis/Postgres B-tree depth amplifier.
		if (typeof userKey !== 'string' || userKey.length > 256) {
			throw new LiveError(
				'INVALID_REQUEST',
				'idempotencyKey must be a string no longer than 256 characters'
			);
		}
		if (!keyFrom) {
			for (let i = 0; i < userKey.length; i++) {
				const c = userKey.charCodeAt(i);
				if (c < 0x20 || c === 0x7F) {
					throw new LiveError(
						'INVALID_REQUEST',
						'idempotencyKey must not contain control characters'
					);
				}
			}
		}
		// Identity-scope the CLIENT-SUPPLIED envelope key (the keyFrom path is
		// app-owned - the app encodes identity there if it wants per-user, and a
		// deliberately shared key must keep working). The client controls the
		// envelope key, so two different users sending the SAME key under the same
		// RPC + tenant would otherwise collide in one slot and the second caller
		// would receive the first's cached result - a cross-user leak / authz
		// bypass. Folding a non-privileged 32-hex fingerprint of the authenticated
		// user id into the key gives each user their own slot, and giving anonymous
		// callers their own colon-delimited segment ('a:') keeps anonymous keys
		// structurally disjoint from authenticated slots (index 1 is ':' rather
		// than hex) without introducing NUL bytes into single-tenant anonymous
		// keys stored in PostgreSQL TEXT columns (authenticated keys and
		// tenant-scoped keys still embed NUL `\0` delimiters). Legacy entries
		// (old anonymous, unstamped, cron keyFrom, alarm, and room init key
		// shapes) cold-miss once in durable stores or across rolling deploys
		// and age out.
		// The caller's authenticated identity (null for anonymous). Folded into
		// the envelope key for per-user slotting (below) and recorded under the
		// user for `live.forget` right-to-erasure (further down).
		const uid = _getAuthenticatedId(ctx);
		let scopedKey = userKey;
		if (!keyFrom) {
			scopedKey = uid !== null
				? _fingerprintIdentity(uid) + '\0' + userKey
				: 'a:' + userKey;
		}
		// Namespace the cache key by registered RPC path so the same
		// userKey across different RPCs lands in different slots (always carrying
		// a leading `rpc:` prefix so even an unstamped wrapper cannot collide with
		// a `<tenantId>\0...` tenanted slot), then by the connection's tenant
		// (when one is resolved) so the same key under two tenants can NEVER share
		// a slot - the framework auto-scopes the security boundary; the app's
		// keyFrom no longer has to encode the tenant. The tenant segment is first
		// and `\0`-delimited (a validated tenant id has no `\0` or `:`), so it
		// stays unambiguous. Null tenant -> unchanged.
		const path = _wrapperPath(ctx, idempotentWrapper, /** @type {any} */ (idempotentWrapper).__idempotencyPath);
		const key = _tenantKey(ctx.tenantId, (path ? 'rpc:' + path + ':' : 'rpc::') + scopedKey);
		// Fingerprint the request payload so a replayed key carrying a DIFFERENT
		// body is rejected, not silently answered with the first call's result.
		const fp = _fingerprintArgs(args);
		const store = customStore || _getDefaultIdempotencyStore();
		// Pass the raw (user, tenant) so the store can record this entry under the
		// user for live.forget right-to-erasure - the in-memory store folds them
		// into a key matching `_tenantKey(tenantId, userId)`, a durable backend
		// denormalizes them into columns. The default store also needs anonymous tenant scope for admission.
		// It also charges the anonymous caller's connection, keeps cron and alarms
		// apart, and gives up only results whose key the caller owns.
		let acquireMeta = uid !== null ? { user: uid, tenant: ctx.tenantId } : undefined;
		if (store === _defaultIdempotencyStore) {
			acquireMeta = { ...(acquireMeta || { tenant: ctx.tenantId ?? null }), connection: _connectionId(ctx.ws), origin: _workOrigin(ctx), shared: !!keyFrom };
		}
		let slot = await store.acquire(key, ttlSec, acquireMeta);
		for (;;) {
			if (slot && slot.acquired) {
				let data;
				try {
					data = await target(ctx, ...args);
				} catch (err) {
					// PRE-COMMIT handler failure: nothing was recorded, so release the
					// slot and let a legitimate retry run the handler again.
					try { await slot.abort(); } catch {}
					throw err;
				}
				// Handler succeeded; its effect has run. A commit failure now is
				// AMBIGUOUS - the store may have durably applied the record and only
				// lost the acknowledgement, or it may have rejected before writing.
				// Aborting here would delete a possibly-committed record and let a
				// retry re-run the handler and DOUBLE-APPLY the effect, so the commit
				// is deliberately OUTSIDE the abort scope. The slot is left intact for
				// the store to reconcile, and the caller gets a typed
				// IDEMPOTENCY_COMMIT_UNKNOWN so it reconciles rather than blindly retrying.
				try {
					// Always wrap the result in a tagged internal envelope carrying its
					// request fingerprint so user-controlled return objects can never
					// masquerade as the envelope on replay.
					await slot.commit({ [_ENV]: 1, [_FP]: fp, [_VAL]: data });
				} catch (err) {
					const unknown = new LiveError(
						'IDEMPOTENCY_COMMIT_UNKNOWN',
						'the idempotency record could not be confirmed committed after the handler ran; the effect may have applied - reconcile before retrying rather than re-running'
					);
					/** @type {any} */ (unknown).cause = err;
					throw unknown;
				}
				return data;
			}
			if (slot && slot.pending) {
				slot = await _waitPendingIdempotency(store, key, ttlSec, acquireMeta);
				continue;
			}
			const cached = slot.result;
			if (_isIdempotencyEnvelope(cached)) {
				if (/** @type {any} */ (cached)[_FP] !== fp) {
					throw new LiveError(
						'IDEMPOTENCY_KEY_REUSED',
						'idempotency key reused with a different request payload; the same key must always carry the same request'
					);
				}
				return Object.hasOwn(cached, _VAL) ? (/** @type {any} */ (cached))[_VAL] : undefined;
			}
			// Legacy/raw cached value (a pre-upgrade entry or a store that does not
			// round-trip the envelope): return as-is.
			return cached;
		}
	};

	const wrapper = bind(fn);
	Object.defineProperty(wrapper, ROUTE_WRAPPER, { value: bind });
	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isIdempotent = true;
	/** @type {any} */ (wrapper).__idempotency = { keyFrom, store: customStore, ttl: ttlSec };
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

/**
 * Wrap an RPC handler with per-key serialization. The default lock serves
 * callers on the same key in FIFO order. Calls on different keys run in
 * parallel. Composes with `live()`,
 * `live.validated()`, `live.idempotent()`, etc.
 *
 * The key is derived per-call: pass a string for a static lock, or a
 * function `(ctx, ...args) => string | null | undefined` to derive it
 * from the caller's context. A null / undefined key bypasses the lock
 * (the handler runs unguarded for that call). A key containing NUL
 * rejects with `VALIDATION` before the lock is acquired.
 *
 * Default lock is in-process, with at most 1000 queued callers per key.
 * For multi-instance deployments, pass `lock: createDistributedLock(...)`
 * from `svelte-adapter-uws-extensions/redis/lock`. Any object that
 * exposes `withLock(key, fn, opts?)` matching the adapter's Lock contract
 * works.
 *
 * A held lock exposes `ctx.lockSignal`. It aborts on reported lease loss
 * or execution timeout. Check it before writing and pass it to cancellable
 * work. A lease is advisory. For strict exclusion the destination must
 * reject writes carrying an older fencing token.
 *
 * Pass `maxWaitMs` (in the config-object form) to bound how long a queued
 * caller will wait before giving up. On timeout, the wrapper rejects with
 * `LiveError('LOCK_TIMEOUT', ...)` so the client receives a typed error
 * with `.code === 'LOCK_TIMEOUT'`. The current holder's handler is not
 * interrupted. A custom lock controls ordering and the wait limit when
 * `maxWaitMs` is omitted. `createDistributedLock` retries with jitter
 * and defaults to a five-second wait.
 *
 * Use for cron-ish triggers, expensive recompute, single-flight cache
 * fills, and atomic read-modify-write on shared records.
 *
 * @example
 * ```js
 * export const recomputeLeaderboard = live.lock(
 *   (ctx) => `leaderboard:${ctx.user.organization_id}`,
 *   async (ctx) => {
 *     const rows = await db.expensive.recompute(ctx.user.organization_id);
 *     ctx.publish(`org:${ctx.user.organization_id}:leaderboard`, 'set', rows);
 *     return rows;
 *   }
 * );
 * ```
 *
 * @example
 * ```js
 * // Bounded wait: clients calling while the lock is busy give up after 5s
 * // with LiveError('LOCK_TIMEOUT') instead of waiting indefinitely.
 * export const settleInvoice = live.lock(
 *   { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
 *   async (ctx, id) => settle(id)
 * );
 * ```
 *
 * @param {string | ((ctx: any, ...args: any[]) => string | null | undefined) | { key: string | ((ctx: any, ...args: any[]) => string | null | undefined), lock?: { withLock: (key: string, fn: (signal?: AbortSignal) => any, opts?: { maxWaitMs?: number }) => Promise<any> }, maxWaitMs?: number, maxWaitersPerKey?: number, maxExecutionMs?: number }} keyOrConfig
 * @param {Function} fn Handler function (ctx, ...args)
 * @returns {Function}
 */
const _liveLock = function lock(keyOrConfig, fn) {
	_assertRpcWrapperTarget('live.lock()', fn);
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.lock(keyOrConfig, fn) requires a handler function');
	}
	let keyFrom;
	let customLock = null;
	let maxWaitMs;
	let maxWaitersPerKey;
	let maxExecutionMs;
	if (typeof keyOrConfig === 'string') {
		const staticKey = keyOrConfig;
		if (staticKey.length === 0) {
			throw new Error('[svelte-realtime] live.lock: key string must be non-empty');
		}
		keyFrom = () => staticKey;
	} else if (typeof keyOrConfig === 'function') {
		keyFrom = keyOrConfig;
	} else if (keyOrConfig && typeof keyOrConfig === 'object') {
		const cfg = keyOrConfig;
		_assertConfigShape('live.lock', cfg, _LOCK_CONFIG_FIELDS, _LOCK_CONFIG_HINTS);
		if (typeof cfg.key === 'string') {
			const staticKey = cfg.key;
			if (staticKey.length === 0) {
				throw new Error('[svelte-realtime] live.lock: key string must be non-empty');
			}
			keyFrom = () => staticKey;
		} else if (typeof cfg.key === 'function') {
			keyFrom = cfg.key;
		} else {
			throw new Error('[svelte-realtime] live.lock: config.key must be a string or function');
		}
		if (cfg.lock !== undefined) {
			if (!cfg.lock || typeof cfg.lock.withLock !== 'function') {
				throw new Error('[svelte-realtime] live.lock: lock must implement withLock(key, fn)');
			}
			customLock = cfg.lock;
		}
		if (cfg.maxWaitersPerKey !== undefined) {
			if (!Number.isSafeInteger(cfg.maxWaitersPerKey) || cfg.maxWaitersPerKey < 0) throw new Error('[svelte-realtime] live.lock: maxWaitersPerKey must be a non-negative safe integer');
			if (customLock) throw new Error('[svelte-realtime] live.lock: configure waiter capacity on the custom lock instance');
			maxWaitersPerKey = cfg.maxWaitersPerKey;
		}
		if (cfg.maxExecutionMs !== undefined) {
			if (typeof cfg.maxExecutionMs !== 'number' || !Number.isFinite(cfg.maxExecutionMs) || cfg.maxExecutionMs < 0 || cfg.maxExecutionMs > 2147483647) throw new Error('[svelte-realtime] live.lock: maxExecutionMs must be a non-negative finite number at most 2147483647');
			maxExecutionMs = cfg.maxExecutionMs;
		}
		if (cfg.maxWaitMs !== undefined) {
			if (typeof cfg.maxWaitMs !== 'number' || !Number.isFinite(cfg.maxWaitMs) || cfg.maxWaitMs < 0 || cfg.maxWaitMs > 2147483647) {
				throw new Error('[svelte-realtime] live.lock: maxWaitMs must be a non-negative finite number at most 2147483647');
			}
			maxWaitMs = cfg.maxWaitMs;
		}
	} else {
		throw new Error('[svelte-realtime] live.lock: first argument must be a key string, key function, or config object');
	}

	const lockOpts = maxWaitMs != null || maxWaitersPerKey != null ? { ...(maxWaitMs != null ? { maxWaitMs } : {}), ...(maxWaitersPerKey != null ? { maxWaitersPerKey } : {}) } : undefined;

	const wrapper = async function lockedWrapper(ctx, ...args) {
		const rawKey = keyFrom(ctx, ...args);
		if (rawKey == null || rawKey === '') return fn(ctx, ...args);
		if (typeof rawKey !== 'string') {
			throw new Error('[svelte-realtime] live.lock: key resolver must return a string (or null/undefined to bypass)');
		}
		if (rawKey.includes('\0')) {
			throw new LiveError('VALIDATION', '[svelte-realtime] live.lock: key must not contain NUL');
		}
		// Tenant-scope the lock key so two tenants whose resolvers return the same
		// string (e.g. 'leaderboard') hold INDEPENDENT locks - the framework owns
		// the isolation, not app discipline. Null tenant -> unchanged.
		const key = _tenantKey(ctx.tenantId, rawKey);
		const lockInst = customLock || _getDefaultLock();
		// Once the handler starts, a timeout from a nested operation belongs
		// to that operation, not to this lock's acquisition.
		let entered = false;
		const invoke = locked => {
			entered = true;
			return fn(locked, ...args);
		};
		try {
			if (maxExecutionMs !== undefined) return await _withLockDeadline(lockInst, key, invoke, ctx, lockOpts, maxExecutionMs);
			return await lockInst.withLock(key, lease => _withLockedContext(ctx, lease, undefined, invoke), lockOpts);
		} catch (err) {
			if (err instanceof LiveError) throw err;
			const source = /** @type {any} */ (err);
			const code = source?.code;
			if (!entered && code === 'LOCK_ACQUIRE_TIMEOUT') {
				// The distributed lock includes the tenant-scoped key in its message.
				// Only the elapsed time is known when its own wait policy applies.
				const waited = source.waitedMs;
				const ms = maxWaitMs ?? (Number.isFinite(waited) && waited >= 0 ? Math.round(waited) : undefined);
				const message = ms === undefined ? 'lock: timed out waiting for the lock' : 'lock: timed out after ' + ms + 'ms waiting for the lock';
				const wrapped = new LiveError('LOCK_TIMEOUT', message, maxWaitMs === undefined ? undefined : { params: { maxWaitMs } });
				/** @type {any} */ (wrapped).key = key;
				if (maxWaitMs !== undefined) /** @type {any} */ (wrapped).maxWaitMs = maxWaitMs;
				throw wrapped;
			}
			if (code === 'LOCK_TIMEOUT') {
				const wrapped = new LiveError('LOCK_TIMEOUT', source.message, { params: { key: source.key, maxWaitMs: source.maxWaitMs } });
				/** @type {any} */ (wrapped).key = source.key;
				/** @type {any} */ (wrapped).maxWaitMs = source.maxWaitMs;
				throw wrapped;
			}
			throw err;
		}
	};

	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isLocked = true;
	/** @type {any} */ (wrapper).__lockConfig = { keyFrom, lock: customLock, maxWaitMs, maxWaitersPerKey, maxExecutionMs };
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

export function installIdempotency(live) {
	live.idempotent = _liveIdempotent;
	live.lock = _liveLock;
}
