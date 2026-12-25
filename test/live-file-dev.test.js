import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer } from 'vite';
import svelteRealtime from '../vite.js';

// SvelteKit runs the `init` hook of a development server with the first page.
// A call can come before that and find a live file that cannot load yet.

let root;
let server;

beforeEach(async () => {
	root = mkdtempSync(join(import.meta.dirname, 'tmp-live-file-dev-'));
	mkdirSync(join(root, 'src/live'), { recursive: true });
	const write = (file, code) => writeFileSync(join(root, 'src', file), code);
	write('hooks.ws.js', "export { message } from 'svelte-realtime/server';");
	write('ready.js', 'globalThis.__loads.ready++;');
	write('db.js', "globalThis.__loads.db++;\nif (!globalThis.__database) throw new Error('database is not open');");
	write('live/check.js', `import '../ready.js';
import '../db.js';
import { live, LiveError } from 'svelte-realtime/server';
live.middleware((ctx, next) => { if (!ctx.user) throw new LiveError('UNAUTHENTICATED'); return next(); });
export const own = live(() => 'own');`);
	write('live/orders.js', `import { live } from 'svelte-realtime/server';
export const list = live.stream('orders', () => ['orders'], { merge: 'latest' });`);
	globalThis.__loads = { ready: 0, db: 0 };
	vi.spyOn(console, 'error').mockImplementation(() => {});
	server = await createServer({
		root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, ws: false, hmr: false, watch: null },
		ssr: { external: ['svelte-realtime/server'] },
		plugins: [svelteRealtime({ typedImports: false })]
	});
});
afterEach(async () => {
	await server.close();
	vi.restoreAllMocks();
	delete globalThis.__database;
	delete globalThis.__loads;
	rmSync(root, { recursive: true, force: true });
});

it('loads a live file with middleware again after the first page', async () => {
	const { __directCall } = await server.ssrLoadModule('svelte-realtime/server');
	await server.ssrLoadModule('/@svelte-realtime-registry');
	const platform = { publish: () => true, publishBatched() {}, batch() {}, send() {}, topic: () => ({}) };
	const call = (user) => __directCall('orders/list', [], platform, { user }).then(() => 'ok', (err) => err.code);

	expect(await call({ id: 'u1' })).toBe('UNAVAILABLE');
	expect(await call({ id: 'u1' })).toBe('UNAVAILABLE');
	globalThis.__database = true;
	expect(await call({ id: 'u1' })).toBe('ok');
	expect(await call(null)).toBe('UNAUTHENTICATED');
	// What had loaded stays as it is.
	expect(globalThis.__loads).toEqual({ ready: 1, db: 3 });
	expect(console.error).toHaveBeenCalledTimes(1);
});
