import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import realtime from '../src/vite.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';

let root, liveDir;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'realtime-empty-'));
	liveDir = join(root, 'src/live');
	mkdirSync(liveDir, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function liveFile(name, body) {
	const file = join(liveDir, name + '.js');
	writeFileSync(file, "// realtime-allow-public\nimport { live } from 'svelte-realtime/server';\n" + body);
	return file;
}

it('builds a client importing both a user-defined empty RPC and another module\'s placeholder', async () => {
	liveFile('counter', "export const empty = live(() => 'mine');");
	liveFile('feed', "export const rows = live.stream('rows', () => []);");
	writeFileSync(join(root, 'src/hooks.ws.js'), `
		import { realtime } from 'svelte-realtime/server';
		export const { init, open, message, close, unsubscribe, shutdown } = realtime();
	`);
	const entry = join(root, 'src/main.js');
	writeFileSync(entry, `
		export { empty as mine } from '$live/counter';
		export { empty as fallback } from '$live/feed';
	`);
	const output = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		resolve: { alias: { 'svelte-realtime/client': resolve(import.meta.dirname, '../src/client.js') } },
		plugins: [realtime({ devtools: false })],
		build: { write: false, minify: false, lib: { entry, formats: ['es'], fileName: 'main' } }
	});
	const chunk = [output].flat().flatMap(result => result.output).find(item => item.isEntry);
	const { mine, fallback } = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
	expect(mine).toBeTypeOf('function');
	expect(fallback.subscribe).toBeTypeOf('function');
	expect(fallback.current).toBeUndefined();
});

it.each([
	["live(() => 'mine')", '__rpc', 'Promise<$Server.LiveResult<__Live["empty"], true>>'],
	["live.stream('rows', () => [])", '__stream', 'StreamStore'],
	["live.flag('flag:empty', false)", '__stream', 'StreamStore']
])('keeps only the generated client binding and type for empty = %s', (expr, helper, type) => {
	const file = liveFile('counter', `export const empty = ${expr};`);
	const client = _generateClientStubs(file, 'counter', 'src/live');
	const types = _generateTypeDeclarations(liveDir, 'src/live');
	expect(client).toContain(`export const empty = ${helper}("counter/empty"`);
	expect(client).not.toContain('export { empty }');
	expect(types.match(/export const empty:/g)).toHaveLength(1);
	expect(types).toContain(type);
	expect(types).not.toContain('CurrentReadable');
});

it('retains the placeholder when empty is only a server-side effect', () => {
	const file = liveFile('jobs', `
		export const empty = live.effect(['orders'], () => {});
		export const count = live(() => 1);
	`);
	expect(_generateClientStubs(file, 'jobs', 'src/live')).toContain("export { empty } from 'svelte-realtime/client'");
	expect(_generateTypeDeclarations(liveDir, 'src/live')).toContain('export const empty: $Client.CurrentReadable<undefined>');
});
