// @ts-check
import { copyErrorIssues, copyErrorMetadata, copyProtocolMismatch, readOwn } from '../shared/error-metadata.js';
import { RPC_ERROR_BRAND } from '../shared/error-brand.js';

/** @param {number} ms */
export function formatTimeout(ms) {
	return ms < 1000 ? ms + 'ms' : ms / 1000 + 's';
}

/** Which admission limit refused an OVERLOADED call, and the scopes it has. */
const _OVERLOADS = ['concurrency_limit', 'queue_full'];
const _OVERLOAD_SCOPES = ['connection', 'route', 'global'];
// Refusals of a stream subscribe that no admission scope stands for.
const _STREAM_REFUSALS = ['shed', 'topic_limit'];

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
			/** @type {any} */
			const error = this;
			const issues = copyErrorIssues(metadata);
			if (issues !== undefined) error.issues = issues;
			if (code === 'OVERLOADED') {
				const reason = readOwn(metadata, 'reason'), scope = readOwn(metadata, 'scope');
				if (_STREAM_REFUSALS.includes(reason)) error.reason = reason;
				else if (_OVERLOADS.includes(reason) && _OVERLOAD_SCOPES.includes(scope)) {
					error.reason = reason;
					error.scope = scope;
				}
			}
			// Protocol compatibility details carried on a strict PROTOCOL_MISMATCH reply.
			if (code === 'PROTOCOL_MISMATCH') {
				const protocol = copyProtocolMismatch(readOwn(metadata, 'protocol'));
				if (protocol) error.protocol = protocol;
			}
		}
	}

	/** @returns {true} */
	get [RPC_ERROR_BRAND]() {
		return true;
	}
}
