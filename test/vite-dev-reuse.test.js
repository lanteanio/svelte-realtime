// The dev server reuses startup and handler work while its inputs are
// unchanged: the offline scan at watcher readiness, the dependency graph,
// the topics registry and the export inspection of unchanged handlers.
// These tests count the reads and parses that the reuse saves, and check
// that an edited or restored file is read again.
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from '@babel/parser';
import svelteRealtime from '../src/vite.js';
import { _offlineUsage } from '../src/vite/offline-usage.js';

vi.mock('node:fs', async (importOriginal) => {
	/** @type {typeof import('node:fs')} */
	const actual = await importOriginal();
	const readFileSync = vi.fn(actual.readFileSync);
	return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});
vi.mock('@babel/parser', async (importOriginal) => {
	/** @type {typeof import('@babel/parser')} */
	const actual = await importOriginal();
	return { ...actual, parse: vi.fn(actual.parse) };
});

const reads = vi.mocked(readFileSync);
const parses = vi.mocked(parse);
const readsOf = (file) => reads.mock.calls.filter(([path]) => path === file).length;
const OFFLINE_SETUP = "import { configure } from 'svelte-realtime/client';\nconfigure({ offline: { queue: true } });";
const manifest = (name, dependencies = {}) => JSON.stringify({ name, dependencies });

const roots = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** Write files below `root`, relative paths as keys. */
function write(root, files) {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

/** An app with a manifest and a lockfile in a temporary folder. */
function project(files, dependencies = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'realtime-dev-reuse-')));
	roots.push(root);
	return write(root, {
		'package-lock.json': '{}',
		'package.json': JSON.stringify({ name: 'app', devDependencies: { 'svelte-realtime': '*', ...dependencies } }),
		...files
	});
}

/** Give a file a distinct modification time, independent of timestamp granularity. */
const touch = (file, seconds) => utimesSync(file, seconds, seconds);

it('rescans source at watcher readiness without rereading unchanged files, and reads edited and restored files again', () => {
	const root = project({ 'src/a.js': 'export const a = 1;', 'src/b.js': 'export const b = 2;' });
	const a = join(root, 'src/a.js');
	const b = join(root, 'src/b.js');
	const snapshot = {};
	expect(_offlineUsage(root, [], snapshot).sourceFiles).toEqual([]);
	reads.mockClear();
	expect(_offlineUsage(root, [], snapshot).sourceFiles).toEqual([]);
	expect(readsOf(a)).toBe(0);
	expect(readsOf(b)).toBe(0);

	writeFileSync(a, OFFLINE_SETUP);
	touch(a, 1000);
	expect(_offlineUsage(root, [], snapshot).sourceFiles).toEqual(['a.js']);

	writeFileSync(a, 'export const a = 1;');
	touch(a, 2000);
	reads.mockClear();
	expect(_offlineUsage(root, [], snapshot).sourceFiles).toEqual([]);
	expect(readsOf(a)).toBe(1);
	expect(readsOf(b)).toBe(0);
});

it('does not read plain markdown files during source scan unless .md is configured as a Svelte extension', () => {
	const root = project({
		'src/routes/+page.svelte': '<h1>App</h1>',
		'src/docs/guide.md': '# Guide\n\n<script>\n' + OFFLINE_SETUP + '\n</script>\n'
	});
	const md = join(root, 'src/docs/guide.md');
	reads.mockClear();
	expect(_offlineUsage(root).sourceFiles).toEqual([]);
	expect(readsOf(md)).toBe(0);

	reads.mockClear();
	expect(_offlineUsage(root, [], undefined, ['.md']).sourceFiles).toEqual(['docs/guide.md']);
	expect(readsOf(md)).toBe(1);
});

it('reads no dependency manifest when a source file already configures the queue', () => {
	const root = project({
		'src/hooks.client.js': OFFLINE_SETUP,
		'node_modules/ui/package.json': manifest('ui', { setup: '*' }),
		'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
		'node_modules/setup/index.js': OFFLINE_SETUP
	}, { ui: '*' });
	reads.mockClear();
	expect(_offlineUsage(root)).toMatchObject({ sourceFiles: ['hooks.client.js'], dependents: false });
	expect(readsOf(join(root, 'node_modules/ui/package.json'))).toBe(0);
	expect(readsOf(join(root, 'node_modules/setup/package.json'))).toBe(0);
});

it('reuses the dependency graph at watcher readiness until a dependency manifest changes', () => {
	const root = project({
		'node_modules/ui/package.json': manifest('ui', { setup: '*' }),
		'node_modules/setup/package.json': manifest('setup')
	}, { ui: '*' });
	const ui = join(root, 'node_modules/ui/package.json');
	const setup = join(root, 'node_modules/setup/package.json');
	const snapshot = {};
	expect(_offlineUsage(root, [], snapshot).dependents).toBe(false);
	reads.mockClear();
	expect(_offlineUsage(root, [], snapshot).dependents).toBe(false);
	expect(readsOf(ui)).toBe(0);
	expect(readsOf(setup)).toBe(0);

	write(root, { 'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }), 'node_modules/setup/index.js': OFFLINE_SETUP });
	touch(setup, 1000);
	expect(_offlineUsage(root, [], snapshot).dependents).toBe(true);
	expect(readsOf(setup)).toBe(1);
});

it('reloads the registry after a handler edit without walking src/ or inspecting unchanged handlers again', async () => {
	const root = project({
		'src/live/chat.js': "export const send = live(async () => 'a');",
		'src/live/feed.js': "export const feed = live.public(live.stream('feed', async () => []));",
		'src/lib/topics.js': "export const TOPICS = defineTopics({ feed: 'feed' });",
		'src/lib/util.js': 'export const util = 1;'
	});
	const plugin = svelteRealtime({ typedImports: false, devtools: false });
	plugin.configResolved({ root, command: 'serve', build: {} });
	const registry = { id: '\0live:__registry' };
	const server = {
		watcher: new EventEmitter(), httpServer: new EventEmitter(),
		middlewares: { use() {} },
		moduleGraph: {
			ensureEntryFromUrl: vi.fn(async () => registry),
			getModuleById: vi.fn(id => id === registry.id ? registry : null),
			getModulesByFile: vi.fn(() => new Set()),
			invalidateModule: vi.fn()
		},
		ssrLoadModule: vi.fn(async id => id === '/@svelte-realtime-server' ? { _prepareHmr: () => ({}), _restoreHmr() {} } : {}),
		warmupRequest: vi.fn(async () => {})
	};
	vi.spyOn(console, 'log').mockImplementation(() => {});
	plugin.configureServer(server);
	await server.httpServer.listeners('listening')[0]();
	server.watcher.emit('ready');
	const feedSource = readFileSync(join(root, 'src/live/feed.js'), 'utf8');
	const feedParses = () => parses.mock.calls.filter(([source]) => source === feedSource).length;

	reads.mockClear();
	parses.mockClear();
	plugin.load(registry.id, { ssr: true });
	expect(feedParses()).toBeGreaterThan(0);
	expect(readsOf(join(root, 'src/lib/topics.js'))).toBeGreaterThan(0);

	const chat = join(root, 'src/live/chat.js');
	writeFileSync(chat, "export const send = live(async () => 'b');");
	server.watcher.emit('change', chat);
	await plugin.handleHotUpdate({ file: chat, server, modules: [] });
	reads.mockClear();
	parses.mockClear();
	expect(plugin.load(registry.id, { ssr: true })).toContain('feed');
	expect(readsOf(join(root, 'src/lib/topics.js'))).toBe(0);
	expect(readsOf(join(root, 'src/lib/util.js'))).toBe(0);
	expect(readsOf(join(root, 'src/live/feed.js'))).toBe(0);
	expect(feedParses()).toBe(0);
	expect(parses.mock.calls.filter(([source]) => source.includes("live(async () => 'b')"))).toHaveLength(1);

	// A topics edit outside the live directory is picked up on the next load.
	server.watcher.emit('change', join(root, 'src/lib/topics.js'));
	reads.mockClear();
	plugin.load(registry.id, { ssr: true });
	expect(readsOf(join(root, 'src/lib/topics.js'))).toBeGreaterThan(0);
});
