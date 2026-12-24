// On the server the import from $live/... hands out no live function: it would
// run without ctx, middleware and guard. The pages below are compiled by Svelte
// and rendered in a Node process of their own, because one mistake here is an
// unhandled rejection that ends the server.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compile } from 'svelte/compiler';
import { _generateSsrStubs } from '../src/vite/codegen-ssr.js';
import { _svelteAsync } from '../src/vite/offline-flag.js';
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
function node(name, asyncRender, pages, body) {
	const source = join(root, 'x.js');
	const generated = _generateSsrStubs(source, 'x', 'src/live', asyncRender).replace(JSON.stringify(source.replaceAll('\\', '/')), "'./x.js'");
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
			x.list.send(1);
			x.list.fireAndForget(1);
			result.plain = [x.LIMIT, x.helper(), typeof x.nightly, typeof x.feed.load];
		`);
		for (const name of [...Object.keys(KINDS), 'refuse', 'call']) expect(result[name]).toMatch(new RegExp(`^\\[svelte-realtime\\] 'x/${name}' was called on the server`));
		expect(result.members).toEqual(['refused', 'refused', 'refused', 'refused']);
		expect(result.plain).toEqual([7, 'helped', 'function', 'function']);
		expect(stderr).toContain("'x/list' was called on the server");
	});

	it('renders pages in their waiting state and keeps the process alive', () => {
		const { result, stderr } = node('sync', false, PAGES, 'for (const [name, page] of Object.entries(pages)) result[name] = clean(render(page).body);');
		expect(result).toEqual({ Bare: 'page', Then: 'waiting', Function: 'waiting', Await: 'waiting', Members: 'page' });
		expect(stderr).toBe('');
	});

	it('ends an async render that waits for a call, and leaves other pages alone', () => {
		const { result } = node('async', true, { ...PAGES, ...ASYNC_PAGES }, `
			await Promise.all(Object.entries(pages).map(async ([name, page]) => {
				try { result[name] = clean((await render(page)).body); } catch (error) { result[name] = error.message.slice(0, 57); }
			}));
		`);
		const refused = "[svelte-realtime] 'x/list' was called on the server, wher";
		expect(result).toEqual({
			Bare: 'page', Then: 'waiting', Function: 'waiting', Await: 'waiting', Members: 'page',
			Top: refused, Expression: refused, Pending: 'waiting', Slow: 'waiting'
		});
	}, 30_000);
});

it.each([
	['SvelteKit 3', [{ name: 'vite-plugin-sveltekit-setup', api: { options: { compilerOptions: { experimental: { async: true } } } } }], true],
	['vite-plugin-svelte', [{ name: 'vite-plugin-svelte', api: { options: { compilerOptions: { experimental: { async: true } } } } }], true],
	['no option', [{ name: 'vite-plugin-svelte', api: { options: { compilerOptions: {} } } }], false],
	['no Svelte plugin', [{ name: 'other' }], false]
])('reads from the plugins whether components may await: %s', (_, plugins, expected) => {
	expect(_svelteAsync(plugins)).toBe(expected);
});
