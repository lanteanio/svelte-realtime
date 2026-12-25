import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { compile } from 'svelte/compiler';
import realtime from '../src/vite.js';
import { removeFixture } from './process-fixtures.js';

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
let root, plugin;
beforeEach(() => {
	root = mkdtempSync(resolve('test/__store-calls-'));
	mkdirSync(join(root, 'src/live'), { recursive: true });
	writeFileSync(join(root, 'src/live/mail.js'), `
		import { live } from 'svelte-realtime/server';
		export const inbox = live.public(live.stream((c) => 'inbox:' + c.user.id, () => [], { merge: 'set' }));
		export const alerts = live.channel(({ user }) => 'alerts:' + user.id);
		export const search = live.stream((ctx, term) => 'search:' + term, () => []);
		export const open = live.channel((...args) => 'open:' + args.length);
		export const count = live.stream('count', () => 1);
	`);
	writeFileSync(join(root, 'src/hooks.ws.js'), `
		import { realtime } from 'svelte-realtime/server';
		export const { init, open, message, close, unsubscribe, shutdown } = realtime();
	`);
	plugin = realtime({ devtools: false });
	plugin.configResolved({ root, command: 'build', build: {} });
});
afterEach(() => removeFixture(root, '__store-calls-', resolve('test')));

it('guards the rejected call in a built client without changing ordinary stores or factories', async () => {
	const entry = join(root, 'src/main.ts');
	writeFileSync(entry, `
		import { inbox as value, search, open } from '$live/mail'
		import * as mail from '$live/mail'
		export { value, search, open }
		export const same = mail.inbox
		export const call = () => value()
		export const withArg = () => mail.alerts('ignored')
		export const shadow = (value: () => number) => value()
		export const receiver = (mail) => mail.alerts()
		export function adjacent() {
			const x = 1
			value()
		}
	`);
	const output = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		resolve: { alias: { 'svelte-realtime/client': resolve('src/client.js') } },
		plugins: [plugin],
		build: { write: false, lib: { entry, formats: ['es'], fileName: 'main' } }
	});
	const chunk = [output].flat().flatMap(result => result.output).find(item => item.isEntry);
	const app = await import('data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64'));
	expect(app.call).toThrow(/inbox.*0\.6.*ctx.*value\.current or \$value.*REALTIME-ERR-STORE-CALLED/);
	expect(app.adjacent).toThrow(/REALTIME-ERR-STORE-CALLED/);
	expect(app.withArg).toThrow(/alerts.*mail\.alerts\.current.*REALTIME-ERR-STORE-CALLED/);
	expect(app.shadow(() => 42)).toBe(42);
	expect(() => app.shadow(undefined)).toThrow(TypeError);
	expect(() => app.shadow(undefined)).not.toThrow(/REALTIME-ERR/);
	expect(app.receiver({ id: 7, alerts() { return this.id; } })).toBe(7);
	expect(typeof app.value).toBe('object');
	expect(app.same).toBe(app.value);
	expect(app.value.rune()).toBe(app.value);
	expect(app.value.hydrate([1])).toBe(app.value);
	expect(JSON.parse(JSON.stringify(app.value)).current).toEqual([1]);
	expect(app.search('ok')).toBe(app.search('ok'));
	expect(app.open('ok').subscribe).toBeTypeOf('function');
});

it.each(['source', 'compiled'])('renders the correct store and diagnoses the wrong call in Svelte SSR (%s)', async phase => {
	const filename = join(root, 'Page.svelte');
	const options = { ssr: true };
	const source = `<script module>
		function describe(inbox) { return inbox() }
		const label = describe(() => 'module')
	</script>
	<script>
		import { inbox, search } from '$live/mail'
		export let mode
		if (mode === 'script') inbox()
		const other = search('x').hydrate('found')
	</script>
	{label} {inbox.current ?? 'waiting'} {$inbox ?? 'empty'} {$other}
	{#if mode === 'template'}{inbox()}{/if}
	{#each [() => 'shadow'] as inbox}{inbox()}{/each}`;
	const transform = code => plugin.transform(code, filename, options)?.code ?? code;
	const compiled = compile(phase === 'source' ? transform(source) : source, { generate: 'server', filename }).js.code;
	const page = phase === 'compiled' ? transform(compiled) : compiled;
	const live = join(root, 'src/live/mail.js').replaceAll('\\', '/');
	const stubs = plugin.load('\0live:mail', options).replace(JSON.stringify(live), JSON.stringify(pathToFileURL(live).href))
		.replace('"$live/mail"', '"./mail.mjs"');
	writeFileSync(join(root, 'mail.mjs'), stubs);
	writeFileSync(join(root, 'Page.mjs'), page.replaceAll('$live/mail', './mail.mjs'));
	const entry = join(root, 'render.mjs');
	writeFileSync(entry, `
		import Page from './Page.mjs';
		import { render } from 'svelte/server';
		export const run = mode => render(Page, { props: { mode } }).body;
	`);
	const { run } = await nativeImport(pathToFileURL(entry).href);
	expect(run('ok')).toMatch(/module.*waiting.*empty.*found.*shadow/s);
	for (const mode of ['script', 'template']) {
		expect(() => run(mode)).toThrow(/inbox.*0\.6.*ctx.*inbox\.current or \$inbox.*REALTIME-ERR-STORE-CALLED/);
	}
});

it('keeps template guards after unmatched quotes and escaped imports beside ordinary calls', () => {
	writeFileSync(join(root, 'src/live/ping.js'), 'export const ping = live(() => 1);');
	const id = join(root, 'Widget.svelte');
	const rpc = "import { ping } from '$live/ping'; ping();";
	expect(plugin.transform(`<script>${rpc}</script>`, id, {})).toBeNull();
	for (const entry of ["// don't '$live/foo\nimport { inbox } from '$live/mail';", "import { inbox } from '$live/m\\u0061il';"]) {
		const code = `<script>${rpc}\n${entry}</script><p>{inbox()}</p>`;
		const guarded = plugin.transform(code, id, {});
		expect(guarded.code).toContain('REALTIME-ERR-STORE-CALLED');
		expect(guarded.code).toContain('ping();');
		expect(() => compile(guarded.code, { filename: id })).not.toThrow();
	}
});

it('parses a component only when a live module it imports declares a stream or channel', () => {
	writeFileSync(join(root, 'src/live/ping.js'), 'export const ping = live(() => 1);');
	const compiler = createRequire(import.meta.url)('svelte/compiler');
	const parse = vi.spyOn(compiler, 'parse');
	try {
		const id = join(root, 'Widget.svelte');
		expect(plugin.transform("<script>import { ping } from '$live/ping';</script><p>{ping()}</p>", id, {})).toBeNull();
		expect(parse).not.toHaveBeenCalled();
		const guarded = plugin.transform("<script>import { ping } from '$live/ping';\nimport { inbox } from '$live/mail';</script><p>{ping()} {inbox()}</p>", id, {});
		expect(parse).toHaveBeenCalledOnce();
		expect(guarded.code).toContain('REALTIME-ERR-STORE-CALLED');
		expect(guarded.code).toContain('{ping()}');
	} finally {
		parse.mockRestore();
	}
});

it('leaves normal reads, dynamic factories and unrelated calls untouched', () => {
	const code = `import { inbox, search, open, count } from '$live/mail'
		const example = 'inbox()'
		// inbox()
		const result = [inbox.current, search('x'), open(), count(), some.inbox()]`;
	expect(plugin.transform(code, join(root, 'normal.js'), { ssr: false })).toBeNull();
});
