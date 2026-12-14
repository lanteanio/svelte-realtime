import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchSelectedBrowser } from './helpers/playwright-browser.js';
import { compile } from 'svelte/compiler';
import { rolldown } from 'rolldown';

let browser;
beforeAll(async () => { browser = await launchSelectedBrowser(); });
afterAll(async () => { await browser?.close(); });

async function component(runes, controlsOnly) {
	const source = `<script>
		import { posts } from '$live/feed';
		async function loadNext() {
			await posts.loadMore();
		}
		${runes ? `
		const more = $derived(posts.hasMore);
		$effect(() => { window.cursor = posts.cursor; });
		` : ''}
	</script>
	${controlsOnly ? '' : `{#each posts.current as post (post.id)}
		<p>{post.title}</p>
	{/each}`}
	{#if posts.hasMore}
		<button onclick={loadNext}>Load more</button>
	{/if}
	<output>{posts.cursor}</output>
	${runes ? '<span>{String(more)}</span>' : ''}
	<button onclick={() => posts.undo()} disabled={!posts.canUndo}>Undo</button>
	<button onclick={() => posts.redo()} disabled={!posts.canRedo}>Redo</button>`;
	const compiled = compile(source, { filename: 'Feed.svelte', generate: 'client', runes });
	const modules = new Map([
		['$live/feed', `import { configure, __stream } from 'svelte-realtime/client';
			window.connect = () => configure({ url: 'ws://localhost/feed', resumeGraceMs: 0 });
			export const posts = window.posts = __stream('feed/posts', { merge: 'crud' });
			posts.enableHistory();`],
		['Feed.svelte', compiled.js.code],
		['entry', `import { mount, unmount } from 'svelte';
			import Feed from 'Feed.svelte';
			window.start = () => {
				const app = mount(Feed, { target: document.body });
				window.stopFeed = () => unmount(app);
			};`]
	]);
	const bundle = await rolldown({
		input: 'entry', platform: 'browser',
		resolve: { conditionNames: ['browser', 'import', 'default'] },
		plugins: [{
			name: 'stream-controls',
			resolveId: id => modules.has(id) ? id : null,
			load: id => modules.get(id)
		}]
	});
	try {
		return (await bundle.generate({ format: 'esm' })).output[0].code;
	} finally {
		await bundle.close();
	}
}

for (const runes of [undefined, true]) {
	it.each([
		{ name: 'cold', loaded: false },
		{ name: 'loaded before mount', loaded: true },
		{ name: 'controls alone', controlsOnly: true }
	])(`updates stream controls in ${runes ? 'runes' : 'default'} mode ($name)`, async ({ loaded, controlsOnly }) => {
		const page = await browser.newPage();
		try {
			page.setDefaultTimeout(5000);
			await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!DOCTYPE html><body></body>' }));
			const requests = [];
			const releases = [];
			let socket;
			await page.routeWebSocket('**/*', ws => {
				socket = ws;
				ws.onMessage(raw => {
					const frame = JSON.parse(raw);
					for (const request of frame.batch ?? [frame]) {
						if (request.rpc === 'feed/posts') requests.push(request);
						if (request.type === 'unsubscribe') releases.push(request.topic);
					}
				});
			});
			await page.goto('http://localhost/');
			await page.addScriptTag({ content: await component(runes, controlsOnly), type: 'module' });
			await page.waitForFunction(() => Boolean(window.posts));
			expect(await page.evaluate(() => [posts.hasMore, posts.cursor, posts.canUndo, posts.canRedo])).toEqual([false, null, false, false]);
			await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
			expect(Boolean(socket)).toBe(false);
			await page.evaluate(() => { connect(); });
			if (controlsOnly) {
				await expect.poll(() => Boolean(socket)).toBe(true);
				await page.evaluate(() => {
					window.retains = 0;
					const subscribe = posts.subscribe;
					posts.subscribe = fn => {
						const stop = subscribe(fn);
						window.retains++;
						return () => { window.retains--; stop(); };
					};
					return [posts.hasMore, posts.cursor, posts.canUndo, posts.canRedo];
				});
				expect(await page.evaluate(() => window.retains)).toBe(0);
				expect(requests).toEqual([]);
			}
			if (loaded) await page.evaluate(() => { window.release = posts.subscribe(() => {}); });
			else await page.evaluate(() => start());

			const more = page.getByRole('button', { name: 'Load more' });
			const undo = page.getByRole('button', { name: 'Undo' });
			const redo = page.getByRole('button', { name: 'Redo' });
			async function reply(id, pagination) {
				await expect.poll(() => requests.length, { timeout: 5000 }).toBe(1);
				const request = requests.shift();
				socket.send(JSON.stringify({ topic: '__rpc', event: request.id, data: {
					ok: true, topic: 'feed-posts', data: [{ id, title: 'Post ' + id }], ...pagination
				} }));
				return request;
			}
			expect(await more.count()).toBe(0);
			await reply(1, { hasMore: true, cursor: 'next' });
			if (loaded) {
				await page.waitForFunction(() => posts.hasMore);
				await page.evaluate(() => { start(); release(); });
			}
			if (controlsOnly) await more.waitFor();
			else await page.locator('p').first().waitFor();
			expect(await more.count()).toBe(1);
			expect(await page.locator('output').textContent()).toBe('next');
			if (runes) {
				expect(await page.locator('span').textContent()).toBe('true');
				expect(await page.evaluate(() => window.cursor)).toBe('next');
			}
			if (controlsOnly) {
				expect(await page.evaluate(() => window.retains)).toBe(1);
				socket.send(JSON.stringify({ topic: 'feed-posts', event: 'created', data: { id: 2, title: 'Post 2' } }));
				await expect.poll(() => undo.isEnabled()).toBe(true);
				await page.evaluate(() => stopFeed());
				await expect.poll(() => releases).toEqual(['feed-posts']);
				expect(await page.evaluate(() => window.retains)).toBe(0);
				expect(await page.evaluate(() => [posts.hasMore, posts.cursor, posts.canUndo, posts.canRedo])).toEqual([false, null, false, false]);
				expect(requests).toEqual([]);
				return;
			}
			await more.click();
			expect((await reply(2, { hasMore: false })).cursor).toBe('next');
			await page.locator('p').nth(1).waitFor();
			expect(await more.count()).toBe(0);
			expect(await page.locator('output').textContent()).toBe('');
			if (runes) {
				expect(await page.locator('span').textContent()).toBe('false');
				expect(await page.evaluate(() => window.cursor)).toBeNull();
			}

			// A paused change becomes undoable without publishing another value.
			await page.evaluate(() => { posts.pauseHistory(); posts.optimistic('created', { id: 3, title: 'New' }); });
			expect(await undo.isDisabled()).toBe(true);
			await page.evaluate(() => posts.resumeHistory());
			expect(await undo.isEnabled()).toBe(true);
			await undo.click();
			expect(await undo.isDisabled()).toBe(true);
			expect(await redo.isEnabled()).toBe(true);
			await redo.click();
			expect(await redo.isDisabled()).toBe(true);

			const gap = () => socket.send(JSON.stringify({ topic: 'feed-posts', event: '__realtime.gap', sourceGap: true, data: { source: 'test' } }));
			gap();
			await reply(4, { hasMore: true, cursor: 'new' });
			await page.getByText('Post 4').waitFor();
			expect(await more.count()).toBe(1);
			expect(await page.locator('output').textContent()).toBe('new');

			// A gap retires the cursor immediately, while the old rows stay visible.
			gap();
			await more.waitFor({ state: 'detached' });
			expect(await page.getByText('Post 4').isVisible()).toBe(true);
			expect(await page.locator('output').textContent()).toBe('');
			await reply(5, { hasMore: true, cursor: 'last' });
			await page.getByText('Post 5').waitFor();
			expect(await more.count()).toBe(1);
			await page.evaluate(() => stopFeed());
			await page.waitForFunction(() => posts.current === undefined);
			expect(await page.evaluate(() => [posts.hasMore, posts.cursor, posts.canUndo, posts.canRedo])).toEqual([false, null, false, false]);
		} finally {
			await page.close();
		}
	}, 15000);
}
