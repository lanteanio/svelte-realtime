// @ts-check
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { _writeTypeDeclarations } from './codegen-types.js';

/**
 * Generate $live declarations without starting Vite or executing server modules.
 * Read fresh source on every call without changing an active plugin's source caches.
 * @param {import('../vite.js').GenerateTypesOptions} [options]
 */
export function generateTypes(options = {}) {
	const root = resolve(options.root ?? process.cwd());
	const dir = options.dir ?? 'src/live';
	const liveDir = resolve(root, dir);
	if (!statSync(liveDir, { throwIfNoEntry: false })) {
		console.warn('[svelte-realtime] generateTypes: live directory not found at ' + liveDir + '. Check root and dir against your Vite configuration.');
		return;
	}
	_writeTypeDeclarations(liveDir, dir, path => readFileSync(path, 'utf8'));
}
