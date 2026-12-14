import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile, compileModule } from 'svelte/compiler';
import { get, readable } from 'svelte/store';
import { __stream, empty } from '../src/client.js';
import { subscribeAt } from '../src/testing-client.js';
import { _generateSsrStubs } from '../src/vite/codegen-ssr.js';
import { removeFixture } from './process-fixtures.js';

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
let root, stores;

beforeAll(async () => {
	root = mkdtempSync(resolve('test/__stream-ssr-'));
	const source = join(root, 'todos.js');
	writeFileSync(source, `
		import { live } from 'svelte-realtime/server';
		export const todos = live.stream('todos', () => []);
		export const byList = live.stream((ctx, id) => 'todos:' + id, () => []);
		export const board = live.room({ topic: (ctx, id) => 'board:' + id, init: () => [] });
		export const stats = live.aggregate('todos', { count: { init: () => 0, reduce: n => n + 1 } }, {
			windows: { hourly: { type: 'tumbling', durationMs: 3600000 } }
		});
		export const game = live.multiplayer({
			topic: (ctx, id) => 'game:' + id, init: () => [], presence: () => ({}), cursors: true,
			typing: true, locks: ['title'], selections: true, reactions: true, owner: true
		});
		export const lobby = live.room({ topic: (ctx, id) => 'lobby:' + id, init: () => [], enumerable: true });
		export const shape = live.smooth({
			topic: (ctx, id) => 'shape:' + id, initial: { x: 0, y: 0 }, apply: state => state
		});
		export const notes = live.doc({ topic: (ctx, id) => 'notes:' + id });
		export const labels = live.map({ topic: (ctx, id) => 'labels:' + id });
		export const steps = live.array({ topic: (ctx, id) => 'steps:' + id });
	`);
	// Resolve the same imports as Vite when loading these modules directly in Node.
	const stubs = _generateSsrStubs(source, 'todos').replace(JSON.stringify(source.replaceAll('\\', '/')), "'./todos.js'");
	writeFileSync(join(root, 'stores.mjs'), stubs);
	stores = await nativeImport(pathToFileURL(join(root, 'stores.mjs')).href);
});
afterAll(() => removeFixture(root, '__stream-ssr-', resolve('test')));

async function renderPage(name, source) {
	const { js } = compile(source, { filename: name + '.svelte', generate: 'server' });
	writeFileSync(join(root, name + '.mjs'), js.code.replaceAll('$live/todos', './stores.mjs'));
	const entry = join(root, name + '-render.mjs');
	writeFileSync(entry, `
		import Page from './${name}.mjs';
		import { render } from 'svelte/server';
		export const html = render(Page).body;
	`);
	return (await nativeImport(pathToFileURL(entry).href)).html;
}

it('renders both history buttons disabled when a component enables history during SSR', async () => {
	const html = await renderPage('History', `<script>
		import { todos } from '$live/todos';
		todos.enableHistory(100);
		function handleUndo() { todos.undo(); }
	</script>
	<button onclick={handleUndo} disabled={!todos.canUndo}>Undo</button>
	<button onclick={() => todos.redo()} disabled={!todos.canRedo}>Redo</button>`);
	expect(html).toMatch(/<button[^>]*disabled[^>]*>Undo<\/button>/);
	expect(html).toMatch(/<button[^>]*disabled[^>]*>Redo<\/button>/);
});

/** Public members of a client view class, with the kind a component sees. */
function viewMembers(View, names) {
	for (let proto = View.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
		for (const name of Object.getOwnPropertyNames(proto)) {
			if (name !== 'constructor' && !name.startsWith('_')) {
				names.set(name, typeof Object.getOwnPropertyDescriptor(proto, name).value === 'function');
			}
		}
	}
	return names;
}

async function clientViews(file) {
	const source = readFileSync(resolve('src', file), 'utf8');
	const { js } = compileModule(source, { filename: file, generate: 'server' });
	const target = join(root, file.replace('.svelte.js', '.mjs'));
	writeFileSync(target, js.code.replace(/(from |import\()'\.\//g, (_, start) => start + "'" + pathToFileURL(resolve('src')).href + '/'));
	return nativeImport(pathToFileURL(target).href);
}

it('gives every store and view method a server counterpart', async () => {
	const { todos, byList, board, stats, game, lobby, shape, notes, labels, steps } = stores;
	const real = __stream('todos/members', { merge: 'crud' });
	const storeMembers = new Map(Object.getOwnPropertyNames(real).filter(name => !name.startsWith('__'))
		.map(name => [name, typeof real[name] === 'function']));
	expect(storeMembers.size).toBeGreaterThan(20);
	const [{ MultiplayerRoom }, { RoomsList }, { SmoothEntity }, { DocHandle, DocMap, DocList, DocText }] = await Promise.all(
		['client-multiplayer.svelte.js', 'client-rooms.svelte.js', 'client-smooth.svelte.js', 'client-doc.svelte.js'].map(clientViews));
	const smoothMembers = viewMembers(SmoothEntity, new Map([['sendAction', true], ['sample', true], ['forEachRemote', true]]));
	const doc = notes.doc(1);
	for (const [name, view, members] of [
		...[todos, byList(1), todos.hydrate([]), board.data(1), stats.hourly, game.presence(1)].map(store => ['store', store, storeMembers]),
		['multiplayer', game.room(1), viewMembers(MultiplayerRoom, new Map())],
		['rooms', lobby.rooms(), viewMembers(RoomsList, new Map())],
		['smooth', shape.smooth(1, { initial: {} }), smoothMembers],
		['doc', doc, viewMembers(DocHandle, new Map())],
		['text', doc.text(), viewMembers(DocText, new Map())],
		['map', labels.map(1), viewMembers(DocMap, new Map())],
		['array', steps.array(1), viewMembers(DocList, new Map())]
	]) {
		for (const [member, callable] of members) {
			expect(member in view, name + '.' + member).toBe(true);
			if (callable) expect(view[member], name + '.' + member).toBeTypeOf('function');
		}
	}
});

it('answers stream controls on the server without running an operation', async () => {
	const { todos } = stores;
	const operation = vi.fn();
	const rollback = todos.optimistic('created', { id: 1 });
	expect(rollback()).toBeUndefined();
	await expect(todos.attach()).resolves.toBeUndefined();
	todos.detach();
	await todos.mutate(operation, { event: 'created', data: { id: 1 } });
	await todos.createOptimistic(operation, [], () => []);
	expect(operation).not.toHaveBeenCalled();
	await expect(todos.loadMore()).resolves.toBe(false);
	expect([todos.hasMore, todos.cursor, todos.current]).toEqual([false, null, undefined]);
});

it('keeps SSR history inert on static, dynamic, hydrated, room and window stores', () => {
	const { todos, byList, board, stats } = stores;
	for (const store of [todos, byList(1), todos.hydrate([1]), byList(2).hydrate([2]), board.data(1), stats.hourly]) {
		const before = store.current;
		store.enableHistory();
		store.pauseHistory();
		store.resumeHistory();
		store.undo();
		store.redo();
		expect(store.canUndo).toBe(false);
		expect(store.canRedo).toBe(false);
		expect(store.current).toBe(before);
	}
});

it('server-renders parallel schema versions in a component script', async () => {
	const html = await renderPage('Versions', `<script>
		import { todos } from '$live/todos';
		import { subscribeAt } from 'svelte-realtime/testing/client';
		const todosAsV1 = subscribeAt(todos, { schemaVersion: 1 });
		const todosAsV2 = subscribeAt(todos, { schemaVersion: 2 });
	</script>
	<section>
		<h3>Live (v3): {JSON.stringify(todos.current)}</h3>
		<h3>Stale v1 client would see: {JSON.stringify(todosAsV1.current)}</h3>
		<h3>Stale v2 client would see: {JSON.stringify(todosAsV2.current)}</h3>
	</section>`);
	expect(html).toContain('<h3>Live (v3): </h3>');
	expect(html).toContain('<h3>Stale v1 client would see: </h3>');
	expect(html).toContain('<h3>Stale v2 client would see: </h3>');
});

it('returns an empty readable for generated streams without exposing hydrated data', () => {
	const { todos, byList, board, stats } = stores;
	for (const [stream, path] of [
		[todos, 'todos/todos'],
		[todos.hydrate([1]), 'todos/todos'],
		[byList, 'todos/byList'],
		[byList(1), 'todos/byList'],
		[byList(2).hydrate([2]), 'todos/byList'],
		[board.data(1), 'todos/board/__data'],
		[stats.hourly, 'todos/stats/__window/hourly']
	]) {
		expect(stream.__streamPath).toBe(path);
		const stale = subscribeAt(stream, { schemaVersion: 0 });
		expect(stale).toBe(empty);
		expect(stale.current).toBeUndefined();
		expect(get(stale)).toBeUndefined();
	}
});

it('validates streams and versions before returning the SSR fallback', () => {
	const { todos } = stores;
	for (const other of [readable(1), todos.pending, todos.map(x => x)]) {
		expect(() => subscribeAt(other, { schemaVersion: 0 })).toThrow(/not a stream/);
	}
	expect(() => subscribeAt(todos)).toThrow(/second argument/);
	expect(() => subscribeAt(todos, { schemaVersion: -1 })).toThrow(/non-negative integer/);
});

it('creates a distinct versioned store for non-SSR client streams', () => {
	const liveStream = __stream('todos/live', { merge: 'crud' });
	const stale = subscribeAt(liveStream, { schemaVersion: 1 });
	expect(stale).not.toBe(empty);
	expect(stale.subscribe).toBeTypeOf('function');
	expect('current' in stale).toBe(true);
});
