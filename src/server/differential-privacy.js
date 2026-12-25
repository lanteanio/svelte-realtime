import { createHmac } from 'node:crypto';
import { _IS_DEV } from './env.js';
import { state } from './state.js';
import { _assertPlainOption, _isPromised } from './plain-value.js';
import { _scalarId } from './identity.js';

/** An array counts by its text. @param {any[]} id */
function _arrayId(id) {
	let text;
	try { text = String(id); } catch { return null; }
	return text === '' || text.includes('[object ') ? null : 'a:' + text;
}

/**
 * Aggregate publication controls: contributor thresholds and keyed noise.
 * Below k, suppression retains the last published value. Perturbation adds
 * zero-mean Laplace or Gaussian noise to selected numeric fields.
 *
 * Noise draws use HMAC-SHA256 with the operator secret and a domain containing
 * an empty reserved tenant slot, topic, window and draw counter. Replicas emit the
 * same draws with the same secret; public inputs alone cannot reproduce them.
 * A secret is required. Using the full keyed hash avoids a small PRNG seed's
 * enumerable noise vectors and keeps deterministic simulation reproducible.
 *
 * This mechanism does not provide a differential privacy guarantee: it does
 * not clip contributions or account for composed releases. The offset stays
 * constant within each window, so differences between releases expose exact
 * aggregate changes. Erasure resets change the offset generation; an optional
 * durable store restores that generation across restarts and replicas. One known
 * true value removes that offset from past and future releases of that field.
 * A sliding window re-seeds only on a slide that changes its value; a continuous
 * observer still learns each bucket's exact change, so it can link the releases
 * around every changing slide and average their independent draws away.
 * Epsilon, delta and sensitivity only set the noise scale.
 */

const DEFAULTS = { k: 5, epsilon: 1.0, delta: 1e-5, sensitivity: 1, noise: 'laplace', strategy: 'hybrid' };

/**
 * Validate and normalize a `privacy` config at aggregate-declaration time so a
 * bad shape throws once, not on every publish. Returns the normalized config
 * (defaults filled), or null when privacy is not configured.
 *
 * @param {any} privacy
 * @param {string} label - aggregate topic, for error messages
 * @returns {null | { k: number, epsilon: number, delta: number, sensitivity: number, noise: 'laplace' | 'gaussian', strategy: 'suppress' | 'perturb' | 'hybrid', contributor: ((data: any) => any) | null, fields: string[] | null }}
 */
export function _normalizeAggregatePrivacy(privacy, label) {
	if (privacy == null) return null;
	if (typeof privacy !== 'object') {
		throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy must be an object { k, epsilon, strategy, noise, contributor, ... }`);
	}
	const cfg = { ...DEFAULTS, contributor: null, fields: null };
	if (privacy.strategy !== undefined) {
		if (privacy.strategy !== 'suppress' && privacy.strategy !== 'perturb' && privacy.strategy !== 'hybrid') {
			throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.strategy must be 'suppress', 'perturb', or 'hybrid'`);
		}
		cfg.strategy = privacy.strategy;
	}
	if (privacy.noise !== undefined) {
		if (privacy.noise !== 'laplace' && privacy.noise !== 'gaussian') {
			throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.noise must be 'laplace' or 'gaussian'`);
		}
		cfg.noise = privacy.noise;
	}
	for (const num of ['k', 'epsilon', 'delta', 'sensitivity']) {
		if (privacy[num] !== undefined) {
			const v = privacy[num];
			if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
				throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.${num} must be a positive finite number`);
			}
			cfg[num] = v;
		}
	}
	// delta is a probability for the Gaussian mechanism; sigma = sqrt(2 ln(1.25/delta))
	// goes imaginary (NaN) once delta >= 1.25, so reject delta >= 1 (it should be tiny).
	if (cfg.delta >= 1) {
		throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.delta must be < 1 (a probability for the Gaussian mechanism, typically very small e.g. 1e-5)`);
	}
	if (privacy.contributor !== undefined) {
		if (typeof privacy.contributor !== 'function') {
			throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.contributor must be a function (data) => id`);
		}
		_assertPlainOption(privacy.contributor, "live.aggregate '" + label + "': privacy.contributor", 'Put the id of the contributor on the event before you publish it.');
		cfg.contributor = privacy.contributor;
	}
	if (privacy.fields !== undefined) {
		if (!Array.isArray(privacy.fields) || privacy.fields.some((f) => typeof f !== 'string')) {
			throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.fields must be an array of field names`);
		}
		// Keep the declared field list sorted for deterministic inspection.
		cfg.fields = [...privacy.fields].sort();
	}
	// k-anonymity needs to count distinct contributors; without an extractor it
	// cannot, so a suppress/hybrid strategy requires one.
	if ((cfg.strategy === 'suppress' || cfg.strategy === 'hybrid') && !cfg.contributor) {
		throw new Error(`[svelte-realtime] live.aggregate '${label}': privacy.strategy '${cfg.strategy}' requires privacy.contributor (data) => id to count the k-anonymity cohort. Use strategy 'perturb' for noise-only.`);
	}
	return cfg;
}

/**
 * Window seeds share one block budget. Each field needs at most two draws,
 * so only its first block is cached. Limit the number of window maps too
 * for workloads with many small aggregates.
 * @typedef {{ seed: string, seedBuf: Buffer, blocks: Map<string, Buffer> }} NoiseWindow
 */
/** @type {Map<string, NoiseWindow>} */
const _noiseBlockCache = new Map();
const _NOISE_BLOCK_CACHE_MAX = 8192;
const _NOISE_WINDOW_CACHE_MAX = 64;
let _noiseBlockCount = 0;
/**
 * A secret change invalidates every block, so the secret stays out of
 * individual cache keys while remaining part of cache identity.
 * @type {string | null}
 */
let _noiseBlockCacheSecret = null;

/**
 * Drop the oldest other window. If dynamic fields fill the entire cache
 * in a single window, keep its map and discard the stale blocks.
 * @param {NoiseWindow} [active]
 */
function _evictNoiseWindow(active) {
	const windows = _noiseBlockCache.values();
	let oldest = windows.next().value;
	if (oldest === active && _noiseBlockCache.size > 1) oldest = windows.next().value;
	_noiseBlockCount -= oldest.blocks.size;
	if (oldest === active) oldest.blocks.clear();
	else _noiseBlockCache.delete(oldest.seed);
}

/**
 * @param {string} seed
 * @param {string} secret
 * @returns {NoiseWindow}
 */
function _noiseWindow(seed, secret) {
	if (_noiseBlockCacheSecret !== secret) {
		_resetNoiseBlockCache();
		_noiseBlockCacheSecret = secret;
	}
	let entry = _noiseBlockCache.get(seed);
	if (!entry) {
		if (_noiseBlockCache.size >= _NOISE_WINDOW_CACHE_MAX) _evictNoiseWindow();
		entry = { seed, seedBuf: Buffer.from(seed, 'utf8'), blocks: new Map() };
		_noiseBlockCache.set(seed, entry);
	}
	return entry;
}

/**
 * Keyed uniform stream for a single field's noise draws: counter-mode
 * HMAC-SHA256 under the operator `privacySecret`, domain-separated by
 * length-prefixed `(seedStr, field)` so adding/removing fields or a field
 * transitioning between null/NaN and finite never shifts another field's draw.
 *
 * @param {NoiseWindow} entry - blocks for this tenant, topic, window and generation
 * @param {string} field - aggregate field name
 * @param {string} secret - operator privacy secret (never published)
 * @param {boolean} cache - admit new blocks within the per-publish budget
 * @returns {{ float: () => number }}
 */
function _keyedFieldUniforms(entry, field, secret, cache) {
	const { seedBuf, blocks } = entry;
	const derive = (counter) => {
		const fieldBuf = Buffer.from(field, 'utf8');
		const hdr = Buffer.alloc(12);
		hdr.writeUInt32BE(counter, 0);
		hdr.writeUInt32BE(seedBuf.length, 4);
		hdr.writeUInt32BE(fieldBuf.length, 8);
		return createHmac('sha256', secret)
			.update(hdr)
			.update(seedBuf)
			.update(fieldBuf)
			.digest();
	};
	let block = blocks.get(field);
	if (block === undefined) {
		block = derive(0);
		// A reentrant publish can evict this window between field reads.
		if (cache && _noiseBlockCache.get(entry.seed) === entry) {
			while (_noiseBlockCount >= _NOISE_BLOCK_CACHE_MAX) _evictNoiseWindow(entry);
			blocks.set(field, block);
			_noiseBlockCount++;
		}
	}
	let off = 0;
	let counter = 0;
	return {
		float() {
			if (off + 6 > block.length) {
				block = derive(++counter);
				off = 0;
			}
			// 48 bits: exactly representable in a double, so no precision loss.
			let v = 0;
			for (let i = 0; i < 6; i++) v = v * 256 + block[off + i];
			off += 6;
			return v / 281474976710656; // 2^48
		}
	};
}

/** Drop every memoized noise block (test/reset seam). */
export function _resetNoiseBlockCache() {
	_noiseBlockCache.clear();
	_noiseBlockCount = 0;
	_noiseBlockCacheSecret = null;
}

/** Zero-mean Laplace draw with scale b. inverse-CDF over one uniform draw. */
function _laplace(gen, b) {
	const u = gen.float() - 0.5;
	// Clamp the inverse-CDF argument away from 0: a draw of exactly 0 (the only
	// value where 1 - 2|u| = 0, probability 2^-48 off the 48-bit keyed stream)
	// would give log(0) = -Infinity.
	// The clamp caps the tail at a large-but-finite value instead.
	const arg = Math.max(1 - 2 * Math.abs(u), 1e-12);
	return -b * Math.sign(u) * Math.log(arg);
}

/** Zero-mean Gaussian draw with std sigma. Box-Muller over two uniform draws. */
function _gaussian(gen, sigma) {
	// Guard u1 away from 0 so log is finite.
	const u1 = 1 - gen.float();
	const u2 = gen.float();
	return sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Apply the privacy layer to a freshly computed aggregate state.
 *
 * @param {Record<string, any>} computed - the reduced aggregate (compute() applied)
 * @param {number} cohortSize - distinct contributors observed for this window
 * @param {string} seedStr - `${tenantId} ${topic} ${windowStart}` (stable per replica + per window; tenantId is '' under the global-aggregate model)
 * @param {{ k: number, epsilon: number, delta: number, sensitivity: number, noise: 'laplace' | 'gaussian', strategy: string, fields: string[] | null }} cfg
 * @param {string | null} [secret] - operator privacy secret (`realtime({ privacySecret })`); REQUIRED before any noise is drawn
 * @returns {{ suppress: true } | { suppress: false, value: Record<string, any> }}
 */
export function _applyAggregatePrivacy(computed, cohortSize, seedStr, cfg, secret) {
	if (cfg.strategy !== 'perturb' && cohortSize < cfg.k) {
		// Below k: hold the last value. Never emit null / a marker - that leaks
		// the sub-threshold transition k-anonymity is meant to hide.
		return { suppress: true };
	}
	if (cfg.strategy === 'suppress') {
		return { suppress: false, value: computed };
	}
	if (!computed || typeof computed !== 'object') {
		return { suppress: false, value: computed };
	}
	// Fail loudly, never silently: noise seeded from public inputs alone is
	// attacker-recomputable (a subscriber subtracts it and recovers the exact
	// aggregate), so emitting it would advertise privacy while providing none.
	if (typeof secret !== 'string' || secret.length === 0) {
		throw new Error(
			'[svelte-realtime] live.aggregate privacy: keyed statistical noise requires an operator secret. ' +
			'Set realtime({ privacySecret: process.env.PRIVACY_SECRET }) (shared by every replica). ' +
			"Use strategy 'suppress' for k-anonymity-only."
		);
	}
	const scale = cfg.noise === 'gaussian'
		? Math.sqrt(2 * Math.log(1.25 / cfg.delta)) * cfg.sensitivity / cfg.epsilon
		: cfg.sensitivity / cfg.epsilon;
	const sample = cfg.noise === 'gaussian' ? _gaussian : _laplace;
	const out = Array.isArray(computed) ? computed.slice() : { ...computed };
	const fields = cfg.fields || Object.keys(out).sort();
	// Oversized publishes must not evict their own first fields on every pass.
	let remaining = _NOISE_BLOCK_CACHE_MAX;
	let entry;
	for (const f of fields) {
		if (typeof out[f] === 'number' && Number.isFinite(out[f])) {
			entry ??= _noiseWindow(seedStr, secret);
			out[f] = out[f] + sample(_keyedFieldUniforms(entry, String(f), secret, remaining-- > 0), scale);
		}
	}
	return { suppress: false, value: out };
}

/**
 * Gate one aggregate publish through the privacy layer. `holder` is the
 * single-state aggregate entry or a per-window state; it carries `privacy`
 * (normalized config), the cohort (a `cohort` Set, or `bucketCohorts` for a
 * sliding window), `_windowStart` (the seed boundary), and `_lastWire` (updated
 * to the last value that passed the gate so the initial-load loader and a
 * held-suppression both return a gated value, never the live below-k state).
 *
 * @param {any} holder
 * @param {Record<string, any>} computed
 * @param {string} topic
 * @returns {{ publish: false } | { publish: true, value: Record<string, any> }}
 */
export function _gateAggregate(holder, computed, topic) {
	const cfg = holder.privacy;
	if (!cfg) return { publish: true, value: computed };
	let cohortSize;
	if (cfg.strategy === 'perturb') {
		cohortSize = Number.POSITIVE_INFINITY; // noise-only never suppresses
	} else if (holder.bucketCohorts) {
		// Sliding window: distinct contributors across the active buckets.
		const u = new Set();
		for (const bc of holder.bucketCohorts) { if (bc) for (const c of bc) u.add(c); }
		cohortSize = u.size;
	} else {
		cohortSize = holder.cohort ? holder.cohort.size : 0;
	}
	// NUL-joined so distinct tenant, topic, window and generation values cannot collide
	// into the same seed - topics and ids never contain NUL, whereas a space
	// separator would be ambiguous the moment either field could hold one.
	// tenantId is '' under the global-aggregate model (aggregates are one entry
	// per topic, already tenant-distinct upstream); the slot is reserved for a
	// future per-tenant identity.
	const seedStr = (holder._tenantId || '') + '\0' + topic + '\0' + (holder._windowStart || 0) + (holder._noiseGeneration || '');
	const r = _applyAggregatePrivacy(computed, cohortSize, seedStr, cfg, state.privacySecret);
	if (r.suppress) return { publish: false };
	holder._lastWire = r.value;
	return { publish: true, value: r.value };
}

/** Dev-warn dedup: one-shot when a contributor returns no id. */
let _contributorWarned = false;

/**
 * Add a contributor id to a k-anonymity cohort Set, bounded and fail-soft:
 *
 * - A null/undefined id (a buggy `contributor`) cannot count toward k; warn once
 *   in dev (such events would otherwise collapse to one cohort entry, leaving the
 *   aggregate permanently suppressed) and skip it.
 * - Stop growing the Set once it holds `k` distinct contributors: the gate only
 *   asks `size >= k`, so retaining more wastes unbounded memory on a
 *   high-cardinality contributor (a lifetime / single-state cohort never resets).
 *   This bounds every cohort Set at O(k).
 *
 * @param {Set<any>} set
 * @param {any} id
 * @param {number} k
 */
export function _cohortAdd(set, id, k) {
	// A Set compares objects by identity, so an object that is built for each
	// event, and a promise, would count one person once per event. An object
	// counts by its text or its bytes, as an id of a connection does.
	if (id !== null && typeof id === 'object') id = _isPromised(id) ? null : Array.isArray(id) ? _arrayId(id) : _scalarId(id);
	if (id == null) {
		if (_IS_DEV && !_contributorWarned) {
			_contributorWarned = true;
			console.warn(
				'[svelte-realtime] live.aggregate privacy.contributor returned no id that can be counted (null, undefined, a promise or an object without a text of its own); ' +
				'k-anonymity cannot count this contributor, so the aggregate may stay suppressed. ' +
				'Return a stable id (e.g. a user id) from contributor(data).'
			);
		}
		return;
	}
	if (set.size < k) set.add(id);
}
