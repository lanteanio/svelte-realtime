// A Vite dev server must not serve the generated live-registry to
// the client graph. An anonymous HTTP client (vite --host, or DNS rebinding
// against a localhost dev server) could otherwise enumerate every registered
// RPC / stream / cron / webhook path and read the dev machine's absolute
// paths via /@fs URLs. The SSR (server) graph must still resolve it - the
// registry load on 'listening' and the hooks.ws co-location import depend on
// it. Verified against a real Vite dev server, both directions.

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, optimizeDeps, resolveConfig } from 'vite';
import { mkdirSync, writeFileSync, rmSync, existsSync, realpathSync, cpSync, symlinkSync } from 'fs';
import { resolve } from 'path';
import svelteRealtime from '../src/vite.js';

const testRoot = resolve(import.meta.dirname, '__registry_dev_fixtures__');

function setup() {
	mkdirSync(resolve(testRoot, 'src/live'), { recursive: true });
	writeFileSync(
		resolve(testRoot, 'src/live/counter.js'),
		`import { live } from 'svelte-realtime/server';
export const increment = live((ctx) => 1);
export const counter = live.stream('count', () => 0, { merge: 'set' });
`
	);
}

function teardown() {
	if (existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
}

describe('dev server registry exposure', () => {
	afterEach(teardown);

	it('denies the registry to the client graph but still resolves it for SSR', async () => {
		setup();
		const server = await createServer({
			root: testRoot,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
			plugins: [svelteRealtime()]
		});
		try {
			await server.listen();
			const port = server.httpServer.address().port;
			const base = `http://127.0.0.1:${port}`;

			// Client graph, anonymous HTTP: the registry module is not served.
			for (const url of ['/@svelte-realtime-registry', '/@svelte-realtime-registry?import']) {
				const res = await fetch(base + url);
				const body = await res.text();
				expect(res.status).toBe(404);
				expect(body).not.toContain('__register');
				expect(body).not.toContain('counter/increment');
			}

			// SSR graph: the registry still resolves and generates, so the
			// server-side registration paths (listening load, hooks.ws
			// co-location import) keep working.
			const ssr = await server.transformRequest('/@svelte-realtime-registry', { ssr: true });
			expect(ssr).toBeTruthy();
			// (SSR transform wraps the imports, so match the path literals,
			// not the bare `__register("..."` call shape.)
			expect(ssr.code).toContain('"counter/increment"');
			expect(ssr.code).toContain('"counter/counter"');
		} finally {
			await server.close();
		}
	}, 30000);

	it.each(['installed', 'linked'])('resolves the %s public server entry in the client graph', async layout => {
		setup();
		writeFileSync(resolve(testRoot, 'package.json'), JSON.stringify({ name: 'realtime-test-consumer', type: 'module' }));
		const packageRoot = resolve(import.meta.dirname, '..');
		const installed = resolve(testRoot, 'node_modules/svelte-realtime');
		mkdirSync(resolve(testRoot, 'node_modules'), { recursive: true });
		if (layout === 'linked') {
			symlinkSync(packageRoot, installed, 'junction');
		} else {
			mkdirSync(installed);
			cpSync(resolve(packageRoot, 'package.json'), resolve(installed, 'package.json'));
			cpSync(resolve(packageRoot, 'src'), resolve(installed, 'src'), { recursive: true });
			symlinkSync(resolve(packageRoot, 'node_modules'), resolve(installed, 'node_modules'), 'junction');
		}
		const importer = resolve(testRoot, 'src/live/counter.js');
		const server = await createServer({
			root: testRoot,
			optimizeDeps: { noDiscovery: true, exclude: ['svelte-realtime/server'] },
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
			plugins: [svelteRealtime()]
		});
		try {
			await server.listen();
			const { client, ssr } = server.environments;
			const fromClient = await client.pluginContainer.resolveId('svelte-realtime', importer);
			expect(fromClient?.id).toBeTypeOf('string');
			expect(existsSync(fromClient.id), 'expected a public package file: ' + fromClient.id).toBe(true);
			expect(realpathSync.native(fromClient.id)).toBe(realpathSync.native(resolve(installed, 'src/server.js')));
			const response = await fetch('http://127.0.0.1:' + server.httpServer.address().port + '/@svelte-realtime-server');
			expect(response.status).toBe(404);
			expect((await ssr.pluginContainer.resolveId('svelte-realtime', importer))?.id).toBe('\0live-server');
			expect(await client.pluginContainer.resolveId('\0live-server', importer)).toBeNull();
			expect(await client.pluginContainer.load('\0live-server')).toBeNull();
		} finally {
			await server.close();
		}
	}, 30000);

	it.each(['installed', 'linked'])('prebundles the %s bare package directly and from an installed dependency', async layout => {
		setup();
		const packageRoot = resolve(import.meta.dirname, '..');
		const installed = resolve(testRoot, 'node_modules/svelte-realtime');
		const dependency = resolve(testRoot, 'node_modules/client-consumer');
		mkdirSync(dependency, { recursive: true });
		writeFileSync(resolve(dependency, 'package.json'), JSON.stringify({ name: 'client-consumer', type: 'module', exports: './index.js' }));
		writeFileSync(resolve(dependency, 'index.js'), "export { live } from 'svelte-realtime';");
		if (layout === 'linked') {
			symlinkSync(packageRoot, installed, 'junction');
		} else {
			mkdirSync(installed, { recursive: true });
			cpSync(resolve(packageRoot, 'package.json'), resolve(installed, 'package.json'));
			cpSync(resolve(packageRoot, 'src'), resolve(installed, 'src'), { recursive: true });
			symlinkSync(resolve(packageRoot, 'node_modules'), resolve(installed, 'node_modules'), 'junction');
		}
		const config = await resolveConfig({
			root: testRoot, configFile: false, logLevel: 'silent',
			plugins: [svelteRealtime({ emitTypes: false, devtools: false })],
			optimizeDeps: { noDiscovery: true, include: ['svelte-realtime', 'client-consumer'], exclude: ['svelte-realtime/client'] }
		}, 'serve');
		const result = await optimizeDeps(config, true, true);
		for (const name of ['svelte-realtime', 'client-consumer']) expect(existsSync(result.optimized[name].file)).toBe(true);
	}, 30000);
});
