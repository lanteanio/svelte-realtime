import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer } from 'vite';
import realtime from '../src/vite.js';
import { SERVER_PUBLIC_ID } from '../src/vite/constants.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

// One spelling and one entry for every import, so that Vite evaluates one server.
const source = fileURLToPath(new URL('../src/', import.meta.url)).replaceAll('\\', '/');
const header = "// realtime-allow-public\nimport { live } from 'svelte-realtime/server';\n";
let root, server, runtime, state, platform, key, statsFile, otherFile;

const stats = (label, topic = 'orders') => header +
	`export const view = live.derived(id => ['${topic}:' + id], () => ${JSON.stringify(label)} + globalThis.${key}.value);\n`;
const other = version => header + `export const read = live(() => ${version});\n`;

beforeEach(async () => {
	key = 'openDerived' + randomUUID().replaceAll('-', '');
	globalThis[key] = { value: 0 };
	root = mkdtempSync(join(tmpdir(), 'realtime-open-derived-'));
	mkdirSync(join(root, 'src/live'), { recursive: true });
	statsFile = join(root, 'src/live/stats.js');
	otherFile = join(root, 'src/live/other.js');
	writeFileSync(statsFile, stats('a'));
	writeFileSync(otherFile, other(0));
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	server = await createServer({
		root, configFile: false, cacheDir: join(root, '.vite'), logLevel: 'silent',
		server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, resolve(source, '..')] } },
		optimizeDeps: { noDiscovery: true },
		resolve: { alias: { 'svelte-realtime/server': source + 'server.js', 'svelte-realtime/client': source + 'client.js' } },
		plugins: [realtime({ devtools: false, typedImports: false })]
	});
	await server.listen();
	runtime = await server.ssrLoadModule(SERVER_PUBLIC_ID);
	state = await server.ssrLoadModule(source + 'server/state.js');
	platform = mockPlatform();
	runtime._activateDerived(platform);
	await expect.poll(() => runtime.introspect({ handlers: true }).handlers.paths, { timeout: 10000 }).toContain('stats/view');
});

afterEach(async () => {
	await server?.close();
	vi.restoreAllMocks();
	delete globalThis[key];
	rmSync(root, { recursive: true, force: true });
});

let calls = 0;
async function open(id = '1', ws = mockWs({ id: 'ada' })) {
	const event = 'open-' + ++calls;
	runtime.handleRpc(ws, toArrayBuffer({ rpc: 'stats/view', id: event, args: [id], stream: true }), platform);
	await expect.poll(() => platform.sent.find(f => f.event === event)?.data, { timeout: 10000 }).toMatchObject({ ok: true });
	return { ws, ...platform.sent.find(f => f.event === event).data };
}

const shown = view => platform.published.filter(f => f.topic === view.topic).map(f => f.data);
const instances = () => [...new Set(state._dynamicDerivedByFn.values())].flatMap(entry => [...entry.instances.keys()]);

function save(file, text) {
	writeFileSync(file, text);
	server.watcher.emit('change', file);
}

/** Change a source and expect exactly one new value on the page. */
async function follows(view, topic, label) {
	platform.published.length = 0;
	const { value } = globalThis[key];
	globalThis[key].value = value + 1;
	platform.publish(topic, 'set', {});
	await expect.poll(() => shown(view)).toEqual([label + (value + 1)]);
}

it('keeps an open view with dynamic sources following after a module is saved', async () => {
	const view = await open();
	expect(view.data).toBe('a0');
	await follows(view, 'orders:1', 'a');

	// Any live module, not only the one of the stream. The page gets a value that covers the time of the reload.
	platform.published.length = 0;
	globalThis[key].value = 5;
	save(otherFile, other(1));
	await expect.poll(() => shown(view), { timeout: 10000 }).toEqual(['a5']);
	await follows(view, 'orders:1', 'a');

	platform.published.length = 0;
	save(statsFile, stats('b'));
	await expect.poll(() => shown(view), { timeout: 10000 }).toEqual(['b6']);
	await follows(view, 'orders:1', 'b');

	platform.published.length = 0;
	save(statsFile, stats('c', 'sales'));
	await expect.poll(() => shown(view), { timeout: 10000 }).toEqual(['c7']);
	await follows(view, 'sales:1', 'c');
	expect([...state._derivedBySource.keys()]).toEqual(['sales:1']);
	expect(instances()).toEqual([view.topic]);

	runtime.close(view.ws, { platform });
	await expect.poll(instances).toEqual([]);
	expect(state._derivedBySource.size).toBe(0);
	expect(state._watchedTopics.size).toBe(0);
}, 60000);

it('keeps one view through broken and repeated saves', async () => {
	const view = await open();
	save(statsFile, stats('b') + 'export const broken = ;\n');
	await expect.poll(() => shown(view), { timeout: 10000 }).toEqual(['a0']);
	await follows(view, 'orders:1', 'a');

	for (const label of ['c', 'd', 'e', 'f']) save(statsFile, stats(label));
	await expect.poll(() => shown(view).at(-1), { timeout: 10000 }).toBe('f1');
	expect(instances()).toEqual([view.topic]);
	await follows(view, 'orders:1', 'f');

	// A second page subscribes through the new module. Each leaves through its own.
	const second = await open();
	expect(second.topic).toBe(view.topic);
	runtime.close(view.ws, { platform });
	await follows(view, 'orders:1', 'f');
	runtime.close(second.ws, { platform });
	await expect.poll(instances).toEqual([]);
	expect(state._derivedBySource.size).toBe(0);
}, 60000);

it('updates a view again once its own module works, after another module was saved', async () => {
	const view = await open();
	writeFileSync(statsFile, stats('b') + 'export const broken = ;\n');
	server.moduleGraph.onFileChange(statsFile.replaceAll('\\', '/'));
	save(otherFile, other(1));
	await expect.poll(() => runtime._isHmrReloading(), { timeout: 10000 }).toBe(false);
	await expect.poll(async () => {
		runtime.handleRpc(view.ws, toArrayBuffer({ rpc: 'other/read', id: 'read-' + ++calls, args: [] }), platform);
		await new Promise(done => setTimeout(done, 20));
		return platform.sent.at(-1).data;
	}, { timeout: 10000 }).toMatchObject({ data: 1 });

	platform.published.length = 0;
	save(statsFile, stats('c'));
	await expect.poll(() => shown(view), { timeout: 10000 }).toEqual(['c0']);
	await follows(view, 'orders:1', 'c');
	expect(instances()).toEqual([view.topic]);
}, 60000);
