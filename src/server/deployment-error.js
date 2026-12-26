// @ts-check
import { workerData } from 'node:worker_threads';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _severalIoWorkers } from './worker-sequence.js';

/** @typedef {'crdt-plugin' | 'crdt-document-budget' | 'crdt-same-position-inserts' | 'crdt-admission-store' | 'smooth-plugin' | 'smooth-command-drain' | 'smooth-cluster-ownership' | 'tenant-platform' | 'shared-platform' | 'shared-replay-store' | 'push-topic-platform' | 'room-owner-workers' | 'lock-workers' | 'idempotency-workers' | 'crdt-workers'} DeploymentFault */
/** @typedef {'push-user' | 'push-session' | 'push-topic' | 'push-hooks' | 'room-lists' | 'alarms' | 'smooth' | 'dead-letters'} UnsharedState */

// A compute worker holds no connection, so it finds none in its own memory
// even when a single I/O worker holds them all.
const _apart = _severalIoWorkers || workerData?.role === 'compute';

/** @type {Set<DeploymentFault | UnsharedState>} */
const reported = new Set();

/** Report the first occurrence of a framework-owned configuration error.
 * Call sites supply a fixed reason and message, independent of request data.
 * @param {DeploymentFault} reason
 * @param {import('./live-error.js').LiveError} error
 */
export function reportDeploymentFault(reason, error) {
	if (!reported.has(reason)) {
		reported.add(reason);
		try {
			emitOperationalEvent({
				source: 'svelte-realtime', component: 'server.runtime',
				event: 'deployment.capability.missing', severity: 'error', dataClass: 'operational',
				message: realtimeErrorMessage(REALTIME_ERROR_IDS.DEPLOYMENT_CAPABILITY, ' ' + error.message),
				attributes: { reason, errorId: REALTIME_ERROR_IDS.DEPLOYMENT_CAPABILITY }
			});
		} catch { /* Preserve the typed reply if the diagnostic cannot be written. */ }
	}
	return error;
}

export const UNSHARED_LINK = ' See https://github.com/lanteanio/svelte-realtime/blob/main/docs/clustering.md#what-each-worker-keeps-for-itself';

/** Warn once per worker about state that the other workers do not have. The
 * feature goes on with what this worker knows. Call it where the option that
 * shares the state is found missing.
 * @param {UnsharedState} reason
 * @param {string} message What goes wrong and which option shares the state.
 *   The log cuts a line at 512 characters, and the link has to stay whole.
 */
export function reportUnsharedState(reason, message) {
	if (!_apart || reported.has(reason)) return;
	reported.add(reason);
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.runtime',
			event: 'deployment.workers.unshared', severity: 'warn', dataClass: 'operational',
			message: message + UNSHARED_LINK,
			attributes: { reason }
		});
	} catch { /* The feature must not fail because its warning cannot be written. */ }
}
