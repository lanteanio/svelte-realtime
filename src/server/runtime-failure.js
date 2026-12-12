// @ts-check
import { createHmac } from 'node:crypto';
import { isNativeError } from 'node:util/types';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { randomBytes as runtimeRandomBytes } from '../shared/runtime.js';

// Correlate repeat failures within this worker without retaining a lookup
// table or exposing a stable identifier across deployments.
const referenceKey = runtimeRandomBytes(32);

/** @param {'onSubscribe' | 'onUnsubscribe'} hook @param {unknown} topic @param {unknown} error */
export function reportObserverFailure(hook, topic, error) {
	emitRuntimeFailure({
		component: 'server.stream', event: 'stream.observer.failed', severity: 'error',
		message: 'A stream observer hook failed. Subscription bookkeeping continued.',
		attributes: { hook }
	}, { error, topic });
}

/** @param {unknown} value @param {string} kind */
function metadata(value, kind) {
	const error = isNativeError(value);
	// Never invoke application getters, format a stack or coerce a thrown object.
	const text = error ? Object.getOwnPropertyDescriptor(value, 'message')?.value : value;
	const valueType = error ? 'error' : value === null ? 'null' : typeof value;
	if (typeof text !== 'string') return { kind, valueType };
	const ref = createHmac('sha256', referenceKey).update(kind + '\0').update(text).digest('base64url').slice(0, 16);
	return { kind, valueType, ref: kind + ':' + ref };
}

/**
 * Only fixed messages and bounded, non-private fields belong in the record.
 * Pass application values separately so none can reach the sink verbatim.
 * @param {{ component: string, event: string, severity: 'warn' | 'error', message: string, attributes?: Record<string, string | boolean | number> }} record
 * @param {{ error?: unknown, topic?: unknown, path?: unknown }} values
 */
export function emitRuntimeFailure(record, values) {
	try {
		/** @type {Record<string, unknown>} */
		const attributes = { ...record.attributes };
		for (const [kind, value] of Object.entries(values)) attributes[kind] = metadata(value, kind);
		emitOperationalEvent({ source: 'svelte-realtime', dataClass: 'pseudonymous', ...record, attributes });
	} catch { /* Reporting cannot interrupt teardown, cleanup or the next tick. */ }
}
