// @ts-check
import { wallEpoch } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { _assertWrapperName, _budgetPath, _wrapperState } from './registration.js';
import { _assertRpcWrapperTarget, _copyUploadMeta, _markLayer, _setRouteWrapper } from './stream-declaration.js';
import { _getIdentityKey, _getAuthenticatedId, _SHARED_ANONYMOUS_KEY } from './identity.js';
import { _tenantKey } from './tenant.js';
import { _rateLimits } from './state.js';
import { _RPC_DISCONNECTED } from './rpc-admission.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import { _IS_DEV } from './env.js';

/** @type {number} */
let _rateLimitLastSweep = wallEpoch();

// Separate budgets, one key space. A custom key shared across callers has
// exactly one sliding window, charged to the pool of its first caller.
const _DEFAULT_RATE_LIMIT_MAX = 5000;
let _rateLimitMax = _DEFAULT_RATE_LIMIT_MAX;
/** @type {'reject' | 'evict'} */
let _rateLimitOverflow = 'reject';
const _RESERVE = 1000;
const _TENANT_SHARE = 50;
const _EVICT_SAMPLE_LIMIT = 64;
/**
 * Windows for one pool and tenant. Reading the buckets directly avoids a
 * hash lookup for every sample. `at` resumes past the previous sample.
 * @typedef {{ buckets: import('./state.js').RateLimitBucket[], at: number }} Partition
 */
/** @type {{ guest: Map<string | null, Partition>, member: Map<string | null, Partition> } | null} Kept only while `overflow` is 'evict'. */
let _partitions = null;
/** @type {Map<string | null, number>} */
const _guestTenants = new Map();
/** @type {Map<string | null, number>} */
const _memberTenants = new Map();
let _guestCount = 0;
let _lastPressureSweep = -Infinity;
/** @type {WeakMap<object, Set<string>>} */
let _guestKeys = new WeakMap();

/** @param {string} key @param {import('./state.js').RateLimitBucket} bucket */
function indexBucket(key, bucket) {
	const pool = bucket.guest ? _partitions.guest : _partitions.member;
	let partition = pool.get(bucket.tenant);
	if (!partition) pool.set(bucket.tenant, partition = { buckets: [], at: 0 });
	bucket.key = key;
	bucket.slot = partition.buckets.push(bucket) - 1;
}

/** @param {import('./state.js').RateLimitBucket} bucket */
function unindexBucket(bucket) {
	const pool = bucket.guest ? _partitions.guest : _partitions.member;
	const partition = pool.get(bucket.tenant);
	if (!partition || bucket.slot < 0) return;
	const moved = partition.buckets.pop();
	if (bucket.slot < partition.buckets.length) {
		partition.buckets[bucket.slot] = moved;
		moved.slot = bucket.slot;
	}
	bucket.slot = -1;
	if (partition.buckets.length === 0) pool.delete(bucket.tenant);
}

/** @param {'reject' | 'evict'} overflow */
function setOverflow(overflow) {
	_rateLimitOverflow = overflow;
	if (overflow === 'reject') { _partitions = null; return; }
	if (_partitions) return;
	_partitions = { guest: new Map(), member: new Map() };
	for (const [key, bucket] of _rateLimits) indexBucket(key, bucket);
}

/** @param {string} key @param {import('./state.js').RateLimitBucket} bucket */
function removeBucket(key, bucket) {
	if (_partitions) unindexBucket(bucket);
	_rateLimits.delete(key);
	bucket.connectionKeys?.delete(key);
	if (bucket.guest) _guestCount--;
	const tenants = bucket.guest ? _guestTenants : _memberTenants;
	const n = tenants.get(bucket.tenant) ?? 0;
	if (n > 1) tenants.set(bucket.tenant, n - 1);
	else tenants.delete(bucket.tenant);
}

/**
 * Only the default guest identity belongs to a single socket. Custom keys
 * and signed-in accounts must keep their windows after disconnect.
 * @param {object} ws
 */
export function _closeRateLimitGuest(ws) {
	const keys = _guestKeys.get(ws);
	if (!keys) return;
	_guestKeys.delete(ws);
	for (const key of keys) {
		const bucket = _rateLimits.get(key);
		if (bucket?.connectionKeys === keys) removeBucket(key, bucket);
	}
}

/** @param {number} now */
function sweep(now) {
	_rateLimitLastSweep = _lastPressureSweep = now;
	for (const [key, bucket] of _rateLimits) {
		if (now - bucket.windowStart >= bucket.windowMs * 2) removeBucket(key, bucket);
	}
}

/** @param {import('./state.js').RateLimitBucket} bucket @param {number} now */
function estimate(bucket, now) {
	const { windowMs, prev, curr } = bucket;
	const elapsed = now - bucket.windowStart;
	if (elapsed >= windowMs * 2) return 0;
	// Match the exact rotation and rounding used when charging a request.
	if (elapsed >= windowMs) return curr * Math.max(0, 1 - (now - (bucket.windowStart + windowMs)) / windowMs);
	return prev * Math.max(0, 1 - elapsed / windowMs) + curr;
}

/**
 * Evict the least-used of the next windows of the same pool and tenant. A
 * window that is used up, or whose limit is unknown, is never evicted.
 * @param {boolean} guest
 * @param {string | null} tenant
 * @param {number} now
 * @returns {boolean}
 */
function evictPartitionBucket(guest, tenant, now) {
	const partition = (guest ? _partitions.guest : _partitions.member).get(tenant);
	if (!partition) return false;
	const { buckets } = partition;
	let best = null;
	let bestUsed = Infinity;
	for (let n = Math.min(_EVICT_SAMPLE_LIMIT, buckets.length); n > 0 && bestUsed > 0; n--) {
		if (partition.at >= buckets.length) partition.at = 0;
		const bucket = buckets[partition.at++];
		const used = estimate(bucket, now);
		if (bucket.points === undefined || used >= bucket.points) continue;
		if (used < bestUsed || (used === bestUsed && bucket.windowStart < best.windowStart)) {
			best = bucket;
			bestUsed = used;
		}
	}
	if (best === null) return false;
	removeBucket(best.key, best);
	return true;
}

/**
 * Charge capacity only on a miss. Default identity keys already disambiguate
 * guest keys from signed-in IDs. A custom key needs the original caller.
 * @param {string} key
 * @param {number} now
 * @param {number} windowMs
 * @param {number} points
 * @param {any} ctx
 * @param {string | undefined} identity
 * @returns {import('./state.js').RateLimitBucket}
 */
function createBucket(key, now, windowMs, points, ctx, identity) {
	const tenant = ctx?.tenantId ?? null;
	const guest = identity === undefined
		? ctx != null && _getAuthenticatedId(ctx) === null
		: identity === _SHARED_ANONYMOUS_KEY || identity.startsWith('__guest_');
	// A wrapper may have waited across close. It cannot displace a live guest.
	if (guest && identity !== undefined && ctx.ws && ctx[_RPC_DISCONNECTED]) throw new LiveError('CONNECTION_CLOSED', 'The connection closed');
	const tenants = guest ? _guestTenants : _memberTenants;
	let size = guest ? _guestCount : _rateLimits.size - _guestCount;
	if (size >= _rateLimitMax) {
		// Pressure and periodic pruning share a clock so a burst of new
		// identities can trigger at most one full pass per second.
		if (now - _lastPressureSweep >= 1000 || now < _lastPressureSweep) {
			sweep(now);
			size = guest ? _guestCount : _rateLimits.size - _guestCount;
		}
		// A lone tenant can use the whole shared budget. At capacity there
		// is still room for small or new scopes, including unscoped callers.
		const tenantShare = Math.min(_TENANT_SHARE, _rateLimitMax);
		const reserve = Math.min(_RESERVE, Math.floor(_rateLimitMax / 5));
		const used = tenants.get(tenant) ?? (tenant === null && !tenants.size ? size : 0);
		if (size >= _rateLimitMax + reserve || (size >= _rateLimitMax && used >= tenantShare)) {
			if (_rateLimitOverflow !== 'evict' || !evictPartitionBucket(guest, tenant, now)) {
				throw new LiveError('RATE_LIMITED', 'Too many concurrent rate-limit identities');
			}
		}
	}
	let connectionKeys;
	if (guest && identity !== undefined && ctx.ws) {
		connectionKeys = _guestKeys.get(ctx.ws);
		if (!connectionKeys) _guestKeys.set(ctx.ws, connectionKeys = new Set());
		connectionKeys.add(key);
	}
	const bucket = { prev: 0, curr: 0, windowStart: now, windowMs, points, guest, tenant, connectionKeys };
	_rateLimits.set(key, bucket);
	if (_partitions) indexBucket(key, bucket);
	if (guest) _guestCount++;
	tenants.set(tenant, (tenants.get(tenant) ?? 0) + 1);
	return bucket;
}

/**
 * Per-call symbol carrying a pre-charged registry rate-limit slot when a
 * handler has an inner `live.rateLimit(...)` below another wrapper (such as
 * `live.scoped`, `live.validated`, `live.lock`, or `live.breaker`). Calls
 * refused or short-circuited before reaching the inner limiter keep the
 * registry charge; calls that reach the inner limiter refund it once and are
 * charged solely by the inner limiter.
 */
export const _REG_PRECHARGED = Symbol('svelte-realtime.regRateLimitPrecharged');

/**
 * Sliding-window rate-limit bucket consume. Mutates the shared `_rateLimits` map.
 * Returns `{ ok: true, bucket, windowStart }` on accept, `{ ok: false, retryAfter }` on reject.
 * Throws `LiveError('RATE_LIMITED', ...)` only when bucket-cap is exhausted
 * (memory-pressure escape hatch). Shared by per-handler `live.rateLimit` and
 * registry `live.rateLimits` configs.
 *
 * @param {string} bucketKey
 * @param {number} points
 * @param {number} windowMs
 * @param {any} [ctx]
 * @param {string} [identity] Already resolved default identity. Omitted for custom keys.
 * @returns {{ ok: boolean, retryAfter?: number, bucket?: { prev: number, curr: number, windowStart: number, windowMs: number }, windowStart?: number }}
 */
export function _consumeRateLimitBucket(bucketKey, points, windowMs, ctx, identity) {
	// Not `now()`: that value moves once a second, so all calls of a second
	// would fall on one instant and a short window would refuse most of the next.
	const now = wallEpoch();

	// Lazy sweep: prune stale entries every 30s, sweep all entries
	if (now - _rateLimitLastSweep > 30000 || now < _rateLimitLastSweep) sweep(now);

	let bucket = _rateLimits.get(bucketKey);

	if (!bucket) {
		bucket = createBucket(bucketKey, now, windowMs, points, ctx, identity);
	} else {
		bucket.points = points;
		bucket.windowMs = windowMs;
		if (identity === undefined && bucket.connectionKeys) {
			// If a reload starts sharing a formerly socket-local key, retain
			// its active window beyond the original socket's lifetime.
			bucket.connectionKeys.delete(bucketKey);
			bucket.connectionKeys = undefined;
		}
	}

	// Rotate windows if needed
	const elapsed = now - bucket.windowStart;
	if (elapsed >= windowMs * 2) {
		bucket.prev = 0;
		bucket.curr = 0;
		bucket.windowStart = now;
	} else if (elapsed >= windowMs) {
		bucket.prev = bucket.curr;
		bucket.curr = 0;
		bucket.windowStart += windowMs;
	} else if (elapsed < 0) {
		// The system time was set back. Keep the count, not the distance.
		bucket.windowStart = now;
	}

	// Estimate count in sliding window using weighted average
	const windowElapsed = now - bucket.windowStart;
	const weight = Math.max(0, 1 - windowElapsed / windowMs);
	const estimated = bucket.prev * weight + bucket.curr;

	if (estimated >= points) {
		// The calls of a window count less and less during the next one. A full
		// window needs to end first, and at its very end still counts in full.
		// The thousandth makes up for rounding.
		const full = bucket.curr >= points;
		const free = windowMs * (1 - (full ? points / bucket.curr : (points - bucket.curr) / bucket.prev)) + (full ? windowMs : 0);
		return { ok: false, retryAfter: Math.floor(free - windowElapsed + 0.001) + 1, bucket: undefined, windowStart: 0 };
	}

	bucket.curr++;
	return { ok: true, retryAfter: 0, bucket, windowStart: bucket.windowStart };
}

/**
 * Right-to-erasure (`live.forget`): drop a user's rate-limit buckets. The
 * default bucket key is `_tenantKey(tenantId, path + '\0' + userKey)`, so one
 * user's buckets end with `\0{userId}` and, under multi-tenancy, start with
 * `{tenantId}\0`. Both guards together scope the purge to a single tenant's
 * buckets for a single user. A custom `key` resolver that returns a
 * non-identity value is not user-addressable and is left untouched. Buckets are
 * counters-only and short-lived (windowMs*2 sweep), so a rare over-match in a
 * mixed tenant/no-tenant deployment at worst resets one rate-limit window - no
 * PII is exposed.
 * @param {string | null} tenantId
 * @param {string} userId
 * @returns {number} buckets removed
 */
export function _purgeRateLimitUser(tenantId, userId) {
	if (typeof userId !== 'string' || userId.length === 0) return 0;
	const suffix = '\0' + userId;
	const prefix = tenantId ? tenantId + '\0' : null;
	let n = 0;
	for (const [key, bucket] of _rateLimits) {
		if (!key.endsWith(suffix)) continue;
		if (prefix !== null && !key.startsWith(prefix)) continue;
		removeBucket(key, bucket);
		n++;
	}
	return n;
}

/** @param {{points:number, window:number}} rule @param {string} label */
function readRule(rule, label) {
	if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new TypeError(label + ' must be an object');
	const { points, window } = rule;
	if (!Number.isFinite(points) || points <= 0) throw new TypeError(label + '.points must be a positive number (finite)');
	if (!Number.isFinite(window) || window <= 0) throw new TypeError(label + '.window must be a positive number (finite milliseconds)');
	return { points, window };
}

/**
 * Wraps a live() function with a sliding window rate limiter.
 *
 * @param {{ points: number, window: number, key?: (ctx: any) => string, name?: string }} config
 * @param {Function} fn - Handler function (ctx, ...args)
 * @returns {Function}
 */
const _liveRateLimit = function rateLimit(config, fn) {
	_assertRpcWrapperTarget('live.rateLimit()', fn);
	if (config && typeof config === 'object') {
		const names = new Set(Object.getOwnPropertyNames(config));
		// Also catch inherited settings copied from adapter and extension limiters.
		for (const name of ['interval', 'store']) if (name in config) names.add(name);
		for (const name of names) {
			if (name !== 'points' && name !== 'window' && name !== 'key' && name !== 'name') {
				throw new TypeError('[svelte-realtime] live.rateLimit: unknown option ' + JSON.stringify(name) + '. Use points, window (milliseconds) and optional key and name.');
			}
		}
	}
	const { points, window: windowMs } = readRule(config, '[svelte-realtime] live.rateLimit: config');
	const { key: keyFn = _getIdentityKey, name } = config;
	_assertWrapperName('live.rateLimit', name);
	if (typeof keyFn !== 'function') throw new TypeError('[svelte-realtime] live.rateLimit: key must be a function');
	_assertPlainOption(keyFn, 'live.rateLimit: key', 'Look the value up in the upgrade hook and keep it in ctx.user.');
	let warnedNoKey = false;

	const bind = (/** @type {Function} */ target, own = _wrapperState()) => async function rateLimitedWrapper(ctx, ...args) {
		const userKey = keyFn(ctx);
		// A key without a text of its own is the same for every caller.
		if (userKey == null || typeof userKey === 'object' || typeof userKey === 'function') {
			if (userKey != null) _refuseKey(userKey);
			else if (_IS_DEV && !warnedNoKey && keyFn !== _getIdentityKey) {
				warnedNoKey = true;
				console.warn('[svelte-realtime] live.rateLimit: key returned ' + userKey + ', so all such callers share one limit. Return a string or a number, such as ctx.user.id.\n  See: https://svti.me/rate-limit');
			}
		}
		// Tenant-scope the bucket so a custom `key` resolver that returns a
		// tenant-ambiguous value cannot let one tenant spend (or evade) another's
		// limit. Null tenant -> unchanged. The default identity key is already
		// per-user, so this is a fairness/consistency guard more than a leak fix.
		const path = name !== undefined ? name + '//' : _budgetPath(ctx, rateLimitedWrapper, /** @type {any} */ (rateLimitedWrapper).__rateLimitPath, own, windowMs);
		const bucketKey = _tenantKey(ctx.tenantId, path + '\0' + userKey);
		// Refund any registry pre-charge only after keyFn(ctx) succeeds (so a
		// throwing custom key resolver keeps the pre-charge and stays bounded),
		// and before consuming the inner bucket (so deleting an empty pre-charge
		// bucket frees its _RATE_LIMIT_MAX slot first).
		if (ctx !== null && typeof ctx === 'object') {
			const pre = /** @type {any} */ (ctx)[_REG_PRECHARGED];
			if (pre && !pre.refunded) {
				pre.refunded = true;
				if (pre.bucket.windowStart === pre.windowStart && pre.bucket.curr > 0) {
					pre.bucket.curr--;
				} else if (pre.bucket.windowStart === pre.windowStart + pre.windowMs && pre.bucket.prev > 0) {
					pre.bucket.prev--;
				}
				if (pre.bucket.curr === 0 && pre.bucket.prev === 0 && _rateLimits.get(pre.bucketKey) === pre.bucket) {
					removeBucket(pre.bucketKey, pre.bucket);
				}
			}
		}
		const result = _consumeRateLimitBucket(bucketKey, points, windowMs, ctx, keyFn === _getIdentityKey ? userKey : undefined);
		if (!result.ok) {
			const err = new LiveError('RATE_LIMITED', 'Too many requests');
			/** @type {any} */ (err).retryAfter = result.retryAfter;
			throw err;
		}
		return target(ctx, ...args);
	};

	const wrapper = bind(fn);
	_setRouteWrapper(wrapper, bind, fn);
	if (name !== undefined) /** @type {any} */ (wrapper).__hasOwnName = true;
	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isRateLimited = true;
	_markLayer(wrapper);
	/** @type {any} */ (wrapper).__rateLimitPath = '';
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

/**
 * Registry-level rate-limit config: default applies to every RPC path that
 * doesn't have a per-handler `live.rateLimit(...)` wrapper, with per-path
 * overrides and per-path opt-outs. Stream subscribes are not rate-limited
 * by this primitive.
 *
 * @type {{ default: { points: number, window: number } | null, overrides: Map<string, { points: number, window: number }>, exempt: Set<string> } | null}
 */
export let _rateLimitConfig = null;

/**
 * Configure registry-level rate limits. Pass `null` to clear.
 *
 * @example
 * live.rateLimits({
 *   default: { points: 200, window: 10_000 },
 *   overrides: {
 *     'chat/sendMessage': { points: 50, window: 10_000 },
 *     'orders/create':    { points: 5,  window: 60_000 }
 *   },
 *   exempt: ['presence/moveCursor', 'cursor/move']
 * });
 *
 * Resolution order (per RPC call):
 *   1. Path is in `exempt` -> no rate limit.
 *   2. Outermost wrapper is `live.rateLimit(...)` -> per-handler rule applies
 *      immediately and this registry is bypassed.
 *   3. A per-handler `live.rateLimit(...)` sits below another wrapper
 *      (`live.scoped`, `live.validated`, `live.lock`, `live.breaker`,
 *      `live.idempotent`) -> this registry pre-charges a separate per-path
 *      bucket so calls refused or short-circuited before reaching the inner
 *      limiter remain bounded; calls that reach the inner limiter refund the
 *      pre-charge and are charged once by the inner limiter.
 *   4. Path is in `overrides` -> override config applies.
 *   5. `default` is set -> default applies.
 *   6. Otherwise -> no rate limit.
 *
 * @param {{ default?: { points: number, window: number } | null, overrides?: Record<string, { points: number, window: number }>, exempt?: string[], maxBuckets?: number, overflow?: 'reject' | 'evict' } | null} config
 */
const _liveRateLimits = function rateLimits(config) {
	if (config === null) {
		_rateLimitConfig = null;
		_rateLimitMax = _DEFAULT_RATE_LIMIT_MAX;
		setOverflow('reject');
		return;
	}
	if (!config || typeof config !== 'object') {
		throw new Error('[svelte-realtime] live.rateLimits: config must be an object or null');
	}
	let nextMax = _DEFAULT_RATE_LIMIT_MAX;
	if (config.maxBuckets !== undefined) {
		if (!Number.isSafeInteger(config.maxBuckets) || config.maxBuckets < 1) {
			throw new TypeError('[svelte-realtime] live.rateLimits: maxBuckets must be a positive safe integer');
		}
		nextMax = config.maxBuckets;
	}
	/** @type {'reject' | 'evict'} */
	let nextOverflow = 'reject';
	if (config.overflow !== undefined) {
		if (config.overflow !== 'reject' && config.overflow !== 'evict') {
			throw new TypeError("[svelte-realtime] live.rateLimits: overflow must be 'reject' or 'evict'");
		}
		nextOverflow = config.overflow;
	}
	const { default: defaultRule } = config;
	const def = defaultRule == null ? null : readRule(defaultRule, '[svelte-realtime] live.rateLimits: default');
	const overrides = new Map();
	if (config.overrides) {
		if (typeof config.overrides !== 'object') throw new Error('[svelte-realtime] live.rateLimits: overrides must be an object keyed by path');
		for (const [path, rule] of Object.entries(config.overrides)) {
			overrides.set(path, readRule(rule, `[svelte-realtime] live.rateLimits: overrides[${path}]`));
		}
	}
	const exempt = new Set();
	if (config.exempt) {
		if (!Array.isArray(config.exempt)) throw new Error('[svelte-realtime] live.rateLimits: exempt must be an array of paths');
		for (const p of config.exempt) {
			if (typeof p !== 'string') throw new Error('[svelte-realtime] live.rateLimits: exempt entries must be strings');
			exempt.add(p);
		}
	}
	_rateLimitMax = nextMax;
	setOverflow(nextOverflow);
	_rateLimitConfig = { default: def, overrides, exempt };
};

/**
 * Resolve the registry-level rate-limit rule for a given path, or null if none.
 * Returns null if the path is exempt OR no default/override is configured.
 * Caller (`_checkRegistryRateLimit`) bypasses this when `live.rateLimit(...)`
 * is outermost (`fn.__isRateLimited`) and uses a pre-charge bucket when a
 * per-handler limiter sits below another wrapper (`fn.__rateLimitedChain`).
 * @param {string} path
 * @returns {{ points: number, window: number } | null}
 */
export function _resolveRegistryRateLimit(path) {
	if (!_rateLimitConfig) return null;
	if (_rateLimitConfig.exempt.has(path)) return null;
	const override = _rateLimitConfig.overrides.get(path);
	if (override) return override;
	return _rateLimitConfig.default;
}

/**
 * Apply the registry-level rate limit (`live.rateLimits`) to an RPC, binary
 * RPC, or upload start. Skips completely when `live.rateLimit(...)` is the
 * outermost wrapper (`fn.__isRateLimited`) or `path` is exempt. When a
 * per-handler `live.rateLimit(...)` sits below another wrapper
 * (`fn.__rateLimitedChain` with `!fn.__isRateLimited`), pre-charges a separate
 * `@reg` bucket (using `@`, which is forbidden in both tenant ids and RPC
 * paths) that the inner limiter refunds on entry, so calls refused or
 * short-circuited by an outer wrapper remain bounded while admitted calls are
 * charged once by the inner limiter. Returns `null` when admitted, or the
 * retry-after milliseconds when limited.
 * @param {any} fn
 * @param {string} path
 * @param {any} ctx
 * @returns {number | null}
 */
export function _checkRegistryRateLimit(fn, path, ctx) {
	if (!_rateLimitConfig || fn.__isRateLimited) return null;
	const rule = _resolveRegistryRateLimit(path);
	if (!rule) return null;
	const userKey = _getIdentityKey(ctx);
	if (fn.__rateLimitedChain) {
		const regKey = _tenantKey(ctx.tenantId, '@reg\0' + path + '\0' + userKey);
		const result = _consumeRateLimitBucket(regKey, rule.points, rule.window, ctx, userKey);
		if (!result.ok) return result.retryAfter ?? 0;
		if (ctx !== null && typeof ctx === 'object') {
			/** @type {any} */ (ctx)[_REG_PRECHARGED] = {
				bucketKey: regKey,
				bucket: result.bucket,
				windowStart: result.windowStart,
				windowMs: rule.window,
				refunded: false
			};
		}
		return null;
	}
	// Tenant-scope the registry-level bucket too (null tenant -> unchanged).
	const result = _consumeRateLimitBucket(_tenantKey(ctx.tenantId, path + '\0' + userKey), rule.points, rule.window, ctx, userKey);
	return result.ok ? null : (result.retryAfter ?? 0);
}

/** Test-only reset of the registry rate-limit config. */
export function _resetRateLimits() {
	_rateLimitConfig = null;
	_rateLimitMax = _DEFAULT_RATE_LIMIT_MAX;
	setOverflow('reject');
	_rateLimits.clear();
	_memberTenants.clear();
	_guestTenants.clear();
	_guestKeys = new WeakMap();
	_guestCount = 0;
	_rateLimitLastSweep = wallEpoch();
	_lastPressureSweep = -Infinity;
}

/**
 * Refuse a key that every caller would share: a promise, a function, or an
 * object whose text is the default one. Arrays and id objects with a text of
 * their own pass.
 * @param {any} key
 */
function _refuseKey(key) {
	_plainValue(key, 'live.rateLimit: key');
	let text = '[object ]';
	if (typeof key === 'object') try { text = String(key); } catch { /* no text of its own */ }
	if (text.includes('[object ')) throw new TypeError('[svelte-realtime] live.rateLimit: key returned a value without a text of its own, so every caller would share one limit. Return a string or a number, such as ctx.user.id.');
}

export function installRateLimit(live) {
	live.rateLimit = _liveRateLimit;
	live.rateLimits = _liveRateLimits;
}
