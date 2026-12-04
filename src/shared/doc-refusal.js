// @ts-check

export const DOC_REFUSAL_TOPIC = '__realtime';
export const DOC_REFUSAL_EVENT = 'document-refusal';

/** @param {unknown} code */
export function isDocRefusal(code) {
	return code === 'UPDATE_TOO_LARGE' || code === 'DOCUMENT_TOO_LARGE' || code === 'MALFORMED_UPDATE';
}
