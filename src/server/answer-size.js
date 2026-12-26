// @ts-check

/** From this size on an answer leaves in a frame of its own. */
const LARGE = 16 * 1024;

/**
 * About how many characters a value takes as JSON, and Infinity from LARGE on,
 * so that measuring a large answer costs no more than measuring a small one.
 * Anything that is not plain data counts as large, because its JSON can differ
 * from its fields.
 * @param {any} value
 * @param {number} depth
 * @returns {number}
 */
function measure(value, depth) {
	if (typeof value === 'string') return value.length < LARGE ? value.length + 2 : Infinity;
	if (value === null || typeof value !== 'object') return typeof value === 'number' ? 12 : 5;
	if (depth > 16) return Infinity;
	let size = 2;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length && size < LARGE; i++) size += measure(value[i], depth + 1) + 1;
	} else {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return value instanceof Date ? 26 : Infinity;
		if (typeof value.toJSON === 'function') return Infinity;
		for (const key in value) {
			size += key.length + 4 + measure(value[key], depth + 1);
			if (size >= LARGE) break;
		}
	}
	return size < LARGE ? size : Infinity;
}

/** @param {any} answer @returns {number} */
export function _answerSize(answer) {
	try { return measure(answer, 0); } catch { return Infinity; }
}
