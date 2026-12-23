// @ts-check
import { copyErrorIssues, copyErrorMetadata, copyProtocolMismatch } from '../shared/error-metadata.js';
import { RPC_ERROR_BRAND } from '../shared/error-brand.js';

/** @param {number} ms */
export function formatTimeout(ms) {
	return ms < 1000 ? ms + 'ms' : ms / 1000 + 's';
}

const _OVERLOAD_REASONS = new Set(['concurrency_limit', 'queue_full']);
const _OVERLOAD_SCOPES = new Set(['connection', 'route', 'global']);
// Refusals of a stream subscribe that no admission scope stands for.
const _STREAM_REFUSALS = new Set(['shed', 'topic_limit']);

/**
 * Typed error for RPC failures.
 */
export class RpcError extends Error {
	/**
	 * @param {string} code
	 * @param {string} [message]
	 * @param {import('../shared/error-metadata.js').ErrorMetadata} [metadata]
	 */
	constructor(code, message, metadata) {
		super(message || code);
		this.code = code;
		if (metadata !== undefined) {
			Object.assign(this, copyErrorMetadata(metadata));
			if (metadata !== null && typeof metadata === 'object') {
				const issues = copyErrorIssues(metadata);
				if (issues !== undefined) /** @type {any} */ (this).issues = issues;
				// Which admission limit refused an OVERLOADED call, as the server named it.
				if (code === 'OVERLOADED') {
					try {
						const reasonDesc = Object.getOwnPropertyDescriptor(metadata, 'reason');
						const scopeDesc = Object.getOwnPropertyDescriptor(metadata, 'scope');
						if (reasonDesc && 'value' in reasonDesc && _STREAM_REFUSALS.has(reasonDesc.value)) {
							/** @type {any} */ (this).reason = reasonDesc.value;
						} else if (reasonDesc && 'value' in reasonDesc && scopeDesc && 'value' in scopeDesc
							&& _OVERLOAD_REASONS.has(reasonDesc.value) && _OVERLOAD_SCOPES.has(scopeDesc.value)) {
							/** @type {any} */ (this).reason = reasonDesc.value;
							/** @type {any} */ (this).scope = scopeDesc.value;
						}
					} catch { /* ignore invalid metadata */ }
				}
				// Protocol compatibility details carried on a strict PROTOCOL_MISMATCH reply.
				if (code === 'PROTOCOL_MISMATCH') {
					try {
						const protoDesc = Object.getOwnPropertyDescriptor(metadata, 'protocol');
						if (protoDesc && 'value' in protoDesc && protoDesc.value !== undefined) {
							const protocol = copyProtocolMismatch(protoDesc.value);
							if (protocol) /** @type {any} */ (this).protocol = protocol;
						}
					} catch { /* ignore invalid metadata */ }
				}
			}
		}
	}

	/** @returns {true} */
	get [RPC_ERROR_BRAND]() {
		return true;
	}
}
