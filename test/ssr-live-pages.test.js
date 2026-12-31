// Pages that call a live function while SvelteKit renders them, in a built app
// and in vite dev. None of them may run the handler or end the server: every
// case is followed by a second visitor.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, removeFixture } from './process-fixtures.js';

const VITE = resolve('node_modules/vite/bin/vite.js');
const LIST = "import { list } from '$live/orders';";
const page = (body, markup = '{text}') => `<script>${LIST} let text = $state('waiting'); ${body}</script><p>${markup}</p>`;

const APP = {
	'package.json': '{"type":"module"}',
	'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
export default {
	server: { fs: { strict: false } },
	plugins: [sveltekit({ adapter: adapter({ websocket: true }), compilerOptions: { experimental: { async: ASYNC } } }), uws(), realtime({ typedImports: false, devtools: false })]
};
`,
	'src/app.html': '<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>',
	'src/hooks.ws.js': "import { realtime } from 'svelte-realtime/server';\nexport const { init, open, message, close, unsubscribe, shutdown } = realtime();\n",
	'src/live/orders.js': "import { live } from 'svelte-realtime/server';\nexport const list = live.public(async () => { console.log('HANDLER RAN'); return ['SECRET']; });\nexport const feed = live.stream('feed', async () => [], { public: true });\n",
	// Two live files that need each other. The route is the first that loads them.
	'src/live/boards.js': "import { live } from 'svelte-realtime/server';\nimport { MAX_CARDS } from '$live/cards';\nexport const MAX_BOARDS = 3;\nexport const isMember = () => true;\nexport const create = live(async (ctx, n) => n <= MAX_CARDS);\n",
	'src/live/cards.js': "import { live } from 'svelte-realtime/server';\nimport { MAX_BOARDS, isMember } from '$live/boards';\nexport const MAX_CARDS = 5;\nexport const move = live(async (ctx, n) => n <= MAX_BOARDS);\nexport const limits = () => MAX_BOARDS + ' ' + typeof isMember;\n",
	'src/routes/cycle/+server.js': "import { MAX_BOARDS } from '$live/boards';\nimport { limits } from '../../live/cards.js';\nexport const GET = () => new Response(MAX_BOARDS === 3 && limits() === '3 function' ? 'loaded' : 'waiting: ' + MAX_BOARDS + ' ' + limits());\n",
	// A helper that a component and a load share.
	'src/lib/api.js': `${LIST}\nexport async function first() { await null; return (await list())[0]; }\n`,
	// A module that makes the call while it is loaded, before any request reaches it.
	'src/lib/cache.svelte.js': `${LIST}\nexport const cache = $state({ text: 'waiting' });\nlist().then((rows) => { cache.text = rows[0]; });\n`,
	'src/routes/+page.svelte': 'front page',
	'src/routes/then/+page.svelte': page('list().then((rows) => text = rows[0]);'),
	'src/routes/later/+page.svelte': page('async function go() { await Promise.resolve(); text = (await list())[0]; } go();'),
	'src/routes/shared/+page.svelte': `<script>import { first } from '../../lib/api.js'; let text = $state('waiting'); async function go() { await null; text = await first(); } go();</script>{text}`,
	'src/routes/loaded/+page.svelte': "<script>import { cache } from '../../lib/cache.svelte.js';</script>{cache.text}",
	'src/routes/each/+page.svelte': `<script>${LIST}</script>{#await list()}waiting{:then rows}{rows[0]}{/await}`,
	'src/routes/load/+page.js': `${LIST}\nexport const load = async () => { await null; return { rows: await list() }; };\n`,
	'src/routes/load/+page.svelte': 'loaded',
	'src/routes/load-shared/+page.server.js': "import { first } from '../../lib/api.js';\nexport const load = async () => ({ row: await first() });\n",
	'src/routes/load-shared/+page.svelte': 'loaded',
	// A stream is the key of a Map that a component, a load and a helper share.
	'src/lib/labels.js': "import { feed } from '$live/orders';\nexport const labels = new Map([[feed, 'loaded']]);\n",
	'src/routes/label/+page.server.js': "import { feed } from '$live/orders';\nimport { labels } from '../../lib/labels.js';\nexport const load = () => ({ text: labels.get(feed).toUpperCase() });\n",
	'src/routes/label/+page.svelte': "<script>import { feed } from '$live/orders'; import { labels } from '../../lib/labels.js';</script>{labels.get(feed)}",
	'src/routes/api/+server.js': `${LIST}\nexport const GET = async () => { await null; return new Response((await list())[0]); };\n`
};
const ASYNC_APP = {
	// The rest of the page takes longer than any timer would wait for the call.
	'src/routes/slow/+page.svelte': page("list().then((rows) => text = rows[0]); await new Promise((done) => setTimeout(done, 5500));"),
	'src/routes/boundary/+page.svelte': `<script>${LIST}</script><svelte:boundary>{(await list())[0]}{#snippet pending()}waiting{/snippet}</svelte:boundary>`,
	'src/routes/top/+page.svelte': page('text = (await list())[0];')
};

async function freePort() {
	const server = createServer().listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();
	await new Promise((done) => server.close(done));
	return port;
}

describe.each([['without experimental.async', false], ['with experimental.async', true]])('%s', (_, async) => {
	let root;
	beforeAll(() => {
		root = mkdtempSync(resolve('test/__ssr-pages-'));
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(resolve('.'), join(root, 'node_modules/svelte-realtime'), 'junction');
		for (const [name, text] of Object.entries({ ...APP, ...(async ? ASYNC_APP : {}) })) {
			mkdirSync(dirname(join(root, name)), { recursive: true });
			writeFileSync(join(root, name), text.replace('ASYNC', String(async)));
		}
	});
	afterAll(() => {
		unlinkSync(join(root, 'node_modules/svelte-realtime'));
		removeFixture(root, '__ssr-pages-', resolve('test'));
	});

	it.each(['a built app', 'vite dev'])('no page runs the handler or ends the server: %s', async (mode) => {
		const port = await freePort();
		const built = mode === 'a built app';
		const env = { ...process.env, NODE_ENV: undefined, VITEST: undefined, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}` };
		if (built) execFileSync(process.execPath, [VITE, 'build'], { cwd: root, env, stdio: 'pipe', timeout: 90_000 });
		const child = spawn(process.execPath, built ? ['build'] : [VITE, 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: root, env, windowsHide: true });
		const ended = once(child, 'exit');
		let log = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
		// vite dev prints file paths on its error page, so the texts must not be
		// names of folders above the app.
		const visit = async (path, timeout = 20_000) => {
			const answer = await fetch(env.ORIGIN + path, { signal: AbortSignal.timeout(timeout) });
			return `${answer.status} ${(await answer.text()).match(/waiting|front page|loaded|SECRET/)?.[0] ?? ''}`.trim();
		};
		try {
			// Only the first request can meet the two files half loaded.
			let first;
			await expect.poll(async () => (first = await visit('/cycle').catch(() => log)), { timeout: 30_000, interval: 100 }).toMatch(/^200/);
			expect(first).toBe('200 loaded');
			expect(await visit('/'), log).toBe('200 front page');
			const cases = { '/then': '200 waiting', '/later': '200 waiting', '/shared': '200 waiting', '/loaded': '200 waiting', '/each': '200 waiting', '/label': '200 loaded', '/load': '500', '/load-shared': '500', '/api': '500', ...(async ? { '/slow': '200 waiting', '/boundary': '200 waiting' } : {}) };
			for (const [path, expected] of Object.entries(cases)) {
				expect([path, ...await Promise.all([visit(path), visit(path)])], log).toEqual([path, expected, expected]);
				expect(await visit('/'), log).toBe('200 front page');
			}
			if (async) {
				// Nothing can render this page. It must not take the others with it.
				await expect(visit('/top', 1000)).rejects.toThrow(/timeout/);
				expect(await visit('/'), log).toBe('200 front page');
			}
			// One line for each page, however often it is visited.
			for (const path of ['/then', '/later', '/shared', '/each', ...(async ? ['/slow', '/top'] : [])]) {
				expect(log.split(`'orders/list' was called while the server rendered ${path},`), path).toHaveLength(2);
			}
			expect(log).toContain("'orders/list' was called while the server rendered or loaded a page,");
			expect(log).toContain("'orders/list' was called on the server");
			expect(log).not.toContain('HANDLER RAN');
			expect(child.exitCode).toBeNull();
		} finally {
			child.kill('SIGKILL'); // A stop would wait for the visitor of /top.
			await ended;
		}
	}, 180_000);
});
