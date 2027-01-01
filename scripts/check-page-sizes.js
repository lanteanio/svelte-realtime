#!/usr/bin/env node
// Compare what this checkout adds to each kind of page with the newest
// published version, both built by the same Vite with the same adapter. A page
// that grows needs its reason in scripts/page-growth.json.
//
//   node scripts/check-page-sizes.js [--against <npm spec, folder or .tgz>]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { resolveNpmCli } from './npm-cli.js';
import { isScriptEntry } from './script-entry.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const LIVE = `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const create = live(async (ctx, row) => row);
export const orders = live.stream('orders', async () => []);
export const byCustomer = live.stream((ctx, id) => 'orders:' + id, async () => []);
export const history = live.stream('history', async () => [], { replay: true });
export const people = live.room({ topic: (ctx, id) => 'people:' + id, init: async () => [], presence: () => ({}), cursors: true });
export const view = live.smooth({ topic: 'view', apply: (state) => state, initial: { x: 0 } });`;

/** One module for each kind of page, the way a component uses `$live`. @type {Record<string, string>} */
export const PAGES = {
	'calls a function': "import { create } from '$live/orders'; create({ id: 1 });",
	'shows rows': "import { orders } from '$live/orders'; orders.subscribe(console.log);",
	'shows rows of one customer': "import { byCustomer } from '$live/orders'; byCustomer(1).subscribe(console.log);",
	'shows numbered rows': "import { history } from '$live/orders'; history.subscribe(console.log);",
	'edits rows': "import { create, orders } from '$live/orders'; orders.subscribe(console.log); orders.mutate(() => create({ id: 1 }), { event: 'created', data: { id: 1 } });",
	'shows a room': "import { people } from '$live/orders'; people.data(1).subscribe(console.log); people.presence(1).subscribe(console.log);",
	'shows a smooth view': "import { view } from '$live/orders'; console.log(view.smooth({ apply: (state) => state, initial: { x: 0 } }).current);"
};

/** What the compression of other code can move. */
const TOLERANCE = 0.01;

/**
 * @param {Record<string, number>} published bytes of each page with the published version
 * @param {Record<string, number>} now bytes of each page with this checkout
 * @param {string} version the published version
 * @param {{ since: string, pages: Record<string, { bytes: number, why: string }> }} growth the recorded reasons
 * @returns {string[]} what is wrong
 */
export function judge(published, now, version, growth) {
	// Reasons belong to one release. The next one starts from its own sizes.
	const reasons = growth.since === version ? growth.pages : {};
	return Object.keys(now).flatMap((page) => {
		const grown = now[page] - published[page];
		if (!(grown > published[page] * TOLERANCE)) return [];
		const reason = Object.hasOwn(reasons, page) ? reasons[page] : undefined;
		if (reason?.why && grown <= reason.bytes) return [];
		return [`A page that ${page} grew by ${grown} bytes since ${version}, from ${published[page]} to ${now[page]}. ` +
			(reason ? `scripts/page-growth.json allows ${reason.bytes}.` : `Make it smaller, or record the reason in scripts/page-growth.json under "since": "${version}".`)];
	});
}

/**
 * The bytes of every page after Brotli, without Svelte.
 * @param {string} folder a folder whose node_modules has the realtime package to measure
 * @returns {Promise<Record<string, number>>}
 */
async function measure(folder) {
	const { build } = await import('vite');
	const plugin = createRequire(join(folder, 'package.json')).resolve('svelte-realtime/vite');
	const { default: realtime } = await import(pathToFileURL(plugin).href);
	mkdirSync(join(folder, 'src/live'), { recursive: true });
	writeFileSync(join(folder, 'src/live/orders.js'), LIVE);
	/** @type {Record<string, number>} */
	const sizes = {};
	for (const [page, code] of Object.entries(PAGES)) {
		const input = join(folder, 'page.js');
		writeFileSync(input, code);
		const { output } = /** @type {any} */ (await build({
			root: folder, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false, offline: false })],
			build: { write: false, modulePreload: false, rollupOptions: { input, external: [/^svelte($|\/)/] } }
		}));
		const chunks = output.filter((/** @type {any} */ item) => item.type === 'chunk');
		const start = new Set([chunks.find((/** @type {any} */ chunk) => chunk.isEntry)]);
		for (const chunk of start) for (const name of chunk.imports) start.add(chunks.find((/** @type {any} */ other) => other.fileName === name) ?? chunk);
		sizes[page] = [...start].reduce((sum, chunk) => sum + brotliCompressSync(Buffer.from(chunk.code)).length, 0);
	}
	return sizes;
}

/** @param {string[]} args */
async function main(args) {
	const spec = args[0] === '--against' ? args[1] : 'svelte-realtime@latest';
	// Inside the checkout, so both versions find its adapter, Svelte and Vite.
	const work = mkdtempSync(join(root, '.page-sizes-'));
	try {
		const sides = ['published', 'now'].map((name) => {
			const folder = join(work, name);
			mkdirSync(join(folder, 'node_modules'), { recursive: true });
			writeFileSync(join(folder, 'package.json'), '{"private":true,"type":"module"}');
			return folder;
		});
		const packed = execFileSync(process.execPath, [resolveNpmCli(), 'pack', spec, '--json', '--ignore-scripts', '--pack-destination', work], { cwd: work, encoding: 'utf8' });
		const [{ filename, version }] = JSON.parse(packed);
		execFileSync('tar', ['-xzf', filename], { cwd: work });
		renameSync(join(work, 'package'), join(sides[0], 'node_modules/svelte-realtime'));
		symlinkSync(root, join(sides[1], 'node_modules/svelte-realtime'), 'junction');
		const [published, now] = [await measure(sides[0]), await measure(sides[1])];
		for (const page of Object.keys(now)) console.log(`${page.padEnd(28)} ${version} ${published[page]}, now ${now[page]} (${now[page] > published[page] ? '+' : ''}${now[page] - published[page]})`);
		const problems = judge(published, now, version, JSON.parse(readFileSync(join(root, 'scripts/page-growth.json'), 'utf8')));
		for (const problem of problems) console.error(problem);
		return problems.length ? 1 : 0;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (isScriptEntry(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
