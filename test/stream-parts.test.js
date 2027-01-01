import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import svelteRealtime from '../src/vite.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _declaredStreams, _namedStreamParts, _streamPartsHelper } from '../src/vite/stream-parts.js';

describe('names that bring a part of the stream client into a page', () => {
	it.each([
		['todos.mutate(call, change)', ['edits']],
		['todos?.optimistic("created", row)', ['optimistic']],
		['const { mutate } = todos;', ['edits']],
		['todos["mutate"](call, change)', ['edits']],
		['send.createOptimistic(todos, [1], change)', ['edits', 'forms']],
		['send.with({ idempotencyKey: id })(text)', ['forms']],
		['const { with: bind } = send;', ['forms']],
		['send?.["with"]({ timeout: 5 })', ['forms']],
		['const methods = "loadMore,undo".split(",");', ['paging', 'undo']],
		['todos\n\t.when(visible)', ['when']],
		['const { /* only while shown */ when } = todos;', ['when']],
		['const list = todos.rune();', ['rune']],
		['show(todos.current)', ['current']],
		['show(todos?.status.current)', ['current']],
		['const { current: rows } = todos;', ['current']],
		['const view = { current };', ['current']],
		['show(todos["current"], todos.canUndo)', ['current']],
		['this will not parse ((( mutate', ['edits']]
	])('finds the method in %j', (code, parts) => {
		expect(_namedStreamParts(code)).toEqual(parts);
	});

	it.each([
		'// mutate() is not used here\nshow();',
		'/* undo, redo */ show();',
		'show("Tell me when you are ready");',
		'let current = 1; current += step(current);',
		'show("Move the cursor to the current row");',
		'import rows from "./rows.json" with { type: "json" };',
		'show("Call them with care");',
		'todos.mutated();',
		'import * as $ from "svelte/internal/client";\n$.mutate(items, $.get(items).length = 0);'
	])('finds none in %j', (code) => {
		expect(_namedStreamParts(code)).toEqual([]);
	});

	it('still sees a stream method next to the $.mutate() of Svelte', () => {
		expect(_namedStreamParts('import * as $ from "svelte/internal/client";\n$.mutate(a, 1); todos.mutate(call, change);')).toEqual(['edits']);
	});
});

describe('the helper in a browser build', () => {
	const browser = { environment: { config: { consumer: 'client' } } };
	const server = { environment: { config: { consumer: 'server' } } };
	const started = () => {
		const helper = _streamPartsHelper();
		helper.plugin.buildStart.call(browser);
		return helper;
	};

	it('adds an import to the module that names a method and to no other', async () => {
		const { plugin } = started();
		const named = 'export const add = (todos) => todos.mutate(call, change); // last line';
		expect(await plugin.transform.call(browser, named, '/app/src/add.js')).toEqual({ code: named + '\nimport "virtual:svelte-realtime/stream-edits";', map: null });
		expect(await plugin.transform.call(browser, 'export const add = (todos) => todos.length;', '/app/src/read.js')).toBeNull();
		expect(await plugin.transform.call(browser, named, '/app/node_modules/helper/index.js')).not.toBeNull();
	});

	it('requires the part in a script or a CommonJS module, but only where the bundler resolves that', async () => {
		const { plugin } = started();
		const rolldown = { ...browser, meta: { rolldownVersion: '1.2.0', rollupVersion: '4.0.0' } }, rollup = { ...browser, meta: { rollupVersion: '4.60.0' } };
		for (const [head, code] of [['', 'exports.add = function (todos) { return todos.mutate(call, change); };'], ["#!/usr/bin/env node\n'use strict';\n/* keys */ ", '(function () { this.keys = { z: "mutate" }; }).call(this); // no export']]) {
			expect((await plugin.transform.call(rolldown, head + code, '/app/node_modules/old/index.js')).code).toBe(head + 'require("virtual:svelte-realtime/stream-edits");' + code);
			expect((await plugin.transform.call(rollup, head + code, '/app/node_modules/old/index.js')).code).toBe(head + code + '\nimport "virtual:svelte-realtime/stream-edits";');
		}
		expect((await plugin.transform.call(rolldown, 'export const z = "mutate";', '/app/src/keys.js')).code).toContain('import "virtual:');
	});

	it.each([
		["// keys\n'use strict';\n", "import { call } from './call.js';\nexport const add = (todos) => todos.mutate(call);"],
		['#!/usr/bin/env node\n', "export { call } from './call.js'; export const add = (todos) => todos.mutate();"],
		['const early = 1; export const add = (todos) => todos.mutate(call); ', "import { call } from './call.js';"]
	])('puts the part in front of the first import and moves no line', async (head, rest) => {
		expect((await started().plugin.transform.call(browser, head + rest, '/app/src/add.js')).code).toBe(head + 'import "virtual:svelte-realtime/stream-edits";' + rest);
	});

	it('leaves Svelte, SvelteKit, this package, styles and the server build alone', async () => {
		const { plugin } = started();
		const code = 'export function mutate() {}';
		for (const id of ['/app/node_modules/svelte/src/internal/client/runtime.js', 'C:\\app\\node_modules\\@sveltejs\\kit\\src\\runtime\\client.js', '/app/node_modules/svelte-realtime/src/client/rpc.js', '/app/src/a.css']) {
			expect(await plugin.transform.call(browser, code, id)).toBeNull();
		}
		expect(await plugin.transform.call(server, code, '/app/src/a.js')).toBeNull();
	});

	it('does not take the names in the generated module of a live file for calls', async () => {
		const code = "export const undo = __rpc('board/undo'); export const cursors = __pageStreams('board/cursors', { merge: 'cursor' }, { cursor: __mergeCursor });";
		expect(await started().plugin.transform.call(browser, code, '\0live:board')).toBeNull();
		expect(await started().plugin.transform.call(browser, code, '/app/src/lib/board.js')).not.toBeNull();
	});

	it('does not take the parser of page data for code that calls hydrate()', async () => {
		const { plugin } = started();
		const code = 'export function parse(text) { return hydrate(0); }\nfunction hydrate(index) {}';
		for (const id of ['/app/node_modules/devalue/src/parse.js', '/app/node_modules/.pnpm/devalue@5.1.1/node_modules/devalue/src/parse.js', 'C:\\app\\node_modules\\devalue\\src\\parse.js']) {
			expect(await plugin.transform.call(browser, code, id)).toBeNull();
		}
		expect((await plugin.transform.call(browser, code, '/app/node_modules/devalue-helper/index.js')).code).toContain('stream-hydrate');
	});

	it('registers a part straight from its own file, next to the client the app resolves', async () => {
		const { plugin } = started();
		const id = plugin.resolveId('virtual:svelte-realtime/stream-edits');
		const load = (/** @type {any} */ client) => plugin.load.call({ resolve: async () => client }, id);
		expect(await load({ id: '/app/node_modules/svelte-realtime/src/client.js' })).toEqual({ code: 'import { __addEdits } from "/app/node_modules/svelte-realtime/src/client/stream-edits.js";\n__addEdits();', moduleSideEffects: true });
		// An app that puts something else in the place of the client gets the part from there.
		for (const other of [null, { id: '/app/src/my-client.ts' }, { id: '/app/src/client.js' }]) expect((await load(other)).code).toContain('from "svelte-realtime/client"');
		expect(plugin.resolveId('./stream-edits.js')).toBeNull();
	});

	it('leaves a library alone, whose streams are used by code outside its build', async () => {
		const helper = started();
		expect(helper.active(browser)).toBe(true);
		helper.whole = true;
		expect(helper.active(browser)).toBe(false);
		expect(await helper.plugin.transform.call(browser, 'todos.mutate();', '/app/src/add.js')).toBeNull();
	});

	it('opens a connection without topics with an adapter that has one', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-adapter-core-'));
		try {
			const link = '/app/node_modules/svelte-realtime/src/client/adapter-link.js';
			const file = join(folder, 'client-core.js');
			const transformed = async (code, id = link, helper = started(), resolved = { id: file }) => {
				writeFileSync(file, code);
				return helper.plugin.transform.call({ ...browser, resolve: async () => resolved }, 'export const openConnection = 1;', id);
			};
			const core = "export { connectCore } from './options.js';\nexport function getCoreConnection() {}\nexport function onReservedEvent() {}";
			expect(await transformed(core)).toEqual({ code: "export * from './adapter-link-core.js';", map: null });
			// An adapter from before, a file of the app, and a build without the helper.
			expect(await transformed('export function connectCore() {}')).toBeNull();
			expect(await transformed(core, '/app/src/client/adapter-link.js')).toBeNull();
			expect(await transformed(core, link, _streamPartsHelper())).toBeNull();
			for (const missing of [null, { id: 'svelte-adapter-uws/client/core', external: true }, { id: join(folder, 'gone.js') }]) {
				expect(await transformed(core, link, started(), missing)).toBeNull();
			}
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('takes the topics without subscribe frames with an adapter that has them', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-adapter-topics-'));
		try {
			const file = join(folder, 'client-core.js');
			const built = async (/** @type {string} */ name, /** @type {string} */ adapter) => {
				writeFileSync(file, adapter);
				const out = await started().plugin.transform.call({ ...browser, resolve: async () => ({ id: file }) }, 'export const before = 1;', '/app/node_modules/svelte-realtime/src/client/' + name);
				return out && [...out.code.matchAll(/from '([^']+)'/g)].map(([, from]) => from).join();
			};
			const core = 'export function connectCore() {}\nexport function getCoreConnection() {}\nexport function onReservedEvent() {}';
			const parts = core + "\nexport function getSendConnection() {}\nexport function withManagedTopics() {}";
			const files = { 'adapter-link.js': './adapter-link-core.js', 'adapter-open.js': 'svelte-adapter-uws/client/core', 'topic-plane.js': './managed-topics.js', 'requests.js': 'svelte-adapter-uws/client/core' };
			for (const [name, from] of Object.entries(files)) expect(await built(name, parts), name).toBe(from);
			// One from before keeps the files as they are, except for the connection.
			for (const name of Object.keys(files)) expect(await built(name, core), name).toBe(name === 'adapter-link.js' ? './adapter-link-core.js' : null);
			// Reads of .current come with the pages that name it, with every adapter.
			expect(await built('current-default.js', '')).toBe('');
			expect(await built('rpc-forms-default.js', '')).toBe('');
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('counts as present only in the build it was started in', () => {
		const helper = _streamPartsHelper();
		expect(helper.active(browser)).toBe(false);
		helper.plugin.buildStart.call(server);
		expect(helper.active(server)).toBe(false);
		helper.plugin.buildStart.call(browser);
		expect(helper.active(browser)).toBe(true);
	});

	it('is handed to the bundler for builds only, under the key the app uses', () => {
		const find = (config) => (config?.build?.rollupOptions ?? config?.build?.rolldownOptions)?.plugins?.[0]?.name;
		const config = (user, command, context = {}) => svelteRealtime().config.call(context, user, { command });
		expect(find(config({}, 'build'))).toBe('svelte-realtime:stream-parts');
		expect(config({}, 'serve')).toBeUndefined();
		expect(Object.keys(config({ build: { rollupOptions: {} } }, 'build', { meta: { rolldownVersion: '1' } }).build)).toEqual(['rollupOptions']);
		expect(Object.keys(config({ build: { rolldownOptions: {} } }, 'build', { meta: { rolldownVersion: '1' } }).build)).toEqual(['rolldownOptions']);
	});
});

describe('what a live file declares about a stream', () => {
	const LIVE = "import { live } from 'svelte-realtime/server';\n";

	it.each([
		["live.stream('a', load)", 'crud'],
		["live.stream('a', load, { merge: 'latest', max: 5 })", 'latest'],
		["live.stream((ctx, id) => 'a:' + id, load, { 'merge': 'set' as const })", 'set'],
		["live.channel('a')", 'set'],
		["live.channel('a', { merge: 'cursor' })", 'cursor'],
		["live.derived(['a'], count)", 'set'],
		["live.room({ topic: (ctx, id) => 'a:' + id, init: load, presence: who })", 'crud'],
		["live.stream('a', load, { replay: false })", 'crud'],
		["live.stream('a', load, { replay: true })", 'crud', true],
		["live.stream('a', load, { replay })", 'crud', true],
		["live.stream('a', load, { merge: 'set', delta: { fromSeq } })", 'set', true],
		["live.aggregate('a', reducers, { topic: 'b', replay: { size: 5 } })", 'set', true]
	])('reads %s', (call, merge, replay = false) => {
		expect(_declaredStreams(LIVE + `export const rows = ${call};`).get('rows')).toEqual({ merge, replay });
	});

	it.each([
		"live.stream('a', load, options)",
		"live.stream('a', load, { ...shared })",
		"live.stream('a', load, { [name]: 'set' })",
		"live.stream('a', load, { __proto__: shared })",
		"live.stream('a', load, { get merge() { return kind; } })",
		"live.stream('a', load, { merge })",
		"live.stream('a', load, { merge: fast ? 'set' : 'crud' })",
		'live.stream(...parts)',
		"live.derived(['a'], count, withMerge())",
		"other.stream('a', load)"
	])('does not guess for %s', (call) => {
		expect(_declaredStreams(LIVE + `export const rows = ${call};`).has('rows')).toBe(false);
	});

	it.each([
		["import { live } from 'svelte-realtime';", true],
		["import { live, guard, pipe } from 'svelte-realtime/server';\nexport const _guard = guard(() => {});\nexport const add = live(async () => ({ live: 1 }));", true],
		["import { live } from '$lib/live.js';", false],
		["import { live as base } from 'svelte-realtime/server';\nconst live = withReplay(base);", false],
		["import { smooth as live } from 'svelte-realtime/server';", false],
		["import * as live from 'svelte-realtime/server';", false],
		["import live from 'svelte-realtime/server';", false],
		["import { live } from 'svelte-realtime/server';\nlive.stream = withReplay(live.stream);", false],
		["import { live } from 'svelte-realtime/server';\nlive['stream'] = withReplay(live.stream);", false],
		["import { live } from 'svelte-realtime/server';\naddDefaults(live);", false],
		["import { live } from 'svelte-realtime/server';\nconst own = live;", false],
		["import { live } from 'svelte-realtime/server';\nimport { pipe } from '$lib/pipe.js';", false],
		["import { live } from 'svelte-realtime/server';\nconst pipe = (stream) => stream;", false],
		['', false]
	])('trusts the options only with the live of this package: %j', (head, trusted) => {
		expect(_declaredStreams(head + "\nexport const rows = live.stream('a', load, { key: 'id' });")?.get('rows')).toEqual(trusted ? { merge: 'crud', replay: false } : undefined);
	});

	it('gives every stream of a wrapped live all parts, also those of a room', () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-wrapped-live-'));
		try {
			const file = join(folder, 'orders.js');
			writeFileSync(file, `// realtime-allow-public
import { live } from '$lib/live.js';
export const orders = live.stream('orders', load, { merge: 'set' });
export const board = live.room({ topic: (ctx, id) => 'board:' + id, init: load, presence: who, cursors: true });
export const maintenance = live.flag('maintenance', false);`);
			const code = _generateClientStubs(file, 'orders', 'src/live', undefined, undefined, true);
			const streams = code.match(/__streams?\(".*/g);
			expect(streams).toHaveLength(5);
			for (const call of streams) expect(call).toMatch(/, __allMerges\)[;,]$/);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it('hands each generated stream its own kind, and all kinds where it cannot tell', () => {
		const folder = mkdtempSync(join(tmpdir(), 'realtime-merge-kinds-'));
		try {
			const file = join(folder, 'orders.js');
			writeFileSync(file, `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const create = live.public(() => 1);
export const orders = live.stream('orders', load);
export const total = live.stream((ctx, id) => 'total:' + id, load, { merge: 'set' });
export const shared = live.stream('shared', load, options);
export const board = live.room({ topic: (ctx, id) => 'board:' + id, init: load, presence: who, cursors: true });
export const log = live.stream('log', load, { merge: 'latest', replay: true });
export const maintenance = live.flag('maintenance', false);`);
			const code = _generateClientStubs(file, 'orders', 'src/live', undefined, undefined, true);
			expect(code).toContain('export const orders = __stream("orders/orders", {"merge":"crud","key":"id"}, { crud: __mergeCrud });');
			expect(code).toContain('export const total = __streams("orders/total", {"merge":"set"}, { set: __mergeSet });');
			expect(code).toContain('export const shared = __stream("orders/shared", {"merge":"crud","key":"id"}, __allMerges);');
			expect(code).toContain('presence: /* @__PURE__ */ __streams("orders/board/__presence", {"merge":"presence"}, { presence: __mergePresence }),');
			expect(code).toContain('cursors: /* @__PURE__ */ __streams("orders/board/__cursors", {"merge":"cursor"}, { cursor: __mergeCursor }),');
			expect(code).toContain('export const log = __stream("orders/log", {"merge":"latest","replay":true}, { latest: __mergeLatest, replay: __replay });');
			expect(code).toContain('export const maintenance = __stream("orders/maintenance", {"merge":"set"}, { set: __mergeSet, replay: __replay });');
			const names = /^import \{ ([^}]*) \} from 'svelte-realtime\/client';$/m.exec(code)[1].split(', ').sort();
			expect(names).toEqual(['__allMerges', '__mergeCrud', '__mergeCursor', '__mergeLatest', '__mergePresence', '__mergeSet', '__pageStream as __stream', '__pageStreams as __streams', '__replay', '__rpc']);
			expect(_generateClientStubs(file, 'orders', 'src/live')).toContain('export const orders = __stream("orders/orders", {"merge":"crud","key":"id"});');
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
});

describe('a stream without its parts', () => {
	beforeEach(() => vi.resetModules());
	afterEach(() => vi.resetModules());

	it.each([
		['mutate', '__addEdits'], ['optimistic', '__addOptimistic'], ['createOptimistic', '__addEdits'], ['loadMore', '__addPaging'],
		['enableHistory', '__addUndo'], ['undo', '__addUndo'], ['redo', '__addUndo'], ['pauseHistory', '__addUndo'], ['resumeHistory', '__addUndo'], ['hydrate', '__addHydrate'], ['when', '__addWhen'], ['rune', '__addRune']
	])('says why %s() cannot work, and has it once the part is there', async (method, add) => {
		const client = await import('../src/client.js');
		const rows = client.__pageStream('a/rows', { merge: 'crud', key: 'id' }, { crud: client.__mergeCrud });
		expect(() => rows[method]()).toThrow('[svelte-realtime] .' + method + '() is missing from this bundle, because none of its modules names it.');
		expect([rows.canUndo, rows.canRedo, rows.hasMore, rows.cursor]).toEqual([false, false, false, null]);
		client[add]();
		let message = '';
		try { await rows[method](true); } catch (error) { message = error.message; }
		expect(message).not.toContain('missing from this bundle');
	});

	it.each(['with', 'createOptimistic'])('says why %s() of a function cannot work, and has it once the part is there', async (method) => {
		vi.doMock('../src/client/rpc-forms-default.js', () => ({ addByDefault: null }));
		try {
			const client = await import('../src/client.js');
			const send = client.__rpc('a/send');
			expect(() => send[method]()).toThrow('[svelte-realtime] .' + method + '() is missing from this bundle, because none of its modules names it.');
			client.__addForms();
			if (method === 'with') expect(send.with()).toBe(send);
			else expect(() => send.createOptimistic()).toThrow('first argument must be a stream store');
		} finally {
			vi.doUnmock('../src/client/rpc-forms-default.js');
		}
	});

	it('are all in the stream of a direct import', async () => {
		const { __stream } = await import('../src/client.js');
		const rows = __stream('a/rows', { merge: 'crud', key: 'id' });
		rows.enableHistory();
		rows.optimistic('created', { id: 1 });
		rows.optimistic('created', { id: 2 });
		rows.undo();
		expect(rows.current).toEqual([{ id: 1 }]);
		expect(await rows.loadMore()).toBe(false);
		expect(rows.when(false).current).toBeUndefined();
	});
});
