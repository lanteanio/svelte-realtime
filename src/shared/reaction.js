// @ts-check

/**
 * Shared reaction payload validation and sanitization used by both the
 * multiplayer server (`live.multiplayer()`) and the browser client
 * (`MultiplayerRoom.react()`) so client warnings and server enforcement
 * agree on every edge case.
 *
 * @module svelte-realtime/shared/reaction
 */

export const REACTION_TOKEN_MAX_BYTES = 256;
export const REACTION_MAX_BYTES = 2048;
export const REACTION_MAX_NODES = 32;
export const REACTION_MAX_DEPTH = 4;
export const REACTION_KEY_MAX_BYTES = 64;

const _INVALID = Symbol('reaction-invalid');
const _utf8 = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const _byteLength = typeof Buffer !== 'undefined' ? Buffer.byteLength : null;

/** @param {string} str */
function _utf8Bytes(str) {
	if (_byteLength) return _byteLength(str, 'utf8');
	return _utf8 ? _utf8.encode(str).length : str.length;
}

// A UTF-16 code unit needs at most three UTF-8 bytes before JSON escaping.
/** @param {string} str @param {number} limit */
function _tooLong(str, limit) {
	return str.length > limit || (3 * str.length > limit && _utf8Bytes(str) > limit);
}

// Two quotes plus at most one six-byte JSON escape per UTF-16 code unit.
/** @param {string} str */
function _quotedBound(str) {
	return 2 + 6 * str.length;
}

/**
 * Deep-copy a JSON-safe reaction metadata value under strict depth, node,
 * and key bounds. Plain-object properties whose value is `undefined` are
 * omitted (matching `JSON.stringify`); arrays reject `undefined`/holes and
 * all non-JSON / non-finite / non-plain values return `_INVALID`.
 * @param {any} value
 * @param {number} depth
 * @param {{ remaining: number, bytes: number }} budget
 * @returns {any}
 */
function _sanitizeValue(value, depth, budget) {
	if (typeof value === 'string') {
		budget.bytes += _quotedBound(value);
		return value;
	}
	if (value === null || typeof value === 'boolean') {
		budget.bytes += 5;
		return value;
	}
	if (typeof value === 'number') {
		// Sign, "0.00000" and up to 17 significant digits.
		budget.bytes += 25;
		return Number.isFinite(value) ? value : _INVALID;
	}
	if (typeof value !== 'object') return _INVALID;
	if (depth >= REACTION_MAX_DEPTH) return _INVALID;
	if (Array.isArray(value)) {
		if (value.length > budget.remaining) return _INVALID;
		budget.remaining -= value.length;
		budget.bytes += 2 + value.length; // brackets and separators
		const out = new Array(value.length);
		for (let i = 0; i < value.length; i++) {
			if (!(i in value)) return _INVALID;
			const elem = _sanitizeValue(value[i], depth + 1, budget);
			if (elem === _INVALID) return _INVALID;
			out[i] = elem;
		}
		return out;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return _INVALID;
	/** @type {Record<string, any>} */
	const out = {};
	budget.bytes += 2;
	for (const k of Object.keys(value)) {
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		const raw = value[k];
		if (raw === undefined) continue;
		if (_tooLong(k, REACTION_KEY_MAX_BYTES)) return _INVALID;
		if (--budget.remaining < 0) return _INVALID;
		budget.bytes += _quotedBound(k) + 2; // colon and comma
		const clean = _sanitizeValue(raw, depth + 1, budget);
		if (clean === _INVALID) return _INVALID;
		out[k] = clean;
	}
	return out;
}

/**
 * Validate and sanitize a reaction token and optional metadata object.
 * Reserved top-level keys (`key`, `token`, `_p`, `_n`) and prototype keys are
 * stripped from `at`. When `key` is supplied (server side), the returned
 * `frame` includes `{ key, token, ...metadata }`; when omitted (client side),
 * `frame` includes `{ token, ...metadata }` and `metadata` holds the cleaned
 * object (or `undefined` if `at` was nullish).
 *
 * @param {any} token
 * @param {any} at
 * @param {string} [key]
 * @returns {{ ok: true, frame: Record<string, any>, metadata: Record<string, any> | undefined } | { ok: false, reason: string }}
 */
export function sanitizeReaction(token, at, key) {
	if (typeof token !== 'string' || token.length === 0 || _tooLong(token, REACTION_TOKEN_MAX_BYTES)) {
		return { ok: false, reason: 'invalid or oversized reaction token' };
	}
	/** @type {Record<string, any>} */
	const frame = { token };
	/** @type {Record<string, any> | undefined} */
	let metadata;
	if (at !== undefined && at !== null) {
		if (typeof at !== 'object' || Array.isArray(at)) {
			return { ok: false, reason: 'reaction metadata must be a plain object' };
		}
		const proto = Object.getPrototypeOf(at);
		if (proto !== Object.prototype && proto !== null) {
			return { ok: false, reason: 'reaction metadata must be a plain object' };
		}
		if (key === undefined) metadata = {};
		const budget = { remaining: REACTION_MAX_NODES, bytes: 10 + _quotedBound(token) };
		for (const k of Object.keys(at)) {
			if (k === 'key' || k === 'token' || k === '_p' || k === '_n' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
			const raw = at[k];
			if (raw === undefined) continue;
			if (_tooLong(k, REACTION_KEY_MAX_BYTES)) {
				return { ok: false, reason: 'reaction metadata key exceeds ' + REACTION_KEY_MAX_BYTES + ' bytes' };
			}
			if (--budget.remaining < 0) {
				return { ok: false, reason: 'reaction metadata exceeds ' + REACTION_MAX_NODES + ' entries' };
			}
			budget.bytes += _quotedBound(k) + 2;
			const clean = _sanitizeValue(raw, 1, budget);
			if (clean === _INVALID) {
				return { ok: false, reason: 'reaction metadata contains unsupported values or exceeds depth ' + REACTION_MAX_DEPTH };
			}
			frame[k] = clean;
			if (metadata) metadata[k] = clean;
		}
		// The token alone always fits. Measure the cleaned payload exactly
		// only when its upper bound crosses the limit, before adding identity.
		if (budget.bytes > REACTION_MAX_BYTES) {
			try {
				if (_utf8Bytes(JSON.stringify(frame)) > REACTION_MAX_BYTES) {
					return { ok: false, reason: 'serialized reaction exceeds ' + REACTION_MAX_BYTES + ' bytes' };
				}
			} catch {
				return { ok: false, reason: 'reaction payload is not JSON-serializable' };
			}
		}
	}
	if (key !== undefined) frame.key = key;
	return { ok: true, frame, metadata };
}
