// @ts-check

/** From this size on an answer leaves in a frame of its own. */
const LARGE = 16 * 1024;

/**
 * About how many characters a value takes as JSON, and Infinity from LARGE on,
 * so that measuring a large answer costs no more than measuring a small one.
 * This runs for every answer that could share a frame: primitive fields are
 * counted without a call.
 *
 * A field with a `toJSON()`, such as a Decimal or an ObjectId, is asked for its
 * JSON form. A whole row or result with one, such as a Mongoose document, can
 * be expensive to ask, more than the frame of its own that it gets instead.
 * @param {any} value An object
 * @param {number} depth
 * @param {boolean} isField
 * @returns {number}
 */
function measure(value, depth, isField) {
	if (depth > 16) return Infinity;
	let size = 2;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			if (typeof item === 'string') size += item.length + 3;
			else if (typeof item === 'object' && item !== null) size += measure(item, depth + 1, false) + 1;
			else size += 12;
			if (size >= LARGE) return Infinity;
		}
		return size;
	}
	if (typeof value.toJSON === 'function') {
		if (value instanceof Date) return 26;
		if (!isField) return Infinity;
		const json = value.toJSON('');
		return typeof json === 'string' ? json.length + 2 : typeof json === 'object' && json !== null && json !== value ? measure(json, depth + 1, false) : 12;
	}
	for (const key in value) {
		const item = value[key];
		if (typeof item === 'string') size += key.length + item.length + 6;
		else if (typeof item === 'object' && item !== null) size += key.length + 4 + measure(item, depth + 1, true);
		else size += key.length + 16;
		if (size >= LARGE) return Infinity;
	}
	return size;
}

/** @param {any} data What a call returned @returns {number} */
export function _dataSize(data) {
	if (typeof data === 'string') return data.length < LARGE ? data.length + 256 : Infinity;
	if (typeof data !== 'object' || data === null) return 256;
	try { return measure(data, 0, false) + 256; } catch { return Infinity; }
}

/** @param {any} answer The envelope of an answer @returns {number} */
export function _answerSize(answer) {
	try { return measure(answer, 0, false); } catch { return Infinity; }
}
