import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import svelteRealtime from '../src/vite.js';

it('keeps nested repositories isolated while actual Vite add and unlink reload owned handlers', async () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-vite-integration-'));
	const source = fileURLToPath(new URL('../src/', import.meta.url));
	const liveDir = join(root, 'src/live');
	const foreign = join(root, 'packages/other/src/live/foreign.js');
	const foreignDir = resolve(foreign, '..');
	const watchPath = file => process.platform === 'win32' ? resolve(root, file).toLowerCase() : resolve(root, file);
	mkdirSync(liveDir, { recursive: true });
	mkdirSync(foreignDir, { recursive: true });
	const moduleSource = "import { live } from 'svelte-realtime/server'; export const send = live(async () => 'ready');";
	writeFileSync(join(liveDir, 'chat.js'), moduleSource);
	const browserFile = join(liveDir, 'size.shared.js');
	const browserSource = 'export const size = window.innerHeight; if (import.meta.hot) import.meta.hot.accept();';
	writeFileSync(browserFile, browserSource);
	// A plain module in the live folder that the browser imports by its path.
	const plainFile = join(liveDir, 'palette.js');
	const plainSource = "export const color = 'red'; if (import.meta.hot) import.meta.hot.accept();";
	writeFileSync(join(root, 'src/entry.js'), "import { send } from '$live/chat'; export { send };");
	let server;
	const errors = [];
	try {
		server = await createServer({
			root, configFile: false, cacheDir: join(root, '.vite'),
			customLogger: { info() {}, warn() {}, warnOnce() {}, error(message) { errors.push(message); }, clearScreen() {}, hasErrorLogged() { return false; }, hasWarned: false },
			server: { host: '127.0.0.1', port: 0, fs: { allow: [root, resolve(source, '..')] } },
			optimizeDeps: { noDiscovery: true },
			resolve: { alias: {
				'svelte-realtime/server': join(source, 'server.js'),
				'svelte-realtime/client': join(source, 'client.js')
			} },
			plugins: [svelteRealtime({ devtools: false, typedImports: false })]
		});
		await server.listen();
		const runtime = await server.ssrLoadModule('svelte-realtime/server');
		const paths = () => runtime.introspect({ handlers: true }).handlers.paths;
		await expect.poll(paths, { timeout: 10000 }).toEqual(['chat/send']);
		const loaded = [];
		const evaluated = [];
		const load = server.ssrLoadModule.bind(server);
		server.ssrLoadModule = async (...args) => {
			loaded.push(args[0]);
			const module = await load(...args);
			evaluated.push(args[0]);
			return module;
		};
		await expect.poll(() => Object.keys(server.watcher.getWatched()).map(watchPath), { timeout: 10000 }).toContain(watchPath(foreignDir));
		const writeWatched = (path, content) => new Promise((resolve, reject) => {
			const finish = (error) => {
				clearTimeout(timer);
				server.watcher.off('add', added);
				error ? reject(error) : resolve();
			};
			const added = file => { if (watchPath(file) === watchPath(path)) finish(); };
			const timer = setTimeout(() => finish(new Error('File was not observed by the Vite watcher: ' + path)), 10000);
			server.watcher.on('add', added);
			try { writeFileSync(path, content); } catch (error) { finish(error); }
		});
		await writeWatched(foreign, moduleSource);
		// The root watcher must still see a new top-level folder even though
		// this project did not have an index.html during the offline scan.
		const top = join(root, 'late-folder');
		mkdirSync(top);
		await writeWatched(join(top, 'note.txt'), 'new file');
		// Drain watcher callbacks before inspecting the SSR work they scheduled.
		await new Promise(resolve => setImmediate(resolve));
		expect(loaded).not.toContain('/@svelte-realtime-registry');
		expect(paths()).toEqual(['chat/send']);
		await server.transformRequest('/src/entry.js');
		const stub = server.moduleGraph.getModuleById('\0live:chat');
		expect((await server.transformRequest(stub.url)).code).toContain('chat/send');
		const updates = [];
		const hot = server.environments?.client?.hot ?? server.ws;
		const send = hot.send.bind(hot);
		hot.send = (message, ...args) => {
			updates.push(message);
			return send(message, ...args);
		};
		if (server.environments?.ssr) {
			await server.transformRequest('/src/live/size.shared.js');
			writeFileSync(browserFile, browserSource.replace('innerHeight', 'innerWidth'));
			await expect.poll(() => updates.flatMap(message => message.updates ?? []).map(update => update.path), { timeout: 10000 })
				.toContain('/src/live/size.shared.js');
			expect(loaded).not.toContain('/@svelte-realtime-registry');
		}
		writeFileSync(join(liveDir, 'chat.js'), moduleSource.replace('const send', 'const updated'));
		await expect.poll(paths, { timeout: 10000 }).toEqual(['chat/updated']);
		await expect.poll(() => updates.flatMap(message => message.updates ?? []).map(update => update.path), { timeout: 10000 })
			.toContainEqual(expect.stringContaining('live:chat'));
		expect(updates.some(message => message.type === 'full-reload')).toBe(false);
		expect((await server.transformRequest(stub.url)).code).toContain('chat/updated');
		// Every reload runs on one registry queue, so one the nested file had
		// scheduled has finished by now: only the owned edit reloaded the registry.
		expect(loaded.filter(id => id === '/@svelte-realtime-registry')).toHaveLength(1);
		writeFileSync(plainFile, plainSource);
		await expect.poll(() => evaluated.map(watchPath), { timeout: 10000 }).toContain(watchPath(plainFile));
		const updatesOf = path => updates.flatMap(message => message.updates ?? []).filter(update => update.path === path);
		updates.length = 0;
		writeFileSync(plainFile, plainSource.replace('red', 'green'));
		const reloads = count => expect.poll(() => evaluated.filter(id => watchPath(id) === watchPath(plainFile)).length, { timeout: 10000 }).toBe(count);
		await reloads(2);
		expect(updates).toEqual([]);
		expect((await server.transformRequest('/src/live/palette.js')).code).toContain('green');
		// Vite's watcher drops a second change to one file within 50 ms.
		await new Promise(resolve => setTimeout(resolve, 100));
		writeFileSync(plainFile, plainSource.replace('red', 'blue'));
		await expect.poll(() => updatesOf('/src/live/palette.js'), { timeout: 10000 }).toHaveLength(1);
		expect((await server.transformRequest('/src/live/palette.js')).code).toContain('blue');
		await reloads(3);
		const owned = join(liveDir, 'added.js');
		writeFileSync(owned, moduleSource);
		await expect.poll(paths, { timeout: 10000 }).toEqual(['added/send', 'chat/updated']);
		// The registry installs lazy handlers before its reload finishes
		// evaluating the added file. Wait for that evaluation before deleting.
		await expect.poll(() => evaluated.map(watchPath), { timeout: 10000 }).toContain(watchPath(owned));
		unlinkSync(owned);
		await expect.poll(paths, { timeout: 10000 }).toEqual(['chat/updated']);
		expect(errors).toEqual([]);
	} finally {
		await server?.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
