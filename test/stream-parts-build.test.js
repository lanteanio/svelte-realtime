import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { writable } from 'svelte/store';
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

	/** A page with rows and no numbers, on a server that answers each request with `answer(request)`. */
	async function page(/** @type {(request: any) => any} */ answer) {
		vi.resetModules();
		const status = writable('open'), listeners = new Map(), requests = /** @type {any[]} */ ([]);
		const emit = (/** @type {string} */ topic, /** @type {any} */ frame) => { for (const fn of [...listeners.get(topic) ?? []]) fn({ topic, ...frame }); };
		const send = (/** @type {any} */ frame) => {
			if (!frame.stream) return true;
			requests.push(frame);
			queueMicrotask(() => emit('__rpc', { event: frame.id, data: { ok: true, topic: 'rows', merge: 'crud', key: 'id', ...answer(frame) } }));
			return true;
		};
		const connection = {
			status, failure: writable(null), denials: writable(null), revoked: writable(null), send, sendQueued: send, onRequest: () => () => {}, bufferedAmount: 0,
			on: (/** @type {string} */ topic) => ({ subscribe(/** @type {any} */ fn) { fn(null); listeners.set(topic, (listeners.get(topic) ?? new Set()).add(fn)); return () => listeners.get(topic).delete(fn); } })
		};
		vi.doMock('svelte-adapter-uws/client', () => ({ connect: () => connection, on: connection.on, status, failure: connection.failure, revoked: connection.revoked, setTopicManaged() {} }));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const client = await import('../src/client.js');
		const rows = client.__pageStream('a/rows', { merge: 'crud', key: 'id' }, false, { crud: client.__mergeCrud });
		const stop = rows.subscribe(() => {});
		await vi.waitFor(() => expect(rows.status.current).not.toBe('loading'));
		return { rows, errors, requests, stop, emit, async reconnect() { status.set('disconnected'); expect(rows.status.current).toBe('reconnecting'); status.set('open'); await vi.waitFor(() => expect(rows.status.current).toBe('connected')); } };
	}

	it.each(['latest', 'constructor'])('says so and shows no rows for the merge kind %s', async (merge) => {
		const { rows, errors, stop } = await page(() => ({ data: [{ id: 1 }], merge }));
		expect(rows.error.current.code).toBe('STREAM_ERROR');
		expect(rows.error.current.message).toContain("Stream 'a/rows' needs the merge kind " + merge);
		expect(errors.mock.calls).toEqual([['[svelte-realtime] ' + rows.error.current.message]]);
		expect(rows.current).toBeUndefined();
		stop();
	});

	it.each([
		['the options the page knows', { seq: 4 }, 0],
		['a numbered snapshot', { seq: 4, epoch: 7 }, 1],
		["the application's own numbers", { seq: null, applicationSeq: true }, 1]
	])('shows the rows and reports numbered events once: %s', async (_name, answer, reports) => {
		const { rows, errors, stop, reconnect } = await page(() => ({ data: [{ id: 1 }], ...answer }));
		await reconnect();
		expect([rows.current, rows.error.current, rows.status.current]).toEqual([[{ id: 1 }], null, 'connected']);
		expect(errors.mock.calls).toEqual(Array(reports).fill([expect.stringContaining("Stream 'a/rows' has numbered events now")]));
		stop();
	});

	it.each([
		['replay', { epoch: 7 }],
		['delta.fromSeq', { applicationSeq: true }]
	])('keeps an open page going when a deployment adds %s', async (_name, numbers) => {
		const all = [{ id: 1 }];
		let deployed = false;
		const { rows, errors, requests, stop, emit, reconnect } = await page((request) => {
			if (!deployed) return { data: [...all], seq: 1 };
			// The buffer holds only the newest event, as if the others had not reached the page.
			if (request.seq !== undefined) return { replay: true, seq: all.length, ...numbers, data: [{ event: 'created', data: all.at(-1), seq: all.length }] };
			return { data: [...all], seq: all.length, ...numbers };
		});
		const publish = (/** @type {boolean} */ arrives = true) => {
			const row = { id: all.length + 1 };
			all.push(row);
			if (arrives) emit('rows', { event: 'created', data: row, seq: all.length, ...('epoch' in numbers ? numbers : {}) });
		};
		deployed = true;
		publish(false);
		publish(false);
		await reconnect();
		expect(rows.current).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		publish();
		await vi.waitFor(() => expect(rows.current).toEqual(all));
		publish(false);
		publish();
		await reconnect();
		expect([rows.current, rows.error.current]).toEqual([all, null]);
		expect(all).toHaveLength(6);
		expect(requests.at(-1).seq).toBeUndefined();
		expect(errors).toHaveBeenCalledTimes(1);
		stop();
	});
});
