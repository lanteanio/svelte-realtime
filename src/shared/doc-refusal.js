// @ts-check

export const DOC_REFUSAL_TOPIC = '__realtime';
export const DOC_REFUSAL_EVENT = 'document-refusal';
export const DEFAULT_DOC_UPDATE_BYTES = 262144;
export const DEFAULT_DOC_FRAME_BYTES = 1048576;

/** @param {unknown} code */
export function isDocRefusal(code) {
	return code === 'UPDATE_TOO_LARGE' || code === 'DOCUMENT_TOO_LARGE' || code === 'MALFORMED_UPDATE';
}
