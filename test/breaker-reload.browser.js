// A page that loads its data again while a breaker is open, in a real browser
// with the Vite plugin, a real server and the generated client stubs.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createServer } from 'vite';
import svelteRealtime from '../src/vite.js';
import { launchSelectedBrowser } from './helpers/playwright-browser.js';

const shop = globalThis.__breakerReload = { open: false, extra: false };
let vite, adapter, browser, origin, liveDir;
const source = path => fileURLToPath(new URL('../src/' + path, import.meta.url));

beforeAll(async () => {
	liveDir = mkdtempSync(join(tmpdir(), 'realtime-breaker-reload-'));
	writeFileSync(join(liveDir, 'shop.js'), `import { live } from 'svelte-realtime/server';
		const shop = globalThis.__breakerReload, breaker = { isOpen: () => shop.open };
		const rows = () => [1, 2, 3, 4].concat(shop.extra ? [5] : []).map(id => ({ id }));
		export const list = live.stream('list', live.breaker({ breaker, fallback: [] }, async () => rows()), { merge: 'crud' });
		export const paged = live.stream('paged', live.breaker({ breaker, fallback: [] }, async ctx => ctx.cursor === 'next'
			? { data: [{ id: 9 }], hasMore: false, cursor: null }
			: { data: rows(), hasMore: true, cursor: 'next' }), { merge: 'crud' });
	`);
	const component = (code, name) => compile(code, { filename: 'generated/' + name, generate: 'client', dev: true }).js.code;
	const modules = {
		'virtual:page': component(`<script>
			import { list, paged } from '$live/shop';
			let { data } = $props();
			const rows = $derived(list.hydrate(data.list)), page = $derived(paged.hydrate(data.paged.data));
		</script>
		<p id="list">{(rows.current ?? []).map(row => row.id).join()}</p>
		<p id="paged">{(page.current ?? []).map(row => row.id).join()} {paged.hasMore}</p>
		<button onclick={() => paged.loadMore()}>More</button>`, 'Page.svelte'),
		'virtual:app': component(`<script>
			import Page from 'virtual:page';
			import { onMount } from 'svelte';
			import { configure, resumeOnline, simulateOffline } from 'svelte-realtime/client';
			let data = $state.raw(null), here = $state(true);
			const load = async () => { data = await (await fetch('/data')).json(); };
			onMount(() => {
				configure({ onConnect: load });
				load();
				window.steps = {
					reload: load,
					reconnect: () => { simulateOffline(); resumeOnline(); },
					leave: () => { here = false; },
					back: async () => { await load(); here = true; }
				};
			});
		</script>
		{#if here && data}<Page {data} />{/if}`, 'App.svelte')
	};
	vite = await createServer({
		configFile: false, logLevel: 'silent', root: fileURLToPath(new URL('..', import.meta.url)),
		server: { host: '127.0.0.1', port: 0, watch: null },
		resolve: { alias: [{ find: /^svelte-realtime\/server$/, replacement: source('server.js') }, { find: /^svelte-realtime\/client$/, replacement: source('client.js') }] },
		optimizeDeps: { noDiscovery: true, include: ['svelte', 'svelte/store', 'svelte/internal/client', 'svelte/internal/disclose-version', 'svelte-adapter-uws/client'] },
		plugins: [svelteRealtime({ dir: liveDir, devtools: false, typedImports: false }), {
			name: 'breaker-reload-fixture',
			configureServer(server) {
				server.middlewares.use(async (req, res, next) => {
					if (req.url === '/data') {
						const { __directCall } = await vite.ssrLoadModule('svelte-realtime/server');
						const load = path => __directCall(path, [], adapter.platform, {});
						const list = await load('shop/list'), paged = await load('shop/paged');
						res.setHeader('Content-Type', 'application/json');
						res.end(JSON.stringify({ list, paged: { data: paged.data } }));
					} else if (req.url === '/') {
						res.setHeader('Content-Type', 'text/html');
						res.end('<!doctype html><main></main><script type="module" src="/entry.js"></script>');
					} else next();
				});
			},
			resolveId: id => (id === '/entry.js' || modules[id] ? '\0' + id : null),
			load(id) {
				if (id === '\0/entry.js') return `import { configure } from 'svelte-realtime/client';
					configure({ url: ${JSON.stringify(adapter.wsUrl)} });
					const { mount } = await import('svelte'), { default: App } = await import('virtual:app');
					mount(App, { target: document.querySelector('main') });`;
				return id[0] === '\0' ? modules[id.slice(1)] : null;
			}
		}]
	});
	const server = await vite.ssrLoadModule('svelte-realtime/server');
	await vite.ssrLoadModule('/@svelte-realtime-registry');
	adapter = await createTestServer({ handler: server.realtime() });
	await vite.listen();
	origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
	browser = await launchSelectedBrowser();
}, 60000);
afterAll(async () => {
	await browser?.close();
	await vite?.close();
	await adapter?.close();
	rmSync(liveDir, { recursive: true, force: true });
	delete globalThis.__breakerReload;
});
beforeEach(() => { shop.open = shop.extra = false; });

const read = page => page.evaluate(() => ['list', 'paged'].map(id => document.getElementById(id)?.textContent).join(' / '));
/** Every text the page shows from now on. */
const watch = page => page.evaluate(() => {
	window.seen = [];
	new MutationObserver(() => { window.seen.push(document.getElementById('list')?.textContent); }).observe(document.body, { subtree: true, childList: true, characterData: true });
});

it.each([
	['load() runs again', page => page.evaluate(() => steps.reload())],
	['the user leaves the page and comes back', async page => { await page.evaluate(() => steps.leave()); await page.waitForTimeout(200); await page.evaluate(() => steps.back()); }],
	['onConnect loads after a reconnect', page => page.evaluate(() => steps.reconnect())]
])('keeps the rows and the place in the list during an outage: %s', async (_name, act) => {
	const page = await browser.newPage();
	try {
		await page.goto(origin);
		await expect.poll(() => read(page), { timeout: 10000 }).toBe('1,2,3,4 / 1,2,3,4 true');
		await page.waitForTimeout(300);
		await watch(page);
		shop.open = true;
		await act(page);
		// The fallback shows for one round trip, then the rows are back.
		await expect.poll(() => page.evaluate(() => seen.includes('')), { timeout: 10000 }).toBe(true);
		await expect.poll(() => read(page), { timeout: 10000 }).toBe('1,2,3,4 / 1,2,3,4 true');
		await page.waitForTimeout(300);
		expect(await read(page)).toBe('1,2,3,4 / 1,2,3,4 true');
		// The current rows come by themselves once the breaker has closed.
		shop.extra = true;
		shop.open = false;
		await expect.poll(() => read(page), { timeout: 20000 }).toBe('1,2,3,4,5 / 1,2,3,4,5 true');
		await page.getByRole('button', { name: 'More' }).click();
		await expect.poll(() => read(page), { timeout: 10000 }).toBe('1,2,3,4,5 / 1,2,3,4,5,9 false');
	} finally {
		await page.close();
	}
}, 60000);

it('shows the fallback on a first visit during an outage and the rows after it', async () => {
	const page = await browser.newPage();
	try {
		shop.open = true;
		await page.goto(origin);
		await expect.poll(() => read(page), { timeout: 10000 }).toBe(' /  false');
		await page.waitForTimeout(300);
		expect(await read(page)).toBe(' /  false');
		shop.open = false;
		await expect.poll(() => read(page), { timeout: 20000 }).toBe('1,2,3,4 / 1,2,3,4 true');
	} finally {
		await page.close();
	}
}, 60000);
