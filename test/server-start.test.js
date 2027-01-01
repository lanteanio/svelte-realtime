// Everything that src/server.js imports is read and compiled at the start of
// every server and every worker, whether the app uses it or not.

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

/** All modules that an entry loads without being asked. @param {URL} entry */
function loadedWith(entry) {
	const seen = new Set([entry.href]), outside = new Set();
	for (const href of seen) {
		const source = readFileSync(new URL(href), 'utf8');
		for (const [, from, alone] of source.matchAll(/^(?:(?:import|export)\b[^;'"]*?\bfrom\s*'([^']+)'|import\s*'([^']+)')/gm)) {
			const name = from ?? alone;
			if (name.startsWith('.')) seen.add(new URL(name, href).href);
			else outside.add(name);
		}
	}
	return { files: seen.size, outside };
}

it('leaves what only some apps need to its first use', () => {
	const { files, outside } = loadedWith(new URL('../src/server.js', import.meta.url));
	expect(files).toBeGreaterThan(50);
	expect(outside).toContain('svelte-adapter-uws/platform-contract');
	// An import of node:http brings Node's whole fetch client with it, 30 ms.
	for (const name of ['node:http', 'node:https', 'svelte-adapter-uws/plugins/replay', 'yjs']) expect(outside).not.toContain(name);
});
