// @ts-check

/** From this size on an answer leaves in a frame of its own. */
const LARGE = 16 * 1024;

/**
 * About how many characters a value takes as JSON, and Infinity from LARGE on,
 * so that measuring a large answer costs no more than measuring a small one.
 * Anything that is not plain data counts as large, because its JSON can differ
 * from its fields. Primitive fields are counted without a call: this runs for
 * every answer that could share a frame.
 * @param {any} value An object
 * @param {number} depth
 * @returns {number}
 */
function measure(value, depth) {
	if (depth > 16) return Infinity;
	let size = 2;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			if (typeof item === 'string') size += item.length + 3;
			else if (typeof item === 'object' && item !== null) size += measure(item, depth + 1) + 1;
			else size += 12;
			if (size >= LARGE) return Infinity;
		}
		return size;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return value instanceof Date ? 26 : Infinity;
	for (const key in value) {
		const item = value[key];
		size += key.length + 4;
		if (typeof item === 'string') size += item.length + 2;
		else if (typeof item === 'object' && item !== null) size += measure(item, depth + 1);
		else if (typeof item === 'function' && key === 'toJSON') return Infinity;
		else size += 12;
		if (size >= LARGE) return Infinity;
	}
	return size;
}

/** @param {any} answer The envelope of an answer @returns {number} */
export function _answerSize(answer) {
	try { return measure(answer, 0); } catch { return Infinity; }
}
