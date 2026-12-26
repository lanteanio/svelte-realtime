import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import { build } from 'vite';
import realtimePlugin from '../src/vite.js';
import { _streamPartsHelper } from '../src/vite/stream-parts.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** @param {Record<string, string>} files */
function project(files) {
	const root = mkdtempSync(join(process.cwd(), '.stream-parts-'));
	roots.push(root);
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
	return root;
}

describe('a script that names a method of a stream', () => {
	const scripts = {
		'a string in a script': "(function () { globalThis.keys = { z: 'undo' }; })();",
		'a bundle for several module systems': "(function (root, factory) { if (typeof exports === 'object') module.exports = factory(); else root.keys = factory(); })(globalThis, function () { return { z: 'undo' }; });",
		'a bundle with its own require': "var require = function (name) { if (name !== 'keys') throw new Error('Cannot find ' + name); return { z: 'undo' }; };\nglobalThis.keys = require('keys');",
		'a script with a function named require': "function require() { return { z: 'undo' }; }\nglobalThis.keys = require();",
		'a module': "globalThis.keys = { z: 'undo' };\nexport {};"
	};
	it.each(Object.entries(scripts).flatMap(([name, code]) => [['Rollup', name, code], ['Rolldown', name, code]]))('runs in a bundle of %s: %s', async (bundler, _name, code) => {
		const root = project({ 'entry.js': "import * as keys from './keys.js';\nglobalThis.keys ??= keys.default ?? keys;", 'keys.js': code, 'client.js': 'export const __addUndo = () => { globalThis.added = true; };' });
		const client = {
			name: 'client',
			resolveId: (/** @type {string} */ id) => id === 'svelte-realtime/client' ? join(root, 'client.js') : null
		};
		const bundle = await (bundler === 'Rollup' ? rollup : rolldown)({ input: join(root, 'entry.js'), plugins: [client, _streamPartsHelper().plugin], ...(bundler === 'Rollup' ? { onwarn() {} } : { logLevel: 'silent' }) });
		const { output } = await bundle.generate({ format: 'iife', name: 'app' });
		await bundle.close();
		const page = vm.createContext({});
		vm.runInContext(output[0].code, page);
		expect(vm.runInContext('({ added, z: keys.z })', page)).toEqual({ added: true, z: 'undo' });
	});
});

describe('a method called while an import cycle loads', () => {
	it.each([['Rollup', rollup], ['Rolldown', rolldown]])('has its part in %s', async (_name, bundler) => {
		const root = project({
			'entry.js': "export { made } from './a.js';",
			'a.js': "import { rows } from './rows.js';\nimport { made } from './b.js';\nexport function make() { return rows.undo(); }\nexport { made };",
			'b.js': "import { make } from './a.js';\nexport const made = make();",
			'rows.js': "import { parts } from './client.js';\nexport const rows = { ['un' + 'do']: () => parts.has };",
			'client.js': 'export const parts = { has: false };\nexport const __addUndo = () => { parts.has = true; };'
		});
		const client = {
			name: 'client',
			resolveId: (/** @type {string} */ id) => id === 'svelte-realtime/client' ? join(root, 'client.js') : null
		};
		const bundle = await bundler({ input: join(root, 'entry.js'), plugins: [client, _streamPartsHelper().plugin], ...(bundler === rollup ? { onwarn() {} } : { logLevel: 'silent' }) });
		const { output } = await bundle.generate({ format: 'iife', name: 'app' });
		await bundle.close();
		const page = vm.createContext({});
		vm.runInContext(output[0].code, page);
		expect(vm.runInContext('app.made', page)).toBe(true);
	});
});

describe('a page of a live file whose live has other defaults', () => {
	const LIVE = "export const rows = live.stream('rows', async () => [], { key: 'id' });";
	const WRAPPER = "import { live as base } from 'svelte-realtime/server';\nexport const live = Object.assign((...args) => base(...args), base, { stream: (topic, load, options) => base.stream(topic, load, { replay: true, merge: 'latest', ...options }) });";
	/** @param {string} head @param {(root: string) => any} config */
	async function parts(head, config) {
		const root = project({ 'src/live/orders.js': head + '\n' + LIVE, 'src/lib/live.js': WRAPPER, 'entry.js': "import { rows } from '$live/orders';\nrows.subscribe(console.log);" });
		const { output } = /** @type {any} */ (await build({
			root, configFile: false, logLevel: 'silent', plugins: [realtimePlugin({ typedImports: false, devtools: false })], ...config(root),
			build: { write: false, rollupOptions: { input: join(root, 'entry.js') } }
		}));
		return output.flatMap((/** @type {any} */ chunk) => Object.keys(chunk.modules ?? {})).map((/** @type {string} */ id) => /client[\\/]stream-(merge-\w+|replay)\.js$/.exec(id)?.[1]).filter(Boolean).sort();
	}
	const ALL = ['merge-crud', 'merge-cursor', 'merge-latest', 'merge-presence', 'merge-set', 'replay'];
	it.each([
		['our own live', "import { live } from 'svelte-realtime/server';", () => ({}), ['merge-crud']],
		['a wrapper', "import { live } from '../lib/live.js';", () => ({}), ALL],
		['an alias for the entry', "import { live } from 'svelte-realtime/server';", (/** @type {string} */ root) => ({ resolve: { alias: { 'svelte-realtime/server': join(root, 'src/lib/live.js') } } }), ALL]
	])('loads what it can need: %s', async (_name, head, config, wanted) => {
		expect(await parts(head, config)).toEqual(wanted);
	}, 30000);

	it('keeps to the exports of the whole client when an alias puts another file there', async () => {
		const root = project({
			'src/live/orders.js': "import { live } from 'svelte-realtime/server';\n" + LIVE,
			'src/mine/client.js': `export { __stream, __rpc, empty } from ${JSON.stringify(join(process.cwd(), 'src/client.js'))};`,
			'entry.js': "import { rows } from '$live/orders';\nrows.undo();"
		});
		const { output } = /** @type {any} */ (await build({
			root, configFile: false, logLevel: 'silent', plugins: [realtimePlugin({ typedImports: false, devtools: false })],
			resolve: { alias: { 'svelte-realtime/client': join(root, 'src/mine/client.js') } },
			build: { write: false, rollupOptions: { input: join(root, 'entry.js') } }
		}));
		expect(output.flatMap((/** @type {any} */ chunk) => Object.keys(chunk.modules ?? {})).some((/** @type {string} */ id) => id.endsWith('stream-whole.js'))).toBe(true);
	}, 30000);
});

describe('a server with options the page was built without', () => {
	afterEach(() => { vi.doUnmock('svelte-adapter-uws/client'); vi.restoreAllMocks(); vi.resetModules(); });

	it.each([
		['another merge kind', { merge: 'latest' }, 'the merge kind latest'],
		['a merge kind named like a member of every object', { merge: 'constructor' }, 'the merge kind constructor'],
		['a numbered snapshot', { merge: 'crud', seq: 4, epoch: 7 }, 'numbered events'],
		['a replayed answer', { merge: 'crud', replay: true, seq: 4 }, 'numbered events'],
		["the application's own numbers", { merge: 'crud', applicationSeq: true, seq: null }, 'numbered events'],
		['the options the page knows', { merge: 'crud', seq: 4 }, null]
	])('says so and shows no rows: %s', async (_name, answer, missing) => {
		vi.resetModules();
		const listeners = new Map();
		const constant = (/** @type {any} */ value) => ({ subscribe(/** @type {any} */ fn) { fn(value); return () => {}; } });
		const send = (/** @type {any} */ frame) => {
			if (frame.stream) queueMicrotask(() => { for (const fn of listeners.get('__rpc') ?? []) fn({ topic: '__rpc', event: frame.id, data: { ok: true, data: [{ id: 1 }], topic: 'rows', key: 'id', ...answer } }); });
			return true;
		};
		const connection = {
			status: constant('open'), failure: constant(null), denials: constant(null), revoked: constant(null), send, sendQueued: send, onRequest: () => () => {}, bufferedAmount: 0,
			on: (/** @type {string} */ topic) => ({ subscribe(/** @type {any} */ fn) { fn(null); listeners.set(topic, (listeners.get(topic) ?? new Set()).add(fn)); return () => listeners.get(topic).delete(fn); } })
		};
		vi.doMock('svelte-adapter-uws/client', () => ({ connect: () => connection, on: connection.on, status: connection.status, failure: connection.failure, revoked: connection.revoked, setTopicManaged() {} }));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const client = await import('../src/client.js');
		const rows = client.__pageStream('a/rows', { merge: 'crud', key: 'id' }, false, { crud: client.__mergeCrud });
		const stop = rows.subscribe(() => {});
		await vi.waitFor(() => expect(rows.status.current).not.toBe('loading'));
		if (missing === null) {
			expect([rows.current, rows.error.current, errors.mock.calls]).toEqual([[{ id: 1 }], null, []]);
		} else {
			expect(rows.error.current.code).toBe('STREAM_ERROR');
			expect(rows.error.current.message).toContain("Stream 'a/rows' needs " + missing);
			expect(errors.mock.calls).toEqual([[expect.stringContaining(missing)]]);
			expect(rows.current).toBeUndefined();
		}
		stop();
	});
});
