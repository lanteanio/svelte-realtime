// The --ssr-optimize variant checks realtime across Vite's cold SSR dependency
// discovery. Some Vite releases do not render a plain SvelteKit 2 app under that
// discovery at all: they find svelte/internal/server (and on older Kit releases
// svelte/legacy) after the first request, re-bundle, and then fail Kit's server
// module with "There is a new version of the pre-bundle" on every request
// (Vite 7.3.8) or on every other one (Vite 6.0.0). This control runs the same
// configuration and the same requests without svelte-realtime, from the
// fixture's installed packages, so the variant runs only where SvelteKit itself
// renders.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import semver from 'semver';

// Vite versions on which the plain control renders. A control that fails on one
// of them fails the matrix instead of skipping the variant.
export const SSR_CONTROL_RENDERS = ['>=6.4.0 <7.0.0', '>=8.0.0'];

export function ssrControlExpected(viteVersion) {
	return SSR_CONTROL_RENDERS.some(range => semver.satisfies(viteVersion, range));
}

export const SSR_CONTROL_REQUESTS = ['/ssr-counter', '/ssr-counter', '/ssr-counter', '/ssr-counter/optimize', '/ssr-counter', '/ssr-counter'];

const FILES = {
	'package.json': JSON.stringify({ name: 'kit-compat-ssr-control', private: true, type: 'module' }) + '\n',
	'svelte.config.js': 'export default { kit: {} };\n',
	// The fixture's SSR optimizer settings, without svelte-realtime.
	'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
export default defineConfig({
	plugins: [sveltekit()],
	cacheDir: process.env.KIT_COMPAT_SSR_CONTROL_CACHE,
	ssr: { noExternal: ['picocolors'], optimizeDeps: { include: ['picocolors'], noDiscovery: false } },
	resolve: { dedupe: ['svelte'] }
});
`,
	'src/app.html': '<!doctype html><html lang="en"><head><meta charset="utf-8">%sveltekit.head%</head><body><div style="display:contents">%sveltekit.body%</div></body></html>\n',
	'src/routes/+page.svelte': '<h1>control</h1>\n',
	'src/routes/ssr-counter/+page.server.js': 'export function load() {\n\treturn { count: 1 };\n}\n',
	'src/routes/ssr-counter/+page.svelte': '<script>\n\texport let data;\n</script>\n<output data-ssr-count={data.count}>{data.count}</output>\n',
	'src/routes/ssr-counter/optimize/+server.js': "import colors from 'picocolors/picocolors.js';\n\nexport function GET() {\n\treturn new Response(colors.createColors(false).green('optimizer-ready'));\n}\n"
};

async function freePort() {
	const server = createServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
	server.close();
	await once(server, 'close');
	return port;
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Serve the plain app from the fixture's node_modules and request it the way
 * the variant does. Stable means every request answered 200.
 * @param {string} fixture directory whose node_modules holds the target's Vite and SvelteKit
 * @returns {Promise<{ stable: boolean, statuses: Array<number | string> }>}
 */
export async function probeSsrControl(fixture) {
	const app = await mkdtemp(path.join(tmpdir(), 'kit-compat-ssr-control-'));
	const modules = path.join(app, 'node_modules');
	let vite = null;
	try {
		for (const [name, text] of Object.entries(FILES)) {
			await mkdir(path.dirname(path.join(app, name)), { recursive: true });
			await writeFile(path.join(app, name), text);
		}
		await symlink(path.join(fixture, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir');
		const port = await freePort();
		vite = spawn(process.execPath, [path.join(fixture, 'node_modules/vite/bin/vite.js'), 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
			cwd: app, env: { ...process.env, KIT_COMPAT_SSR_CONTROL_CACHE: path.join(app, '.ssr-cache') }, stdio: 'ignore', windowsHide: true
		});
		const origin = 'http://127.0.0.1:' + port;
		const deadline = Date.now() + 60000;
		for (;;) {
			try { await fetch(origin + '/', { signal: AbortSignal.timeout(5000) }); break; }
			catch (error) { if (Date.now() > deadline) throw new Error('The SSR control server did not start: ' + error.message); await pause(200); }
		}
		const statuses = [];
		for (const route of SSR_CONTROL_REQUESTS) {
			try {
				const response = await fetch(origin + route, { signal: AbortSignal.timeout(15000) });
				await response.arrayBuffer();
				statuses.push(response.status);
			} catch (error) {
				statuses.push(error.name);
			}
			await pause(2000);
		}
		return { stable: statuses.every(status => status === 200), statuses };
	} finally {
		if (vite && vite.exitCode === null) {
			vite.kill();
			await once(vite, 'exit');
		}
		await unlink(modules).catch(error => { if (error.code !== 'ENOENT') throw error; });
		await rm(app, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}
