// @ts-check

/**
 * Shared reaction and cursor validation used by both the
 * multiplayer server (`live.multiplayer()`) and the browser client
 * (`MultiplayerRoom`) so client warnings and server enforcement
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
		if (value.length > REACTION_MAX_BYTES) return _INVALID;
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

export const CURSOR_WARNING = 'Dropped a cursor sample. Use finite numbers for coordinates and dimensions and plain JSON for other fields, within 2,048 UTF-8 bytes.';

/**
 * Copy a move or viewport report before queueing or publishing. The first
 * `offset` arguments identify the room and are outside the sample budget.
 * Coordinates are optional: a text or grid cursor sends its own fields, and
 * `null` says that the pointer has no position. The sample itself can be a
 * class instance, such as a vector, whose own fields are sent.
 * @param {any[]} args
 * @param {number} offset
 * @param {boolean} viewport
 * @returns {Record<string, any> | null}
 */
export function sanitizeCursor(args, offset, viewport) {
	const n = args.length - offset;
	const sample = args[offset];
	if (typeof sample === 'number') {
		// Positional samples retain their existing value on the wire.
		if (n > (viewport ? 4 : 2)) return null;
		for (let i = offset; i < args.length; i++) if (!Number.isFinite(args[i])) return null;
		return { value: n === 1 ? sample : args.slice(offset) };
	}
	if (n !== 1 || !sample || typeof sample !== 'object') return null;
	try {
		if (Array.isArray(sample)) return null;
		const keys = Object.keys(sample);
		// Construct common point samples directly. Two finite numbers always
		// fit, and the same prefix can carry additional fields.
		const pair = keys[0] === 'x' && keys[1] === 'y';
		/** @type {Record<string, any>} */
		const frame = {};
		let used = 0;
		if (pair) {
			const { x, y } = sample;
			if (x !== undefined) {
				if (x !== null && !Number.isFinite(x)) return null;
				frame.x = x;
				used++;
			}
			if (y !== undefined) {
				if (y !== null && !Number.isFinite(y)) return null;
				frame.y = y;
				used++;
			}
			if (keys.length === 2) return used ? frame : null;
		}
		// {"x":...,"y":...} costs 11 bytes plus at most 25 per number.
		const budget = { remaining: REACTION_MAX_NODES - used, bytes: pair ? 61 : 2 };
		for (let i = pair ? 2 : 0; i < keys.length; i++) {
			const k = keys[i];
			if (k === 'key' || k === 'viewport' || k === '_p' || k === '_n' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
			const raw = sample[k];
			if (raw === undefined) continue;
			if (_tooLong(k, REACTION_KEY_MAX_BYTES) || --budget.remaining < 0) return null;
			budget.bytes += _quotedBound(k) + 2;
			if (k === 'x' || k === 'y' || (viewport && (k === 'width' || k === 'height' || k === 'w' || k === 'h'))) {
				if (raw !== null && !Number.isFinite(raw)) return null;
				budget.bytes += 25;
				frame[k] = raw;
			} else {
				const clean = _sanitizeValue(raw, 1, budget);
				if (clean === _INVALID) return null;
				frame[k] = clean;
			}
		}
		if (budget.remaining === REACTION_MAX_NODES) return null;
		if (budget.bytes > REACTION_MAX_BYTES && _utf8Bytes(JSON.stringify(frame)) > REACTION_MAX_BYTES) return null;
		return frame;
	} catch {
		return null;
	}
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
