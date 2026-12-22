// The Vite plugin leaves the client offline queue out when nothing in the
// project can configure it. These tests pin what counts as offline
// configuration, which packages are read, when the queue is left out, how the
// flag reaches the client modules in development and builds, and how a
// running dev server follows the project in both directions.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { compile } from 'svelte/compiler';
import realtime from '../src/vite.js';
import { _offlineUsage, _projectUsesOffline, _realtimeDependents, _scannedSourcePath, _sourceUsesOffline } from '../src/vite/offline-usage.js';
import { OFFLINE_FLAG, OFFLINE_FLAG_FILES, _writeOfflineFlag } from '../src/vite/offline-flag.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FLAG_FALSE = 'false'.padEnd('_OFFLINE_BUILD'.length, ' ');
const FLAG_TRUE = 'true'.padEnd('_OFFLINE_BUILD'.length, ' ');

// Vitest's own server keeps the queue; these tests drive the plugin as a
// plain Vite run would, so they clear the variable Vitest sets.
const vitest = process.env.VITEST;
beforeAll(() => { delete process.env.VITEST; });
afterAll(() => { process.env.VITEST = vitest; });

const roots = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.restoreAllMocks();
});

/** Write files below `root`, relative paths as keys. */
function write(root, files) {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

/**
 * Change a file that a polling watcher lists. The watcher lists it before its
 * first stat, so a write in between is taken for the old state and never
 * reported. Writes again until the change is reported, and not after that.
 */
async function change(server, file, content) {
	const { watcher } = server;
	let reported = false;
	const listen = (path) => { reported ||= resolve(path) === resolve(file); };
	watcher.on('change', listen);
	for (let tries = 0; !reported && tries < 20; tries++) {
		writeFileSync(file, content + '\n'.repeat(tries));
		await vi.waitFor(() => expect(reported).toBe(true), { timeout: 500, interval: 10 }).catch(() => {});
	}
	watcher.off('change', listen);
	expect(reported).toBe(true);
}

/** A temporary folder removed after the test. */
function folder() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'realtime-offline-')));
	roots.push(root);
	return root;
}

const appManifest = (dependencies = {}) => JSON.stringify({ name: 'app', devDependencies: { 'svelte-realtime': '*', ...dependencies } });

/** An app with a manifest and a lockfile. */
function project(files, dependencies = {}) {
	return write(folder(), { 'package-lock.json': '{}', 'package.json': appManifest(dependencies), ...files });
}

const manifest = (name, dependencies = {}, field = 'dependencies') => JSON.stringify({ name, [field]: dependencies });
const IMPORT_CONFIGURE = "import { configure } from 'svelte-realtime/client';\n";
const OFFLINE_SETUP = IMPORT_CONFIGURE + 'configure({ offline: { queue: true } });';

describe('offline configuration in source', () => {
	it.each([
		['a style tag in a script comment', 'src/routes/+page.svelte', "<script>" + IMPORT_CONFIGURE + "// <style> below\nconfigure({ offline: { queue: true } });</script><style>p { color: red; }</style>"],
		['an offline key', 'src/routes/+layout.svelte', "<script>" + IMPORT_CONFIGURE + "configure({ url: '/ws', offline: { queue: true } });</script>"],
		['a shorthand property', 'src/lib/rt.js', IMPORT_CONFIGURE + 'const offline = { queue: true };\nconfigure({ url, offline });'],
		['a shorthand property first', 'src/lib/rt.js', IMPORT_CONFIGURE + 'configure({\n\toffline,\n\turl\n});'],
		['a shorthand property before a comment', 'src/lib/rt.js', IMPORT_CONFIGURE + "configure({ url: '/ws', offline // survives reloads\n});"],
		['member assignment passed to configure', 'src/lib/rt.ts', IMPORT_CONFIGURE + 'const options: any = {};\noptions.offline = { queue: true };\nconfigure(options);'],
		['a quoted key', 'src/lib/rt.js', IMPORT_CONFIGURE + "configure({ 'offline': { queue: true } });"],
		['a computed key', 'src/lib/rt.js', IMPORT_CONFIGURE + "configure({ ['offline']: { queue: true } });"],
		['a spread options object', 'src/lib/rt.js', IMPORT_CONFIGURE + 'configure({ ...options });'],
		['a getter property', 'src/lib/rt.js', IMPORT_CONFIGURE + 'configure({ get offline() { return { queue: true }; } });'],
		['an options variable from another module', 'src/lib/rt.js', IMPORT_CONFIGURE + "import options from './realtime.json';\nconfigure(options);"]
	])('counts %s', (_name, path, source) => {
		expect(_sourceUsesOffline(path, source)).toBe(true);
		expect(_projectUsesOffline(project({ [path]: source }))).toBe(true);
	});

	it.each([
		['an offline event name', 'src/routes/+layout.svelte', "<script>window.addEventListener('offline', () => {});</script>"],
		['a CSS class in a component style', 'src/routes/+page.svelte', '<p class="offline">Offline</p>\n<style>.offline { color: red; }</style>'],
		['a plain parameter', 'src/lib/status.js', 'export function label(online, offline) { return offline; }'],
		['an optional type member', 'src/lib/types.ts', 'export interface Status { offline?: boolean }'],
		['a declaration file', 'src/app.d.ts', 'interface X { offline: boolean }'],
		['prose', 'src/lib/notes.js', '// works offline too\nexport const note = "You are offline.";'],
		['an unrelated domain object key', 'src/lib/player.js', 'export const player = { offline: true };'],
		['an unrelated domain member access', 'src/lib/player.js', 'export function isOffline(player) { return player.offline; }'],
		['an unrelated domain object alongside known configure options in JS', 'src/lib/rt.js', IMPORT_CONFIGURE + "configure({ url: '/ws' });\nconst player = { offline: true };\nexport const flag = player.offline;"],
		['an unrelated domain object alongside known configure options in Svelte', 'src/routes/+page.svelte', '<script>' + IMPORT_CONFIGURE + "configure({ url: '/ws' });\nconst player = { offline: true };\nconst flag = player.offline;\n</script><p>{player.offline}</p>"],
		['a JSON data file with an offline key', 'src/lib/game.json', '{ "offline": { "bot": true } }']
	])('ignores %s', (_name, path, source) => {
		expect(_sourceUsesOffline(path, source)).toBe(false);
		expect(_projectUsesOffline(project({ [path]: source }))).toBe(false);
	});

	it.each([
		['a file in a dot folder', 'src/lib/.cache/rt.js', OFFLINE_SETUP],
		['a dot file', 'src/lib/.rt.js', OFFLINE_SETUP],
		['a file with another extension', 'src/lib/rt.md', OFFLINE_SETUP]
	])('skips %s during project scan', (_name, path, source) => {
		expect(_projectUsesOffline(project({ [path]: source }))).toBe(false);
	});

	it('keeps cross-file configure(options) while ignoring unrelated domain offline properties across files', () => {
		expect(_projectUsesOffline(project({
			'src/lib/options.js': 'export const options = { offline: { queue: true } };',
			'src/hooks.client.js': IMPORT_CONFIGURE + "import { options } from './lib/options.js';\nconfigure(options);"
		}))).toBe(true);
		expect(_projectUsesOffline(project({
			'src/lib/player.js': 'export const player = { offline: true };\nexport const state = player.offline;',
			'src/hooks.client.js': IMPORT_CONFIGURE + "configure({ url: '/ws' });"
		}))).toBe(false);
	});

	it.each([
		"import { configure as setup } from 'svelte-realtime/client'; setup(config);",
		"import { configure } from 'svelte-realtime/client'; configure({ ...options });",
		"import { configure } from 'svelte-realtime/client'; configure({ [key]: true });",
		"import * as rt from 'svelte-realtime/client'; register(rt.configure);",
		"import * as rt from 'svelte-realtime/client'; rt.configure(options);",
		"export { configure } from 'svelte-realtime/client';",
		"const realtime = await import('svelte-realtime/client');",
		"const realtime = require(`svelte-realtime/client`);",
		"import { configure } from 'svelte-realtime/client'; configure(",
	])('keeps the queue when configuration cannot be established: %s', (source) => {
		expect(_projectUsesOffline(project({ 'src/lib/rt.ts': source }))).toBe(true);
	});

	it.each(['svelte', 'svx'])('keeps replay for a client import inside .%s markup', extension => {
		const file = 'src/App.' + extension;
		expect(_sourceUsesOffline(file, "<button onclick={async () => (await import('svelte-realtime/client')).configure(options)}>Start</button>")).toBe(true);
		expect(_sourceUsesOffline(file, '<button onclick={async () => (await import(`svelte-realtime/client`)).configure(options)}>Start</button>')).toBe(true);
		expect(_sourceUsesOffline(file, '<p>Use a named import from svelte-realtime/client</p>')).toBe(false);
	});

	it('keeps configuration referenced from Svelte markup or a second script', () => {
		const imported = "import { configure as setup } from 'svelte-realtime/client';";
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script><button onclick={() => setup(options)}>Start</button>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script module>' + imported + '</script><script>setup(options);</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '// <style>\nsetup({ offline: true });</script><style>.x{}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' const a = "<style>"; setup({ offline: true }); const b = "</style>";</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script><!-- <style> --><button onclick={() => setup({ offline: true })}>Go</button><style>.x{}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<div title="<!--"></div>\n<script>' + imported + ' setup({ offline: { queue: true } });</script>\n<!-- footer -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script>\n<p>{\'<!--\'}</p>\n<button onclick={() => setup({ offline: { queue: true } })}>Go</button>\n<!-- footer -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<div title="<style>"></div>\n<script>' + imported + ' setup({ offline: { queue: true } });</script>\n<style>.x {}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script>\n<code>{\'<style>\'}</code>\n<button onclick={() => setup({ offline: { queue: true } })}>Go</button>\n<style>.x {}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '```html\n<style>\n```\n<script>' + imported + ' setup({ offline: { queue: true } });</script>\n<style>.x{}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', 'Use `<style>` here.\n<script>' + imported + ' setup({ offline: { queue: true } });</script>\n<style>.x{}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' const s = "<style>"; setup({ offline: true });</script ><style>.x{}</style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' setup(options);</script >')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + " setup({ url: '/ws' });</script><Foo.Bar title=\"<style>\" /><button onclick={() => setup({ offline: true })}>Go</button><!-- </style> -->")).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<Foo.Bar title="<!--" />\n<script>' + imported + ' setup(options);</script>\n<!-- footer -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<p>{a\n / b}</p>\n<script>' + imported + ' setup(options);</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<p>{a /* div */ / b}</p>\n<script>' + imported + ' setup(options);</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script><textarea>{"</textarea><style>"}</textarea>\n<button onclick={() => setup({ offline: true })}>Go</button>\n<!-- </style> -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<svelte:head><title>{"</title><!--"}</title></svelte:head>\n<script>' + imported + ' setup(options);</script>\n<!-- end -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<!-->\n<script>' + imported + ' setup(options);</script>\n<!-- end -->')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<!--->\n<script>' + imported + ' setup(options);</script>\n<!-- end -->')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', 'Type \\` to start.\n<script>\n' + imported + '\nconst u = `/ws`;\nsetup(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', 'Use `` then\n<script>\n' + imported + '\nsetup(options);\n</script>\nHere is `code`.')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', 'Lone ` backtick\n<script>\n' + imported + '\nconst u = `/ws`;\nsetup(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '---\ntitle: "Use <!-- for comments"\n---\n<script>' + imported + ' setup(options);</script>\n<!-- footer -->')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>' + imported + '</script>\n    <style>\n\n<button onclick={() => setup({ offline: true })}>Go</button>\n<!-- </style> -->')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '> ~~~html\n> <!--\n> ~~~\n\n<script>' + imported + ' setup(options);</script>\n<!-- footer -->')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', 'Check x <n and y <m\n\n<script>\n' + imported + '\nsetup(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<p>\n```\n</p>\n<script>\n' + imported + '\nsetup(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + '</script>\n<svelte:head><style nonce={(setup({ offline: { queue: true } }), "x")}>.a {}</style></svelte:head>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let options = {};</script>\n<svelte:head><script onload={() => setup(options)}></script></svelte:head>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>import Style from "./Style.svelte"; ' + imported + '</script>\n<Style onready={() => setup({ offline: { queue: true } })}>Apply</Style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>import Style from "./Style.svelte"; ' + imported + ' let options = {};</script>\n<Style>{setup(options)}</Style>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>import Script from "./Script.svelte"; ' + imported + ' let options = {};</script>\n<Script onready={() => setup(options)}>x</Script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let options = {};</script>\n<sTyLe>{setup(options)}</sTyLe>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let options = {};</script>\n<svelte:head><style>{setup(options)}</style></svelte:head>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let options = {};</script>\n{#if true}<style>{setup(options)}</style>{/if}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let options = {};</script>\n<textarea><style>{setup(options)}</style></textarea>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let x = true, options = {};</script>\n{(() => { if (x) /}}/; return "<style>"; })()}\n{setup(options)}\n{"</style>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>' + imported + ' let a = 1, b = 2, options = {};</script>\n{(() => { return a++ / b + (() => { return 1 / 2; })(); })() + "<style>"}\n{setup(options)}\n{"</style>"}')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>' + imported + '</script>\n\n>     <style>\n\n{setup(options)}\n\n`</style>`')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>' + imported + '</script>\n\n>    ~~~html\n> <style>\n>    ~~~\n\n{setup(options)}\n\n`</style>`')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>' + imported + '</script>\n\n- a\n  - b\n    ~~~html\n  <style>\n    ~~~\n\n{setup(options)}\n\n`</style>`')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>\n' + imported + '\nlet options = {};\n</script>\n\n    <script>/*\n\n<button onclick={() => setup(options)}>Go</button>\n\n`*/</script>`')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '<script>\n' + imported + '\nlet options = {};\n</script>\n\n- ```html\n  <script>/*\n  ```\n\n<button onclick={() => setup(options)}>Go</button>\n\n`*/</script>`')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n<style>\n@import "</a> <script>/*";\n</style>\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n<textarea></div><script>/*</textarea>\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet a = 1, b = 2, options = {};\n</script>\n{`${a\n / b}` + "/}`}<script>/*"}\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n{"10" / 2 + "/}<script>/*"}\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n{("x".length // +\n / 2) + "/}<script>/*"}\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet a = 1, options = {};\n</script>\n{a /* /* */ / 2 + "/}<script>/*"}\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n{(() => { if ("(") /}}/; return "<script>/*"; })()}\n<button onclick={() => setup(options)}>Go</button>\n{"*/</script>"}')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\n' + imported + '\nlet options = {};\n</script>\n<button onclick={() => \\u0073etup(options)}>Start</button>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\nimport { "config\\u0075re" as configure } from "svelte-realtime/client";\nlet options = {};\n</script>\n<button onclick={() => configure(options)}>Start</button>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '-  '.repeat(40) + 'x\n')).toBe(false);
		expect(_sourceUsesOffline('src/+page.svelte', '<script src="./setup.js"></script>\n<button onclick={() => configure(options)}>Go</button>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script src="./setup.js" />')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script src></script>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '> '.repeat(40) + 'x\n')).toBe(false);
		expect(_sourceUsesOffline('src/docs.svx', '> '.repeat(35) + '```\n' + '> '.repeat(35) + 'x\n')).toBe(false);
		expect(_sourceUsesOffline('src/App.svelte', '<script lang="ts"src="./setup.js"></script>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '```html\n<script>\nimport {} from \'svelte-realtime\\/client\';\n/*\n```\n\n<script>\nimport { configure } from \'svelte-realtime/client\';\nconfigure(options);\n// */\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\nimport { configure } from \'svelte-realtime\\/client\';\nconfigure(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\nimport { configure } from \'svelte-realtime\\x2fclient\';\nconfigure(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>\nimport { configure } from \'svelte-realtime\\u002fclient\';\nconfigure(options);\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<button onclick={() => import(\'svelte-realtime\\/client\').then(m => m.configure(options))}>Go</button>')).toBe(true);
		expect(_sourceUsesOffline('src/docs.svx', '```html\n<script>\n/*\n```\n\n<script>\nimport { configure } from \'svelte-realtime\\/client\';\nconfigure(options);\n// */\n</script>')).toBe(true);
		expect(_sourceUsesOffline('src/a.js', "import { configure } from 'svelte-realtime\\\r/client';\nconfigure(options);")).toBe(true);
		expect(_sourceUsesOffline('src/a.js', "import { configure } from 'svelte-realtime\\\u2028/client';\nconfigure(options);")).toBe(true);
		expect(_sourceUsesOffline('src/a.js', "const rt = require('svelte-realtime\\57client'); rt.configure(options);")).toBe(true);
		expect(_sourceUsesOffline('src/+page.svelte', '<script lang="ts" generics="T extends Array<string>">' + imported + " setup({ url: '/ws' });</script><img src=\"x.png\"><style>.offline { color: red; } .offline:hover { --offline: blue; }</style>")).toBe(false);
		expect(_sourceUsesOffline('src/+page.svelte', '<script>export let x = 1;</script><style>.offline { color: red; }</style>')).toBe(false);
	});

	it('can exclude the queue when an alias only receives statically known options', () => {
		const source = "import { configure as setup } from 'svelte-realtime/client'; setup({ url, timeout: 500 });";
		expect(_projectUsesOffline(project({ 'src/lib/rt.ts': source }))).toBe(false);
	});

	it('ignores non-reference configure property, method, class, and type identifiers alongside an imported configure call', () => {
		const tsSource = `
import { configure } from 'svelte-realtime/client';
configure({ url: '/ws' });
interface Binding { configure(next: unknown): void; }
class Input implements Binding {
	configure(next: unknown) { return next; }
}
const helpers = { configure: (x: unknown) => x, setup() { return { configure() {} }; } };
const bindingInput = new Input();
bindingInput.configure({ a: 1 });
bindingInput?.configure({ b: 2 });
const { configure: renamed } = helpers;
export { renamed as configure };
`;
		expect(_sourceUsesOffline('src/lib/input.ts', tsSource)).toBe(false);
		expect(_projectUsesOffline(project({ 'src/lib/input.ts': tsSource }))).toBe(false);

		const svelteSource = `<script lang="ts">
import { configure } from 'svelte-realtime/client';
configure({ url: '/ws' });
const bindingInput = { configure(next: unknown) { return next; } };
bindingInput.configure({ key: 'Space' });
bindingInput?.configure({ key: 'Shift' });
</script>
<button>Play</button>`;
		expect(_sourceUsesOffline('src/routes/+page.svelte', svelteSource)).toBe(false);
		expect(_projectUsesOffline(project({ 'src/routes/+page.svelte': svelteSource }))).toBe(false);
	});

	it.each([
		"import { configure } from 'svelte-realtime/client'; const bag = { configure };",
		"import { configure } from 'svelte-realtime/client'; const bag = { [configure]: 1 };",
		"import { configure } from 'svelte-realtime/client'; const x = obj[configure];",
		"import { configure } from 'svelte-realtime/client'; export { configure };"
	])('still keeps the queue when imported configure is referenced in shorthand, computed, or export position: %s', (source) => {
		expect(_sourceUsesOffline('src/lib/ref.ts', source)).toBe(true);
	});

	it.each([
		'<script type="module" src="./bootstrap.js"></script>',
		'<script type="module">start();</script>',
		'<script type="module" data-src="/src/main.js">start();</script>'
	])('keeps the queue for HTML modules outside the scanned source', (html) => {
		expect(_projectUsesOffline(project({ 'index.html': html, 'src/main.js': 'export {};' }))).toBe(true);
	});

	it('can exclude the queue when the HTML entry is under src', () => {
		expect(_projectUsesOffline(project({ 'index.html': '<script type="module" src="/src/main.js"></script>', 'src/main.js': 'export {};' }))).toBe(false);
	});

	it('does not trust an ancestor resolution when a nearer package folder is unreadable', () => {
		const root = project({
			'node_modules/ui/package.json': manifest('ui', { setup: '*' }),
			'node_modules/setup/package.json': manifest('setup')
		}, { ui: '*' });
		const nested = join(root, 'node_modules/ui/node_modules');
		symlinkSync(nested, nested, 'junction');
		const snapshot = {};
		try {
			expect(_offlineUsage(root, [], snapshot).dependents).toBe(true);
			expect(snapshot.reuse).toBeUndefined();
		} finally {
			unlinkSync(nested);
		}
		expect(_offlineUsage(root, [], snapshot).dependents).toBe(false);
	});

	it('reads the project on a disk without the system realpath call', () => {
		const root = project({ 'src/main.js': 'export {};', 'node_modules/ui/package.json': manifest('ui') }, { ui: '*' });
		vi.spyOn(realpathSync, 'native').mockImplementation(() => { throw Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' }); });
		expect(_projectUsesOffline(root)).toBe(false);
		write(root, { 'src/main.js': OFFLINE_SETUP });
		expect(_projectUsesOffline(root)).toBe(true);
	});

	it('keeps the queue when a required dependency cannot be read', () => {
		const { p } = configured(project({}, { uninstalled: '*' }), {}, { command: 'build' });
		expect(written(p)).toBe('kept');
	});

	it('reads the same paths the dev server watches', () => {
		expect(_scannedSourcePath('routes/+layout.svelte')).toBe(true);
		expect(_scannedSourcePath('lib/rt.mts')).toBe(true);
		for (const path of ['lib/.rt.js', '.cache/rt.js', 'lib/node_modules/x/rt.js', 'app.d.ts', 'lib/types.d.mts', 'lib/rt.md', '../rt.js']) {
			expect(_scannedSourcePath(path), path).toBe(false);
		}
		expect(_scannedSourcePath('routes/+page.md', ['.md'])).toBe(true);
		expect(_scannedSourcePath('routes/+page.svelte.md', ['.svelte.md'])).toBe(true);
		expect(_scannedSourcePath('routes/README.md', ['.svelte.md'])).toBe(false);
		expect(_scannedSourcePath('routes/.page.md', ['.md'])).toBe(false);
		expect(_scannedSourcePath('routes/.md', ['.md'])).toBe(false);
	});

	it('scans configured Svelte component extensions as preprocessed components and skips them otherwise', () => {
		const mdOffline = '---\ntitle: Page\n---\n# Offline page\n\n<script>\n' + OFFLINE_SETUP + '\n</script>\n';
		const mdNoOffline = '# Plain page\n\n<script lang="ts">\n' + IMPORT_CONFIGURE + "const url: string = '/ws';\nconfigure({ url });\n</script>\n<style>.offline { color: red; }</style>\n";
		const mdDynamic = '# Dynamic\n\n<button onclick={async () => (await import(\'svelte-realtime/client\')).configure(options)}>Start</button>\n';
		const mdExternalScript = '<script src="./setup.js"></script>\n# Hello\n';
		const mdProse = '# Guide\n\nSee `src/routes/+page.svelte` and <img src="diagram.png">.\n';

		expect(_sourceUsesOffline('src/routes/+page.md', mdOffline, ['.md'])).toBe(true);
		expect(_sourceUsesOffline('src/routes/+page.md', mdNoOffline, ['.md'])).toBe(false);
		expect(_sourceUsesOffline('src/routes/+page.md', mdDynamic, ['.md'])).toBe(true);
		expect(_sourceUsesOffline('src/routes/+page.md', mdExternalScript, ['.md'])).toBe(true);
		expect(_sourceUsesOffline('src/routes/+page.md', mdProse, ['.md'])).toBe(false);

		const root = project({ 'src/routes/+page.md': mdOffline });
		expect(_projectUsesOffline(root)).toBe(false);
		expect(_projectUsesOffline(root, ['.md'])).toBe(true);
		expect(_projectUsesOffline(root, ['.svelte.md'])).toBe(false);
	});

	it('follows a linked folder inside src/', () => {
		const root = project({ 'src/routes/+page.svelte': '<h1>App</h1>', 'shared/realtime.js': OFFLINE_SETUP });
		symlinkSync(join(root, 'shared'), join(root, 'src/shared'), 'junction');
		expect(_projectUsesOffline(root)).toBe(true);
	});
});

describe('packages that can configure the queue for the app', () => {
	it('counts a dependency that uses svelte-realtime and ignores one that does not', () => {
		const dependent = project({
			'node_modules/@acme/realtime-setup/package.json': manifest('@acme/realtime-setup', { 'svelte-realtime': '*' }, 'peerDependencies'),
			'node_modules/@acme/realtime-setup/index.js': OFFLINE_SETUP
		}, { '@acme/realtime-setup': '*' });
		expect(_projectUsesOffline(dependent)).toBe(true);
		const unrelated = project({
			'node_modules/pwa-kit/package.json': manifest('pwa-kit'),
			'node_modules/pwa-kit/index.js': 'export const options = { offline: true };'
		}, { 'pwa-kit': '*' });
		expect(_projectUsesOffline(unrelated)).toBe(false);
	});

	it('ignores an installed package the app does not depend on', () => {
		const root = project({
			'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
			'node_modules/setup/index.js': OFFLINE_SETUP
		});
		expect(_realtimeDependents(root)).toEqual([]);
		expect(_projectUsesOffline(root)).toBe(false);
	});

	it('follows dependencies of dependencies, resolved the way Node resolves them', () => {
		const root = project({
			'node_modules/ui/package.json': manifest('ui', { setup: '*' }),
			'node_modules/ui/node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
			'node_modules/ui/node_modules/setup/index.js': OFFLINE_SETUP,
			// A hoisted copy of another version that ui does not resolve.
			'node_modules/setup/package.json': manifest('setup'),
			'node_modules/setup/index.js': ''
		}, { ui: '*' });
		expect(_realtimeDependents(root)).toEqual([join(root, 'node_modules/ui/node_modules/setup')]);
		expect(_projectUsesOffline(root)).toBe(true);
	});

	it('reads packages from a parent folder, as Node does', () => {
		const outer = folder();
		write(outer, {
			'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
			'node_modules/setup/index.js': OFFLINE_SETUP,
			'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { setup: '*' } })
		});
		expect(_projectUsesOffline(join(outer, 'apps/web'))).toBe(true);
	});

	it('reads the dependencies of the package that holds a Vite root below it', () => {
		const root = project({
			'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
			'node_modules/setup/index.js': OFFLINE_SETUP,
			'web/index.html': '<!doctype html>'
		}, { setup: '*' });
		expect(_projectUsesOffline(join(root, 'web'))).toBe(true);
	});

	it('follows pnpm links to their real folders and the copies next to them', () => {
		const root = project({
			'node_modules/.pnpm/ui@1.0.0/node_modules/ui/package.json': manifest('ui', { setup: '*' }),
			'node_modules/.pnpm/setup@1.0.0/node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }),
			'node_modules/.pnpm/setup@1.0.0/node_modules/setup/dist/index.js': OFFLINE_SETUP
		}, { ui: '*' });
		const store = join(root, 'node_modules/.pnpm');
		symlinkSync(join(store, 'ui@1.0.0/node_modules/ui'), join(root, 'node_modules/ui'), 'junction');
		symlinkSync(join(store, 'setup@1.0.0/node_modules/setup'), join(store, 'ui@1.0.0/node_modules/setup'), 'junction');
		expect(_realtimeDependents(root)).toEqual([join(store, 'setup@1.0.0/node_modules/setup')]);
		expect(_projectUsesOffline(root)).toBe(true);
	});

	it('keeps the queue under Yarn Plug\'n\'Play, whose dependencies it cannot read', () => {
		const workspace = folder();
		write(workspace, { 'yarn.lock': '', '.pnp.cjs': '', 'apps/web/package.json': appManifest(), 'apps/web/src/routes/+page.svelte': '<h1>App</h1>' });
		expect(_projectUsesOffline(join(workspace, 'apps/web'))).toBe(true);
		expect(_projectUsesOffline(project({ 'src/routes/+page.svelte': '<h1>App</h1>' }))).toBe(false);
	});

	it('never reads the app itself or a workspace that holds it, whatever its build output contains', () => {
		const workspace = folder();
		const built = OFFLINE_SETUP;
		write(workspace, {
			'package.json': JSON.stringify({ name: 'workspace', workspaces: ['apps/*', 'packages/*'], dependencies: { 'svelte-realtime': '*' } }),
			'package-lock.json': '{}',
			'apps/web/package.json': JSON.stringify({ name: 'web', devDependencies: { 'svelte-realtime': '*', ui: '*', workspace: '*' } }),
			'apps/web/src/routes/+page.svelte': '<h1>App</h1>',
			'apps/web/build/client/app.js': built,
			// A sibling app the web app does not depend on, built locally.
			'apps/admin/package.json': JSON.stringify({ name: 'admin', dependencies: { 'svelte-realtime': '*' } }),
			'apps/admin/build/client/app.js': built,
			// A workspace package that depends back on the app and links into it.
			'packages/ui/package.json': JSON.stringify({ name: 'ui', dependencies: { 'svelte-realtime': '*', web: '*' } }),
			'packages/ui/index.js': 'export const label = "ui";'
		});
		mkdirSync(join(workspace, 'node_modules'));
		for (const [name, target] of [['web', 'apps/web'], ['admin', 'apps/admin'], ['ui', 'packages/ui'], ['workspace', '.']]) {
			symlinkSync(join(workspace, target), join(workspace, 'node_modules', name), 'junction');
		}
		symlinkSync(join(workspace, 'apps/web'), join(workspace, 'packages/ui/demo'), 'junction');
		const app = join(workspace, 'apps/web');
		expect(_realtimeDependents(app)).toEqual([join(workspace, 'packages/ui')]);
		expect(_projectUsesOffline(app)).toBe(false);
	});
});

/** A plugin configured the way Vite configures it for `env`. */
function configured(root, options, env, context = {}) {
	const p = realtime({ typedImports: false, devtools: false, ...options });
	const config = { root, ...env.config };
	p.config.call(context, config, { command: env.command, mode: env.mode ?? 'development', isPreview: env.isPreview });
	const resolved = p.configResolved.call(context, Object.assign(config, {
		root, command: env.command, isPreview: env.isPreview,
		build: config.build ?? {}, plugins: (config.plugins ?? []).flat(Infinity),
		logger: { info: vi.fn() }
	}));
	return { p, config, resolved };
}

const CLIENT = { environment: { config: { consumer: 'client' } } };
const SERVER = { environment: { config: { consumer: 'server' } } };
const DECLARATION = "const _OFFLINE_BUILD = typeof __SVELTE_REALTIME_OFFLINE__ === 'undefined' || __SVELTE_REALTIME_OFFLINE__ !== false;";
const GUARD = DECLARATION + '\nreturn _OFFLINE_BUILD;';
const MISC = '/app/node_modules/svelte-realtime/src/client/misc.js';
/** What the plugin writes into a client module for the flag. */
const written = (p, context = CLIENT, options = {}) => p.transform.call(context, GUARD, MISC, options).code.includes(FLAG_FALSE) ? 'left out' : 'kept';

describe('missing live directory', () => {
	const plugins = [{ name: 'vite-plugin-sveltekit-compile' }];
	const warning = expect.stringContaining('Plugin loaded but no live modules found in src/live/');

	it('reports once across separate Kit 2 server and client builds', () => {
		const root = project({});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		for (const ssr of [true, false]) {
			const { p, config } = configured(root, {}, { command: 'build', config: { plugins, build: { ssr } } });
			p.buildStart(config.build.rollupOptions);
		}
		expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
	});

	it('reports once across shared Kit environments and again on the next build', () => {
		const root = project({});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { p } = configured(root, {}, { command: 'build', config: { plugins } });
		const emitFile = vi.fn();
		for (let build = 1; build <= 2; build++) {
			if (build === 2) p.config({ root }, { command: 'build' });
			for (const name of ['ssr', 'client']) p.buildStart.call({ environment: { name }, emitFile });
			expect(warn).toHaveBeenCalledTimes(build);
			expect(emitFile).toHaveBeenCalledTimes(build);
		}
		expect(warn).toHaveBeenCalledWith(warning);
	});

	it.each([['serve', plugins], ['build', []]])('keeps the warning for a custom directory in vite %s', (command, plugins) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { p } = configured(project({}), { dir: 'custom/live' }, { command, config: { plugins } });
		p.buildStart();
		p.buildStart();
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('no live modules found in custom/live/'));
	});
});

describe('when the client leaves the queue out', () => {
	const unused = { 'src/routes/+page.svelte': "<script>import { configure } from 'svelte-realtime/client'; configure({ url: '/ws' });</script>" };
	const used = { 'src/hooks.client.js': "import { configure } from 'svelte-realtime/client';\nconfigure({ offline: { queue: true } });" };

	it.each([
		['vite build', { command: 'build', mode: 'production' }],
		['vite dev', { command: 'serve' }],
		['vite dev --mode test', { command: 'serve', mode: 'test' }]
	])('leaves it out for %s when nothing configures offline', (_name, env) => {
		const { p, config } = configured(project(unused), {}, env);
		expect(written(p)).toBe('left out');
		expect(config.logger.info).not.toHaveBeenCalled();
		expect(config.define).toBeUndefined();
	});

	it.each([
		['the source configures offline', used, {}, { command: 'build' }],
		['realtime({ offline: true })', unused, { offline: true }, { command: 'build' }],
		['vite preview', unused, {}, { command: 'serve', isPreview: true }],
		['vite build --watch', unused, {}, { command: 'build', config: { build: { watch: {} } } }],
		['Vite client environment watch', unused, {}, { command: 'build', config: { environments: { client: { build: { watch: {} } } } } }],
		['dev file watching is disabled', unused, {}, { command: 'serve', config: { server: { watch: null } } }],
		['a custom build entry outside src', unused, {}, { command: 'build', config: { build: { rollupOptions: { input: 'external.js' } } } }]
	])('keeps it when %s', (_name, files, options, env) => {
		expect(written(configured(project(files), options, env).p)).toBe('kept');
	});


	it.each([2, 3])('ignores only Kit %i generated browser inputs when the app sources are scanned', version => {
		const root = mkdtempSync(join(repo, 'test', '.offline-kit-'));
		roots.push(root);
		write(root, {
			'package.json': appManifest(),
			'package-lock.json': '{}',
			...unused,
			'src/app.html': '<!doctype html>'
		});
		const kitPath = resolve(repo, 'node_modules/@sveltejs/kit');
		const kit = {
			adapter: { name: 'adapter-uws' },
			outDir: join(root, '.svelte-kit'),
			files: {
				src: join(root, 'src'),
				routes: join(root, 'src/routes'),
				appTemplate: join(root, 'src/app.html')
			}
		};
		const options = { ...(version === 2 ? { kit } : kit), extensions: ['.svelte'] };
		const setup = { name: 'vite-plugin-sveltekit-setup', api: { options } };
		const plugins = version === 2 ? [[setup, { name: 'vite-plugin-sveltekit-compile' }]] : [setup];
		const directory = version === 2 ? 'generated/client-optimized' : 'generated/build/client-optimized';
		const generated = {
			start: join(kitPath, 'src/runtime/client/entry.js'),
			...(version === 3 ? { payload: join(kitPath, 'src/runtime/client/payload.js') } : {}),
			app: join(kit.outDir, directory, 'app.js'),
			page: join(kit.outDir, directory, 'nodes/0.js')
		};
		const config = (input) => ({ plugins, build: { rollupOptions: { input } } });
		for (const command of ['build', 'serve']) {
			expect(written(configured(root, {}, { command, config: config(generated) }).p)).toBe('left out');
			expect(written(configured(root, {}, { command, config: config({ ...generated, custom: 'extra.js' }) }).p)).toBe('kept');
		}
		setup.api.options.extensions.push('.md');
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('left out');
		write(root, { 'src/routes/+page.md': '<script>\n' + OFFLINE_SETUP + '\n</script>\n# Page\n' });
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('kept');
		setup.api.options.extensions.pop();
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('left out');
		rmSync(join(root, 'src/routes/+page.md'));
		setup.api.options.extensions.push('md');
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('kept');
		setup.api.options.extensions.pop();
		(options.kit ?? options).moduleExtensions = ['.js', '.ts', '.coffee'];
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('kept');
		delete (options.kit ?? options).moduleExtensions;
		kit.files.routes = join(root, 'routes');
		expect(written(configured(root, {}, { command: 'serve', config: config(generated) }).p)).toBe('kept');
		kit.files.routes = join(root, 'src/routes');
		write(root, { 'src/app.html': '<script type="module">import "/extra.js";</script>' });
		expect(written(configured(root, {}, { command: 'build', config: config(generated) }).p)).toBe('kept');
	});

	it('reads Svelte component extensions from vite-plugin-svelte plugins and fails safe when unresolved or invalid', async () => {
		const mdPage = '<script>\n' + OFFLINE_SETUP + '\n</script>\n# Page\n';
		const withMd = project({ 'src/Page.md': mdPage });
		const withoutOffline = project({ 'src/Page.md': '# Plain\n' });
		const v5Resolved = [{ name: 'vite-plugin-svelte', api: { options: { extensions: ['.svelte', '.md'] } } }];
		const v5Default = [{ name: 'vite-plugin-svelte', api: { options: { extensions: ['.svelte'] } } }];
		const v5Unresolved = [{ name: 'vite-plugin-svelte', api: {} }];
		const v6Resolved = [{ name: 'vite-plugin-svelte' }, { name: 'vite-plugin-svelte:config', api: { options: { extensions: ['.svelte', '.md'] } } }];
		const v6Default = [{ name: 'vite-plugin-svelte' }, { name: 'vite-plugin-svelte:config', api: { options: { extensions: ['.svelte'] } } }];
		const v6Unresolved = [{ name: 'vite-plugin-svelte' }, { name: 'vite-plugin-svelte:config', api: {} }];
		const v6NullOptions = [{ name: 'vite-plugin-svelte' }, { name: 'vite-plugin-svelte:config', api: { options: null } }];
		const v6NonObjectOptions = [{ name: 'vite-plugin-svelte' }, { name: 'vite-plugin-svelte:config', api: { options: 'invalid' } }];
		const bareSvelte = [{ name: 'vite-plugin-svelte' }];

		expect(written(configured(withMd, {}, { command: 'build', config: { plugins: v5Resolved } }).p)).toBe('kept');
		expect(written(configured(withoutOffline, {}, { command: 'build', config: { plugins: v5Resolved } }).p)).toBe('left out');
		expect(written(configured(withMd, {}, { command: 'build', config: { plugins: v5Default } }).p)).toBe('left out');
		expect(written(configured(withMd, {}, { command: 'build', config: { plugins: v6Resolved } }).p)).toBe('kept');
		expect(written(configured(withoutOffline, {}, { command: 'build', config: { plugins: v6Resolved } }).p)).toBe('left out');
		expect(written(configured(withMd, {}, { command: 'build', config: { plugins: v6Default } }).p)).toBe('left out');
		for (const plugins of [v5Unresolved, v6Unresolved, v6NullOptions, v6NonObjectOptions, bareSvelte]) {
			const { p, resolved } = configured(withoutOffline, {}, { command: 'build', config: { plugins } });
			await resolved;
			expect(written(p)).toBe('kept');
		}
	});

	it('keeps it for Vitest\'s own server, but not for a Vite run that inherited its variable', () => {
		process.env.VITEST = 'true';
		try {
			for (const options of [{}, { offline: false }]) {
				const env = { command: 'serve', config: { plugins: [[{ name: 'vitest' }], { name: 'vitest:project' }] } };
				expect(written(configured(project(unused), options, env).p)).toBe('kept');
			}
			expect(written(configured(project(unused), {}, { command: 'build', config: { plugins: [{ name: 'app' }] } }).p)).toBe('left out');
		} finally {
			delete process.env.VITEST;
		}
	});

	it('leaves it out for realtime({ offline: false }) even when the source mentions offline, watch builds included', () => {
		for (const env of [{ command: 'build' }, { command: 'serve' }, { command: 'build', config: { build: { watch: {} } } }]) {
			const { p, config } = configured(project(used), { offline: false }, env);
			expect(written(p)).toBe('left out');
			expect(config.logger.info).not.toHaveBeenCalled();
		}
	});

	it('leaves the decision to the plugin when the app defines the flag itself', () => {
		for (const value of ['false', false, 'true', '!1']) {
			const define = { define: { [OFFLINE_FLAG]: value } };
			expect(written(configured(project(used), {}, { command: 'build', config: define }).p), String(value)).toBe('kept');
			expect(written(configured(project(unused), {}, { command: 'build', config: define }).p), String(value)).toBe('left out');
		}
	});

	it('rejects an offline option that is not a boolean', () => {
		expect(() => realtime({ offline: 'auto' })).toThrow(/realtime\(\{ offline \}\): must be true, false or omitted/);
	});
});

describe('how the flag reaches the client modules', () => {
	it('writes the decision into client modules and keeps the queue on the server, keeping every line and column', () => {
		const code = '// header\n' + GUARD + '\n';
		const leftOut = configured(project({}), {}, { command: 'serve' }).p;
		const kept = configured(project({ 'src/rt.js': OFFLINE_SETUP }), {}, { command: 'serve' }).p;
		for (const [p, context, options, value] of [
			[leftOut, CLIENT, {}, FLAG_FALSE],
			[leftOut, SERVER, {}, FLAG_TRUE],
			[leftOut, {}, { ssr: true }, FLAG_TRUE],
			[kept, CLIENT, {}, FLAG_TRUE]
		]) {
			const replaced = p.transform.call(context, code, '/repo/src/client/misc.js', options);
			expect(replaced.map).toBeNull();
			expect(replaced.code).toBe(code.replace(DECLARATION, ' '.repeat(DECLARATION.length)).replace('_OFFLINE_BUILD', value));
			expect(replaced.code.split('\n').map((line) => line.length)).toEqual(code.split('\n').map((line) => line.length));
			expect(new Function(replaced.code)()).toBe(value === FLAG_TRUE);
		}
		expect(leftOut.transform.call(CLIENT, 'export const x = 1;', '/repo/src/lib/x.js', {})).toBeNull();
	});

	it('inlines only the package guard and keeps identifier boundaries', () => {
		expect(_writeOfflineFlag('const a = 1;', false)).toBeNull();
		expect(_writeOfflineFlag('a(_OFFLINE_BUILD)', false)).toBeNull();
		const expressions = 'a(_OFFLINE_BUILD, object._OFFLINE_BUILD, _OFFLINE_BUILDX, $_OFFLINE_BUILD);';
		const result = _writeOfflineFlag(DECLARATION + '\n' + expressions, false);
		expect(result).toBe(' '.repeat(DECLARATION.length) + '\n' + expressions.replace('_OFFLINE_BUILD', FLAG_FALSE));
	});

	it('names exactly the client modules that read the flag', () => {
		const readers = readdirSync(join(repo, 'src/client')).filter((name) => readFileSync(join(repo, 'src/client', name), 'utf8').includes(OFFLINE_FLAG));
		expect(readers.sort()).toEqual([...OFFLINE_FLAG_FILES].sort());
	});

	it('gives rolldown a transform and preserves application options', () => {
		const rolldown = { meta: { rolldownVersion: '1.0.0' } };
		const own = { name: 'app' };
		const cases = [
			[{ rolldownOptions: { platform: 'browser', plugins: [own], transform: { target: 'es2022', define: { APP: '1' } } } }, { platform: 'browser', transform: { target: 'es2022', define: { APP: '1' } } }, [own]],
			[{ rollupOptions: { platform: 'browser' } }, { platform: 'browser' }, []],
			[{ esbuildOptions: { define: { LEGACY: '1' } } }, { transform: { define: { LEGACY: '1' } } }, []],
			[{ esbuildOptions: { define: { LEGACY: '1' } }, rolldownOptions: { transform: { define: { APP: '1' } } } }, { transform: { define: { APP: '1' } } }, []]
		];
		for (const [optimizeDeps, expected, existingPlugins] of cases) {
			const { config } = configured(project({}), {}, { command: 'serve', config: { optimizeDeps } }, rolldown);
			const { plugins, ...rest } = config.optimizeDeps.rolldownOptions;
			expect(rest).toEqual(expected);
			expect(plugins.slice(0, -1)).toEqual(existingPlugins);
			const plugin = plugins.at(-1);
			expect(plugin.name).toBe('svelte-realtime:offline-left-out');
			expect(plugin.transform(GUARD, MISC)).toContain(FLAG_FALSE);
			expect(plugin.transform(GUARD, '/app/src/client/other.js')).toBeUndefined();
		}
	});

	it('gives the esbuild optimizer a plugin that replaces the flag in the client modules', async () => {
		const own = { name: 'app', setup() {} };
		const { config } = configured(project({}), {}, { command: 'serve', config: { optimizeDeps: { esbuildOptions: { target: 'es2022', plugins: [own] } } } });
		const { plugins, ...rest } = config.optimizeDeps.esbuildOptions;
		expect(rest).toEqual({ target: 'es2022' });
		expect(plugins[0]).toBe(own);
		expect(plugins[1].name).toBe('svelte-realtime:offline-left-out');
		/** @type {Array<{ filter: RegExp, load: Function }>} */
		const loaders = [];
		plugins[1].setup({ onLoad: ({ filter }, load) => loaders.push({ filter, load }) });
		expect(loaders).toHaveLength(1);
		const [{ filter, load }] = loaders;
		for (const name of OFFLINE_FLAG_FILES) {
			const path = join(repo, 'src/client', name);
			expect(filter.test(path), name).toBe(true);
			const result = await load({ path });
			expect(result.loader).toBe('js');
			expect(result.contents).not.toContain(OFFLINE_FLAG);
			expect(result.contents).toContain(FLAG_FALSE);
			expect(result.contents.length).toBe(readFileSync(path, 'utf8').length);
		}
		expect(filter.test(join(repo, 'src/client/offline.js'))).toBe(false);
		expect(filter.test(join(repo, 'src/client.js'))).toBe(false);
	});

	it('leaves the optimizer alone for builds and when the queue stays', () => {
		for (const [files, env] of [[{}, { command: 'build' }], [{ 'src/rt.js': OFFLINE_SETUP }, { command: 'serve' }]]) {
			const { config } = configured(project(files), {}, env, { meta: { rolldownVersion: '1.0.0' } });
			expect(config.optimizeDeps).toBeUndefined();
		}
	});
});

describe('resolved Vite browser builds', () => {
	const configureOffline = "import { configure } from 'svelte-realtime/client'; configure({ offline: { queue: true } });";
	const includesQueue = (code) => /function _drainOfflineQueue\b|\.beforeReplay\b/.test(code);
	const configFor = root => ({
		root,
		configFile: false,
		logLevel: 'silent',
		resolve: { alias: { 'svelte-realtime/client': join(repo, 'src/client.js') } },
		plugins: [realtime({ typedImports: false, devtools: false })]
	});
	it.each([
		['package', '@rt', '@rt', 'svelte-realtime/client'],
		['file', '@rt', '@rt', join(repo, 'src/client.js')],
		['extensionless', '@rt', '@rt', join(repo, 'src/client')],
		['prefix', '@rt/client.js', '@rt', join(repo, 'src')],
		['pattern', '@rt/client', /^@rt\/(.+)$/, join(repo, 'src/$1.js')],
		['package pattern', '@rt/client', /^@rt\/(.+)$/, 'svelte-realtime/$1'],
		['trim prefix', '~svelte-realtime/client', /^~(.+)$/, '$1'],
		['project prefix', '@rt/src/client.js', '@rt', repo],
		['disabled', '@rt', '@rt', join(repo, 'src/client.js')]
	])('respects a client alias in the browser build (%s)', async (form, id, find, replacement) => {
		const root = project({
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': configureOffline.replace('svelte-realtime/client', id)
		});
		const config = configFor(root);
		const link = join(root, 'node_modules/svelte-realtime');
		mkdirSync(dirname(link));
		symlinkSync(repo, link, 'junction');
		try {
			config.resolve.alias = [{ find, replacement }];
			if (form === 'disabled') config.plugins = [realtime({ typedImports: false, devtools: false, offline: false })];
			const output = await build({ ...config, build: { minify: false, write: false, target: 'esnext' } });
			expect([output].flat().flatMap(result => result.output)
				.some(chunk => chunk.type === 'chunk' && includesQueue(chunk.code))).toBe(form !== 'disabled');
		} finally {
			unlinkSync(link);
		}
	});

	it.each([
		['namespace export', "import { client } from './api.js';", "export * as client from 'svelte-realtime/client';"],
		['template import', "const client = await import(`svelte-realtime/client`);", '']
	])('retains replay when a %s supplies the client', async (_form, load, api) => {
		const root = project({
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/api.js': api,
			'src/main.js': load + 'const offline = { queue: true }; client.configure({ /* replay */ offline });'
		});
		const output = await build({ ...configFor(root), build: { minify: false, write: false, target: 'esnext' } });
		expect([output].flat().flatMap(result => result.output)
			.some(chunk => chunk.type === 'chunk' && includesQueue(chunk.code))).toBe(true);
	});

	it.each([
		['inline import', "<button onclick={async () => (await import('svelte-realtime/client')).configure({ url: '/handler-test', get offline() { return { maxQueue: 10 }; } })}>Start</button>", true],
		['known options', "<script>import { configure } from 'svelte-realtime/client'; function start() { configure({ url: '/handler-test' }); }</script><button onclick={start}>Start</button>", false]
	])('builds a Svelte event handler with replay only when needed (%s)', async (_form, component, expected) => {
		const root = mkdtempSync(join(repo, 'test', '.offline-app-'));
		roots.push(root);
		write(root, {
			'package.json': appManifest(),
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': "import { mount } from 'svelte'; import App from './App.svelte'; mount(App, { target: document.body });",
			'src/App.svelte': component
		});
		const config = configFor(root);
		config.plugins.push({
			name: 'compile-component',
			transform(source, id) {
				if (id.endsWith('.svelte')) return compile(source, { filename: id, generate: 'client' }).js;
			}
		});
		const output = await build({ ...config, build: { minify: false, write: false, target: 'esnext' } });
		const chunks = [output].flat().flatMap(result => result.output).filter(item => item.type === 'chunk');
		expect(chunks.some(chunk => chunk.code.includes('/handler-test'))).toBe(true);
		expect(chunks.some(chunk => includesQueue(chunk.code))).toBe(expected);
	});

	const mdsvexLikePreprocessor = (extensions) => ({
		name: 'mdsvex-like',
		markup({ content, filename }) {
			if (!filename || !extensions.some((ext) => filename.endsWith(ext))) return;
			const scripts = [];
			const body = content
				.replace(/^---[\s\S]*?---\r?\n/, '')
				.replace(/<script[\s\S]*?<\/script>/g, (block) => {
					scripts.push(block);
					return '';
				})
				.replace(/<style[\s\S]*?<\/style>/g, '')
				.trim();
			const html = body ? `<p>${body.replace(/[<>&{}]/g, '')}</p>` : '';
			return { code: scripts.join('\n') + '\n' + html };
		}
	});

	it.each([
		['inline extensions, offline enabled', 'inline', ['.svelte', '.md'], 'src/Page.md', '---\ntitle: Offline\n---\n# Offline\n\n<script>\n' + "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/md-offline-test', offline: { queue: true } });\n</script>\n", true],
		['inline extensions, known options only', 'inline', ['.svelte', '.md'], 'src/Page.md', '# No offline\n\n<script lang="ts">\n' + "import { configure } from 'svelte-realtime/client';\nconst url: string = '/md-offline-test';\nconfigure({ url });\n</script>\n", false],
		['svelte.config.js extensions (svelte before realtime)', 'config-before', ['.svelte', '.md'], 'src/Page.md', '# Config\n\n<script>\n' + "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/md-offline-test', offline: { queue: true } });\n</script>\n", true],
		['svelte.config.js extensions (realtime before svelte)', 'config-after', ['.svelte', '.md'], 'src/Page.md', '# Config\n\n<script>\n' + "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/md-offline-test', offline: { queue: true } });\n</script>\n", true],
		['compound .svelte.md extension with offline enabled', 'inline', ['.svelte', '.svelte.md'], 'src/Page.svelte.md', '# Compound\n\n<script>\n' + "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/md-offline-test', offline: { queue: true } });\n</script>\n", true],
		['compound .svelte.md extension skips plain .md docs', 'inline', ['.svelte', '.svelte.md'], 'src/Page.svelte.md', '# Compound\n\n<script>\n' + "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/md-offline-test' });\n</script>\n", false]
	])('builds a preprocessed markdown Svelte page with replay only when needed (%s)', async (_label, mode, extensions, entryFile, pageSource, expected) => {
		const root = mkdtempSync(join(repo, 'test', '.offline-md-'));
		roots.push(root);
		const extraExts = extensions.filter((ext) => ext !== '.svelte');
		const files = {
			'package.json': JSON.stringify({ name: 'app', type: 'module', devDependencies: { 'svelte-realtime': '*' } }),
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': `import { mount } from 'svelte'; import Page from './${entryFile.slice(4)}'; mount(Page, { target: document.body });`,
			[entryFile]: pageSource
		};
		if (extensions.includes('.svelte.md')) {
			files['src/docs/README.md'] = '# Docs\n\n```js\n' + OFFLINE_SETUP + '\n```\n';
		}
		if (mode === 'config-before' || mode === 'config-after') {
			files['svelte.config.js'] = [
				'export default {',
				`\textensions: ${JSON.stringify(extensions)},`,
				'\tpreprocess: [{',
				'\t\tmarkup({ content, filename }) {',
				'\t\t\tif (!filename || !filename.endsWith(".md")) return;',
				'\t\t\tconst scripts = [];',
				'\t\t\tcontent.replace(/<script[\\s\\S]*?<\\/script>/g, (b) => { scripts.push(b); return ""; });',
				'\t\t\treturn { code: scripts.join("\\n") + "\\n<p>md</p>" };',
				'\t\t}',
				'\t}]',
				'};'
			].join('\n');
		}
		write(root, files);
		const sveltePlugin = mode === 'inline'
			? svelte({ configFile: false, extensions, preprocess: [mdsvexLikePreprocessor(extraExts)] })
			: svelte();
		const config = configFor(root);
		config.plugins = mode === 'config-after'
			? [...config.plugins, sveltePlugin]
			: [sveltePlugin, ...config.plugins];
		const output = await build({ ...config, build: { minify: false, write: false, target: 'esnext' } });
		const chunks = [output].flat().flatMap(result => result.output).filter(item => item.type === 'chunk');
		expect(chunks.some(chunk => chunk.code.includes('/md-offline-test'))).toBe(true);
		expect(chunks.some(chunk => includesQueue(chunk.code))).toBe(expected);
	});

	it.each([
		['queue in a .md page', ['.svelte', '.md'], configureOffline, true],
		['no queue in a .md page', ['.svelte', '.md'], "import { configure } from 'svelte-realtime/client';\nconfigure({ url: '/late-test' });", false],
		['queue only in plain Markdown', ['.svelte'], configureOffline, false]
	])('waits for a Svelte plugin that publishes its extensions after realtime() ran (%s)', async (_label, extensions, script, expected) => {
		const root = project({
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': (extensions.includes('.md') ? "import './Page.md'; " : '') + "import { configure } from 'svelte-realtime/client'; configure({ url: '/late-test' });",
			'src/Page.md': '# Page\n\n<script>\n' + script + '\n</script>\n'
		});
		// vite-plugin-svelte 3 to 5 sets api.options in configResolved.
		const api = {};
		const late = {
			name: 'vite-plugin-svelte', enforce: 'pre', api,
			async configResolved() { api.options = { extensions }; },
			transform: (code, id) => id.endsWith('.md') ? /<script>([\s\S]*)<\/script>/.exec(code)[1] : undefined
		};
		const config = configFor(root);
		config.plugins = [...config.plugins, late];
		const output = await build({ ...config, build: { minify: false, write: false, target: 'esnext' } });
		const chunks = [output].flat().flatMap(result => result.output).filter(item => item.type === 'chunk');
		expect(chunks.some(chunk => chunk.code.includes('/late-test'))).toBe(true);
		expect(chunks.some(chunk => includesQueue(chunk.code))).toBe(expected);
	});

	it('does not scan plain .md files when .md is not configured as a Svelte extension', async () => {
		const root = mkdtempSync(join(repo, 'test', '.offline-plain-md-'));
		roots.push(root);
		write(root, {
			'package.json': appManifest(),
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': "import { mount } from 'svelte'; import App from './App.svelte'; mount(App, { target: document.body });",
			'src/App.svelte': "<script>import { configure } from 'svelte-realtime/client'; configure({ url: '/plain-md-test' });</script><p>App</p>",
			'src/docs/offline.md': '# Docs\n\n<script>\n' + OFFLINE_SETUP + '\n</script>\n'
		});
		const config = configFor(root);
		config.plugins = [svelte({ configFile: false }), ...config.plugins];
		const output = await build({ ...config, build: { minify: false, write: false, target: 'esnext' } });
		const chunks = [output].flat().flatMap(result => result.output).filter(item => item.type === 'chunk');
		expect(chunks.some(chunk => chunk.code.includes('/plain-md-test'))).toBe(true);
		expect(chunks.some(chunk => includesQueue(chunk.code))).toBe(false);
	});

	it.each(['Vite 8 input', 'secondary HTML', 'late config hook'])('retains the queue for a configured browser entry (%s)', async (form) => {
		const root = project({
			'secondary.js': configureOffline,
			'src/secondary.html': '<script type="module">' + configureOffline + '</script>'
		});
		const config = configFor(root);
		config.build = { minify: false, write: false };
		if (form === 'Vite 8 input') {
			config.input = join(root, 'secondary.js');
		} else if (form === 'secondary HTML') {
			config.build.rollupOptions = { input: join(root, 'src/secondary.html') };
		} else {
			config.plugins.push({
				name: 'second-browser-entry',
				config: { order: 'post', handler: () => ({ build: { rollupOptions: { input: join(root, 'secondary.js') } } }) }
			});
		}
		const output = await build(config);
		expect([output].flat().flatMap(result => result.output)
			.some(chunk => chunk.type === 'chunk' && includesQueue(chunk.code))).toBe(true);
	});

	it('keeps replay in a client environment watch rebuild that adds offline configuration', async () => {
		const root = project({
			'index.html': '<script type="module" src="/src/main.js"></script>',
			'src/main.js': 'export {};'
		});
		const watcher = await build({
			...configFor(root),
			build: { minify: false },
			environments: { client: { build: { watch: {} } } }
		});
		let timeout;
		try {
			await new Promise((resolve, reject) => {
				let completed = 0;
				timeout = setTimeout(() => reject(new Error('Timed out waiting for Vite watch rebuild')), 10000);
				watcher.on('event', event => {
					if (event.code === 'ERROR') reject(event.error);
					if (event.code !== 'END') return;
					if (++completed === 2) resolve();
					else {
						try { write(root, { 'src/main.js': configureOffline }); }
						catch (err) { reject(err); }
					}
				});
			});
			const assets = join(root, 'dist/assets');
			expect(readdirSync(assets).some(file => file.endsWith('.js') && includesQueue(readFileSync(join(assets, file), 'utf8')))).toBe(true);
		} finally {
			clearTimeout(timeout);
			await watcher.close();
		}
	}, 15000);
});

describe('a dev server following the project', () => {
	/**
	 * A dev server whose plugin scanned `files`, with a watcher the test
	 * drives. A restart replaces the watcher, as Vite's does.
	 */
	function serve(files, { spelled, dependencies = {}, ready = false, plugins = [] } = {}) {
		const root = project(files, dependencies);
		const p = realtime({ typedImports: false, devtools: false });
		p.config({ root: spelled?.(root) ?? root, plugins }, { command: 'serve', mode: 'development' });
		p.configResolved({ root, command: 'serve', build: {}, plugins, logger: { info() {} } });
		const watcher = Object.assign(new EventEmitter(), { add: vi.fn(), _readyEmitted: ready });
		const info = vi.fn();
		const server = { httpServer: null, watcher, middlewares: { use() {} }, config: { base: '/', logger: { info } } };
		server.restart = vi.fn(async () => { server.watcher = new EventEmitter(); });
		p.configureServer(server);
		const emit = (event, path) => watcher.emit(event, join(root, path));
		return { root, server, watcher, info, emit };
	}
	const restarted = (server, times) => vi.waitFor(() => expect(server.restart).toHaveBeenCalledTimes(times));
	const settle = () => new Promise((done) => setTimeout(done, 100));

	it('restarts when a configured .md Svelte page toggles offline configuration, and ignores plain .md files', async () => {
		const mdOffline = '<script>\n' + OFFLINE_SETUP + '\n</script>\n# Page\n';
		const mdPlugins = [{ name: 'vite-plugin-svelte:config', api: { options: { extensions: ['.svelte', '.md'] } } }];
		const added = serve({ 'src/routes/+page.svelte': '<h1>App</h1>' }, { plugins: mdPlugins });
		write(added.root, { 'src/routes/+page.md': mdOffline });
		added.emit('add', 'src/routes/+page.md');
		await restarted(added.server, 1);
		expect(added.info).toHaveBeenCalledWith('[svelte-realtime] src/routes/+page.md configures the offline queue; restarting the dev server to include it.');

		const removed = serve({ 'src/routes/+page.md': mdOffline }, { plugins: mdPlugins });
		write(removed.root, { 'src/routes/+page.md': '# Plain page\n' });
		removed.emit('change', 'src/routes/+page.md');
		await restarted(removed.server, 1);
		expect(removed.info).toHaveBeenCalledWith('[svelte-realtime] src/routes/+page.md changed and no file under src/ configures the offline queue any more; restarting the dev server to leave it out.');

		const plain = serve({ 'src/routes/+page.svelte': '<h1>App</h1>' });
		write(plain.root, { 'src/docs/notes.md': mdOffline });
		plain.emit('add', 'src/docs/notes.md');
		await settle();
		expect(plain.server.restart).not.toHaveBeenCalled();
	});

	it('restarts once when a file under src/ starts configuring the queue, naming it', async () => {
		const { root, server, info, emit } = serve({ 'src/routes/+page.svelte': '<h1>App</h1>' });
		write(root, {
			'src/lib/notes.js': 'export const note = "You are offline.";',
			'other/rt.js': OFFLINE_SETUP,
			'src/lib/.rt.js': OFFLINE_SETUP,
			'src/lib/.cache/rt.js': OFFLINE_SETUP
		});
		emit('change', 'src/lib/notes.js');
		emit('add', 'other/rt.js');
		emit('add', 'src/lib/.rt.js');
		emit('add', 'src/lib/.cache/rt.js');
		write(root, { 'src/hooks.client.js': OFFLINE_SETUP });
		emit('add', 'src/hooks.client.js');
		emit('change', 'src/hooks.client.js');
		await restarted(server, 1);
		expect(info).toHaveBeenCalledTimes(1);
		expect(info).toHaveBeenCalledWith('[svelte-realtime] src/hooks.client.js configures the offline queue; restarting the dev server to include it.');
	});

	it('restarts when the last file that configured the queue stops, and not before', async () => {
		/** Apply one change, let the server read it, and require that it did not restart. */
		const step = async ({ server }, change) => {
			change();
			await settle();
			expect(server.restart).not.toHaveBeenCalled();
		};
		const first = serve({ 'src/a.js': OFFLINE_SETUP, 'src/lib/b/setup.js': OFFLINE_SETUP });
		await step(first, () => {
			write(first.root, { 'src/a.js': 'const options = await (await fetch("/settings")).json();\nconfigure(options);' });
			first.emit('change', 'src/a.js');
		});
		rmSync(join(first.root, 'src/lib/b'), { recursive: true });
		first.emit('unlinkDir', 'src/lib/b');
		await restarted(first.server, 1);
		expect(first.info).toHaveBeenCalledTimes(1);
		expect(first.info).toHaveBeenCalledWith('[svelte-realtime] src/lib/b changed and no file under src/ configures the offline queue any more; restarting the dev server to leave it out.');
		const second = serve({ 'src/a.js': OFFLINE_SETUP, 'src/b.js': OFFLINE_SETUP });
		await step(second, () => { rmSync(join(second.root, 'src/a.js')); second.emit('unlink', 'src/a.js'); });
		await step(second, () => { write(second.root, { 'src/c.js': OFFLINE_SETUP }); second.emit('add', 'src/c.js'); });
		await step(second, () => { rmSync(join(second.root, 'src/b.js')); second.emit('unlink', 'src/b.js'); });
		write(second.root, { 'src/c.js': 'export {};' });
		second.emit('change', 'src/c.js');
		await restarted(second.server, 1);
		expect(second.info).toHaveBeenCalledTimes(1);
		expect(second.info.mock.calls[0][0]).toContain('src/c.js changed');
	});

	it('detects an equal-size source replacement between configuration and watcher readiness', async () => {
		const { root, watcher, server } = serve({ 'src/a.js': 'export {};'.padEnd(OFFLINE_SETUP.length) });
		write(root, { 'replacement': OFFLINE_SETUP });
		renameSync(join(root, 'replacement'), join(root, 'src/a.js'));
		watcher.emit('ready');
		await restarted(server, 1);
	});

	it('scans again once the watcher is ready, catching changes made before it looked', async () => {
		const late = serve({ 'src/routes/+page.svelte': '<h1>App</h1>' });
		write(late.root, { 'src/hooks.client.js': OFFLINE_SETUP });
		await settle();
		expect(late.server.restart).not.toHaveBeenCalled();
		late.watcher.emit('ready');
		await restarted(late.server, 1);
		expect(late.info).toHaveBeenCalledWith('[svelte-realtime] Files changed while the dev server started; restarting it to include the offline queue.');
		// A watcher that was ready before the plugin saw it is scanned at once.
		const root = project({ 'src/a.js': OFFLINE_SETUP });
		const p = realtime({ typedImports: false, devtools: false });
		p.config({ root }, { command: 'serve', mode: 'development' });
		p.configResolved({ root, command: 'serve', build: {}, logger: { info() {} } });
		rmSync(join(root, 'src/a.js'));
		const server = { httpServer: null, watcher: Object.assign(new EventEmitter(), { _readyEmitted: true }), middlewares: { use() {} }, config: { base: '/', logger: { info() {} } } };
		server.restart = vi.fn(async () => { server.watcher = new EventEmitter(); });
		p.configureServer(server);
		await restarted(server, 1);
		// An unchanged project does not restart.
		const quiet = serve({ 'src/a.js': OFFLINE_SETUP }, { ready: true });
		await settle();
		expect(quiet.server.restart).not.toHaveBeenCalled();
	});

	it('follows the dependencies: the manifest, the workspace lockfile and a linked package', async () => {
		const setup = { 'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }), 'node_modules/setup/index.js': OFFLINE_SETUP };
		const removed = serve(setup, { dependencies: { setup: '*' } });
		write(removed.root, { 'src/a.js': OFFLINE_SETUP });
		removed.emit('add', 'src/a.js');
		rmSync(join(removed.root, 'src/a.js'));
		removed.emit('unlink', 'src/a.js');
		await settle();
		expect(removed.server.restart).not.toHaveBeenCalled();
		write(removed.root, { 'package.json': appManifest() });
		removed.emit('change', 'package.json');
		await restarted(removed.server, 1);
		expect(removed.info).toHaveBeenCalledWith('[svelte-realtime] The dependencies no longer configure the offline queue; restarting the dev server to leave it out.');

		// A workspace lockfile above the root is added to the watcher.
		const workspace = folder();
		write(workspace, { 'pnpm-lock.yaml': '', 'packages/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }), 'packages/setup/index.js': 'export {};', 'apps/web/package.json': appManifest({ setup: '*' }) });
		mkdirSync(join(workspace, 'apps/web/node_modules'));
		symlinkSync(join(workspace, 'packages/setup'), join(workspace, 'apps/web/node_modules/setup'), 'junction');
		const app = join(workspace, 'apps/web');
		const p = realtime({ typedImports: false, devtools: false });
		p.config({ root: app }, { command: 'serve', mode: 'development' });
		p.configResolved({ root: app, command: 'serve', build: {}, logger: { info() {} } });
		const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
		const server = { httpServer: null, watcher, middlewares: { use() {} }, config: { base: '/', logger: { info() {} } } };
		server.restart = vi.fn(async () => { server.watcher = new EventEmitter(); });
		p.configureServer(server);
		expect(watcher.add).toHaveBeenCalledWith(join(workspace, 'pnpm-lock.yaml'));
		// Editing the linked package to configure the queue restarts the server.
		write(workspace, { 'packages/setup/index.js': OFFLINE_SETUP });
		watcher.emit('change', join(workspace, 'packages/setup/index.js'));
		await restarted(server, 1);
	});

	it('rechecks changed manifests and newly installed nested packages at watcher readiness', async () => {
		for (const nested of [false, true]) {
			const { root, watcher, server } = serve({
				'node_modules/ui/package.json': manifest('ui', { setup: '*' }),
				'node_modules/setup/package.json': manifest('setup')
			}, { dependencies: { ui: '*' } });
			const folder = nested ? 'node_modules/ui/node_modules/setup' : 'node_modules/setup';
			write(root, {
				[folder + '/package.json']: manifest('setup', { 'svelte-realtime': '*' }),
				[folder + '/index.js']: OFFLINE_SETUP
			});
			watcher.emit('ready');
			await restarted(server, 1);
		}
	});

	it('watches a linked package when the last source match goes away', async () => {
		const dep = write(folder(), { 'package.json': manifest('setup', { 'svelte-realtime': '*' }), 'index.js': OFFLINE_SETUP });
		const root = project({ 'src/a.js': OFFLINE_SETUP }, { setup: '*' });
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(dep, join(root, 'node_modules/setup'), 'junction');
		let starts = 0;
		const server = await createServer({
			root, configFile: false, logLevel: 'silent',
			server: { middlewareMode: true, watch: { usePolling: true, interval: 25 } },
			optimizeDeps: { noDiscovery: true },
			plugins: [realtime({ typedImports: false, devtools: false }), { name: 'starts', configureServer() { starts++; } }]
		});
		const watching = name => Object.values(server.watcher.getWatched()).some(files => files.includes(name));
		try {
			await vi.waitFor(() => expect(watching('a.js')).toBe(true), { timeout: 5000 });
			expect(watching('index.js')).toBe(false);
			rmSync(join(root, 'src/a.js'));
			await vi.waitFor(() => expect(watching('index.js')).toBe(true), { timeout: 5000 });
			expect(starts).toBe(1);
			await change(server, join(dep, 'index.js'), 'export {};');
			await vi.waitFor(() => expect(starts).toBe(2), { timeout: 15000 });
			await new Promise((done) => setTimeout(done, 300));
			expect(starts).toBe(2);
		} finally {
			await server.close();
			unlinkSync(join(root, 'node_modules/setup'));
		}
	}, 30000);

	it('does not restart while a dependency keeps the queue', async () => {
		const { root, server, emit } = serve({ 'node_modules/setup/package.json': manifest('setup', { 'svelte-realtime': '*' }), 'node_modules/setup/index.js': OFFLINE_SETUP }, { dependencies: { setup: '*' } });
		write(root, { 'src/a.js': OFFLINE_SETUP });
		emit('add', 'src/a.js');
		write(root, { 'src/a.js': '' });
		emit('change', 'src/a.js');
		rmSync(join(root, 'src/a.js'));
		emit('unlink', 'src/a.js');
		await new Promise((done) => setTimeout(done, 200));
		expect(server.restart).not.toHaveBeenCalled();
	});

	it('reads a file again while a write leaves it empty', async () => {
		const { root, server, emit } = serve({});
		write(root, { 'src/a.js': '' });
		emit('change', 'src/a.js');
		setTimeout(() => write(root, { 'src/a.js': OFFLINE_SETUP }), 30);
		await restarted(server, 1);
	});

	it('follows a project opened through a link, whichever spelling the watcher reports', async () => {
		const linkParent = folder();
		for (const reportLinked of [false, true]) {
			const link = join(linkParent, 'linked-' + reportLinked);
			const { root, server, watcher, emit } = serve({}, { spelled: (real) => { symlinkSync(real, link, 'junction'); return link; } });
			write(root, { 'src/a.js': OFFLINE_SETUP });
			if (reportLinked) watcher.emit('add', join(link, 'src/a.js'));
			else emit('add', 'src/a.js');
			await restarted(server, 1);
		}
	});

	it('keeps the running server and tries again when Vite cannot restart it', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { root, server, watcher, emit } = serve({});
		// Vite logs a failed restart and keeps the running server and watcher.
		server.restart.mockImplementationOnce(async () => {});
		write(root, { 'src/a.js': OFFLINE_SETUP });
		emit('add', 'src/a.js');
		await restarted(server, 1);
		await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[svelte-realtime] Could not restart the dev server after an offline queue change:', 'Vite kept the running server; see its error above.'));
		expect(server.watcher).toBe(watcher);
		emit('change', 'src/a.js');
		await restarted(server, 2);
		// A restart that rejects is handled the same way.
		const rejected = serve({});
		rejected.server.restart.mockRejectedValueOnce(new Error('port in use'));
		write(rejected.root, { 'src/a.js': OFFLINE_SETUP });
		rejected.emit('add', 'src/a.js');
		await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[svelte-realtime] Could not restart the dev server after an offline queue change:', expect.any(Error)));
		rejected.emit('change', 'src/a.js');
		await restarted(rejected.server, 2);
	});

	it('does not follow the project when the app chose either way', async () => {
		for (const offline of [true, false]) {
			const root = project({});
			const p = realtime({ typedImports: false, devtools: false, offline });
			p.config({ root }, { command: 'serve', mode: 'development' });
			p.configResolved({ root, command: 'serve', build: {}, logger: { info() {} } });
			const watcher = new EventEmitter();
			const server = { httpServer: null, watcher, middlewares: { use() {} }, config: { base: '/', logger: { info() {} } }, restart: vi.fn() };
			p.configureServer(server);
			write(root, { 'src/hooks.client.js': OFFLINE_SETUP });
			watcher.emit('change', join(root, 'src/hooks.client.js'));
			watcher.emit('ready');
			await new Promise((done) => setTimeout(done, 50));
			expect(server.restart).not.toHaveBeenCalled();
		}
	});

	it('serves the client without the queue, then with it after a real restart', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const root = project({ 'src/routes/+page.svelte': '<h1>App</h1>', 'src/hooks.client.js': 'export {};', 'index.html': '<!doctype html>' });
		let starts = 0;
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, watch: { usePolling: true, interval: 25 } },
			optimizeDeps: { noDiscovery: true, include: [] },
			plugins: [realtime({ typedImports: false, devtools: false }), { name: 'starts', configureServer() { starts++; } }]
		});
		const misc = join(repo, 'src/client/misc.js');
		const source = readFileSync(misc, 'utf8');
		// The plugin as the server currently runs it, for the client environment.
		const transformed = () => {
			const plugin = server.config.plugins.find((candidate) => candidate.name === 'svelte-realtime');
			return plugin.transform.call({ environment: server.environments.client }, source, misc, {}).code;
		};
		try {
			expect(transformed()).toContain(FLAG_FALSE);
			// Wait until Vite has registered this file with its real watcher.
			await vi.waitFor(() => expect(Object.values(server.watcher.getWatched()).some((files) => files.includes('hooks.client.js'))).toBe(true), { timeout: 5000, interval: 25 });
			await change(server, join(root, 'src/hooks.client.js'), OFFLINE_SETUP);
			await vi.waitFor(() => expect(starts).toBe(2), { timeout: 15000, interval: 50 });
			expect(transformed()).toContain(FLAG_TRUE);
		} finally {
			await server.close();
		}
	}, 30000);
});
