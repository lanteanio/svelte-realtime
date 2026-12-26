import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import svelteRealtime from '../src/vite.js';

let root, liveDir;
const flush = () => new Promise(resolve => setImmediate(resolve));

async function notifyWatcher(server, event, file) {
	await Promise.all(server.watcher.listeners(event).map(listener => listener.call(server.watcher, file)));
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'realtime-vite-watch-'));
	liveDir = join(root, 'src/live');
	mkdirSync(liveDir, { recursive: true });
	writeFileSync(join(liveDir, 'chat.js'), 'export const send = live(async () => {});');
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
function fixture(options = {}) {
	const plugin = svelteRealtime({ typedImports: false, devtools: false, ...options });
	plugin.configResolved({ root, command: 'serve', build: {} });
	const runtime = { _prepareHmr: vi.fn(() => ({})), _restoreHmr: vi.fn() };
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
		ssrLoadModule: vi.fn(async id => id === '/@svelte-realtime-server' ? runtime : {}),
		warmupRequest: vi.fn(async () => {})
	};
	plugin.configureServer(server);
	return { plugin, server, runtime, start: () => server.httpServer.listeners('listening')[0]() };
}

it('reloads unloaded handlers without a page refresh and leaves shared modules to Vite', async () => {
	const { plugin, server, runtime, start } = fixture();
	await start();
	const handler = join(liveDir, 'job.js');
	writeFileSync(handler, "export const job = live.cron('0 * * * *', () => {});");
	expect(await plugin.handleHotUpdate({ file: handler, server, modules: [] })).toEqual([]);
	// Vite 5 keeps one graph: the registry's own import is no page.
	const loadedBy = (...ids) => [{ id: handler, importers: new Set(ids.map(id => ({ id }))) }];
	expect(await plugin.handleHotUpdate({ file: handler, server, modules: loadedBy('\0live:__registry') })).toEqual([]);
	expect(await plugin.handleHotUpdate({ file: handler, server, modules: loadedBy('\0live:__registry', '/src/routes/+page.svelte') })).toBeUndefined();
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(1);
	const shared = join(liveDir, 'values.shared.js');
	writeFileSync(shared, 'export const limit = 5;');
	await notifyWatcher(server, 'add', shared);
	expect(await plugin.handleHotUpdate({ file: shared, server, modules: [{ id: shared }] })).toBeUndefined();
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(1);
	// A helper already imported by a server handler also refreshes the registry.
	server.moduleGraph.getModulesByFile.mockReturnValue(new Set([{ id: shared }]));
	expect(await plugin.handleHotUpdate({ file: shared, server, modules: [{ id: shared }] })).toBeUndefined();
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(2);
});

it('writes the type declarations when the server listens, not before', async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const types = join(liveDir, '$types.d.ts');
	const { plugin, start } = fixture({ typedImports: true });
	plugin.buildStart.call({}, {});
	expect(existsSync(types)).toBe(false);
	await start();
	expect(readFileSync(types, 'utf8')).toContain('send');
});

// Whether loading the registry warns that its stream topic is not declared.
function missingTopic(plugin) {
	writeFileSync(join(liveDir, 'feed.js'), "export const feed = live.stream('feed', () => []);");
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	return () => {
		warn.mockClear();
		plugin.load('\0live:__registry', { ssr: true });
		return warn.mock.calls.some(([line]) => line.includes("topic 'feed' is not in your TOPICS registry"));
	};
}

it('refreshes registered topics when a non-handler file changes', async () => {
	const { plugin, server, start } = fixture();
	const missing = missingTopic(plugin);
	await start();
	expect(missing()).toBe(false);
	const path = join(root, 'src/topics.js');
	writeFileSync(path, "export const topics = defineTopics({ chat: 'chat' });");
	await notifyWatcher(server, 'add', path);
	expect(missing()).toBe(true);
	writeFileSync(path, "export const topics = defineTopics({ feed: 'feed' });");
	await notifyWatcher(server, 'change', path);
	expect(missing()).toBe(false);
});

it.each([['once the watcher is ready', undefined], ['on every load without a watcher', null]])('reads the topics again %s', async (_, watch) => {
	const { plugin, server, start } = fixture();
	server.config = { server: { watch } };
	plugin.configureServer(server);
	const missing = missingTopic(plugin);
	await start();
	expect(missing()).toBe(false);
	// A file the watcher has not reported yet, or never will.
	writeFileSync(join(root, 'src/topics.js'), "export const topics = defineTopics({ chat: 'chat' });");
	if (watch === undefined) server.watcher.emit('ready');
	expect(missing()).toBe(true);
});

it('invalidates an SSR-only stub without requesting a client update', async () => {
	const { plugin, server, start } = fixture();
	await start();
	// The server graph holds a copy for each kind of file that imports the stub.
	const stubs = new Map(['', '?component', '?server'].map((from) => ['\0live:chat' + from, { id: '\0live:chat' + from }]));
	server.moduleGraph.getModuleById.mockImplementation(id => stubs.get(id) ?? null);
	server.environments = { client: { moduleGraph: { getModuleById: () => undefined, getModulesByFile: () => undefined } } };
	const result = await plugin.handleHotUpdate({ server, file: join(liveDir, 'chat.js'), modules: [] });
	expect(result).toEqual([]);
	for (const stub of stubs.values()) expect(server.moduleGraph.invalidateModule).toHaveBeenCalledWith(stub);
});

it('loads the server registry without starting a client dependency crawl before navigation', async () => {
	const { server, start } = fixture();
	await start();
	expect(server.ssrLoadModule).toHaveBeenCalledWith('/@svelte-realtime-registry');
	expect(server.warmupRequest).not.toHaveBeenCalled();
});

it('waits for the settled change source before clearing handlers or generating declarations', async () => {
	const { plugin, server, runtime, start } = fixture({ typedImports: true });
	await start();
	let finish;
	const read = vi.fn(() => new Promise(resolve => { finish = resolve; }));
	const file = join(liveDir, 'chat.js');
	writeFileSync(file, '');
	const changed = plugin.handleHotUpdate({ file, server, read });
	await flush();
	expect(runtime._prepareHmr).not.toHaveBeenCalled();
	const source = 'export const updated = live(async () => {});';
	writeFileSync(file, source);
	finish(source);
	await changed;
	expect(read).toHaveBeenCalledOnce();
	expect(runtime._prepareHmr).toHaveBeenCalledOnce();
	expect(readFileSync(join(liveDir, '$types.d.ts'), 'utf8')).toContain('updated');
	expect(plugin.load('\0live:__registry', { ssr: true })).toContain('chat/updated');
});

it.each(['add', 'unlink'])('ignores foreign and adjacent live directories on %s', async event => {
	const { server, start } = fixture();
	await start(); server.ssrLoadModule.mockClear();
	for (const file of [
		join(root, 'packages/other/src/live/chat.js'),
		join(root, 'src/live-other/chat.js'),
		join(root, '../other/src/live/chat.js'),
		join(root, 'src/live/../../other/src/live/chat.js')
	]) await notifyWatcher(server, event, file.replaceAll('\\', '/'));
	expect(server.ssrLoadModule).not.toHaveBeenCalled();
});
it.each(['add', 'unlink'])('reloads an owned nested module on %s', async event => {
	const { server, runtime, start } = fixture();
	await start(); server.ssrLoadModule.mockClear();
	await notifyWatcher(server, event, join(liveDir, 'rooms/chat.ts').replaceAll('\\', '/'));
	expect(runtime._prepareHmr).toHaveBeenCalledOnce();
	expect(server.ssrLoadModule).toHaveBeenCalledWith('/@svelte-realtime-registry');
});
it('ignores an adjacent live prefix in ordinary hot updates', async () => {
	const { plugin, server } = fixture();
	await plugin.handleHotUpdate({ file: liveDir + '-other/chat.js', server });
	expect(server.ssrLoadModule).not.toHaveBeenCalled();
});
it('keeps nested repository hooks outside the parent registry transform', () => {
	const { plugin } = fixture();
	expect(plugin.transform('export const message = () => {};', join(root, 'packages/other/src/hooks.ws.js'), { ssr: true })).toBeNull();
	expect(plugin.transform('export const message = () => {};', join(root, 'src/hooks.ws.js'), { ssr: true }).code).toContain('/@svelte-realtime-registry');
});
it('serializes add, unlink and ordinary edits through the same registry queue', async () => {
	const { plugin, server, runtime, start } = fixture();
	await start(); server.ssrLoadModule.mockClear();
	let release;
	const held = new Promise(resolve => { release = resolve; });
	let imports = 0;
	server.ssrLoadModule.mockImplementation(async id => {
		if (id === '/@svelte-realtime-server') return runtime;
		// Count registry imports; the edited chat.js also loads after its registry.
		if (id !== '/@svelte-realtime-registry') return {};
		if (++imports === 1) await held;
		return {};
	});
	const first = notifyWatcher(server, 'add', join(liveDir, 'one.js'));
	await flush();
	const removed = notifyWatcher(server, 'unlink', join(liveDir, 'two.js'));
	const changed = plugin.handleHotUpdate({ file: join(liveDir, 'chat.js'), server });
	await flush();
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(1);
	expect(imports).toBe(1);
	release();
	await Promise.all([first, removed, changed]);
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(3);
	expect(imports).toBe(3);
});
it('waits for cold registry initialization before handling file additions', async () => {
	const { server, runtime, start } = fixture();
	let release;
	const held = new Promise(resolve => { release = resolve; });
	let imports = 0;
	server.ssrLoadModule.mockImplementation(async id => {
		if (id === '/@svelte-realtime-server') return runtime;
		if (++imports === 1) await held;
		return {};
	});
	const initial = start();
	await flush();
	const change = notifyWatcher(server, 'add', join(liveDir, 'new.js'));
	await flush();
	expect(runtime._prepareHmr).not.toHaveBeenCalled();
	release(); await Promise.all([initial, change]);
	expect(runtime._prepareHmr).toHaveBeenCalledOnce();
});
it('contains a failed preparation and still processes the next edit', async () => {
	const { server, runtime, start } = fixture();
	await start();
	runtime._prepareHmr.mockImplementationOnce(() => { throw new ReferenceError('Server module is not initialized'); });
	await expect(notifyWatcher(server, 'add', join(liveDir, 'new.js'))).resolves.toBeUndefined();
	await notifyWatcher(server, 'unlink', join(liveDir, 'new.js'));
	expect(runtime._prepareHmr).toHaveBeenCalledTimes(2);
	expect(console.error).toHaveBeenCalled();
});

it('contains asynchronous watcher failures without poisoning later work', async () => {
	const { server, runtime, start } = fixture();
	await start();
	server.moduleGraph.invalidateModule.mockImplementationOnce(() => { throw new Error('Registry invalidation failed'); });
	await expect(notifyWatcher(server, 'add', join(liveDir, 'new.js'))).resolves.toBeUndefined();
	await notifyWatcher(server, 'unlink', join(liveDir, 'new.js'));
	expect(runtime._prepareHmr).toHaveBeenCalledOnce();
	expect(console.error).toHaveBeenCalled();
});
it('awaits fallback registration before a queued reload can clear it', async () => {
	const { server, runtime, start } = fixture();
	let release;
	const held = new Promise(resolve => { release = resolve; });
	let registries = 0;
	const register = vi.fn();
	runtime.__register = register;
	server.ssrLoadModule.mockImplementation(async id => {
		if (id === '/@svelte-realtime-server') return runtime;
		if (id === '/@svelte-realtime-registry' && ++registries === 1) throw new Error('Cold registry load failed');
		if (id === join(liveDir, 'chat.js')) { await held; return { send: { __isLive: true } }; }
		return {};
	});
	const initial = start(); await flush();
	const change = notifyWatcher(server, 'add', join(liveDir, 'new.js'));
	await flush();
	expect(runtime._prepareHmr).not.toHaveBeenCalled();
	release(); await Promise.all([initial, change]);
	expect(register).toHaveBeenCalledOnce();
	expect(runtime._prepareHmr).toHaveBeenCalledOnce();
});

it('folds pre-listening edits into fresh startup registration and declarations', async () => {
	const { plugin, server, runtime, start } = fixture({ typedImports: true });
	plugin.buildStart();
	writeFileSync(join(liveDir, 'chat.js'), 'export const updated = live(async () => {});');
	writeFileSync(join(liveDir, 'added.js'), 'export const other = live(async () => {});');
	await notifyWatcher(server, 'add', join(liveDir, 'added.js'));
	await plugin.handleHotUpdate({ file: join(liveDir, 'chat.js'), server });
	expect(runtime._prepareHmr).not.toHaveBeenCalled();
	await start();
	const declarations = readFileSync(join(liveDir, '$types.d.ts'), 'utf8');
	expect(declarations).toContain('updated');
	expect(declarations).toContain('$live/added');
	expect(plugin.load('\0live:__registry', { ssr: true })).toContain('chat/updated');
});

it('reloads the registry only on graph-wide legacy SSR full-reload events without affecting Kit 3 runnable environments', async () => {
	const origSend = vi.fn();
	const ssrHot = { send: origSend };
	const { plugin, server, runtime, start } = fixture();
	server.environments = { ssr: { hot: ssrHot } };
	plugin.configureServer(server);
	// Calling configureServer a second time must not double-wrap ssrHot.send.
	plugin.configureServer(server);
	await start();
	ssrHot.send({ type: 'custom', event: 'ignored' });
	// Per-file SSR HMR and public-asset edits carry triggeredBy and must not wipe the live registry.
	ssrHot.send({ type: 'full-reload', triggeredBy: join(liveDir, 'chat.js') });
	ssrHot.send({ type: 'full-reload', path: '*', triggeredBy: join(root, 'src', 'routes', '+page.svelte') });
	await flush();
	expect(origSend).toHaveBeenCalledTimes(3);
	expect(runtime._prepareHmr).not.toHaveBeenCalled();
	// Graph-wide SSR resets (e.g. deps optimizer reload) omit triggeredBy and rebind the registry once.
	ssrHot.send({ type: 'full-reload', path: '*' });
	await expect.poll(() => runtime._prepareHmr.mock.calls.length).toBe(1);
	ssrHot.send({ type: 'full-reload' });
	await expect.poll(() => runtime._prepareHmr.mock.calls.length).toBe(2);
	expect(origSend).toHaveBeenCalledTimes(5);
	expect(console.log).not.toHaveBeenCalled();

	// Kit 3 runnable SSR environments handle vite:beforeFullReload via import.meta.hot directly.
	const kit3Send = vi.fn();
	const kit3 = fixture();
	kit3.server.config = { plugins: [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } }] };
	kit3.server.environments = {
		ssr: {
			hot: { send: kit3Send },
			moduleGraph: kit3.server.moduleGraph,
			runner: { import: kit3.server.ssrLoadModule }
		}
	};
	kit3.plugin.configureServer(kit3.server);
	await kit3.start();
	kit3.server.environments.ssr.hot.send({ type: 'full-reload', path: '*' });
	await flush();
	expect(kit3Send).toHaveBeenCalledTimes(1);
	expect(kit3.runtime._prepareHmr).not.toHaveBeenCalled();
});
