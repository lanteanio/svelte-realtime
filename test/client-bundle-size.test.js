// Browser bundle budgets. Each entry is bundled the way a Vite 8 production
// client build bundles it: rolldown, browser conditions, minified ESM, with
// import.meta.env folded for production and svelte left external. The
// adapter's client is external too, so these budgets measure only this
// package; svelte-adapter-uws keeps budgets for its own client.
import { describe, it, expect } from 'vitest';
import { rolldown } from 'rolldown';
import { compileModule } from 'svelte/compiler';
import { brotliCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, sep } from 'node:path';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _writeOfflineFlag } from '../src/vite/offline-flag.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = '\0size-entry';

/**
 * @param {string} code Entry source; `#/` stands for this package's src/
 * @param {boolean} [offlineLeftOut]
 */
async function measure(code, offlineLeftOut = false) {
	const source = code.replaceAll('#/', join(root, 'src').split(sep).join('/') + '/');
	const bundle = await rolldown({
		input: ENTRY,
		cwd: root,
		platform: 'browser',
		external: [/^svelte($|\/)/, /^svelte-adapter-uws($|\/)/],
		resolve: { conditionNames: ['browser', 'import', 'default'] },
		transform: { define: { 'import.meta.env.PROD': 'true', 'import.meta.env.DEV': 'false', 'import.meta.env.SSR': 'false', 'import.meta.env.MODE': '"production"' } },
		plugins: [
			...(offlineLeftOut ? [{ name: 'offline-left-out', transform: (code) => _writeOfflineFlag(code, false) }] : []),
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
		const modules = [...new Set(chunks.flatMap((chunk) => Object.entries(chunk.modules).filter(([, module]) => module.renderedLength > 0).map(([id]) => id)))]
			.filter((id) => id !== ENTRY)
			.map((id) => relative(root, id).split(sep).join('/'))
			.sort();
		return { raw: bytes.length, brotli: brotliCompressSync(bytes).length, modules, lazyChunks: chunks.length - 1, hasReplay: chunks.some((chunk) => chunk.code.includes('beforeReplay')) };
	} finally {
		await bundle.close();
	}
}

describe('browser bundle budgets', () => {
	it('removes offline queue and storage from a general client with offline left out', async () => {
		const source = "import { configure, empty, onSignal, __rpc, __stream } from '#/client.js'; console.log(configure, empty, onSignal, __rpc, __stream);";
		const kept = await measure(source);
		const leftOut = await measure(source, true);
		for (const module of ['src/client/offline.js', 'src/client/offline-store.js']) {
			expect(kept.modules).toContain(module);
			expect(leftOut.modules).not.toContain(module);
		}
		expect(kept.hasReplay).toBe(true);
		expect(leftOut.hasReplay).toBe(false);
		expect(leftOut.lazyChunks).toBe(0);
		expect(leftOut.brotli).toBeLessThan(21500);
		expect(kept.brotli).toBeLessThan(30000);
		expect(kept.brotli - leftOut.brotli).toBeGreaterThan(6500);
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
			expect(result.brotli).toBeLessThan(16000);
			expect(result.lazyChunks).toBe(0);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('keeps stream jitter and quiescence tracking without system health stores', async () => {
		const result = await measure("import { __stream } from '#/client.js'; export const stream = __stream('todos');");
		expect(result.modules).toContain('src/client/stream.js');
		expect(result.modules).toContain('src/client/jitter-dispatch.js');
		expect(result.modules).toContain('src/client/quiescence.js');
		expect(result.modules).not.toContain('src/client/health.js');
		expect(result.modules).not.toContain('src/client/protocol-notices.js');
		expect(result.brotli).toBeLessThan(19800);
	});

	it('keeps the shared transport hook free of the client and server entries', async () => {
		const result = await measure("import { realtimeTransport } from '#/hooks.js'; console.log(realtimeTransport);");
		expect(result.modules).toEqual([
			'src/client/rpc-error.js',
			'src/hooks.js',
			'src/server/live-error.js',
			'src/shared/error-brand.js',
			'src/shared/error-metadata.js'
		]);
		expect(result.brotli).toBeLessThan(1400);
	});

	it('keeps the compiled multiplayer entry on its own runtime and shared error class', async () => {
		const result = await measure("import { MultiplayerRoom } from '#/client-multiplayer.svelte.js'; console.log(MultiplayerRoom);");
		expect(result.modules).toEqual([
			'src/client-multiplayer.svelte.js',
			'src/client/rpc-error.js',
			'src/shared/color.js',
			'src/shared/error-brand.js',
			'src/shared/error-metadata.js'
		]);
		expect(result.lazyChunks).toBe(0);
		expect(result.brotli).toBeLessThan(5500);
	});

	it.each([
		['doc', '_acquireDoc', 6300],
		['smooth', 'SmoothEntity', 4900]
	])('keeps the compiled %s entry connected to shared health without loading the general client', async (entry, name, budget) => {
		const path = 'client-' + entry + '.svelte.js';
		const result = await measure('import { ' + name + ' } from "#/' + path + '"; console.log(' + name + ');');
		expect(result.modules).toContain('src/' + path);
		expect(result.modules).toContain('src/client/health.js');
		expect(result.modules).not.toContain('src/client.js');
		expect(result.modules).not.toContain('src/client/misc.js');
		expect(result.brotli).toBeLessThan(budget);
	});

	it('keeps testing-client on the stream runtime', async () => {
		const result = await measure("import { subscribeAt } from '#/testing-client.js'; console.log(subscribeAt);");
		expect(result.modules).toContain('src/client/stream.js');
		expect(result.modules).not.toContain('src/client.js');
		expect(result.modules).not.toContain('src/client/misc.js');
		expect(result.brotli).toBeLessThan(20500);
	});
});
