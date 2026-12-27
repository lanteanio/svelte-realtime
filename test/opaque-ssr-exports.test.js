import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import realtime from '../src/vite.js';
import { removeFixture } from './process-fixtures.js';

let root;
afterEach(() => { if (root) removeFixture(root, '__opaque-ssr-', resolve('test')); root = undefined; });

async function app(files, name) {
	root = mkdtempSync(resolve('test/__opaque-ssr-'));
	for (const [file, text] of Object.entries(files)) {
		const path = join(root, 'src', file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server'; export const { init, open, message, close, unsubscribe, shutdown } = realtime();");
	writeFileSync(join(root, 'entry.js'), `import { ${name} } from '$live/unsafe'; export const selected = ${name};`);
	return build({ root, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false })], build: { ssr: join(root, 'entry.js'), target: 'esnext' } });
}

const HEAD = "import { live } from 'svelte-realtime/server';\n";
const endpoint = "live(async () => 'secret')";

it.each([
	['a factory result', { 'live/unsafe.js': HEAD + `const secured = fn => live(fn); export const fac = secured(async () => 'secret');` }, 'fac'],
	['a named re-export', { 'live/unsafe.js': "export { impl } from '../impl.js';", 'impl.js': HEAD + `export const impl = ${endpoint};` }, 'impl'],
	['a star re-export', { 'live/unsafe.js': "export * from '../impl.js';", 'impl.js': HEAD + `export const impl = ${endpoint};` }, 'impl'],
	['a destructured value', { 'live/unsafe.js': HEAD + `export const { part } = { part: ${endpoint} };` }, 'part'],
	['an object member', { 'live/unsafe.js': HEAD + `export const api = { get: ${endpoint} };` }, 'api'],
	['a shadowed built-in', { 'live/unsafe.js': HEAD + `const Math = { max: () => ${endpoint} }; export const fac = Math.max();` }, 'fac']
])('names the unsafe export of %s during a real server build', async (_, files, name) => {
	await expect(app(files, name)).rejects.toThrow(new RegExp(`src/live/unsafe.*export '${name}' may be a live endpoint`));
});

it('keeps direct live exports and plain constants, helpers and cyclic re-exports available', async () => {
	await expect(app({
		'live/unsafe.js': HEAD + "export const direct = live(async () => 'secret'); export const LIMIT = Math.max(3, 7); export const helper = () => 'plain'; export const link = new URL('https://example.test/'); export const config = Object.freeze({ x: 1 }); export const { rows: MAX_ROWS } = { rows: 4 }; export * from '../plain.js';",
		'plain.js': "export * from './plain-cycle.js'; export const MAX = 3;",
		'plain-cycle.js': "export * from './plain.js'; export const MIN = 1;"
	}, 'direct')).resolves.toBeDefined();
});
