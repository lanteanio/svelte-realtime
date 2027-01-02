// Node reads the nearest package.json for every module it loads and parses the
// exports in it each time. The modules in src have a small one of their own
// without exports. It repeats what Node and bundlers look up there: the type,
// and which files have side effects.

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (/** @type {string} */ path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

it('keeps src/package.json equal to package.json', () => {
	const { type, sideEffects } = read('../package.json');
	expect(read('../src/package.json')).toEqual({ type, sideEffects: sideEffects.map((/** @type {string} */ file) => file.replace(/^\.\/src\//, './')) });
});
