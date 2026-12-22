import { createHmac } from 'node:crypto';
import { format as formatUrl } from 'node:url';
import { isAnyArrayBuffer, isBooleanObject, isDate, isNumberObject, isRegExp, isStringObject } from 'node:util/types';

/**
 * Default sensitive-key set stripped when redaction defaults are on. This is a
 * deliberate local copy of the same constant in the extensions package
 * (shared/sensitive.js): svelte-realtime never imports
 * svelte-adapter-uws-extensions (the package boundary runs the other way), and
 * a redaction default is a security constant worth keeping local and auditable
 * rather than coupling across independently-versioned packages. Excludes the
 * bare substring "key" because legitimate id-like fields often contain it.
 */
export const SENSITIVE_KEY_RE = /token|secret|password|auth|session|cookie|jwt|credential/i;

const MASK_TOKEN = '***';

// Cache only the wrapper by declaration function so both the stream and
// publisher policy resolve to the same callback. No payloads are retained.
const checkedRedactors = new WeakMap();

const SHAPE = "{ fields: { email: 'mask' }, defaults, hashSalt }";

// A rule outside `fields` would protect nothing.
function _checkRules(config) {
	const proto = Object.getPrototypeOf(config);
	if (proto !== Object.prototype && proto !== null) {
		throw new Error('[svelte-realtime] piiRedact must be true, a function (data) => projection, or a plain object ' + SHAPE);
	}
	for (const key of Object.getOwnPropertyNames(config)) {
		if (key === 'fields' || key === 'defaults' || key === 'hashSalt') continue;
		throw new Error("[svelte-realtime] piiRedact does not know '" + key + "'. Name each field under `fields`: " + SHAPE);
	}
}

// Never silently ignore a rule inherited from another policy. The same
// map stays live for applications that load their rules after declaration.
function _checkFieldMap(fields) {
	const proto = Object.getPrototypeOf(fields);
	if (proto !== Object.prototype && proto !== null) {
		throw new Error('[svelte-realtime] piiRedact fields must be a plain or null-prototype object with its own rules');
	}
}

function _fieldMode(fields, key, salt) {
	const mode = fields[key];
	if (mode !== 'omit' && mode !== 'mask' && mode !== 'hash') {
		throw new Error("[svelte-realtime] piiRedact field '" + key + "' mode must be 'omit', 'mask', or 'hash'");
	}
	if (mode === 'hash' && (typeof salt !== 'string' || salt.length === 0)) {
		throw new Error("[svelte-realtime] piiRedact 'hash' mode requires a non-empty hashSalt string (it keys the pseudonym so it is stable but not reversible)");
	}
	return mode;
}

/**
 * Build a UNIFORM PII redactor for a stream's wire egress. "Uniform" means the
 * same projection for every subscriber: redaction is applied once, before the
 * data reaches the replay buffer or the wire, so it composes with native
 * fan-out, replay (PII never rests in the buffer), and the cluster relay with
 * no per-subscriber machinery. Per-audience differences are expressed by
 * composing with `guard` + separate streams.
 *
 * The returned function is PURE and NON-MUTATING: it returns a redacted copy,
 * never altering the caller's object. This matters because a transform-less
 * stream hands its own data straight through (`wireData === data`), and that
 * object may also be retained by an app observer or read by `coalesceBy`.
 *
 * `config`:
 * - `true` - strip the default sensitive-key set (omit mode).
 * - `(data) => any` - a custom redactor, used as-is (the call site wraps it
 *   fail-closed). Use this for scalar payloads or bespoke shaping.
 * - `{ fields?, defaults?, hashSalt? }`:
 *   - `fields` - live own rules on a plain or null-prototype object,
 *     matched by key NAME at ANY nesting depth,
 *     e.g. `{ email: 'mask', ssn: 'omit', userId: 'hash' }`.
 *   - `defaults` - also strip the sensitive-key set (default `true`; set
 *     `false` to apply ONLY the explicit fields). Explicit fields always win
 *     over the default strip.
 *   - `hashSalt` - required when any field uses `'hash'`; keys the HMAC so the
 *     pseudonym is stable across restarts and cluster instances yet not
 *     reversible without the salt.
 *
 * Modes: `omit` deletes the key; `mask` replaces the value with `'***'`
 * regardless of type; `hash` replaces it with a short HMAC-SHA256 pseudonym
 * (join-without-identity for analytics). Declarative field rules act on object
 * payloads; use a function redactor for scalar payloads.
 *
 * @param {true | ((data: any) => any) | { fields?: Record<string, 'omit' | 'mask' | 'hash'>, defaults?: boolean, hashSalt?: string }} config
 * @returns {(data: any) => any}
 */
export function createPiiRedactor(config) {
	if (config === true) {
		return (data) => _redactWalk(data, null, true, null, null);
	}
	if (typeof config === 'function') {
		let checked = checkedRedactors.get(config);
		if (!checked) {
			checked = function (data) {
				const value = config.call(this, data);
				if (typeof value?.then === 'function') {
					Promise.resolve(value).catch(() => {});
					throw new TypeError('piiRedact must return a synchronous projection');
				}
				return value;
			};
			checkedRedactors.set(config, checked);
		}
		return checked;
	}
	if (!config || typeof config !== 'object') {
		throw new Error("[svelte-realtime] piiRedact must be true, a function (data) => projection, or { fields, defaults, hashSalt }");
	}
	_checkRules(config);
	const fields = config.fields || null;
	const defaults = config.defaults !== false;
	const hashSalt = config.hashSalt;
	if (fields) {
		if (typeof fields !== 'object') {
			throw new Error("[svelte-realtime] piiRedact fields must be an object mapping field name to 'omit' | 'mask' | 'hash'");
		}
		_checkFieldMap(fields);
		for (const k of Object.getOwnPropertyNames(fields)) _fieldMode(fields, k, hashSalt);
	}
	if (!fields && !defaults) {
		throw new Error("[svelte-realtime] piiRedact has no effect: enable defaults (sensitive-key strip) or provide fields");
	}
	return (data) => {
		if (fields) _checkFieldMap(fields);
		return _redactWalk(data, fields, defaults, hashSalt, null);
	};
}

/**
 * Short keyed pseudonym for a value. HMAC (not a bare hash) so an attacker who
 * can enumerate candidate values (emails, ids) cannot recover the input without
 * the salt. 16 hex chars (64 bits) is ample for a stable join key.
 * @param {any} value
 * @param {string} salt
 */
function _hashValue(value, salt) {
	return createHmac('sha256', salt).update(String(value)).digest('hex').slice(0, 16);
}

/**
 * Cycle-safe, non-mutating recursive projection. Binary views become a
 * "[bytes: N]" placeholder so raw bytes (which may carry credentials) never
 * leak through a numeric-index walk. Copy native values without carrying
 * application serializers into the projected result.
 * @param {any} value
 * @param {Record<string, 'omit' | 'mask' | 'hash'> | null} fields
 * @param {boolean} defaults
 * @param {string | null | undefined} salt
 * @param {WeakSet<object> | null} seen
 */
function _redactWalk(value, fields, defaults, salt, seen) {
	if (!value || typeof value !== 'object') return typeof value === 'function' ? undefined : value;
	if (ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) {
		const len = /** @type {{ byteLength: number }} */ (value).byteLength;
		return '[bytes: ' + len + ']';
	}
	if (seen?.has(value)) return undefined;
	// Scalar-only rows need no cycle tracker.
	let tracked = false;
	let result;
	if (Array.isArray(value)) {
		(seen ??= new WeakSet()).add(value);
		tracked = true;
		result = new Array(value.length);
		for (let i = 0; i < value.length; i++) {
			result[i] = _redactWalk(value[i], fields, defaults, salt, seen);
		}
	} else {
		let pattern;
		if (Object.getPrototypeOf(value) !== Object.prototype) {
			if (isDate(value)) return new Date(Date.prototype.getTime.call(value)); // determinism-allow: copies a supplied timestamp without reading the clock
			if (value instanceof URL) {
				// For non-web schemes the path can be the entire payload.
				const href = formatUrl(value, { auth: false, search: false, fragment: false });
				return href.startsWith('https://') || href.startsWith('http://') ? new URL(href) : {};
			}
			if (isNumberObject(value)) return Number.prototype.valueOf.call(value);
			if (isStringObject(value)) return String.prototype.valueOf.call(value);
			if (isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
			if (isRegExp(value)) {
				// structuredClone copies the native pattern but drops custom fields.
				pattern = structuredClone(value);
				if (typeof value.lastIndex === 'number') pattern.lastIndex = value.lastIndex;
			}
		}
		result = {};
		for (const k of Object.keys(value)) {
			const mode = fields && Object.hasOwn(fields, k) ? _fieldMode(fields, k, salt) : undefined;
			if (mode === 'omit') continue;
			if (mode === undefined && defaults && SENSITIVE_KEY_RE.test(k)) continue;
			const v = mode === 'mask' ? MASK_TOKEN : value[k];
			if (typeof v === 'function') continue;
			let projected = v;
			if (mode === 'hash') projected = _hashValue(v, salt);
			else if (v && typeof v === 'object') {
				if (!tracked) {
					(seen ??= new WeakSet()).add(value);
					tracked = true;
				}
				projected = _redactWalk(v, fields, defaults, salt, seen);
			}
			if (k === '__proto__') {
				Object.defineProperty(result, k, { value: projected, enumerable: true, writable: true, configurable: true });
			} else result[k] = projected;
		}
		if (pattern) result = Object.defineProperties(pattern, Object.getOwnPropertyDescriptors(result));
	}
	if (tracked) seen.delete(value);
	return result;
}
