// @ts-check
import { now as runtimeNow } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { _assertRpcWrapperTarget } from './stream-declaration.js';
import { _getIdentityKey } from './identity.js';
import { _tenantKey } from './tenant.js';
import { _rateLimits } from './state.js';

/** @type {number} */
let _rateLimitLastSweep = runtimeNow();

/** Hard cap on rate limit buckets to prevent memory exhaustion */
const _RATE_LIMIT_MAX = 5000;

/**
 * Per-call symbol carrying a pre-charged registry rate-limit slot when a
 * handler has an inner `live.rateLimit(...)` below another wrapper (such as
 * `live.scoped`, `live.validated`, `live.lock`, or `live.breaker`). Calls
 * refused or short-circuited before reaching the inner limiter keep the
 * registry charge; calls that reach the inner limiter refund it once and are
 * charged solely by the inner limiter.
 */
const _REG_PRECHARGED = Symbol('svelte-realtime.regRateLimitPrecharged');

// An exhausted configured bucket refuses before the protected handler runs.
// Bucket-table capacity and application errors have the same public code.
/** @type {WeakSet<LiveError>} */
const _quotaRefusals = new WeakSet();

/** @param {LiveError} error */
export function _isQuotaRefusal(error) {
	return _quotaRefusals.has(error);
}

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
 * @returns {{ ok: boolean, retryAfter?: number, bucket?: { prev: number, curr: number, windowStart: number, windowMs: number }, windowStart?: number }}
 */
export function _consumeRateLimitBucket(bucketKey, points, windowMs) {
	const now = runtimeNow();

	// Lazy sweep: prune stale entries every 30s, sweep all entries
	if (now - _rateLimitLastSweep > 30000) {
		_rateLimitLastSweep = now;
		for (const [k, bucket] of _rateLimits) {
			if (now - bucket.windowStart >= bucket.windowMs * 2) {
				_rateLimits.delete(k);
			}
		}
	}

	let bucket = _rateLimits.get(bucketKey);

	// Hard cap on new buckets only - existing identities always pass through
	if (!bucket && _rateLimits.size >= _RATE_LIMIT_MAX) {
		for (const [k, b] of _rateLimits) {
			if (now - b.windowStart >= b.windowMs * 2) _rateLimits.delete(k);
		}
		if (_rateLimits.size >= _RATE_LIMIT_MAX) {
			throw new LiveError('RATE_LIMITED', 'Too many concurrent rate-limit identities');
		}
	}
	if (!bucket) {
		bucket = { prev: 0, curr: 0, windowStart: now, windowMs };
		_rateLimits.set(bucketKey, bucket);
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
	}

	// Estimate count in sliding window using weighted average
	const windowElapsed = now - bucket.windowStart;
	const weight = Math.max(0, 1 - windowElapsed / windowMs);
	const estimated = bucket.prev * weight + bucket.curr;

	if (estimated >= points) {
		return { ok: false, retryAfter: Math.ceil(windowMs - windowElapsed) };
	}

	bucket.curr++;
	return { ok: true, bucket, windowStart: bucket.windowStart };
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
	for (const key of [..._rateLimits.keys()]) {
		if (!key.endsWith(suffix)) continue;
		if (prefix !== null && !key.startsWith(prefix)) continue;
		_rateLimits.delete(key);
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
 * @param {{ points: number, window: number, key?: (ctx: any) => string }} config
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
			if (name !== 'points' && name !== 'window' && name !== 'key') {
				throw new TypeError('[svelte-realtime] live.rateLimit: unknown option ' + JSON.stringify(name) + '. Use points, window (milliseconds) and optional key.');
			}
		}
	}
	const { points, window: windowMs } = readRule(config, '[svelte-realtime] live.rateLimit: config');
	const { key: keyFn = _getIdentityKey } = config;
	if (typeof keyFn !== 'function') throw new TypeError('[svelte-realtime] live.rateLimit: key must be a function');

	const wrapper = async function rateLimitedWrapper(ctx, ...args) {
		const userKey = keyFn(ctx);
		// Tenant-scope the bucket so a custom `key` resolver that returns a
		// tenant-ambiguous value cannot let one tenant spend (or evade) another's
		// limit. Null tenant -> unchanged. The default identity key is already
		// per-user, so this is a fairness/consistency guard more than a leak fix.
		const bucketKey = _tenantKey(ctx.tenantId, /** @type {any} */ (wrapper).__rateLimitPath + '\0' + userKey);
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
					_rateLimits.delete(pre.bucketKey);
				}
			}
		}
		const result = _consumeRateLimitBucket(bucketKey, points, windowMs);
		if (!result.ok) {
			const err = new LiveError('RATE_LIMITED', 'Too many requests');
			/** @type {any} */ (err).retryAfter = result.retryAfter;
			_quotaRefusals.add(err);
			throw err;
		}
		return fn(ctx, ...args);
	};

	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isRateLimited = true;
	/** @type {any} */ (wrapper).__rateLimitPath = '';
	/** @type {any} */ (wrapper).__wrappedFn = fn;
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
 * @param {{ default?: { points: number, window: number } | null, overrides?: Record<string, { points: number, window: number }>, exempt?: string[] } | null} config
 */
const _liveRateLimits = function rateLimits(config) {
	if (config === null) {
		_rateLimitConfig = null;
		return;
	}
	if (!config || typeof config !== 'object') {
		throw new Error('[svelte-realtime] live.rateLimits: config must be an object or null');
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
		const result = _consumeRateLimitBucket(regKey, rule.points, rule.window);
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
	const result = _consumeRateLimitBucket(_tenantKey(ctx.tenantId, path + '\0' + userKey), rule.points, rule.window);
	return result.ok ? null : (result.retryAfter ?? 0);
}

/** Test-only reset of the registry rate-limit config. */
export function _resetRateLimits() {
	_rateLimitConfig = null;
	_rateLimits.clear();
}

export function installRateLimit(live) {
	live.rateLimit = _liveRateLimit;
	live.rateLimits = _liveRateLimits;
}
