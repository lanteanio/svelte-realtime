// @ts-check
import { _IS_DEV } from './env.js';
import { diagnosticErrorMessage, emitOperationalEvent } from '../shared/diagnostic.js';
import { _report } from './reporter.js';

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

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
 * Join a property key onto a dotted/bracketed path expression.
 * @param {string} parent
 * @param {string} key
 * @returns {string}
 */
function joinProp(parent, key) {
	if (IDENT_RE.test(key)) return parent ? `${parent}.${key}` : key;
	return `${parent}[${JSON.stringify(key)}]`;
}

/** @param {any} value */
function throwsInJson(value) {
	try { JSON.stringify(value); return false; } catch { return true; }
}

/**
 * Follow the first property that JSON.stringify refuses, down to the value it
 * stops at. Runs only in development, after the send has failed. The depth
 * bound keeps a deeply nested result from being serialized at every level.
 * @param {any} value
 * @param {string} label the name of the whole value
 * @returns {string | null}
 */
function locate(value, label) {
	if (!throwsInJson(value)) return null;
	const seen = new Set();
	let path = '';
	for (let depth = 0; depth < 64 && value !== null && typeof value === 'object' && !seen.has(value); depth++) {
		seen.add(value);
		let refused = false;
		try {
			const list = Array.isArray(value);
			for (const key of Object.keys(value)) {
				const at = list ? `${path}[${key}]` : joinProp(path, key);
				let child;
				try { child = value[key]; } catch { return at; }
				if (!throwsInJson(child)) continue;
				value = child;
				path = at;
				refused = true;
				break;
			}
		} catch { /* A proxy that hides its keys is itself the position. */ }
		if (!refused) break;
	}
	return path || label;
}

/**
 * Locate the first unserializable value in a response envelope, preferring the
 * handler's `data` field so paths read like `[3].total` or `user.id`.
 * @param {any} envelope
 * @returns {string | null}
 */
export function _findUnserializableLocation(envelope) {
	let data;
	try { data = envelope?.data; } catch { return 'data'; }
	return locate(data, 'data') ?? locate(envelope, 'response');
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
	_report({ onError }, 'onError', path, err, ctx);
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
