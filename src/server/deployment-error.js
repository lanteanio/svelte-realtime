// @ts-check
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';

/** @typedef {'crdt-plugin' | 'crdt-document-budget' | 'crdt-same-position-inserts' | 'crdt-admission-store' | 'smooth-plugin' | 'smooth-command-drain' | 'smooth-cluster-ownership' | 'tenant-platform' | 'shared-platform' | 'shared-replay-store' | 'push-topic-platform' | 'room-owner-workers' | 'lock-workers'} DeploymentFault */

/** @type {Set<DeploymentFault>} */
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
