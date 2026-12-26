import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import { _streamPartsHelper } from '../src/vite/stream-parts.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** @param {Record<string, string>} files */
function project(files) {
	const root = mkdtempSync(join(process.cwd(), '.stream-parts-'));
	roots.push(root);
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
	return root;
}

describe('a script that names a method of a stream', () => {
	const scripts = {
		'a string in a script': "(function () { globalThis.keys = { z: 'undo' }; })();",
		'a bundle for several module systems': "(function (root, factory) { if (typeof exports === 'object') module.exports = factory(); else root.keys = factory(); })(globalThis, function () { return { z: 'undo' }; });",
		'a module': "globalThis.keys = { z: 'undo' };\nexport {};"
	};
	it.each(Object.entries(scripts).flatMap(([name, code]) => [['Rollup', name, code], ['Rolldown', name, code]]))('runs in a bundle of %s: %s', async (bundler, _name, code) => {
		const root = project({ 'entry.js': "import * as keys from './keys.js';\nglobalThis.keys ??= keys.default ?? keys;", 'keys.js': code });
		const client = {
			name: 'client',
			resolveId: (/** @type {string} */ id) => id === 'svelte-realtime/client' ? join(root, 'client.js') : /stream-undo\.js$/.test(id) ? '\0part' : null,
			load: (/** @type {string} */ id) => id === '\0part' ? 'export const __addUndo = () => { globalThis.added = true; };' : null
		};
		const bundle = await (bundler === 'Rollup' ? rollup : rolldown)({ input: join(root, 'entry.js'), plugins: [client, _streamPartsHelper().plugin], ...(bundler === 'Rollup' ? { onwarn() {} } : { logLevel: 'silent' }) });
		const { output } = await bundle.generate({ format: 'iife', name: 'app' });
		await bundle.close();
		const page = vm.createContext({});
		vm.runInContext(output[0].code, page);
		expect(vm.runInContext('({ added, z: keys.z })', page)).toEqual({ added: true, z: 'undo' });
	});
});
