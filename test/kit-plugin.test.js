import { build, createServer as createViteServer, mergeConfig, resolveConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import realtime from '../src/vite.js';
import { _setViteLoaderForTest } from '../src/vite/plugin.js';
import { removeFixture, spawnSync } from './process-fixtures.js';

let root;
afterEach(() => { if (root) { rmSync(root, { recursive: true, force: true }); root = undefined; } });
function plugin(command = 'serve', options = {}) {
	root = mkdtempSync(join(tmpdir(), 'realtime-kit-'));
	mkdirSync(join(root, 'src/live'), { recursive: true });
	writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 1);\n");
	const result = realtime({ typedImports: false, ...options });
	result.configResolved({ root, command, build: {} });
	return result;
}
function server(modern = true) {
	const listeners = {};
	const changed = { id: 'changed-live-module' };
	const registry = { id: 'live-registry' };
	const graph = { getModuleById: vi.fn((id) => id.includes('?') ? null : registry), getModulesByFile: vi.fn(() => new Set([changed])), invalidateModule: vi.fn() };
	const runtime = { _prepareHmr: vi.fn(() => ({})), _restoreHmr: vi.fn() };
	const load = vi.fn(async id => ['svelte-realtime/server', '/@svelte-realtime-server'].includes(id) ? runtime : {});
	const s = {
		config: { base: '/', plugins: modern ? [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {}, adapter: { name: 'adapter-uws' } } } }] : [] },
		middlewares: { use: vi.fn() },
		httpServer: { once: (name, fn) => { listeners[name] = fn; } },
		watcher: { on: vi.fn() },
		moduleGraph: modern ? { getModuleById: vi.fn(() => null), invalidateModule: vi.fn() } : graph,
		environments: { ssr: { moduleGraph: graph, runner: { import: load } } },
		ssrLoadModule: modern ? vi.fn(() => { throw new Error('Wrong module graph'); }) : load,
		warmupRequest: vi.fn(async () => {}),
		listeners, graph, load, changed, registry, runtime
	};
	return s;
}
const tests = fileURLToPath(new URL('.', import.meta.url));
/** A file of the Vite 5 fixture's packages, or undefined when they are not installed. */
function fromVite5(path) {
	const file = join(tests, 'fixtures/kit2-vite5/node_modules', path);
	if (process.env.REALTIME_REQUIRE_VITE5 === '1') {
		expect(existsSync(file), 'REALTIME_REQUIRE_VITE5=1 requires test/fixtures/kit2-vite5 dependencies to be installed').toBe(true);
	}
	return existsSync(file) ? file : undefined;
}
async function installedVite5() {
	const file = fromVite5('vite/dist/node/index.js');
	return file && import(pathToFileURL(file).href);
}
function writeApp(files) {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
}
/** Run a check against vite dev for an app, on the installed Vite and on Vite 5. */
async function onEachVite(files, check) {
	// A module under two spellings of the temporary folder would run twice.
	root = realpathSync.native(mkdtempSync(join(tmpdir(), 'realtime-kit-cycle-')));
	const vite5 = await installedVite5();
	for (const [label, start] of [['installed Vite', createViteServer], ...(vite5 ? [['Vite 5', vite5.createServer]] : [])]) {
		writeApp(files);
		const dev = await start({ root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, hmr: false, watch: null }, plugins: [realtime({ typedImports: false, devtools: false })] });
		try { await check(dev, label); } finally { await dev.close(); }
	}
}
/** Run the tests of an app under the installed Vitest and under Vitest 2, without SvelteKit. */
function onEachVitest(files, passed) {
	const vitest2 = fromVite5('vitest/vitest.mjs');
	for (const [folder, vitest] of [[tests, join(tests, '../node_modules/vitest/vitest.mjs')], ...(vitest2 ? [[join(tests, 'fixtures/kit2-vite5'), vitest2]] : [])]) {
		root = mkdtempSync(join(folder, '__vitest-'));
		writeApp({
			'package.json': '{"type":"module"}',
			'vitest.config.js': "import realtime from 'svelte-realtime/vite';\nexport default { plugins: [realtime({ typedImports: false, devtools: false })], test: { include: ['*.test.js'] } };\n",
			...files
		});
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(join(tests, '..'), join(root, 'node_modules/svelte-realtime'), 'junction');
		try {
			const run = spawnSync(process.execPath, [vitest, 'run'], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined, NODE_ENV: undefined, NO_COLOR: '1' } });
			if (run.error) throw run.error;
			const output = run.stdout + run.stderr;
			expect(run.status, vitest + '\n' + output).toBe(0);
			expect(output, vitest).toMatch(new RegExp('Tests\\s+' + passed + ' passed \\('));
		} finally {
			unlinkSync(join(root, 'node_modules/svelte-realtime'));
			removeFixture(root, '__vitest-', folder);
			root = undefined;
		}
	}
}
function emitWatched(s, event, file) {
	return Promise.all(s.watcher.on.mock.calls.filter(([name]) => name === event).map(([, listener]) => listener(file)));
}

// Configure the plugin on the mock server and finish its startup registry load,
// so later events are not folded into startup.
async function started(p, s) {
	p.configureServer(s);
	await s.listeners.listening();
	s.runtime._prepareHmr.mockClear();
	s.runtime._restoreHmr.mockClear();
	s.load.mockClear();
	return s;
}

describe('SvelteKit build environments', () => {
	it('restores an omitted Kit 2 registry without duplicating an existing entry', () => {
		const p = plugin('build');
		p.configResolved({ root, command: 'build', build: { ssr: true } });
		const emitFile = vi.fn();
		const server = { environment: { name: 'ssr' }, emitFile };
		p.buildStart.call(server, { input: { index: 'server.js' } });
		expect(emitFile).toHaveBeenCalledExactlyOnceWith({ type: 'chunk', id: '\0live:__registry', fileName: '__live-registry.js' });
		emitFile.mockClear();
		p.buildStart.call(server, { input: { index: 'server.js', '__live-registry': '\0live:__registry' } });
		p.buildStart.call({ environment: { name: 'client' }, emitFile }, { input: { index: 'client.js' } });
		expect(emitFile).not.toHaveBeenCalled();
	});

	it('emits the registry only in the production SSR environment', () => {
		const p = plugin('build');
		const emitFile = vi.fn();
		p.buildStart.call({ environment: { name: 'ssr' }, emitFile });
		expect(emitFile).toHaveBeenCalledExactlyOnceWith({ type: 'chunk', id: '\0live:__registry', fileName: '__live-registry.js' });
		emitFile.mockClear();
		p.buildStart.call({ environment: { name: 'client' }, emitFile });
		expect(emitFile).not.toHaveBeenCalled();
		p.configResolved({ root, command: 'serve', build: {} });
		p.buildStart.call({ environment: { name: 'ssr' }, emitFile });
		expect(emitFile).not.toHaveBeenCalled();
	});
	it('keeps realtime external without losing a custom external predicate', () => {
		const p = plugin('build');
		const external = vi.fn(id => id === 'custom');
		const sentinel = { name: 'user-plugin' };
		const config = { build: { rolldownOptions: { external, plugins: [sentinel], output: [{ format: 'es' }] } } };
		const result = p.configEnvironment('ssr', config);
		expect(config.build.rolldownOptions.external).toBe(external);
		const merged = mergeConfig(config, result);
		expect(merged.build.rolldownOptions.plugins).toEqual([sentinel]);
		expect(merged.build.rolldownOptions.output).toEqual([{ format: 'es' }]);
		const predicate = merged.build.rolldownOptions.external;
		expect(predicate('svelte-realtime/server', 'entry.js', true)).toBe(true);
		expect(predicate('custom', 'entry.js', true)).toBe(true);
		expect(external).toHaveBeenCalledWith('custom', 'entry.js', true);
		expect(predicate('other', 'entry.js', false)).toBe(false);
		const client = {};
		p.configEnvironment('client', client);
		expect(client).toEqual({});
	});
	it('generates distinct client and server stubs with a shared plugin instance', () => {
		const p = plugin('build');
		const client = p.load.call({ environment: { config: { consumer: 'client' } } }, '\0live:count');
		const ssr = p.load.call({ environment: { config: { consumer: 'server' } } }, '\0live:count');
		expect(client).toContain('__rpc');
		expect(ssr).not.toContain('__rpc');
		expect(ssr).toContain('export * from');
		expect(ssr).toContain('/src/live/count.js');
	});
	it('co-locates the registry with hooks in the SSR environment only', () => {
		const p = plugin();
		const id = join(root, 'src/hooks.ws.ts');
		const input = "export { message } from 'svelte-realtime/server';";
		expect(p.transform.call({ environment: { config: { consumer: 'server' } } }, input, id).code).toContain("import '/@svelte-realtime-registry';");
		expect(p.transform.call({ environment: { config: { consumer: 'client' } } }, input, id)).toBeNull();
	});
});

describe('development server runtime configuration', () => {
	it.each([
		{ 'svelte-realtime': '/custom-server.js' },
		[{ find: /^svelte-realtime$/, replacement: '/custom-server.js' }]
	])('preserves user aliases and external entries while isolating only the server entry', alias => {
		const p = plugin();
		const config = { resolve: { alias }, ssr: { external: ['custom', 'svelte-realtime/server'], noExternal: ['svelte-realtime'] } };
		p.config(config, { command: 'serve' });
		expect(config.ssr.external).toEqual(['custom', 'svelte-realtime/server']);
		expect(config.ssr.noExternal).toEqual(['svelte-realtime']);
		expect(config.resolve.alias).toEqual(alias);
		const aliases = Array.isArray(alias) ? alias : Object.entries(alias).map(([find, replacement]) => ({ find, replacement }));
		p.configResolved({ ...config, root, command: 'serve', build: {}, resolve: { alias: aliases } });
		expect(aliases).toHaveLength(1);
		expect(aliases[0].replacement).toBe('/custom-server.js');
		const resolve = vi.fn(() => '/custom-subpath.js');
		const bare = options => p.resolveId.call({ resolve }, 'svelte-realtime', 'entry.js', options);
		expect(bare({ ssr: false })).toBe('/custom-subpath.js');
		expect(resolve).toHaveBeenCalledWith('svelte-realtime/server', 'entry.js', { ssr: false, skipSelf: true });
		expect(bare({ ssr: true, scan: true })).toBe('/custom-subpath.js');
		expect(bare({ ssr: true })).toBe('\0live-server');
		expect(p.resolveId.call({ resolve }, 'svelte-realtime/multiplayer', 'entry.js', { ssr: false })).toBeNull();
	});
	it.each([
		['exact package', ['svelte-realtime'], true],
		['package regex', /^svelte-realtime$/, true],
		['glob', ['other', 'svelte-*'], true],
		['all packages', true, true],
		['unrelated package', ['svelte-realtime/server', 'other'], false]
	])('warns for a matching resolved all-external SSR configuration (%s)', async (_label, noExternal, matches) => {
		const p = plugin();
		const logger = { warnOnce: vi.fn() };
		await p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal }, logger });
		expect(logger.warnOnce).toHaveBeenCalledTimes(matches ? 1 : 0);
		if (matches) expect(logger.warnOnce.mock.calls[0][0]).toMatch(/ssr\.external.*ssr\.noExternal.*svelte-realtime\/server/s);
	});
	it('checks the final SSR environment and leaves previews and builds quiet', async () => {
		const p = plugin(), logger = { warnOnce: vi.fn() };
		const conflicting = { external: true, noExternal: ['svelte-realtime'] };
		const clear = { external: true, noExternal: ['unrelated'] };
		const config = { root, command: 'serve', build: {}, ssr: clear, logger };
		await p.configResolved({ ...config, environments: { ssr: { resolve: conflicting } } });
		expect(logger.warnOnce).toHaveBeenCalledOnce();
		logger.warnOnce.mockClear();
		await p.configResolved({ ...config, ssr: conflicting, environments: { ssr: { resolve: clear } } });
		await p.configResolved({ ...config, ssr: conflicting, isPreview: true });
		await p.configResolved({ ...config, ssr: conflicting, command: 'build' });
		await p.configResolved({ ...config, ssr: { external: ['svelte-realtime/server'], noExternal: true } });
		expect(logger.warnOnce).not.toHaveBeenCalled();
	});
	it('retains an all-external SSR configuration, excludes realtime from dev SSR optimizeDeps, and leaves builds unchanged', () => {
		const p = plugin();
		const dev = { ssr: { external: true, optimizeDeps: { exclude: ['user-pkg'] } } };
		p.config(dev, { command: 'serve' });
		expect(dev.ssr.external).toBe(true);
		expect(dev.ssr.optimizeDeps.exclude).toEqual(expect.arrayContaining(['user-pkg', 'svelte-realtime', 'svelte-realtime/server']));
		const envServe = p.configEnvironment('ssr', {}, { command: 'serve' });
		expect(envServe.optimizeDeps.exclude).toEqual(expect.arrayContaining(['svelte-realtime', 'svelte-realtime/server']));
		const envBuild = p.configEnvironment('ssr', {}, { command: 'build' });
		expect(envBuild.optimizeDeps).toBeUndefined();
		const build = {};
		p.config(build, { command: 'build' });
		expect(build).toEqual({});
	});
	it('skips the advisory SSR check instead of failing dev startup when vite cannot be imported or logger is missing', async () => {
		const p = plugin();
		const logger = { warnOnce: vi.fn() };
		_setViteLoaderForTest(() => Promise.reject(new Error('ERR_MODULE_NOT_FOUND')));
		try {
			await expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: ['svelte-realtime'] }, logger })).resolves.toBeUndefined();
			expect(logger.warnOnce).not.toHaveBeenCalled();
			// Synchronous loader throws are also caught instead of breaking startup.
			_setViteLoaderForTest(() => { throw new Error('sync loader failure'); });
			await expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: ['svelte-realtime'] }, logger })).resolves.toBeUndefined();
			expect(logger.warnOnce).not.toHaveBeenCalled();
			// noExternal: true and [true] require no filter import and still warn synchronously.
			expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: true }, logger })).toBeUndefined();
			expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: [true] }, logger })).toBeUndefined();
			expect(logger.warnOnce).toHaveBeenCalledTimes(2);
			// Missing config.logger never throws for sync or async branches.
			expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: true } })).toBeUndefined();
			expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: [true] } })).toBeUndefined();
			await expect(p.configResolved({ root, command: 'serve', build: {}, ssr: { external: true, noExternal: ['svelte-realtime'] } })).resolves.toBeUndefined();
		} finally {
			_setViteLoaderForTest(null);
		}
	});
	it('warns on Vite 5 merged ssr.external: [true] and string/empty noExternal edge cases unless explicitly externalized', async () => {
		const p = plugin();
		const logger = { warnOnce: vi.fn() };
		await p.configResolved({ root, command: 'serve', build: {}, ssr: { external: [true], noExternal: 'svelte-realtime' }, logger });
		expect(logger.warnOnce).toHaveBeenCalledOnce();
		expect(logger.warnOnce.mock.calls[0][0]).toMatch(/Set ssr\.external to an array containing 'svelte-realtime\/server'/);
		logger.warnOnce.mockClear();
		await p.configResolved({ root, command: 'serve', build: {}, ssr: { external: [true], noExternal: [] }, logger });
		await p.configResolved({ root, command: 'serve', build: {}, ssr: { external: [true, 'svelte-realtime/server'], noExternal: ['svelte-realtime'] }, logger });
		await p.configResolved({ root, command: 'serve', build: {}, ssr: { external: [true, 'svelte-realtime'], noExternal: ['svelte-realtime'] }, logger });
		expect(logger.warnOnce).not.toHaveBeenCalled();
	});
	it('resolves real Vite configs for true, string list, and RegExp noExternal rules', async () => {
		const engines = [{ label: 'vite6+', resolve: resolveConfig, viteMod: null }];
		const vite5 = await installedVite5();
		if (vite5) engines.push({ label: 'vite5', resolve: vite5.resolveConfig, viteMod: vite5 });
		const cases = [
			['true', true, true],
			['string list matching', ['svelte-realtime'], true],
			['string list unrelated', ['unrelated-pkg'], false],
			['RegExp matching', /^svelte-realtime$/, true],
			['RegExp unrelated', /^unrelated-pkg$/, false]
		];
		const mockLogger = () => ({
			info: vi.fn(),
			warn: vi.fn(),
			warnOnce: vi.fn(),
			error: vi.fn(),
			clearScreen: vi.fn(),
			hasErrorLogged: () => false,
			hasWarned: false
		});
		const svelteLike = () => ({
			name: 'mock-vite-plugin-svelte',
			config: () => ({ ssr: { external: [], noExternal: ['svelte'] } })
		});
		root = mkdtempSync(join(tmpdir(), 'realtime-kit-resolve-'));
		mkdirSync(join(root, 'src/live'), { recursive: true });
		writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 1);\n");
		for (const engine of engines) {
			if (engine.viteMod) _setViteLoaderForTest(() => Promise.resolve(engine.viteMod));
			try {
				for (const [label, noExternal, shouldWarn] of cases) {
					const customLogger = mockLogger();
					const resolved = await engine.resolve({
						root,
						configFile: false,
						customLogger,
						ssr: { external: true, noExternal },
						plugins: [realtime({ typedImports: false, devtools: false }), svelteLike()]
					}, 'serve');
					if (engine.label === 'vite5') {
						expect(resolved.ssr.external, `${engine.label} ${label} merged external`).toEqual([true]);
						expect(resolved.ssr.optimizeDeps?.exclude, `${engine.label} ${label} ssr optimizeDeps.exclude`).toEqual(
							expect.arrayContaining(['svelte-realtime', 'svelte-realtime/server'])
						);
					} else {
						expect((resolved.environments?.ssr?.resolve ?? resolved.ssr).external, `${engine.label} ${label} external`).toBe(true);
						expect(resolved.environments?.ssr?.optimizeDeps?.exclude, `${engine.label} ${label} ssr optimizeDeps.exclude`).toEqual(
							expect.arrayContaining(['svelte-realtime', 'svelte-realtime/server'])
						);
					}
					expect(customLogger.warnOnce, `${engine.label} ${label}`).toHaveBeenCalledTimes(shouldWarn ? 1 : 0);
					if (shouldWarn) {
						expect(customLogger.warnOnce.mock.calls[0][0]).toMatch(/Set ssr\.external to an array containing 'svelte-realtime\/server'/);
					}
				}
				// Explicit array form always suppresses the warning even with noExternal: true.
				const clearLogger = mockLogger();
				await engine.resolve({
					root,
					configFile: false,
					customLogger: clearLogger,
					ssr: { external: ['svelte-realtime/server'], noExternal: true },
					plugins: [realtime({ typedImports: false, devtools: false }), svelteLike()]
				}, 'serve');
				expect(clearLogger.warnOnce, `${engine.label} array remedy`).not.toHaveBeenCalled();
			} finally {
				_setViteLoaderForTest(null);
			}
		}
	});
});

describe('SvelteKit development module loading', () => {
	it('gives live files that import each other all exports of the other file', () => onEachVite({
		'src/live/boards.ts': `import { MAX_CARDS } from '$live/cards';
export const MAX_BOARDS = 3, { rows: MAX_ROWS } = { rows: 4 };
export function isFull(cards: number) { return cards >= MAX_CARDS; }
const width = 5;
type Board = { id: string };
export { width as MAX_WIDTH, type Board };
export { MAX_USERS } from '../lib/users.js';
export * from '#lib/columns.js';
export * from '$live/rows.shared';
export type * from '../lib/board';
`,
		'src/live/cards.js': `import * as boards from '$live/boards';
import { MAX_BOARDS } from '$live/boards';
export const MAX_CARDS = 8;
export const limits = () => [MAX_BOARDS, boards.MAX_ROWS, boards.MAX_WIDTH, boards.MAX_USERS, boards.MAX_COLUMNS, boards.MAX_COLORS, boards.MAX_HEIGHT, boards.isFull(8), 'Board' in boards];
`,
		'src/live/rows.shared.js': 'export const MAX_HEIGHT = 10;\n',
		'src/lib/users.js': 'export const MAX_USERS = 6;\n',
		'package.json': '{"type":"module","imports":{"#lib/*":"./src/lib/*"}}',
		'src/lib/columns.js': "export * from './colors.js';\nexport const MAX_COLUMNS = 7;\n",
		'src/lib/colors.js': "export * from './columns.js';\n",
		// The route is the first that loads them, so boards.ts waits for cards.js.
		'src/routes/+server.js': "import '$live/boards';\nexport { limits } from '../live/cards.js';\n"
	}, async (dev, label) => {
		const limits = async () => (await dev.ssrLoadModule('/src/routes/+server.js')).limits();
		expect(await limits(), label).toEqual([3, 4, 5, 6, 7, undefined, 10, true, false]);
		// Only the file at the end of the export * changes.
		writeApp({ 'src/lib/colors.js': "export * from './columns.js';\nexport const MAX_COLORS = 9;\n" });
		dev.watcher.emit('change', join(root, 'src/lib/colors.js'));
		await expect.poll(limits, { message: label }).toEqual([3, 4, 5, 6, 7, 9, 10, true, false]);
	}));

	it('builds live files that need each other for a file that uses one of them as an object', async () => {
		root = mkdtempSync(join(tests, '__cycle-build-'));
		writeApp({
			'src/live/boards.js': `import { live } from 'svelte-realtime/server';
import { tooMany } from './cards.js';
export const MAX = 3;
export const create = live.public(async (ctx, count) => tooMany(count) ? 'refused' : 'created');
export const feed = live.stream('feed', async () => [], { public: true });
`,
			'src/live/cards.js': "import { MAX } from '$live/boards';\nexport const tooMany = count => count > MAX;\n",
			'src/live/all.js': "import * as boards from '$live/boards';\nexport const all = () => { const { MAX, feed, create } = boards; return { MAX, feed, create }; };\n",
			'src/lib/server/start.js': `import { feed } from '$live/boards';
import { tooMany } from '../../live/cards.js';
import { all } from '../../live/all.js';
const { MAX, feed: same, create } = all();
console.error = () => {};
console.log(JSON.stringify([tooMany(5), MAX, same === feed, await create({}, 1).catch(error => error.message.slice(18, 44))]));
`
		});
		// The Vite 5 fixture has a Rollup that reads every export of such an object at once.
		const vite5 = await installedVite5();
		for (const [label, run] of [['installed Vite', build], ...(vite5 ? [['Vite 5', vite5.build]] : [])]) {
			const warnings = [];
			await run({
				root, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false })],
				build: { ssr: 'src/lib/server/start.js', target: 'esnext', outDir: label, rollupOptions: { onwarn: ({ message }) => { warnings.push(message); } } }
			});
			expect(warnings.filter(text => /(\S+) -> \1$/.test(text)), label).toEqual([]);
			const { stdout, stderr } = spawnSync(process.execPath, [join(root, label, 'start.js')], { encoding: 'utf8', timeout: 30_000 });
			expect(stdout, label + stderr).toBe('[true,3,true,"\'boards/create\' was called"]\n');
		}
	});

	it('shows the limit of a live file to a file that it imports for the check', () => {
		const files = { 'src/lib/max.js': 'export const MAX = 3;\n' };
		for (const [name, folder] of [['live', 'live'], ['lib', 'lib'], ['server', 'lib/server']]) {
			for (const [passed, limit] of [['', 'export const MAX = 3;'], ['-star', "export * from '../lib/max.js';"]]) {
				files[`src/live/${name}${passed}.js`] = `import { tooMany } from '../${folder}/${name}${passed}-check.js';\n${limit}\nexport const refuses = (count) => tooMany(count);\n`;
				files[`src/${folder}/${name}${passed}-check.js`] = `import { MAX } from '$live/${name}${passed}';\nexport const tooMany = (count) => count > MAX;\n`;
			}
		}
		const names = ['live', 'live-star', 'lib', 'lib-star', 'server', 'server-star'];
		// The first call loads the live file, so the check reads the limit while the live file waits for it.
		return onEachVite(files, async (dev, label) => {
			const refused = [];
			for (const name of names) if ((await dev.ssrLoadModule(`/src/live/${name}.js`)).refuses(5)) refused.push(name);
			expect(refused, label).toEqual(names);
		});
	});

	it('shows the limit of a live file to its check under Vitest', () => onEachVitest({
		'src/live/board.js': `import { live } from 'svelte-realtime/server';
import { allowed } from '../lib/check.js';
export const MAX = 3;
export * from '../lib/min.js';
export const feed = live.stream('feed', async () => [], { public: true });
export const create = live.public(async (ctx, count) => allowed(count) ? 'created' : 'refused');
`,
		'src/lib/min.js': 'export const MIN = 1;\n',
		'src/lib/check.js': "import { MAX, MIN } from '$live/board';\nexport const allowed = (count) => !(count > MAX) && !(count < MIN);\n",
		'limits.test.js': `import { expect, it } from 'vitest';
import { create } from './src/live/board.js';
it('refuses', async () => { expect([await create({}, 0), await create({}, 3), await create({}, 5)]).toEqual(['refused', 'created', 'refused']); });
`
	}, 1), 130_000);

	it('builds a page that only calls functions without the streams that another page shows', async () => {
		root = mkdtempSync(join(tests, '__pages-'));
		writeApp({
			'src/live/orders.js': `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const create = live(async () => 1);
export const orders = live.stream('orders', async () => []);
export const photo = live.upload(async () => 1);
export const board = live.room({ topic: (ctx, id) => 'board:' + id, init: async () => [], actions: { move: async () => {} } });
`,
			'src/form.js': "import { create } from '$live/orders';\ncreate();\n",
			'src/list.js': "import { create, orders } from '$live/orders';\ncreate();\norders.subscribe(() => {});\n",
			'src/all.js': "import * as all from '$live/orders';\nconsole.log(Object.keys(all).sort().join());\n"
		});
		const vite5 = await installedVite5();
		for (const [label, run] of [['installed Vite', build], ...(vite5 ? [['Vite 5', vite5.build]] : [])]) {
			const { output } = await run({
				root, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false })],
				build: { write: false, rollupOptions: { input: ['form', 'list', 'all'].map(name => join(root, 'src', name + '.js')) } }
			});
			/** The text of everything that a page loads at its start. */
			const page = (name) => {
				const files = new Set([output.find(chunk => chunk.isEntry && chunk.name === name).fileName]);
				for (const file of files) for (const next of output.find(chunk => chunk.fileName === file).imports) files.add(next);
				return output.filter(chunk => files.has(chunk.fileName)).map(chunk => chunk.code).join('\n');
			};
			const everything = output.map(chunk => chunk.code ?? '').join('\n');
			expect(page('form'), label).toContain('orders/create');
			expect(page('form'), label).not.toMatch(/loadMore|orders\/orders/);
			expect(page('list'), label).toMatch(/loadMore/);
			for (const path of ['orders/create', 'orders/orders', 'orders/photo', 'orders/board/__action/move']) {
				expect(page('all'), label).toContain(path);
				// One store and one function for the whole app.
				expect(everything.split(new RegExp('["\'`]' + path + '["\'`]')), label + ' ' + path).toHaveLength(2);
			}
		}
	});

	it('passes on what a test puts in the place of a live file by its path', () => {
		const use = `import { expect, it, vi } from 'vitest';
import * as orders from './src/live/orders.js';
import * as passed from '$live/orders';
import { checkout } from './src/lib/checkout.js';
`;
		return onEachVitest({
			'src/live/orders.js': `import { live } from 'svelte-realtime/server';
export const create = live(async () => 'HANDLER RAN');
export const send = live.upload(async () => 'HANDLER RAN');
export const feed = live.stream('feed', async () => [], { public: true });
`,
			'src/lib/checkout.js': `import { create, send } from '$live/orders';
const answer = call => call('x').catch(error => error.message.slice(18, 44));
export const checkout = async () => [await answer(create), await answer(send)];
`,
			'none.test.js': `${use}
it('refuses without a mock', async () => { expect(await checkout()).toEqual(["'orders/create' was called", "'orders/send' was called o"]); });
`,
			'factory.test.js': `${use}
vi.mock('./src/live/orders.js', () => ({ create: vi.fn(async () => 'mocked'), send: async () => 'plain' }));
it('takes a factory', async () => {
	expect(await checkout()).toEqual(['mocked', 'plain']);
	expect(orders.create).toHaveBeenCalledWith('x');
	expect(passed.create).toBe(orders.create);
});
`,
			'automatic.test.js': `${use}
vi.mock('./src/live/orders.js');
it('takes an automatic mock', async () => {
	vi.mocked(passed.create).mockResolvedValue('mocked');
	vi.mocked(orders.send).mockResolvedValue('mocked');
	expect(await checkout()).toEqual(['mocked', 'mocked']);
});
`,
			'spy.test.js': `${use}
it('takes a spy', async () => {
	const spy = vi.spyOn(orders, 'create').mockResolvedValue('mocked');
	expect(await checkout()).toEqual(['mocked', "'orders/send' was called o"]);
	expect(spy).toHaveBeenCalledWith('x');
	spy.mockRestore();
	expect(await checkout()).toEqual(["'orders/create' was called", "'orders/send' was called o"]);
});
`
		}, 4);
	}, 130_000);

	it('runs the last working cron while a changed module cannot be loaded', async () => {
		const p = plugin();
		writeFileSync(join(root, 'src/live/jobs.js'), "import { live } from 'svelte-realtime/server';\nexport const tick = live.cron('* * * * * *', 'clock', () => 1);\n");
		const code = p.load('\0live:__registry', { ssr: true });
		const body = code.split('\n').filter(line => !line.startsWith('import ') && !line.startsWith('if (import.meta.hot)')).join('\n')
			.replaceAll('import(', 'loadModule(');
		const register = vi.fn();
		const loadModule = vi.fn();
		const noop = () => {};
		new Function('__statSync', '__register', '__registerGuard', '__registerCron', 'loadModule', body)(noop, noop, noop, register, loadModule);
		const [[, loadCron]] = register.mock.calls;
		const receiver = {};
		const first = Object.assign(function () { return this; }, { __cronParsed: [1], __cronTopic: 'clock' });
		loadModule.mockResolvedValue({ tick: first });
		const tick = await loadCron();
		expect(tick.__cronParsed).toBe(first.__cronParsed);
		expect(tick.__cronTopic).toBe('clock');
		expect(await tick.call(receiver, {})).toBe(receiver);
		const current = vi.fn(() => 'current');
		loadModule.mockResolvedValue({ tick: current });
		expect(await tick({})).toBe('current');
		loadModule.mockRejectedValueOnce(new Error('broken edit')).mockResolvedValueOnce({});
		expect(await tick({})).toBe('current');
		expect(await tick({})).toBe('current');
		const error = new Error('application callback');
		loadModule.mockResolvedValue({ tick() { throw error; } });
		await expect(tick({})).rejects.toBe(error);
		expect(current).toHaveBeenCalledTimes(3);
	});

	it.each(['wrapped', 'none'])('uses the Kit 3 graph with a %s adapter configuration', async adapterMode => {
		const p = plugin();
		const s = server();
		const options = s.config.plugins[0].api.options;
		if (adapterMode === 'wrapped') options.adapter.name = 'custom-adapter';
		else delete options.adapter;
		p.configureServer(s);
		await s.listeners.listening();
		expect(s.load).toHaveBeenCalledWith('/@svelte-realtime-registry');
		s.runtime._prepareHmr.mockClear();
		await p.handleHotUpdate({ file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s });
		expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.changed);
		expect(s.load).toHaveBeenCalledWith('/@svelte-realtime-server');
		expect(s.runtime._prepareHmr).toHaveBeenCalledExactlyOnceWith();
		expect(s.ssrLoadModule).not.toHaveBeenCalled();
	});
	it('keeps the Kit 2 loader when only an adapter or an unrelated plugin has paths', async () => {
		const p = plugin();
		const s = server(false);
		s.config.plugins = [
			{ name: 'vite-plugin-sveltekit-setup', api: { options: { kit: { paths: {} }, adapter: { name: 'adapter-uws' } } } },
			{ name: 'custom-plugin', api: { options: { paths: {} } } }
		];
		s.environments.ssr.runner.import = vi.fn(() => { throw new Error('Wrong modern graph'); });
		p.configureServer(s);
		await s.listeners.listening();
		await p.handleHotUpdate({ file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s });
		expect(s.ssrLoadModule).toHaveBeenCalledWith('/@svelte-realtime-server');
		expect(s.environments.ssr.runner.import).not.toHaveBeenCalled();
	});
	for (const modern of [false, true]) {
		it('loads the startup registry using the ' + (modern ? 'environment runner' : 'Kit 2 loader'), async () => {
			const p = plugin();
			const s = server(modern);
			p.configureServer(s);
			await s.listeners.listening();
			expect(s.load).toHaveBeenCalledWith('/@svelte-realtime-registry');
			if (modern) expect(s.ssrLoadModule).not.toHaveBeenCalled();
		});
		it('holds requests until the startup registry has loaded using the ' + (modern ? 'environment runner' : 'Kit 2 loader'), async () => {
			const p = plugin('serve', { devtools: false });
			const s = server(modern);
			let finish;
			const loaded = new Promise(resolve => { finish = resolve; });
			s.load.mockImplementation(async id => {
				if (id === '/@svelte-realtime-registry') await loaded;
				return ['svelte-realtime/server', '/@svelte-realtime-server'].includes(id) ? s.runtime : {};
			});
			p.configureServer(s);
			const startup = s.listeners.listening();
			// Concurrent first evaluations of the realtime server module can hand
			// a page a partly initialized instance, so the page waits.
			const chain = (req) => new Promise(resolve => {
				const stack = s.middlewares.use.mock.calls.map(call => call[0]);
				const step = (index) => index === stack.length ? resolve('handled') : stack[index](req, {}, () => step(index + 1));
				step(0);
			});
			let passed = false;
			const request = chain({ url: '/' }).then(() => { passed = true; });
			await new Promise(resolve => setTimeout(resolve, 20));
			expect(passed).toBe(false);
			finish();
			await startup;
			await request;
			expect(passed).toBe(true);
			// Later requests are not held.
			let later = false;
			await chain({ url: '/' }).then(() => { later = true; });
			expect(later).toBe(true);
		});
		it('stops holding requests when the startup registry never settles using the ' + (modern ? 'environment runner' : 'Kit 2 loader'), async () => {
			vi.useFakeTimers();
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const p = plugin('serve', { devtools: false });
				const s = server(modern);
				s.load.mockImplementation(async id => {
					if (id === '/@svelte-realtime-registry') return new Promise(() => {});
					return ['svelte-realtime/server', '/@svelte-realtime-server'].includes(id) ? s.runtime : {};
				});
				p.configureServer(s);
				s.listeners.listening();
				const [hold] = s.middlewares.use.mock.calls.map(call => call[0]);
				let passed = 0;
				hold({ url: '/' }, {}, () => { passed++; });
				await vi.advanceTimersByTimeAsync(9000);
				expect(passed).toBe(0);
				await vi.advanceTimersByTimeAsync(1000);
				expect(passed).toBe(1);
				hold({ url: '/' }, {}, () => { passed++; });
				await vi.advanceTimersByTimeAsync(0);
				expect(passed).toBe(2);
				expect(warn.mock.calls.filter(args => /still loading/.test(String(args[0])))).toHaveLength(1);
			} finally {
				warn.mockRestore();
				vi.useRealTimers();
			}
		});
		it('releases held requests when the dev server closes during startup using the ' + (modern ? 'environment runner' : 'Kit 2 loader'), async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const p = plugin('serve', { devtools: false });
				const s = server(modern);
				s.load.mockImplementation(async id => {
					if (id === '/@svelte-realtime-registry') return new Promise(() => {});
					return ['svelte-realtime/server', '/@svelte-realtime-server'].includes(id) ? s.runtime : {};
				});
				p.configureServer(s);
				s.listeners.listening();
				const [hold] = s.middlewares.use.mock.calls.map(call => call[0]);
				const passed = new Promise(resolve => hold({ url: '/' }, {}, resolve));
				s.listeners.close();
				await passed;
				expect(warn.mock.calls.filter(args => /still loading/.test(String(args[0])))).toEqual([]);
			} finally { warn.mockRestore(); }
		});
		it('reloads live handlers using the ' + (modern ? 'SSR environment graph' : 'Kit 2 graph'), async () => {
			const p = plugin();
			const s = server(modern);
			await p.handleHotUpdate({ file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s });
			expect(s.graph.getModulesByFile).toHaveBeenCalled();
			expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.changed);
			expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.registry);
			expect(s.runtime._prepareHmr).toHaveBeenCalledExactlyOnceWith();
			// The changed module loads after the registry, so a broken save fails the reload.
			expect(s.load.mock.calls.map(call => call[0])).toEqual(['/@svelte-realtime-server', '/@svelte-realtime-registry', join(root, 'src/live/count.js').replaceAll('\\', '/')]);
			if (modern) expect(s.ssrLoadModule).not.toHaveBeenCalled();
		});
	}
});

describe('Windows root spelling', () => {
	// SvelteKit keeps the root as the user spelled it. Vite 8 realpaths its own
	// root, which on Windows can change the case of the drive letter.
	let restorePlatform;
	afterEach(() => { restorePlatform?.(); restorePlatform = undefined; });
	function onPlatform(value) {
		const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
		Object.defineProperty(process, 'platform', { ...descriptor, value });
		restorePlatform = () => Object.defineProperty(process, 'platform', descriptor);
	}
	const onWindows = () => onPlatform('win32');
	const respell = path => path === path.toUpperCase() ? path.toLowerCase() : path.toUpperCase();
	const posix = path => path.replaceAll('\\', '/');
	function viteRespelledRoot() {
		root = mkdtempSync(join(tmpdir(), 'realtime-kit-'));
		mkdirSync(join(root, 'src/live'), { recursive: true });
		writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 1);\n");
		const p = realtime({ typedImports: false });
		p.config({ root }, { command: 'serve' });
		p.configResolved({ root: respell(root), command: 'serve', build: {} });
		return p;
	}
	it('imports live modules under the root SvelteKit uses', () => {
		onWindows();
		const p = viteRespelledRoot();
		const registry = p.load('\0live:__registry', { ssr: true });
		expect(registry).toContain(JSON.stringify(posix(join(root, 'src/live/count.js'))));
		expect(p.load.call({ environment: { config: { consumer: 'server' } } }, '\0live:count')).toContain(posix(join(root, 'src/live/count.js')));
	});
	it('reloads a live module that Vite reports under its own spelling', async () => {
		onWindows();
		const p = viteRespelledRoot();
		const s = server();
		await p.handleHotUpdate({ file: posix(join(respell(root), 'src/live/count.js')), server: s });
		expect(s.graph.getModulesByFile).toHaveBeenCalledWith(posix(join(root, 'src/live/count.js')));
		// Vite may also hold the module under the spelling it reported.
		expect(s.graph.getModulesByFile).toHaveBeenCalledWith(posix(join(respell(root), 'src/live/count.js')));
		expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.changed);
		expect(s.runtime._prepareHmr).toHaveBeenCalledExactlyOnceWith();
	});
	it('refreshes shared helpers loaded by SSR under the reported drive spelling', async () => {
		onWindows();
		const p = viteRespelledRoot();
		const s = server();
		const file = join(root, 'src/live/values.shared.js');
		const reported = posix(respell(file));
		writeFileSync(file, 'export const limit = 5;');
		s.graph.getModulesByFile.mockImplementation(id => id === reported ? new Set([s.changed]) : undefined);
		expect(await p.handleHotUpdate({ file: reported, server: s })).toBeUndefined();
		expect(s.runtime._prepareHmr).toHaveBeenCalledOnce();
		expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.changed);
	});
	it('co-locates the registry with hooks loaded under either spelling', () => {
		onWindows();
		const p = viteRespelledRoot();
		const input = "export { message } from 'svelte-realtime/server';";
		const ssr = { environment: { config: { consumer: 'server' } } };
		for (const spelling of [root, respell(root)]) {
			expect(p.transform.call(ssr, input, join(spelling, 'src/hooks.ws.js')).code).toContain("import '/@svelte-realtime-registry';");
		}
	});
	it('takes the root from the working directory when the config has none', () => {
		onWindows();
		root = mkdtempSync(join(tmpdir(), 'realtime-kit-'));
		mkdirSync(join(root, 'src/live'), { recursive: true });
		writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 1);\n");
		const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
		try {
			const p = realtime({ typedImports: false });
			p.config({}, { command: 'serve' });
			p.configResolved({ root: respell(root), command: 'serve', build: {} });
			expect(p.load('\0live:__registry', { ssr: true })).toContain(JSON.stringify(posix(join(root, 'src/live/count.js'))));
		} finally { cwd.mockRestore(); }
	});
	it("keeps Vite's root when the configured root is another directory", () => {
		onWindows();
		root = mkdtempSync(join(tmpdir(), 'realtime-kit-'));
		mkdirSync(join(root, 'src/live'), { recursive: true });
		writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 1);\n");
		const p = realtime({ typedImports: false });
		p.config({ root: join(root, 'app') }, { command: 'serve' });
		p.configResolved({ root, command: 'serve', build: {} });
		expect(p.load('\0live:__registry', { ssr: true })).toContain(JSON.stringify(posix(join(root, 'src/live/count.js'))));
	});
	it('reloads once when one save or delete is reported under both spellings', async () => {
		onWindows();
		const p = viteRespelledRoot();
		const s = await started(p, server());
		const file = join(root, 'src/live/count.js');
		for (const spelling of [respell(root), root]) {
			await p.handleHotUpdate({ file: posix(join(spelling, 'src/live/count.js')), server: s });
		}
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
		writeFileSync(file, "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 2);\n");
		await p.handleHotUpdate({ file: posix(file), server: s });
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		rmSync(file);
		for (const spelling of [respell(root), root]) {
			await emitWatched(s, 'unlink', join(spelling, 'src/live/count.js'));
		}
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(3);
	});
	it('keeps paths case-sensitive off Windows', () => {
		onPlatform('linux');
		const p = viteRespelledRoot();
		const ssr = { environment: { config: { consumer: 'server' } } };
		expect(p.transform.call(ssr, '', join(root, 'src/hooks.ws.js'))).toBeNull();
		expect(p.transform.call(ssr, '', join(respell(root), 'src/hooks.ws.js')).code).toContain("import '/@svelte-realtime-registry';");
	});
});

describe('repeated live module updates', () => {
	it('retries a save whose reload failed when the same content is saved again', async () => {
		const p = plugin();
		const s = server();
		let failRegistry = true;
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			if (id === '/@svelte-realtime-registry' && failRegistry) {
				failRegistry = false;
				throw new Error('broken import');
			}
			return {};
		});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
			await p.handleHotUpdate(update);
			expect(s.runtime._restoreHmr).toHaveBeenCalledTimes(1);
			await p.handleHotUpdate(update);
			expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
			// Another event for the same, now handled, write does not reload again.
			await p.handleHotUpdate(update);
			expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
			expect(s.runtime._restoreHmr).toHaveBeenCalledTimes(1);
		} finally { error.mockRestore(); }
	});
	it('restores the previous handlers when the saved live module fails to load', async () => {
		const p = plugin();
		const s = server();
		const file = join(root, 'src/live/count.js');
		const id = file.replaceAll('\\', '/');
		let broken = true;
		s.load.mockImplementation(async loaded => {
			if (loaded === '/@svelte-realtime-server') return s.runtime;
			if (loaded === id && broken) throw new SyntaxError('Unexpected token');
			return {};
		});
		const snapshot = { previous: true };
		s.runtime._prepareHmr.mockReturnValue(snapshot);
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			// No module update for a failed save: an SSR update would make Vite
			// reload the whole server graph and drop the restored handlers.
			expect(await p.handleHotUpdate({ file: id, server: s })).toEqual([]);
			expect(s.runtime._restoreHmr).toHaveBeenCalledExactlyOnceWith(snapshot);
			expect(error).toHaveBeenCalledWith(expect.stringContaining('HMR failed for src/live/count'), 'Unexpected token');
		} finally { error.mockRestore(); }
		// The fixed save reloads the client stub and keeps the new handlers.
		broken = false;
		const stub = { id: '\0live:count' };
		s.moduleGraph.getModuleById.mockImplementation((id) => id === stub.id ? stub : null);
		writeFileSync(file, "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 2);\n");
		expect(await p.handleHotUpdate({ file: id, server: s })).toEqual([stub]);
		expect(s.moduleGraph.invalidateModule).toHaveBeenCalledWith(stub);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		expect(s.runtime._restoreHmr).toHaveBeenCalledTimes(1);
	});
	it('reloads a deliberate save of unchanged content', async () => {
		const p = plugin();
		const s = server();
		const file = join(root, 'src/live/count.js');
		const update = { file: file.replaceAll('\\', '/'), server: s };
		await p.handleHotUpdate(update);
		utimesSync(file, new Date(), new Date(Date.now() + 5000));
		await p.handleHotUpdate(update);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
	});
	it('retries a save whose reload threw', async () => {
		const p = plugin();
		const s = server();
		s.runtime._prepareHmr.mockImplementationOnce(() => { throw new Error('runtime unavailable'); });
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await p.handleHotUpdate(update);
			expect(error).toHaveBeenCalledWith(expect.stringContaining('HMR preparation failed'), 'runtime unavailable');
		} finally { error.mockRestore(); }
		await p.handleHotUpdate(update);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
	});
	it('reloads again for a repeated event that waited on a failed reload of the same write', async () => {
		const p = plugin();
		const s = server();
		let failRegistry = true;
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			if (id === '/@svelte-realtime-registry' && failRegistry) {
				failRegistry = false;
				throw new Error('transient failure');
			}
			return {};
		});
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			// Both events report the same write; the second waits for the first.
			await Promise.all([p.handleHotUpdate(update), p.handleHotUpdate(update)]);
		} finally { error.mockRestore(); }
		expect(s.runtime._restoreHmr).toHaveBeenCalledTimes(1);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		expect(s.load.mock.calls.filter(([id]) => id === '/@svelte-realtime-registry')).toHaveLength(2);
	});
	it('lets a change event reload a write whose add reload threw', async () => {
		const p = plugin();
		const s = server();
		s.httpServer = undefined;
		s.runtime._prepareHmr.mockImplementationOnce(() => { throw new Error('runtime unavailable'); });
		p.configureServer(s);
		const file = join(root, 'src/live/count.js');
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await Promise.all([emitWatched(s, 'add', file), p.handleHotUpdate({ file: file.replaceAll('\\', '/'), server: s })]);
		} finally { error.mockRestore(); }
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		expect(s.load.mock.calls.slice(-2).map(call => call[0])).toEqual(['/@svelte-realtime-registry', file.replaceAll('\\', '/')]);
	});
	it('invalidates the server module of a live file that is added again', async () => {
		const p = plugin();
		const s = await started(p, server());
		const file = join(root, 'src/live/count.js');
		// An editor that saves by replacing the file reports unlink and add.
		await emitWatched(s, 'add', file);
		expect(s.graph.getModulesByFile).toHaveBeenCalledWith(file.replaceAll('\\', '/'));
		expect(s.graph.invalidateModule).toHaveBeenCalledWith(s.changed);
		expect(s.graph.invalidateModule.mock.invocationCallOrder[0]).toBeLessThan(s.load.mock.invocationCallOrder.at(-1));
	});
	it('retries a save whose server graph invalidation threw', async () => {
		const p = plugin();
		const s = server();
		s.graph.invalidateModule.mockImplementationOnce(() => { throw new Error('graph unavailable'); });
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		await expect(p.handleHotUpdate(update)).rejects.toThrow('graph unavailable');
		await p.handleHotUpdate(update);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
	});
	it('retries a new live file whose first registration failed', async () => {
		const p = plugin();
		const s = server();
		let failRegistry = true;
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			if (id === '/@svelte-realtime-registry' && failRegistry) {
				failRegistry = false;
				throw new Error('missing import');
			}
			return {};
		});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			s.httpServer = undefined;
			p.configureServer(s);
			const file = join(root, 'src/live/count.js');
			await emitWatched(s, 'add', file);
			expect(s.runtime._restoreHmr).toHaveBeenCalledTimes(1);
			await p.handleHotUpdate({ file: file.replaceAll('\\', '/'), server: s });
			expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		} finally { error.mockRestore(); }
	});
	it('lets a repeated event finish only after the reload it repeats', async () => {
		const p = plugin();
		const s = server(false);
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			await gate;
			return {};
		});
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		const first = p.handleHotUpdate(update);
		let repeatDone = false;
		const repeat = p.handleHotUpdate(update).then(result => { repeatDone = true; return result; });
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(repeatDone).toBe(false);
		release();
		expect(await repeat).toEqual(await first);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
	});
	it('never treats an unreadable live file as handled', async () => {
		const p = plugin();
		const s = server();
		mkdirSync(join(root, 'src/live/locked.js'));
		const update = { file: join(root, 'src/live/locked.js').replaceAll('\\', '/'), server: s };
		await expect(p.handleHotUpdate(update)).rejects.toMatchObject({ code: 'EISDIR' });
		await expect(p.handleHotUpdate(update)).rejects.toMatchObject({ code: 'EISDIR' });
		expect(s.runtime._prepareHmr).not.toHaveBeenCalled();
		rmSync(join(root, 'src/live/locked.js'), { recursive: true });
		writeFileSync(join(root, 'src/live/locked.js'), 'export const unlocked = live(() => true);');
		await p.handleHotUpdate(update);
		expect(s.runtime._prepareHmr).toHaveBeenCalledOnce();
	});
	it('logs a failed live file event and reloads the same write when it is reported again', async () => {
		const p = plugin();
		const s = await started(p, server());
		s.graph.invalidateModule.mockImplementationOnce(() => { throw new Error('runtime unavailable'); });
		const file = join(root, 'src/live/count.js');
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await emitWatched(s, 'add', file);
			expect(error).toHaveBeenCalledWith(expect.stringContaining('Could not reload live handlers after add'), expect.objectContaining({ message: 'runtime unavailable' }));
		} finally { error.mockRestore(); }
		await p.handleHotUpdate({ file: file.replaceAll('\\', '/'), server: s });
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
	});
	it('lets a change event wait for the reload an add event started', async () => {
		const p = plugin();
		const s = server(false);
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			await gate;
			return {};
		});
		s.httpServer = undefined;
		p.configureServer(s);
		const file = join(root, 'src/live/count.js');
		const added = emitWatched(s, 'add', file);
		let changeDone = false;
		const change = p.handleHotUpdate({ file: file.replaceAll('\\', '/'), server: s }).then(result => { changeDone = true; return result; });
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(changeDone).toBe(false);
		release();
		await added;
		expect(await change).toEqual([s.registry]);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
	});
	it('keeps a repeated event waiting on the newest reload after an older one settles', async () => {
		const p = plugin();
		const s = server(false);
		const gates = [];
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') return s.runtime;
			// Only the registry import is held; the changed module loads at once.
			if (id !== '/@svelte-realtime-registry') return {};
			await new Promise(resolve => gates.push(resolve));
			return {};
		});
		const file = join(root, 'src/live/count.js');
		const update = { file: file.replaceAll('\\', '/'), server: s };
		const older = p.handleHotUpdate(update);
		await vi.waitFor(() => expect(gates).toHaveLength(1));
		writeFileSync(file, "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 2);\n");
		const newer = p.handleHotUpdate(update);
		gates[0]();
		await older;
		let repeatDone = false;
		const repeat = p.handleHotUpdate(update).then(() => { repeatDone = true; });
		await vi.waitFor(() => expect(gates).toHaveLength(2));
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(repeatDone).toBe(false);
		gates[1]();
		await Promise.all([newer, repeat]);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
	});
	it('returns the same client update for a repeated event and reloads the server once', async () => {
		const p = plugin();
		const s = server(false);
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		const first = await p.handleHotUpdate(update);
		const second = await p.handleHotUpdate(update);
		expect(first).toEqual([s.registry]);
		expect(second).toEqual(first);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(1);
	});
});

describe('overlapping live module updates', () => {
	it('keeps handlers registered when two registry reloads overlap', async () => {
		const p = plugin();
		const s = server();
		const registrations = new Set(['count']);
		let cachedRegistry = true;
		let runtimeLoads = 0;
		let registryExecutions = 0;
		let firstRegistryExecuted;
		const firstExecution = new Promise(resolve => { firstRegistryExecuted = resolve; });
		s.graph.invalidateModule.mockImplementation(mod => {
			if (mod === s.registry) cachedRegistry = false;
		});
		s.runtime._prepareHmr.mockImplementation(() => {
			const snapshot = new Set(registrations);
			registrations.clear();
			return snapshot;
		});
		s.runtime._restoreHmr.mockImplementation(snapshot => {
			registrations.clear();
			for (const name of snapshot) registrations.add(name);
		});
		s.load.mockImplementation(async id => {
			if (id === '/@svelte-realtime-server') {
				runtimeLoads++;
				// The second runtime import finishes after the first registry has
				// executed. A serialized reload sees an already-resolved promise.
				if (runtimeLoads === 2) await firstExecution;
				return s.runtime;
			}
			if (id === '/@svelte-realtime-registry') {
				if (!cachedRegistry) {
					cachedRegistry = true;
					registryExecutions++;
					registrations.add('count');
					firstRegistryExecuted();
				}
				return {};
			}
			// The edited live module, loaded after the registry.
			if (id === join(root, 'src/live/count.js').replaceAll('\\', '/')) return {};
			throw new Error('Unexpected module: ' + id);
		});
		const update = { file: join(root, 'src/live/count.js').replaceAll('\\', '/'), server: s };
		// Two saves of different content, the second arriving while the first reloads.
		const first = p.handleHotUpdate(update);
		await vi.waitFor(() => expect(runtimeLoads).toBe(1));
		writeFileSync(join(root, 'src/live/count.js'), "import { live } from 'svelte-realtime/server';\nexport const count = live(() => 2);\n");
		await Promise.all([first, p.handleHotUpdate(update)]);
		expect(runtimeLoads).toBe(2);
		expect(s.runtime._prepareHmr).toHaveBeenCalledTimes(2);
		expect([...registrations]).toEqual(['count']);
		expect(registryExecutions).toBe(2);
		expect(s.runtime._restoreHmr).not.toHaveBeenCalled();
	});
});

describe('streamed devtools bootstrap', () => {
	async function response(writeResponse, options) {
		const p = plugin('serve', options);
		const s = server();
		p.configureServer(s);
		const middleware = s.middlewares.use.mock.calls[0]?.[0];
		const http = createServer((req, res) => {
			if (middleware) middleware(req, res, () => writeResponse(res));
			else writeResponse(res);
		});
		await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
		try {
			const result = await fetch('http://127.0.0.1:' + http.address().port);
			return { body: await result.text(), headers: result.headers, p };
		} finally { await new Promise(resolve => http.close(resolve)); }
	}
	it('injects a browser-loadable module across split closing tags without changing UTF-8', async () => {
		const before = '<html><head><title>Gr\u00fc\u00dfe</title>';
		const after = '</head><body>counter</body></html>';
		const result = await response(res => {
			res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(before + after) });
			const bytes = Buffer.from(before);
			const split = bytes.indexOf(Buffer.from('\u00fc')) + 1;
			res.write(bytes.subarray(0, split));
			res.write(bytes.subarray(split));
			res.write('</he');
			res.write('ad><body>counter</bo');
			res.end('dy></html>');
		});
		const script = '<script type="module" src="/@svelte-realtime-devtools"></script>';
		expect(result.body).toBe(before + script + after);
		expect(result.headers.has('content-length')).toBe(false);
		const id = result.p.resolveId('/@svelte-realtime-devtools');
		expect(result.p.load(id)).toContain("import { __devtools } from 'svelte-realtime/client'");
		expect(result.p.load(id)).toContain("import('svelte-realtime/devtools')");
	});
	it('injects into an end-only response once', async () => {
		const result = await response(res => {
			res.setHeader('content-type', 'text/html');
			res.setHeader('content-length', '26');
			res.end('<html><body></body></html>');
		});
		expect(result.body.match(/src="\/@svelte-realtime-devtools"/g)).toHaveLength(1);
	});
	it('preserves non-HTML responses and their length', async () => {
		const result = await response(res => {
			res.writeHead(200, { 'content-type': 'application/json', 'content-length': '2' });
			res.end('{}');
		});
		expect(result.body).toBe('{}');
		expect(result.headers.get('content-length')).toBe('2');
	});
	it('leaves HTML unchanged when devtools is disabled', async () => {
		const result = await response(res => { res.setHeader('content-type', 'text/html'); res.end('<body></body>'); }, { devtools: false });
		expect(result.body).toBe('<body></body>');
		expect(result.p.load(result.p.resolveId('/@svelte-realtime-devtools'))).toBe('');
	});
});
