// On the server the import from $live/... hands out no live function: it would
// run without ctx, middleware and guard. The pages below are compiled by Svelte
// and rendered in a Node process of their own, because one mistake here is an
// unhandled rejection that ends the server.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from 'svelte/compiler';
import { build } from 'vite';
import realtime from '../src/vite.js';
import { _generateSsrStubs } from '../src/vite/codegen-ssr.js';
import { _generateServerCalls, _serverVariant } from '../src/vite/codegen-server-calls.js';
import { SERVER_CALLS_PUBLIC_ID } from '../src/vite/constants.js';
import { removeFixture } from './process-fixtures.js';

const KINDS = {
	aLive: 'live(run)',
	aPublic: 'live.public(run)',
	aValidated: 'live.validated({ safeParse: (data) => ({ success: true, data }) }, run)',
	aLock: "live.lock('key', run)",
	anIdempotent: "live.idempotent({ keyFrom: () => 'key' }, run)",
	aRateLimit: 'live.rateLimit({ points: 5, window: 1000 }, run)',
	aVolatile: 'live.volatile(run)',
	aBreaker: 'live.breaker({ breaker: { isOpen: () => false, success() {}, failure() {} } }, run)',
	aScoped: 'live.scoped(() => true, run)',
	aDeprecated: "live.deprecate(live(run), { message: 'old' })",
	aBinary: 'live.binary(run)',
	anUpload: 'live.upload(run)'
};
const LIVE = `import { live } from 'svelte-realtime/server';
const run = async (ctx) => { console.log('HANDLER RAN'); return 'SECRET'; };
${Object.entries(KINDS).map(([name, code]) => `export const ${name} = ${code};`).join('\n')}
export const refuse = live(run);
export const call = live(run);
export const list = live(run);
export const feed = live.stream('feed', async () => ['row']);
export const nightly = live.cron('0 0 * * *', 'nightly', async () => 1);
export const LIMIT = 7;
export const helper = () => 'helped';
`;

/** Pages that reach for a live function while they render. */
const PAGES = {
	Bare: '<script>import { list } from "$live/x"; list();</script>page',
	Then: '<script>import { list } from "$live/x"; let text = $state("waiting"); list().then((x) => text = x);</script>{text}',
	Function: '<script>import { list } from "$live/x"; let text = $state("waiting"); async function go() { text = await list(); } go();</script>{text}',
	Later: '<script>import { list } from "$live/x"; let text = $state("waiting"); async function go() { await null; text = await list(); } go();</script>{text}',
	Await: '<script>import { list } from "$live/x";</script>{#await list()}waiting{:then text}{text}{:catch}failed{/await}',
	Members: '<script>import { list, aBinary, anUpload } from "$live/x"; const quick = list.with({ timeout: 10 }); quick(); list.fresh(); list.send(); list.fireAndForget(); list.createOptimistic({}, [], () => {}); aBinary(); anUpload();</script>page'
};
const ASYNC_PAGES = {
	Top: '<script>import { list } from "$live/x"; const text = await list();</script>{text}',
	Expression: '<script>import { list } from "$live/x";</script>{await list()}',
	Pending: '<script>import { list } from "$live/x";</script><svelte:boundary>{await list()}{#snippet pending()}waiting{/snippet}</svelte:boundary>',
	Slow: '<script>import { list } from "$live/x"; let text = $state("waiting"); async function go() { text = await list(); } go(); await new Promise((r) => setTimeout(r, 300));</script>{text}'
};

let root;
beforeAll(() => {
	root = mkdtempSync(resolve('test/__ssr-calls-'));
	writeFileSync(join(root, 'x.js'), LIVE);
});
afterAll(() => removeFixture(root, '__ssr-calls-', resolve('test')));

/** Run `body` in a Node process that has the generated module as `x`. */
function node(name, asyncRender, pages, body, from = 'component') {
	const source = join(root, 'x.js');
	const generate = (kind) => _generateSsrStubs(source, 'x', 'src/live', kind).replace(JSON.stringify(source.replaceAll('\\', '/')), "'./x.js'")
		.replace('"$live/x"', "'./shared.mjs'").replace(SERVER_CALLS_PUBLIC_ID, './calls.mjs');
	const generated = generate(from);
	writeFileSync(join(root, 'shared.mjs'), generate(''));
	writeFileSync(join(root, 'calls.mjs'), _generateServerCalls(null));
	writeFileSync(join(root, name + '-live.mjs'), generated);
	for (const [page, text] of Object.entries(pages)) {
		const { js } = compile(text, { filename: page + '.svelte', generate: 'server', ...(asyncRender ? { experimental: { async: true } } : {}) });
		writeFileSync(join(root, name + page + '.mjs'), js.code.replaceAll('$live/x', './' + name + '-live.mjs'));
	}
	const main = join(root, name + '.mjs');
	writeFileSync(main, `import { render } from 'svelte/server';
import * as x from './${name}-live.mjs';
${Object.keys(pages).map((page) => `import ${page} from './${name}${page}.mjs';`).join('\n')}
const pages = { ${Object.keys(pages).join(', ')} };
const clean = (html) => html.replace(/<!--[\\s\\S]*?-->/g, '');
const result = {};
${body}
await new Promise((done) => setTimeout(done, 100));
console.log('RESULT ' + JSON.stringify(result));
`);
	const { status, stdout, stderr } = spawnSync(process.execPath, [main], { encoding: 'utf8', timeout: 30_000 });
	const line = stdout.split('\n').find((text) => text.startsWith('RESULT '));
	expect(status, stderr).toBe(0);
	expect(stdout).not.toContain('HANDLER RAN');
	return { result: JSON.parse(line.slice(7)), stderr };
}

describe('a live function in server code', () => {
	it('refuses every kind of call and names the function', () => {
		const { result, stderr } = node('server', false, {}, `
			for (const name of ${JSON.stringify([...Object.keys(KINDS), 'refuse', 'call'])}) {
				result[name] = await x[name]({ user: { role: 'admin' } }).then(() => 'ran', (error) => error.message);
			}
			x.list(7);
			result.members = await Promise.all([x.list.with({ timeout: 1 })(1), x.list.fresh(1), x.list.createOptimistic({}, [], () => {}), x.list.createOptimistic({}, () => {})(1)].map((call) => call.then(() => 'ran', () => 'refused')));
			const lines = [];
			const error = console.error;
			console.error = (line) => lines.push(line);
			result.sent = [x.list.send(1), x.list.fireAndForget(1), x.list.with({ timeout: 1 }).send(1)].map(String);
			console.error = error;
			result.lines = lines.map((line) => line.split(',')[0]);
			result.plain = [x.LIMIT, x.helper(), typeof x.nightly, typeof x.feed.load];
		`, 'server');
		for (const name of [...Object.keys(KINDS), 'refuse', 'call']) expect(result[name]).toMatch(new RegExp(`^\\[svelte-realtime\\] 'x/${name}' was called on the server`));
		expect(result.members).toEqual(['refused', 'refused', 'refused', 'refused']);
		// Nobody waits for these, so the log is the only place that can tell.
		expect(result.sent).toEqual(['undefined', 'undefined', 'undefined']);
		expect(result.lines).toEqual(Array(3).fill("[svelte-realtime] 'x/list' was called on the server"));
		expect(result.plain).toEqual([7, 'helped', 'function', 'function']);
		expect(stderr).toContain("'x/list' was called on the server");
	});

	it('leaves a call open that may belong to a render, when nothing can tell', () => {
		const { result, stderr } = node('unknown', false, {}, `
			x.refuse.send(1);
			result.answer = await Promise.race([x.list().catch(() => 'refused'), new Promise((done) => setTimeout(done, 200, 'open'))]);
		`, '');
		expect(result.answer).toBe('open');
		expect(stderr).toContain("'x/refuse' was called while the server rendered or loaded a page");
		expect(stderr).toContain("'x/list' was called while the server rendered or loaded a page");
	});

	it('renders pages in their waiting state and keeps the process alive', () => {
		const { result, stderr } = node('sync', false, PAGES, 'for (const [name, page] of Object.entries(pages)) result[name] = clean(render(page).body);');
		expect(result).toEqual({ Bare: 'page', Then: 'waiting', Function: 'waiting', Later: 'waiting', Await: 'waiting', Members: 'page' });
		expect(stderr.match(/'x\/\w+' was called while the server rendered or loaded a page/g)).toEqual(["'x/list'", "'x/aBinary'", "'x/anUpload'"].map((name) => name + ' was called while the server rendered or loaded a page'));
	});

	it('leaves an async render that waits for a call open, and other pages alone', () => {
		const { result } = node('async', true, { ...PAGES, ...ASYNC_PAGES }, `
			await Promise.all(Object.entries(pages).map(async ([name, page]) => {
				result[name] = await Promise.race([render(page).then((html) => clean(html.body)), new Promise((done) => setTimeout(done, 2000, 'open'))]);
			}));
		`);
		expect(result).toEqual({
			Bare: 'page', Then: 'waiting', Function: 'waiting', Later: 'waiting', Await: 'waiting', Members: 'page',
			Top: 'open', Expression: 'open', Pending: 'waiting', Slow: 'waiting'
		});
	}, 30_000);
});

it('names a live file that imports a live function through $live, at the build and at the call', async () => {
	const app = join(root, 'app');
	const files = {
		'orders.js': LIVE,
		'admin/shop.js': `import { live } from 'svelte-realtime/server';
import { feed, LIMIT, list as rows, aLive } from '$live/orders';
import { call } from '../orders.js';
// import { refuse } from '$live/orders';
export const limited = live.rateLimit({ points: LIMIT, window: 1000 }, rows);
export const direct = live(aLive);
export const byPath = live.rateLimit({ points: 5, window: 1000 }, call);
export const all = live(async (ctx) => feed.load(ctx.platform));
`
	};
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(app, 'src/live/admin'), { recursive: true });
		writeFileSync(join(app, 'src/live', name), text);
	}
	writeFileSync(join(app, 'src/hooks.ws.js'), "export { message } from 'svelte-realtime/server';\n");
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	let lines;
	try {
		await build({ root: app, configFile: false, logLevel: 'silent', plugins: [realtime({ typedImports: false, devtools: false })], build: { ssr: true } });
		lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('imports'));
	} finally { warn.mockRestore(); }
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("src/live/admin/shop.js imports 'aLive', 'list' from '$live/orders'");
	expect(lines[0]).toContain("Import it by its path: '../orders.js'");

	const { stderr } = node('live', false, {}, 'await x.list().catch(() => {});', 'live');
	expect(stderr).toMatch(/'x\/list' was called on the server.*In another live file, import it by its path/);
});

it.each([
	['C:/app/src/routes/+page.svelte', '?component'],
	['/app/src/routes/+page.svelte?svelte&type=script', '?component'],
	['/app/src/routes/a/+page.js', '?server'],
	['/app/src/routes/a/+page.server.ts', '?server'],
	['/app/src/routes/+layout.ts', '?server'],
	['/app/src/routes/api/+server.js', '?server'],
	['C:\\app\\src\\hooks.server.js', '?server'],
	['/app/src/routes/list.remote.js', '?server'],
	['/app/src/lib/server/orders.js', '?server'],
	['/app/src/live/orders.js', '?live'],
	['/app/src/live/admin/orders.server.js', '?live'],
	['/app/src/hooks.ws.ts', '?server'],
	['/app/src/lib/hooks.js', ''],
	['/app/src/hooks.svelte.js', ''],
	['/app/src/lib/ui/lib/server/api.js', ''],
	['/srv/lib/server/packages/ui/api.js', ''],
	['/app/src/lib/store.svelte.js', ''],
	['\0live:orders', ''],
	[undefined, '']
])('knows from the importer whether a call belongs to a render: %s', (importer, expected) => {
	expect(_serverVariant(importer, '/app/src', '/app/src/live')).toBe(expected);
});

it('does not need what SvelteKit may take out of its request store', async () => {
	// A helper's call after an `await`, with the store or its flag gone.
	const load = async (kit) => {
		const code = _generateServerCalls({ major: 9, minor: 0 }).replace("'svelte'", "'./no-context.mjs'").replace('@sveltejs/kit/internal/server', './' + kit + '.mjs');
		writeFileSync(join(root, 'no-context.mjs'), "export const getAllContexts = () => { throw new Error('outside'); };\n");
		writeFileSync(join(root, 'none.mjs'), 'export const other = 1;\n');
		writeFileSync(join(root, 'no-flag.mjs'), "export const try_get_request_store = () => ({ event: { route: { id: '/a' } }, state: {} });\n");
		writeFileSync(join(root, 'no-request.mjs'), 'export const try_get_request_store = () => null;\n');
		writeFileSync(join(root, 'flag.mjs'), "export const try_get_request_store = () => ({ event: { route: { id: '/a' } }, state: { is_in_render: false } });\n");
		writeFileSync(join(root, 'uses-' + kit + '.mjs'), code);
		const { refuse } = await import(/* @vite-ignore */ pathToFileURL(join(root, 'uses-' + kit + '.mjs')).href);
		const answer = (from) => Promise.race([refuse('x/list', from)().catch(() => 'refused'), new Promise((done) => setTimeout(done, 50, 'open'))]);
		return [await answer(''), await answer('server')];
	};
	expect(await load('none')).toEqual(['open', 'refused']);
	expect(await load('no-flag')).toEqual(['open', 'refused']);
	// SvelteKit loads the modules of a page outside a request.
	expect(await load('no-request')).toEqual(['open', 'refused']);
	expect(await load('flag')).toEqual(['refused', 'refused']);
});

it.each([
	['no SvelteKit', null, false],
	['SvelteKit 2.55', { major: 2, minor: 55 }, false],
	['SvelteKit 2.56', { major: 2, minor: 56 }, true],
	['SvelteKit 3', { major: 3, minor: 0 }, true]
])('reads the request store only where it says whether a page renders: %s', (_, kit, expected) => {
	expect(_generateServerCalls(kit).includes('@sveltejs/kit/internal/server')).toBe(expected);
});
