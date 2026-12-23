// A test next to a live module is never a live module itself, whether it is
// called chat.test.ts or chat.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import svelteRealtime from '../src/vite.js';
import { _buildTopicsRegistry } from '../src/vite/codegen-registry.js';
import { _isTestFile } from '../src/vite/paths.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const names = ['chat.test.js', 'chat.test.ts', 'chat.spec.js', 'chat.spec.ts'];
const live = "// realtime-allow-public\nimport { live } from 'svelte-realtime/server';\nexport const send = live(async () => 'ready');\n";
/** Exports a live function and fails wherever something runs it. */
const test = "import { live } from 'svelte-realtime/server';\nexport const helper = live(async () => 'test');\nthrow new Error('a test ran');\n";
let root, liveDir;
beforeEach(() => {
	root = mkdtempSync(join(packageRoot, '.test-files-'));
	liveDir = join(root, 'src/live');
	mkdirSync(liveDir, { recursive: true });
	writeFileSync(join(liveDir, 'chat.js'), live);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it('knows both names in both languages and no other', () => {
	for (const name of names) expect(_isTestFile(name)).toBe(true);
	for (const name of ['chat.js', 'test.js', 'spec.ts', 'latest.js', 'chat.test.json', 'chat.specs.js', 'chat-test.ts', 'chat.spec.mjs']) expect(_isTestFile(name)).toBe(false);
});

it('does not read topics from a test', () => {
	const topics = name => `import { defineTopics } from 'svelte-realtime/server';\nexport const TOPICS = defineTopics({ ${name}: '${name}' });\n`;
	writeFileSync(join(root, 'src/topics.js'), topics('real'));
	for (const name of names) writeFileSync(join(root, 'src', name), topics('fromATest'));
	expect(_buildTopicsRegistry(join(root, 'src'), liveDir).patterns.map(({ name }) => name)).toEqual(['real']);
});

it('logs nothing and reloads nothing in vite dev when a test is added, saved and removed', async () => {
	const server = await createServer({
		root, configFile: false, logLevel: 'silent', cacheDir: join(root, '.vite'), server: { host: '127.0.0.1', port: 0, ws: false }, optimizeDeps: { noDiscovery: true },
		plugins: [svelteRealtime({ devtools: false })]
	});
	try {
		await server.listen();
		const runtime = await server.ssrLoadModule('svelte-realtime/server');
		await expect.poll(() => runtime.introspect({ handlers: true }).handlers.paths, { timeout: 10_000 }).toEqual(['chat/send']);
		await expect.poll(() => Object.keys(server.watcher.getWatched()).length, { timeout: 10_000 }).toBeGreaterThan(0);
		await server.watcher.add(liveDir);
		const lines = [], loaded = [], sent = [];
		for (const method of ['log', 'info', 'warn', 'error']) vi.spyOn(console, method).mockImplementation(text => { lines.push(text); });
		vi.spyOn(server, 'ssrLoadModule').mockImplementation(async url => { loaded.push(url); });
		for (const channel of [server.environments.ssr.hot, server.environments.client.hot]) vi.spyOn(channel, 'send').mockImplementation(payload => { sent.push(payload); });
		/** Does something to a file and waits until the server has heard of it. */
		const seen = (event, name, act) => new Promise((done, fail) => {
			const timer = setTimeout(() => fail(new Error(`no ${event} of ${name}`)), 10_000);
			const listen = (file) => { if (resolve(file).toLowerCase() === join(liveDir, name).toLowerCase()) { clearTimeout(timer); server.watcher.off(event, listen); setTimeout(done, 150); } };
			server.watcher.on(event, listen);
			act(join(liveDir, name));
		});
		for (const name of names) {
			await seen('add', name, file => writeFileSync(file, test));
			await seen('change', name, file => writeFileSync(file, test + '// saved\n'));
			await seen('unlink', name, file => unlinkSync(file));
		}
		expect([lines, loaded, sent]).toEqual([[], [], []]);
		// The same steps with a live module are noticed.
		await seen('add', 'more.js', file => writeFileSync(file, live));
		await expect.poll(() => loaded.length, { timeout: 10_000 }).toBeGreaterThan(0);
	} finally { await server.close(); }
}, 60_000);

describe.each(names)('%s', (name) => {
	const settings = (plugins = [], input = 'src/hooks.ws.js', ssr = true) => ({
		root, configFile: false, logLevel: 'silent', plugins: [svelteRealtime({ devtools: false }), ...plugins], build: { ssr, rollupOptions: { input: join(root, input), output: { entryFileNames: '[name].js' } } }
	});
	beforeEach(() => {
		writeFileSync(join(liveDir, name), test);
		writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\nexport const upgrade = () => ({ id: 'u' });\n");
	});

	it('is not in the production build and not in the generated types', async () => {
		await build(settings());
		const files = readdirSync(join(root, 'dist'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
		const code = files.map(file => readFileSync(file, 'utf8')).join('\n');
		expect(code).toContain('chat/send');
		expect(code).not.toMatch(/a test ran|chat\.(?:test|spec)/);
		const types = join(root, 'src/live/$types.d.ts');
		expect(existsSync(types)).toBe(true);
		expect(readFileSync(types, 'utf8')).not.toMatch(/chat\.(?:test|spec)/);
	}, 60_000);

	it('stops a page that imports it, in the build and in vite dev', async () => {
		const module = '$live/' + name.replace(/\.[jt]s$/, '');
		writeFileSync(join(root, 'src/page.js'), `import { helper } from '${module}';\nconsole.log(helper);\n`);
		const rule = `Could not resolve ${module} - a file named *.test or *.spec is a test and never a live module.`;
		await expect(build(settings([], 'src/page.js', false))).rejects.toThrow(rule);
		const server = await createServer({ root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true }, plugins: [svelteRealtime({ devtools: false, typedImports: false })] });
		try {
			await expect(server.environments.client.transformRequest('\0live:' + name.replace(/\.[jt]s$/, ''))).rejects.toThrow(rule);
		} finally { await server.close(); }
	}, 60_000);
});
