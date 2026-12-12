import { expect, it } from 'vitest';
import { cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import realtime from '../src/vite.js';

it.each(['installed', 'linked'])('shares live handlers between %s Node and SSR imports through hot updates', async layout => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-server-runtime-'));
	const packageRoot = fileURLToPath(new URL('../', import.meta.url));
	const installed = layout === 'installed' ? join(root, 'node_modules/svelte-realtime') : join(root, 'linked-package');
	mkdirSync(join(root, 'src/live'), { recursive: true });
	mkdirSync(installed, { recursive: true });
	cpSync(join(packageRoot, 'src'), join(installed, 'src'), { recursive: true });
	cpSync(join(packageRoot, 'package.json'), join(installed, 'package.json'));
	if (layout === 'linked') {
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(installed, join(root, 'node_modules/svelte-realtime'), 'junction');
	}
	symlinkSync(join(packageRoot, 'node_modules'), join(installed, 'node_modules'), 'junction');
	const file = join(root, 'src/live/count.js');
	const source = name => `// realtime-allow-public\nimport { live } from 'svelte-realtime'; export const ${name} = live.public(() => '${name}');`;
	writeFileSync(file, source('before'));
	const rows = join(root, 'src/live/rows.js');
	const project = revision => `import { live } from 'svelte-realtime/server';
		const feed = live.stream('rows', () => [], { transform: row => ({ id: row.id, revision: ${revision} }) });
		export const rows = live.public(feed);`;
	writeFileSync(rows, project(1));
	writeFileSync(join(root, 'src/live/writer.js'), `import { live } from 'svelte-realtime/server';
		export const add = live.public(ctx => ctx.publish('rows', 'created', { id: 8, raw: true }));`);
	writeFileSync(join(root, 'src/hooks.ws.js'), "export { message, close, unsubscribe, __directCall as call, __register as register } from 'svelte-realtime/server';");
	writeFileSync(join(root, 'src/bare.js'), "export { __register as register } from 'svelte-realtime';");
	const ssrDep = join(root, 'node_modules/ssr-bare-consumer');
	mkdirSync(ssrDep, { recursive: true });
	writeFileSync(join(ssrDep, 'package.json'), JSON.stringify({ name: 'ssr-bare-consumer', type: 'module', exports: './index.js' }));
	writeFileSync(join(ssrDep, 'index.js'), "export { __register as register, __directCall as call } from 'svelte-realtime';");
	writeFileSync(join(root, 'src/from-ssr-dep.js'), "export { register, call } from 'ssr-bare-consumer';");
	// External Node imports bypass Vite's transforms. Probe the actual SSR
	// module load, where Vite makes its externalization decision.
	writeFileSync(join(root, 'src/rune.js'), "import * as multiplayer from 'svelte-realtime/multiplayer'; export const transformed = multiplayer.transformedByFixture;");
	const runeProbe = {
		name: 'fixture-rune-transform',
		enforce: 'pre',
		transform(_code, id, options) {
			if (options?.ssr && id.split('?')[0].replaceAll('\\', '/').endsWith('/src/client-multiplayer.svelte.js')) {
				return 'export const transformedByFixture = true;';
			}
		}
	};
	let server;
	try {
		const plugin = realtime({ typedImports: false, devtools: false });
		server = await createServer({ root, configFile: false, logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, packageRoot] } },
			optimizeDeps: { noDiscovery: true },
			ssr: { noExternal: ['svelte-realtime', 'ssr-bare-consumer'], optimizeDeps: { noDiscovery: false, include: ['ssr-bare-consumer'] } },
			plugins: [runeProbe, plugin] });
		await server.listen();
		const hooks = await server.ssrLoadModule('/src/hooks.ws.js');
		const bare = await server.ssrLoadModule('/src/bare.js');
		const fromDep = await server.ssrLoadModule('/src/from-ssr-dep.js');
		expect(server.environments.ssr.depsOptimizer?.metadata?.optimized?.['ssr-bare-consumer']).toBeTruthy();
		expect(bare.register).toBe(hooks.register);
		expect(fromDep.register).toBe(hooks.register);
		expect(await hooks.call('count/before', [], { user: { id: 'test' } })).toBe('before');
		expect(await fromDep.call('count/before', [], { user: { id: 'test' } })).toBe('before');
		// Node application code and Vite-loaded hooks must see the same
		// registered handlers, including after an importer stays cached.
		// Bypass Vitest's transformer for the linked layout, as application Node code does.
		const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
		const native = await nativeImport(pathToFileURL(join(installed, 'src/server.js')).href);
		expect(await native.__directCall('count/before', [], { user: { id: 'test' } })).toBe('before');
		expect((await server.ssrLoadModule('/src/rune.js')).transformed).toBe(true);
		const writes = [];
		const platform = { publish(topic, event, data) { writes.push(data); return true; } };
		const projected = async () => {
			await native.__directCall('writer/add', [], platform);
			return writes.pop();
		};
		expect(await projected()).toEqual({ id: 8, revision: 1 });
		writeFileSync(file, source('after'));
		await plugin.handleHotUpdate({ file, server });
		expect(await hooks.call('count/after', [], { user: { id: 'test' } })).toBe('after');
		expect(await native.__directCall('count/after', [], { user: { id: 'test' } })).toBe('after');
		await expect(hooks.call('count/before', [], { user: { id: 'test' } })).rejects.toThrow();
		// The adapter loads hooks again for new connections. That import must
		// succeed while the edited RPC has a syntax error, even with an eager
		// projection elsewhere in the registry.
		writeFileSync(file, source('after') + '\nexport const broken = live(() => {;\n');
		await plugin.handleHotUpdate({ file, server });
		const reloaded = await server.ssrLoadModule('/src/hooks.ws.js');
		expect(await reloaded.call('count/after', [], { user: { id: 'test' } })).toBe('after');
		expect(await projected()).toEqual({ id: 8, revision: 1 });
		writeFileSync(file, source('fixed'));
		await plugin.handleHotUpdate({ file, server });
		const fixed = await server.ssrLoadModule('/src/hooks.ws.js');
		expect(await fixed.call('count/fixed', [], { user: { id: 'test' } })).toBe('fixed');
		// The declaration module was cached across an unrelated update. A broken
		// edit must restore its projection, even if it threw after declaration.
		expect(await projected()).toEqual({ id: 8, revision: 1 });
		writeFileSync(rows, project(2) + ' throw new Error("broken projection module");');
		await plugin.handleHotUpdate({ file: rows, server });
		expect(await projected()).toEqual({ id: 8, revision: 1 });
		writeFileSync(rows, project(3));
		await plugin.handleHotUpdate({ file: rows, server });
		expect(await projected()).toEqual({ id: 8, revision: 3 });
		unlinkSync(rows);
		await plugin.handleHotUpdate({ file: rows, server });
		expect(await projected()).toEqual({ id: 8, raw: true });
		// A filesystem watcher can observe truncation before writeFile fills
		// the file, then coalesce the completed write into the same event.
		writeFileSync(file, '');
		server.watcher.emit('change', file);
		await new Promise(resolve => setTimeout(resolve, 30));
		writeFileSync(file, source('repaired'));
		await expect.poll(() => native.__directCall('count/repaired', [], { user: { id: 'test' } }).catch(() => null), { timeout: 5000 }).toBe('repaired');
		const added = join(root, 'src/live/added.js');
		writeFileSync(added, '');
		server.watcher.emit('add', added);
		await new Promise(resolve => setTimeout(resolve, 30));
		writeFileSync(added, source('created'));
		await expect.poll(() => native.__directCall('added/created', [], { user: { id: 'test' } }).catch(() => null), { timeout: 5000 }).toBe('created');
		// A file deliberately left empty must still unregister its handlers.
		writeFileSync(file, '');
		server.watcher.emit('change', file);
		await expect.poll(() => native.__directCall('count/repaired', [], { user: { id: 'test' } }).then(() => true, () => false), { timeout: 5000 }).toBe(false);
		unlinkSync(added);
		server.watcher.emit('unlink', added);
		await expect.poll(() => native.__directCall('added/created', [], { user: { id: 'test' } }).then(() => true, () => false), { timeout: 5000 }).toBe(false);
	} finally {
		await server?.close();
		const dependencies = join(installed, 'node_modules');
		if (existsSync(dependencies)) unlinkSync(dependencies);
		if (layout === 'linked') {
			const packageLink = join(root, 'node_modules/svelte-realtime');
			if (existsSync(packageLink)) unlinkSync(packageLink);
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
