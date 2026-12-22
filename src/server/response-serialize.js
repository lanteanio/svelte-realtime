// @ts-check
import { _IS_DEV } from './env.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';

const MAX_WALK_DEPTH = 128;
const MAX_WALK_NODES = 10_000;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const bigIntValueOf = BigInt.prototype.valueOf;

/**
 * Return the error thrown while JSON-serializing `value` (or a TypeError when
 * `JSON.stringify` produces `undefined`), or `undefined` if `value` serializes
 * cleanly to a JSON string. Called only on the failure path after
 * `platform.send` has already thrown.
 * @param {any} value
 * @returns {unknown}
 */
export function _serializationError(value) {
	try {
		if (typeof JSON.stringify(value) === 'string') return undefined;
		return new TypeError('Value has no JSON representation');
	} catch (err) {
		return err;
	}
}

/**
 * Test whether a value can be serialized as a JSON string. Called only on the
 * failure path after `platform.send` has already thrown.
 * @param {any} value
 * @returns {boolean}
 */
export function _isSerializableJson(value) {
	return _serializationError(value) === undefined;
}

/**
 * Join a property key onto a dotted/bracketed path expression.
 * @param {string} parent
 * @param {string} key
 * @returns {string}
 */
function joinProp(parent, key) {
	if (IDENT_RE.test(key)) return parent ? `${parent}.${key}` : key;
	return `${parent}[${JSON.stringify(key)}]`;
}

/**
 * True when `val` is a boxed BigInt (including cross-realm), without invoking
 * `getPrototypeOf` Proxy traps.
 * @param {object} val
 * @returns {boolean}
 */
function isBoxedBigInt(val) {
	try {
		bigIntValueOf.call(val);
		return true;
	} catch {
		return false;
	}
}

/**
 * Walk `root` depth-first to find the first value that cannot be serialized as
 * JSON (a BigInt, a cycle, a throwing `toJSON`, or a throwing property/keys
 * trap). Runs only in development after `platform.send` has already failed.
 * @param {any} root
 * @param {string} rootLabel
 * @returns {string | null}
 */
function findInValue(root, rootLabel) {
	/** @type {Set<object>} */
	const ancestors = new Set();
	let visited = 0;

	/**
	 * @param {any} val
	 * @param {string} path
	 * @param {string} keyForToJson
	 * @param {number} depth
	 * @param {boolean} allowToJson
	 * @returns {string | null}
	 */
	function walk(val, path, keyForToJson, depth, allowToJson) {
		if (++visited > MAX_WALK_NODES || depth > MAX_WALK_DEPTH) return null;
		if (val === null || val === undefined) return null;
		const type = typeof val;
		if (type === 'bigint') return path || rootLabel;
		if (type !== 'object' && type !== 'function') return null;

		if (allowToJson) {
			let toJson;
			try {
				toJson = val.toJSON;
			} catch {
				return path || rootLabel;
			}
			if (typeof toJson === 'function') {
				let replacement;
				try {
					replacement = toJson.call(val, keyForToJson);
				} catch {
					return path || rootLabel;
				}
				if (replacement !== val) {
					return walk(replacement, path, keyForToJson, depth + 1, false);
				}
			}
		}

		if (type === 'function') return null;
		if (isBoxedBigInt(val)) return path || rootLabel;

		if (ancestors.has(val)) return path || rootLabel;
		ancestors.add(val);
		try {
			let isArr;
			try {
				isArr = Array.isArray(val);
			} catch {
				return path || rootLabel;
			}
			if (isArr) {
				let len;
				try {
					len = val.length;
				} catch {
					return path || rootLabel;
				}
				for (let i = 0; i < len; i++) {
					if (visited >= MAX_WALK_NODES) return null;
					const childPath = `${path}[${i}]`;
					let elem;
					try {
						elem = val[i];
					} catch {
						return childPath;
					}
					const found = walk(elem, childPath, String(i), depth + 1, true);
					if (found !== null) return found;
				}
				return null;
			}
			let keys;
			try {
				keys = Object.keys(val);
			} catch {
				return path || rootLabel;
			}
			for (let i = 0; i < keys.length; i++) {
				if (visited >= MAX_WALK_NODES) return null;
				const key = keys[i];
				const childPath = joinProp(path, key);
				let prop;
				try {
					prop = val[key];
				} catch {
					return childPath;
				}
				const found = walk(prop, childPath, key, depth + 1, true);
				if (found !== null) return found;
			}
			return null;
		} finally {
			ancestors.delete(val);
		}
	}

	return walk(root, '', '', 0, true);
}

/**
 * Locate the first unserializable value in a response envelope, preferring the
 * handler's `data` field so paths read like `[3].total` or `user.id`.
 * @param {any} envelope
 * @returns {string | null}
 */
export function _findUnserializableLocation(envelope) {
	if (envelope && typeof envelope === 'object') {
		let hasData = false;
		try {
			hasData = Object.prototype.hasOwnProperty.call(envelope, 'data');
		} catch {
			return 'response';
		}
		if (hasData) {
			let data;
			try {
				data = envelope.data;
			} catch {
				return 'data';
			}
			const inData = findInValue(data, 'data');
			if (inData !== null) return inData;
		}
	}
	return findInValue(envelope, 'response');
}

/**
 * Report a response that could not be serialized as JSON. Calls `onError` with
 * the endpoint path, the serialization error and the call context, and emits an
 * error-severity operational event with the path and reason (never the value).
 * In development, also locates and attaches the first unserializable position.
 *
 * @param {'server.rpc' | 'server.upload'} component
 * @param {string} path
 * @param {string} requestId
 * @param {unknown} err
 * @param {any} envelope
 * @param {((path: string, error: unknown, ctx: any) => void) | undefined} onError
 * @param {any} ctx
 */
export function _reportUnserializableResponse(component, path, requestId, err, envelope, onError, ctx) {
	if (onError) {
		try { onError(path, err, ctx); } catch {}
	}
	// The lines after the first name the properties of a cycle, and a record
	// keyed by user has its data there.
	const reason = diagnosticErrorMessage(err).split('\n', 1)[0];
	let location = null;
	if (_IS_DEV) {
		try {
			location = _findUnserializableLocation(envelope);
		} catch {
			location = null;
		}
	}
	/** @type {Record<string, unknown>} */
	const attributes = {
		path,
		requestId,
		reason,
		help: 'https://svti.me/errors'
	};
	if (location !== null) attributes.location = location;
	emitOperationalEvent({
		source: 'svelte-realtime',
		component,
		event: 'rpc.response.unserializable',
		severity: 'error',
		dataClass: 'application',
		message: 'A handler returned a value that cannot be serialized as JSON; the client received an internal error.',
		attributes
	});
}
