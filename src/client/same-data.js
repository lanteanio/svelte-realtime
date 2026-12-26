// @ts-check
import { isPlainObject } from '../shared/source-gap.js';

// Compare decoded JSON values for hydration and repeated numbered events.
// Object member order does not affect the payload. Page data still holds the
// dates and undefined fields that a stream receives as ISO strings and not at all.
export function sameData(a, b, depth = 0) {
	if (a === b) return true;
	if (a instanceof Date) a = a.toJSON();
	if (b instanceof Date) b = b.toJSON();
	if (a === b) return true;
	if (depth > 100 || Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		if (a.length !== b.length) return false;
	} else if (!isPlainObject(a) || !isPlainObject(b)) return false;
	let shared = 0;
	for (const name of Object.keys(a)) {
		if (Object.hasOwn(b, name)) {
			shared++;
			if (!sameData(a[name], b[name], depth + 1)) return false;
		} else if (a[name] !== undefined) return false;
	}
	const names = Object.keys(b);
	return names.length === shared || names.every(name => b[name] === undefined || Object.hasOwn(a, name));
}
