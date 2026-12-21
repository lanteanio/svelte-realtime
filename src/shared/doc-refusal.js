// @ts-check

export const DOC_REFUSAL_TOPIC = '__realtime';
export const DOC_REFUSAL_EVENT = 'document-refusal';
/** The server did not apply an edit it still accepts. The client syncs and uploads what is missing. */
export const DOC_RESYNC_EVENT = 'document-resync';
export const DEFAULT_DOC_UPDATE_BYTES = 262144;
export const DEFAULT_DOC_FRAME_BYTES = 1048576;

/** @param {unknown} code */
export function isDocRefusal(code) {
	return code === 'UPDATE_TOO_LARGE'
		|| code === 'DOCUMENT_TOO_LARGE'
		|| code === 'ROOT_TYPES_LIMIT_EXCEEDED'
		|| code === 'UPDATE_TOO_COMPLEX'
		|| code === 'MALFORMED_UPDATE';
}
