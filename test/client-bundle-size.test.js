// Browser bundle composition. Each entry is bundled the way a Vite 8 production
// client build bundles it: rolldown, browser conditions, minified ESM, with
// import.meta.env folded for production and svelte left external. The
// adapter's client stays external, so that these measurements reflect this
// package, except where a test asks what stays of it.
import { describe, it, expect } from 'vitest';
import { rolldown } from 'rolldown';
import { compileModule } from 'svelte/compiler';
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _writeOfflineFlag } from '../src/vite/offline-flag.js';
import { _streamPartsHelper } from '../src/vite/stream-parts.js';
import { _writeSvelte5Client } from '../src/vite/svelte5-client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = '\0size-entry';

/**
 * @param {string} code Entry source; `#/` stands for this package's src/, and
 *   `svelte-realtime/<subpath>` resolves through package.json exports
 * @param {boolean} [offlineLeftOut]
 * @param {boolean} [svelte5] Supply the client runtime as the Vite plugin does
 * @param {boolean} [withAdapter] Bundle the adapter's client too
 * @param {any[]} [plugins]
 */
async function measure(code, offlineLeftOut = false, svelte5 = false, withAdapter = false, plugins = []) {
	const source = code.replaceAll('#/', join(root, 'src').split(sep).join('/') + '/');
	const bundle = await rolldown({
		input: ENTRY,
		cwd: root,
		platform: 'browser',
		external: [/^svelte($|\/)/, ...(withAdapter ? [] : [/^svelte-adapter-uws($|\/)/])],
		resolve: { conditionNames: ['browser', 'import', 'default'] },
		transform: { define: { 'import.meta.env.PROD': 'true', 'import.meta.env.DEV': 'false', 'import.meta.env.SSR': 'false', 'import.meta.env.MODE': '"production"' } },
		plugins: [
			...plugins,
			...(offlineLeftOut ? [{ name: 'offline-left-out', transform: (code) => _writeOfflineFlag(code, false) }] : []),
			...(svelte5 ? [{ name: 'svelte5-client', transform: _writeSvelte5Client }] : []),
			{ name: 'size-entry', resolveId: (id) => (id === ENTRY ? id : null), load: (id) => (id === ENTRY ? source : null) },
			{
				name: 'compile-runes',
				transform(source, id) {
					if (id.endsWith('.svelte.js')) return compileModule(source, { filename: id, generate: 'client', dev: false }).js;
				}
			}
		],
		logLevel: 'silent'
	});
	try {
		const { output } = await bundle.generate({ format: 'esm', minify: true });
		const chunks = output.filter((item) => item.type === 'chunk');
		const entry = chunks.find((chunk) => chunk.isEntry);
		const bytes = Buffer.from(entry.code);
		const brotli = brotliCompressSync(bytes).length;
		console.log(code.slice(0, 60), bytes.length, 'bytes,', brotli, 'brotli');
		const modules = [...new Set(chunks.flatMap((chunk) => Object.entries(chunk.modules).filter(([, module]) => module.renderedLength > 0).map(([id]) => id)))]
			.filter((id) => id !== ENTRY)
			.map((id) => relative(root, id).split(sep).join('/'))
			.sort();
		// The adapter's client is one file or several, depending on its version.
		const adapter = dirname(fileURLToPath(import.meta.resolve('svelte-adapter-uws/client'))) + sep;
		const adapterExports = Object.entries(entry.modules).flatMap(([id, module]) => id.startsWith(adapter + 'client') ? module.renderedExports : []);
		return { modules, adapterExports, brotli, lazyChunks: chunks.length - 1, hasReplay: chunks.some((chunk) => chunk.code.includes('beforeReplay')), code: entry.code };
	} finally {
		await bundle.close();
	}
}

describe('browser bundle composition', () => {
	it('removes offline queue and storage from a general client with offline left out', async () => {
		const source = "import { configure, empty, onSignal, __rpc, __stream } from '#/client.js'; console.log(configure, empty, onSignal, __rpc, __stream);";
		const kept = await measure(source);
		const leftOut = await measure(source, true);
		console.log(`Offline replay (Brotli bytes): included ${kept.brotli}, omitted ${leftOut.brotli}, saved ${kept.brotli - leftOut.brotli}`);
		for (const module of ['src/client/offline.js', 'src/client/offline-store.js']) {
			expect(kept.modules).toContain(module);
			expect(leftOut.modules).not.toContain(module);
		}
		expect(kept.hasReplay).toBe(true);
		expect(leftOut.hasReplay).toBe(false);
		for (const result of [kept, leftOut]) {
			expect(result.modules).not.toContain('src/client/devtools-instrument.js');
		}
		expect(leftOut.lazyChunks).toBe(0);
	});

	it('keeps generated RPCs and protocol opt-in without stream or health stores', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-generated-rpc-'));
		try {
			const path = join(folder, 'rpc.live.js');
			writeFileSync(path, 'export const ping = live.public(() => 1);');
			const code = _generateClientStubs(path, 'probe/rpc', 'src/live').replaceAll('svelte-realtime/client', '#/client.js');
			const result = await measure(code + "\nimport { configure } from '#/client.js'; configure({ protocolVersion: 1 });");
			expect(result.modules).toContain('src/client/rpc.js');
			expect(result.modules).toContain('src/client/protocol-notices.js');
			expect(result.modules).not.toContain('src/client/health.js');
			expect(result.modules).not.toContain('src/client/quiescence.js');
			expect(result.modules).not.toContain('src/client/stream.js');
			expect(result.lazyChunks).toBe(0);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('takes only the network functions of the adapter for a smooth view', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-generated-smooth-'));
		try {
			// Names that the generated module uses itself are free for the app.
			writeFileSync(join(folder, 'arena.js'), `// realtime-allow-public
export const connect = live.smooth({ topic: 'arena', apply, initial: { x: 0 } });
export const bindIngress = live.smooth({ topic: 'second', apply, initial: { x: 1 } });
export const createSmoothView = live.public(() => 1);
export const status = live.public(() => 2);`);
			const result = await measure(_generateClientStubs(join(folder, 'arena.js'), 'arena', 'src/live'), true, false, true);
			expect(result.adapterExports).toEqual(expect.arrayContaining(['bindIngress', 'connect']));
			for (const unused of ['count', 'crud', 'latest', 'lookup']) expect(result.adapterExports).not.toContain(unused);
			expect(result.lazyChunks).toBe(0);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('leaves the streams of a live file out of a page that only calls its functions', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-generated-mixed-'));
		try {
			writeFileSync(join(folder, 'orders.js'), `// realtime-allow-public
export const create = live.public(() => 1);
export const orders = live.stream('orders', () => []);
export const byCustomer = live.stream((ctx, id) => 'orders:' + id, () => []);
export const photo = live.upload(() => 1);
export const board = live.room({ topic: (ctx, id) => 'board:' + id, init: () => [], actions: { move: () => {} } });`);
			writeFileSync(join(folder, 'plain.js'), "// realtime-allow-public\nexport const create = live.public(() => 1);");
			const page = (file, code) => {
				const stubs = _generateClientStubs(join(folder, file), 'orders', 'src/live').replaceAll('svelte-realtime/client', '#/client.js');
				writeFileSync(join(folder, 'stubs-' + file), stubs.replaceAll('#/', join(root, 'src').split(sep).join('/') + '/'));
				return measure(code + ` from '${join(folder, 'stubs-' + file).split(sep).join('/')}';`, true);
			};
			const [only, call, stream] = [await page('plain.js', 'export { create }'), await page('orders.js', 'export { create }'), await page('orders.js', 'export { create, orders }')];
			// What stays is a table or a number that no longer has a reader.
			expect(call.brotli - only.brotli).toBeLessThan(100);
			expect(stream.brotli - only.brotli).toBeGreaterThan(15_000);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	describe('a page pays for what it uses', () => {
		const ORDERS = `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const create = live.public(() => 1);
export const orders = live.stream('orders', () => []);`;
		const LIVE = ORDERS + `
export const total = live.stream('total', () => 0, { merge: 'set' });
export const history = live.stream('history', () => [], { replay: true });
export const people = live.room({ topic: (ctx, id) => 'people:' + id, init: () => [], presence: () => ({}), cursors: true });
export const view = live.smooth({ topic: 'view', apply, initial: { x: 0 } });`;
		/** One page of a build: the generated module, the part helper and the page's own code. */
		async function page(code, live = LIVE, withAdapter = false) {
			const folder = mkdtempSync(join(tmpdir(), 'realtime-page-size-'));
			try {
				writeFileSync(join(folder, 'orders.js'), live);
				const client = join(root, 'src/client.js').split(sep).join('/');
				const stubs = _generateClientStubs(join(folder, 'orders.js'), 'orders', 'src/live', undefined, undefined, true);
				const { plugin } = _streamPartsHelper();
				return await measure(code, true, true, withAdapter, [
					{ name: 'pages', resolveId: (id) => id === '$live/orders' ? '\0live:orders' : id === 'svelte-realtime/client' ? client : null, load: (id) => id === '\0live:orders' ? { code: stubs, moduleSideEffects: false } : null },
					plugin
				]);
			} finally {
				rmSync(folder, { recursive: true, force: true });
			}
		}
		const parts = (/** @type {{ modules: string[] }} */ { modules }) => modules.filter((id) => /client\/stream-(?!page-parts|order|arrivals)/.test(id)).map((id) => id.slice('src/client/stream-'.length, -3));
		const CALL = "import { create } from '$live/orders'; create();";
		const ROWS = "import { orders } from '$live/orders'; orders.subscribe(show);";
		const EDITS = "import { create, orders } from '$live/orders'; orders.mutate(() => create(), change);";
		// Bytes after Brotli, up to two percent above what each page needs today.
		it.each([
			['only calls a function', CALL, 4_650, []],
			['shows rows', ROWS, 15_400, ['merge-crud']],
			['shows one value', "import { total } from '$live/orders'; total.subscribe(show);", 14_630, ['merge-set']],
			['shows numbered rows', "import { history } from '$live/orders'; history.subscribe(show);", 17_800, ['merge-crud', 'replay']],
			['edits rows', EDITS, 19_460, ['edits', 'merge-crud']],
			['uses everything', "import { configure, onSignal } from 'svelte-realtime/client'; import { create, history, orders, people, total } from '$live/orders'; configure({}); onSignal('a', show); for (const s of [history, orders, total, people.data(1), people.presence(1), people.cursors(1)]) { s.mutate(create, change); s.loadMore(); s.undo(); s.when(true); }", 25_820, ['edits', 'merge-crud', 'merge-cursor', 'merge-presence', 'merge-set', 'paging', 'replay', 'undo', 'when']],
			['shows a smooth view', "import { view } from '$live/orders'; view.smooth({}).current;", 9_080, []]
		])('that %s', async (_what, code, limit, wanted) => {
			const result = await page(code);
			expect(parts(result)).toEqual(wanted);
			expect(result.lazyChunks).toBe(0);
			expect(result.brotli).toBeLessThanOrEqual(limit);
			// A limit far above the page would no longer notice growth.
			expect(result.brotli).toBeGreaterThan(limit * 0.95);
		});

		// The same with the client of the adapter, everything but Svelte that such a
		// page loads. It may grow by three percent. An adapter with
		// getSendConnection() brings less, so each has a size of its own.
		const core = readFileSync(fileURLToPath(import.meta.resolve('svelte-adapter-uws/client/core')), 'utf8');
		it.each([
			['only calls a function', CALL, { whole: 10_998, inParts: 10_469 }],
			['shows rows', ROWS, { whole: 25_800, inParts: 22_066 }],
			['edits rows', EDITS, { whole: 29_648, inParts: 25_912 }]
		])('that %s, together with the adapter', async (_what, code, sizes) => {
			const size = sizes[core.includes('getSendConnection') ? 'inParts' : 'whole'];
			const { brotli } = await page(code, ORDERS, true);
			expect(brotli).toBeLessThanOrEqual(Math.floor(size * 1.03));
			expect(brotli).toBeGreaterThan(size * 0.97);
		});
	});

	it('leaves store tracking out of a client that calls only an RPC', async () => {
		const result = await measure("import { __rpc } from '#/client.js'; export const ping = __rpc('chat/ping');", true);
		expect(result.modules).toContain('src/client/rpc.js');
		expect(result.modules).not.toContain('src/client/current.js');
		expect(result.modules).not.toContain('src/client/devtools-instrument.js');
	});

	it('drops development recording for binary RPCs and batches', async () => {
		const result = await measure("import { __binaryRpc, batch } from '#/client.js'; console.log(__binaryRpc, batch);", true);
		expect(result.modules).toContain('src/client/rpc.js');
		expect(result.modules).not.toContain('src/client/devtools-instrument.js');
	});

	it('imports all of svelte only without the client runtime from the plugin', async () => {
		const source = "import { __stream } from '#/client.js'; export const stream = __stream('todos');";
		// An import of the namespace keeps every export in the app's bundle.
		const namespace = /import\s*\*\s*as\s*[\w$]+\s*from\s*["']svelte["']/;
		expect((await measure(source)).code).toMatch(namespace);
		const built = (await measure(source, false, true)).code;
		expect(built).toMatch(/["']svelte\/internal\/client["']/);
		expect(built).not.toMatch(namespace);
	});

	it('keeps stream jitter and quiescence tracking without system health stores', async () => {
		const result = await measure("import { __stream } from '#/client.js'; export const stream = __stream('todos');");
		expect(result.modules).toContain('src/client/stream.js');
		expect(result.modules).toContain('src/client/jitter-dispatch.js');
		expect(result.modules).toContain('src/client/quiescence.js');
		expect(result.modules).not.toContain('src/client/health.js');
		expect(result.modules).not.toContain('src/client/protocol-notices.js');
	});

	it('keeps the shared transport hook free of the client and server entries', async () => {
		const result = await measure("import { realtimeTransport } from '#/hooks.js'; console.log(realtimeTransport);");
		expect(result.modules).toEqual(expect.arrayContaining([
			'src/client/rpc-error.js',
			'src/hooks.js',
			'src/server/live-error.js',
			'src/shared/error-brand.js',
			'src/shared/error-metadata.js'
		]));
		for (const path of ['src/server.js', 'src/client.js', 'src/server/env.js', 'src/client/stream.js']) {
			expect(result.modules).not.toContain(path);
		}
	});

	it('keeps the compiled multiplayer entry on its own runtime and shared error class', async () => {
		const result = await measure("import { MultiplayerRoom } from 'svelte-realtime/multiplayer'; console.log(MultiplayerRoom);");
		expect(result.modules).toEqual(expect.arrayContaining([
			'src/client-multiplayer.svelte.js',
			'src/client/rpc-error.js',
			'src/shared/color.js',
			'src/shared/reaction.js',
			'src/shared/error-brand.js',
			'src/shared/error-metadata.js'
		]));
		for (const path of ['src/server.js', 'src/client.js', 'src/server/env.js', 'src/client/stream.js']) {
			expect(result.modules).not.toContain(path);
		}
		expect(result.lazyChunks).toBe(0);
	});

	it.each([
		['doc', '_acquireDoc'],
		['smooth', 'SmoothEntity']
	])('keeps the compiled %s entry connected to shared health without loading the general client', async (entry, name) => {
		const result = await measure('import { ' + name + ' } from "svelte-realtime/' + entry + '"; console.log(' + name + ');');
		expect(result.modules).toContain('src/client-' + entry + '.svelte.js');
		if (entry === 'smooth') expect(result.modules).not.toContain('src/client/devtools-instrument.js');
		expect(result.modules).toContain('src/client/health.js');
		expect(result.modules).not.toContain('src/client.js');
		expect(result.modules).not.toContain('src/client/misc.js');
	});

	it('keeps testing-client on the stream runtime', async () => {
		const result = await measure("import { subscribeAt } from '#/testing-client.js'; console.log(subscribeAt);");
		expect(result.modules).toContain('src/client/stream.js');
		expect(result.modules).not.toContain('src/client.js');
		expect(result.modules).not.toContain('src/client/misc.js');
	});
});
