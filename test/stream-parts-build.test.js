import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

describe('a page with rows of a live file that declares other views', () => {
	it('loads neither the code of the smooth view nor that of the multiplayer room', async () => {
		const files = {
			'src/live/orders.js': `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const rows = live.stream('rows', async () => [], { key: 'id' });
export const view = live.smooth({ topic: 'view', apply: (state) => state, initial: { x: 0 } });
export const game = live.multiplayer({ topic: (ctx, id) => 'game:' + id, init: async () => [], presence: () => ({}), cursors: true });`
		};
		const { svelte } = await import('@sveltejs/vite-plugin-svelte');
		const modules = async (/** @type {string} */ name) => {
			const root = project({ ...files, 'entry.js': `import { ${name} } from '$live/orders';\nconsole.log(${name});` });
			const { output } = /** @type {any} */ (await build({
				root, configFile: false, logLevel: 'silent', plugins: [svelte({ configFile: false }), realtimePlugin({ typedImports: false, devtools: false })],
				build: { write: false, rollupOptions: { input: join(root, 'entry.js') } }
			}));
			return output.flatMap((/** @type {any} */ chunk) => Object.keys(chunk.modules ?? {})).filter((/** @type {string} */ id) => /plugins[\\/]smooth|client-(?:smooth|multiplayer)\.svelte/.test(id)).length;
		};
		expect(await modules('rows')).toBe(0);
		expect(await modules('view')).toBeGreaterThan(0);
		expect(await modules('game')).toBeGreaterThan(0);
	}, 60000);
});

describe('a built page', () => {
	const LIVE = `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const create = live(async (ctx, row) => row);
export const rows = live.stream('rows', async () => [], { key: 'id' });
export const byRoom = live.stream((ctx, id) => 'room:' + id, async () => [], { key: 'id' });`;
	const ADAPTER = `import { writable } from 'svelte/store';
export const status = writable('open'), failure = writable(null), revoked = writable(null);
const topics = new Map();
const topic = (name) => { if (!topics.has(name)) topics.set(name, writable(null)); return topics.get(name); };
const answer = ({ id, rpc, args, stream, ...rest }) => queueMicrotask(() => topic('__rpc').set({ topic: '__rpc', event: id, data: stream ? { ok: true, data: [{ id: 1 }], topic: args.length ? 'room:' + args : 'rows', merge: 'crud', key: 'id' } : { ok: true, data: { args, ...rest } } }));
const send = (frame) => { for (const one of frame.batch ?? [frame]) answer(one); return true; };
const connection = { status, failure, revoked, denials: writable(null), events: writable(null), send, sendQueued: send, onRequest: () => () => {}, bufferedAmount: 0, on: topic };
export const connect = () => connection, on = topic, setTopicManaged = () => {};
export const publish = (data) => topic('rows').set({ topic: 'rows', event: 'created', data });`;
	const reads = (/** @type {string} */ read) => `import { rows } from '$live/orders';
import { publish } from 'svelte-adapter-uws/client';
const seen = [], errors = [], turn = () => new Promise((resolve) => setTimeout(resolve, 20));
console.error = (message) => errors.push(message);
const stopRows = rows.subscribe(() => {});
await turn();
const stop = $effect.root(() => { $effect.pre(() => { seen.push(${read}?.length); }); });
await turn();
publish({ id: 2 });
await turn();
stop();
stopRows();
console.log(JSON.stringify({ seen, errors: errors.length, text: errors[0], value: ${read}.length }));
process.exit();`;
	/** @param {string} page */
	async function run(page) {
		const root = project({ 'src/live/orders.js': LIVE, 'adapter.js': ADAPTER, 'core.js': 'export {};', 'entry.svelte.js': page });
		const { svelte } = await import('@sveltejs/vite-plugin-svelte');
		await build({
			root, configFile: false, logLevel: 'silent', plugins: [svelte({ configFile: false }), realtimePlugin({ typedImports: false, devtools: false })],
			resolve: { alias: [{ find: /^svelte-adapter-uws\/client$/, replacement: join(root, 'adapter.js') }, { find: /^svelte-adapter-uws\/client\/core$/, replacement: join(root, 'core.js') }] },
			build: { target: 'esnext', outDir: 'out', rollupOptions: { input: join(root, 'entry.svelte.js'), output: { entryFileNames: 'page.mjs' } } }
		});
		const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, 'out/page.mjs')], { encoding: 'utf8', timeout: 20000, windowsHide: true });
		expect(status, stdout + stderr).toBe(0);
		return JSON.parse(stdout.trim().split('\n').at(-1));
	}

	it('runs an effect that reads .current again with every event of the store', async () => {
		expect(await run(reads('rows.current'))).toEqual({ seen: [1, 2], errors: 0, value: 2 });
	}, 30000);

	it('says once why it does not, when no code names it', async () => {
		const { seen, errors, text, value } = await run(reads("rows[['cur', 'rent'].join('')]"));
		expect({ seen, errors, value }).toEqual({ seen: [1], errors: 1, value: 2 });
		expect(text).toContain('.current does not update this page, because no module of this bundle names it');
	}, 30000);

	it('calls a function with options and shares the request, and says why when no code names with()', async () => {
		const calls = (/** @type {string} */ bind) => `import { create } from '$live/orders';
const keyed = () => ${bind}({ idempotencyKey: 'k', timeout: 50 })({ id: 2 });
let out;
try { const [a, b] = await Promise.all([keyed(), keyed()]); out = { same: a === b, a, plain: await create({ id: 3 }) }; } catch (error) { out = { message: error.message }; }
console.log(JSON.stringify(out));
process.exit();`;
		expect(await run(calls('create.with'))).toEqual({ same: true, a: { args: [{ id: 2 }], idempotencyKey: 'k' }, plain: { args: [{ id: 3 }] } });
		expect((await run(calls("create[['wi', 'th'].join('')]"))).message).toContain('.with() is missing from this bundle, because none of its modules names it');
	}, 60000);

	it('edits the rows of a stream with createOptimistic() of a function', async () => {
		expect(await run(`import { create, rows } from '$live/orders';
const seen = [], turn = () => new Promise((resolve) => setTimeout(resolve, 20));
rows.subscribe((value) => seen.push(value?.map((row) => row.id).join()));
await turn();
await create.createOptimistic(rows, [{ id: 2 }], (now, [row]) => [...now, row]);
console.log(JSON.stringify(seen.slice(0, 3)));
process.exit();`)).toEqual([null, '1', '1,2']);
	}, 30000);

	it('keeps one stream for each argument next to a stream without any', async () => {
		expect(await run(`import { byRoom, rows } from '$live/orders';
import { publish } from 'svelte-adapter-uws/client';
const seen = [], turn = () => new Promise((resolve) => setTimeout(resolve, 20));
rows.subscribe((value) => seen.push(['rows', value?.length]));
byRoom(7).subscribe((value) => seen.push(['room', value?.length]));
await turn();
publish({ id: 2 });
await turn();
console.log(JSON.stringify({ seen, same: byRoom(7) === byRoom(7), other: byRoom(7) === byRoom(8) }));
process.exit();`)).toEqual({ seen: [['rows', null], ['room', null], ['rows', 1], ['room', 1], ['rows', 2]], same: true, other: false });
	}, 30000);
});

describe('a server with options the page was built without', () => {
	afterEach(() => { vi.doUnmock('svelte-adapter-uws/client'); vi.restoreAllMocks(); vi.resetModules(); });

	/** A page with rows and no numbers, on a server that answers each request with `answer(request)`. */
	async function page(/** @type {(request: any) => any} */ answer, /** @type {any[] | undefined} */ rendered) {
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
		if (rendered) client.__addHydrate();
		const rows = client.__pageStream('a/rows', { merge: 'crud', key: 'id' }, { crud: client.__mergeCrud });
		const stop = (rendered ? rows.hydrate(rendered) : rows).subscribe(() => {});
		if (!rendered) await vi.waitFor(() => expect(rows.status.current).not.toBe('loading'));
		return { client, rows, errors, requests, stop, emit, status, async reconnect() { status.set('disconnected'); expect(rows.status.current).toBe('reconnecting'); status.set('open'); await vi.waitFor(() => expect(rows.status.current).toBe('connected')); } };
	}

	it.each(['latest', 'constructor'])('says so and shows no rows for the merge kind %s', async (merge) => {
		const { rows, errors, stop } = await page(() => ({ data: [{ id: 1 }], merge }));
		expect(rows.error.current.code).toBe('STREAM_ERROR');
		expect(rows.error.current.message).toContain("Stream 'a/rows' needs the merge kind " + merge);
		expect(errors.mock.calls).toEqual([['[svelte-realtime] ' + rows.error.current.message]]);
		expect(rows.current).toBeUndefined();
		stop();
	});

	it('stops an open page visibly when a deployment changes the merge kind, and goes on after a rollback', async () => {
		let merge = 'crud', row = { id: 1 };
		const { client, rows, stop, emit, status, requests } = await page(() => ({ data: [row], merge }));
		const settled = vi.fn();
		const stopQuiescent = client.quiescent.subscribe(settled);
		expect([rows.current, rows.status.current, rows.error.current]).toEqual([[{ id: 1 }], 'connected', null]);

		merge = 'latest';
		for (const attempt of [2, 3]) {
			status.set('disconnected');
			status.set('open');
			// A stream asks again after a random delay that grows with each try.
			await vi.waitFor(() => expect(requests).toHaveLength(attempt), { timeout: 15000 });
			await vi.waitFor(() => expect(rows.status.current).toBe('error'));
			expect(rows.error.current).toMatchObject({ code: 'STREAM_ERROR', message: expect.stringContaining('needs the merge kind latest') });
			expect(rows.current).toEqual([{ id: 1 }]);
			expect(settled).toHaveBeenLastCalledWith(true);
			// Events of the new kind leave the rows alone.
			emit('rows', { event: 'set', data: [{ id: 9 }] });
			expect([rows.current, rows.status.current]).toEqual([[{ id: 1 }], 'error']);
		}

		merge = 'crud';
		row = { id: 2 };
		status.set('disconnected');
		status.set('open');
		await vi.waitFor(() => expect(rows.status.current).toBe('connected'), { timeout: 15000 });
		expect([rows.current, rows.error.current]).toEqual([[{ id: 2 }], null]);
		stopQuiescent();
		stop();
	}, 40000);

	it('keeps the rows of the server render next to the error', async () => {
		const { rows, stop } = await page(() => ({ data: [{ id: 2 }], merge: 'latest' }), [{ id: 1 }]);
		await vi.waitFor(() => expect(rows.status.current).toBe('error'));
		expect([rows.current, rows.error.current.code]).toEqual([[{ id: 1 }], 'STREAM_ERROR']);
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
