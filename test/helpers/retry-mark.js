// Before the offline queue sends calls it asks the server for a mark. A mocked
// connection answers here at once, and the frame stays out of what a test reads.

export const MARK = 'mark.of.mock';

/**
 * @param {any} frame what the client sends
 * @param {(id: string, payload: any) => void} answer
 * @returns {boolean} whether it was the question
 */
export function answersMark(frame, answer) {
	if (frame?.rpc !== '__offline/mark') return false;
	answer(frame.id, { ok: true, data: MARK });
	return true;
}
