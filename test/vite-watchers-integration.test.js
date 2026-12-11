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
		writeFileSync(join(liveDir, 'chat.js'), moduleSource.replace('const send', 'const updated'));
		await expect.poll(paths, { timeout: 10000 }).toEqual(['chat/updated']);
		// Every reload runs on one registry queue, so one the nested file had
		// scheduled has finished by now: only the owned edit reloaded the registry.
		expect(loaded.filter(id => id === '/@svelte-realtime-registry')).toHaveLength(1);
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
