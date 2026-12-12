// @ts-check
import { copyErrorMetadata } from '../shared/error-metadata.js';
import { LIVE_ERROR_BRAND } from '../shared/error-brand.js';
import { _IS_DEV } from './env.js';

let warnedCode = false;

/**
 * Typed error that propagates code to the client.
 */
export class LiveError extends Error {
	/**
	 * @param {string} code
	 * @param {string} [message]
	 * @param {import('../shared/error-metadata.js').ErrorMetadata} [metadata]
	 */
	constructor(code, message, metadata) {
		super(message || code);
		this.code = code;
		// The transport hook shares this class with browser bundles.
		if (!import.meta.env?.PROD && _IS_DEV && !warnedCode && (typeof code !== 'string' || !/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(code))) {
			warnedCode = true;
			console.warn('[svelte-realtime] Expected LiveError(code, message) with a string identifier such as NOT_FOUND first. Check the argument order.');
		}
		if (metadata !== undefined) Object.assign(this, copyErrorMetadata(metadata));
	}

	/** @returns {true} */
	get [LIVE_ERROR_BRAND]() {
		return true;
	}
}
