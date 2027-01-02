// What a page that renders on the server tells the adapter: it will open the
// connection when it starts. The adapter then lets the HTML open it.

import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { _generateSsrStubs } from '../src/vite/codegen-ssr.js';
import { removeFixture } from './process-fixtures.js';

const opened = vi.hoisted(() => vi.fn());
vi.mock('../src/client/adapter-link.js', async (original) => {
	const link = /** @type {any} */ (await original());
	return { ...link, openConnection: () => { opened(); return link.openConnection(); } };
});

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
const ASKED = Symbol.for('svelte-adapter-uws.early');
let root, asked, count = 0;

beforeAll(() => {
	root = mkdtempSync(resolve('test/__early-connection-'));
	const source = join(root, 'todos.js');
	writeFileSync(source, `
		import { live } from 'svelte-realtime/server';
		export const todos = live.stream('todos', () => []);
		export const byList = live.stream((ctx, id) => 'todos:' + id, () => []);
	`);
	writeFileSync(join(root, 'stores.mjs'),
		_generateSsrStubs(source, 'todos').replace(JSON.stringify(source.replaceAll('\\', '/')), "'./todos.js'"));
});
afterAll(() => removeFixture(root, '__early-connection-', resolve('test')));
beforeEach(() => { globalThis[ASKED] = asked = vi.fn(); });
afterEach(() => { delete globalThis[ASKED]; });

async function render(script, markup) {
	const name = 'page' + ++count;
	const { js } = compile(`<script>${script}</script>${markup}`, { filename: name + '.svelte', generate: 'server' });
	writeFileSync(join(root, name + '.mjs'), js.code.replaceAll('$live/todos', './stores.mjs'));
	writeFileSync(join(root, name + '-render.mjs'), `
		import Page from './${name}.mjs';
		import { render } from 'svelte/server';
		export const html = () => render(Page).body;
	`);
	return (await nativeImport(pathToFileURL(join(root, name + '-render.mjs')).href)).html;
}

const IMPORT = "import { todos, byList } from '$live/todos';";

it.each([
	['a stream', IMPORT, '{#each $todos ?? [] as todo}{todo}{/each}'],
	['a stream with arguments', IMPORT + "const list = byList('a');", '{$list}'],
	['a stream with data of the page', IMPORT + "const list = todos.hydrate(['x']);", '{#each $list as todo}{todo}{/each}'],
	['a view of a stream', IMPORT + 'const list = todos.map((todo) => todo);', '{$list}'],
	['a stream behind a condition that holds', IMPORT + 'const list = todos.when(true);', '{$list}'],
	['.current of a stream', IMPORT, '{todos.current}'],
	['.current of a rune', IMPORT + 'const list = todos.rune();', '{list.current}']
])('reading %s reports the page, every time it renders', async (_name, script, markup) => {
	const html = await render(script, markup);
	expect(asked).not.toHaveBeenCalled();
	html();
	expect(asked).toHaveBeenCalled();
	asked.mockClear();
	html();
	expect(asked).toHaveBeenCalled();
});

it.each([
	['imports a stream and never reads it', IMPORT, '{typeof todos}'],
	['leaves out the component with the stream', IMPORT + 'const user = null;', '{#if user}{$todos}{/if}'],
	['reads a stream behind a condition that does not hold', IMPORT + 'const list = todos.when(false);', '{$list}'],
	['only shows the status of a stream', IMPORT + 'const { status } = todos;', '{$status}']
])('a page that %s is not reported', async (_name, script, markup) => {
	(await render(script, markup))();
	expect(asked).not.toHaveBeenCalled();
});

it('renders without an adapter that asks', async () => {
	delete globalThis[ASKED];
	expect((await render(IMPORT, '<p>{$todos ?? "none"}</p>'))()).toContain('none');
});

it('configure() goes through the adapter for each page that calls it, not only for the first', async () => {
	// The adapter reports the page when it is asked for the connection.
	const { configure } = await import('../src/client.js');
	expect(typeof window).toBe('undefined');
	configure({});
	for (let i = 0; i < 2; i++) {
		opened.mockClear();
		configure({});
		expect(opened).toHaveBeenCalled();
	}
});
