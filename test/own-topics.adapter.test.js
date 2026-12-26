// A page that subscribes to a topic itself, without a stream. The server refuses
// it by default, the guide prints the hook that lets it in, and development says
// so once.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'vite';
import { createTestServer } from 'svelte-adapter-uws/testing';
import realtimePlugin from '../src/vite.js';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { state } from '../src/server/state.js';
import { _noticeOwnTopics, _ownTopicImport, _resetOwnTopicNotice } from '../src/vite/own-topics.js';

const guide = readFileSync(new URL('../docs/0.6-upgrade.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const printed = /### Topics that a page subscribes to itself[\s\S]*?```js\n([\s\S]*?)```/.exec(guide)[1];

let server;
afterEach(async () => { await server?.close(); server = undefined; state.authorizeWireSubscribe = true; _prepareHmr(); _resetLifecycle(); });

/** @param {any} hooks */
async function start(hooks) {
	__register('shop/news', live.stream('news', async () => [{ id: 1 }], { merge: 'crud', key: 'id' }));
	__register('shop/orders', live.stream((ctx) => 'orders:' + ctx.user.id, async (ctx) => [{ id: ctx.user.id }], { merge: 'crud', key: 'id' }));
	server = await createTestServer({ handler: { ...hooks, upgrade: ({ url }) => ({ id: new URL(url, 'http://x').searchParams.get('user') }) } });
}

/** @param {string} user */
async function visit(user) {
	const socket = new WebSocket(server.wsUrl + '?user=' + user), frames = [];
	socket.onmessage = ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); };
	await new Promise((done) => { socket.onopen = done; });
	let ref = 0;
	return {
		subscribe: async (topic) => {
			const id = ++ref;
			socket.send(JSON.stringify({ type: 'subscribe', topic, ref: id }));
			const answer = () => frames.find((frame) => frame.ref === id && /^subscribe/.test(frame.type));
			await expect.poll(answer).toBeDefined();
			return answer().reason ?? answer().type;
		},
		read: async (rpc) => {
			const id = 'c' + ++ref;
			socket.send(JSON.stringify({ rpc, id, args: [], stream: true }));
			const answer = () => frames.find((frame) => frame.topic === '__rpc' && frame.event === id)?.data;
			await expect.poll(answer).toBeDefined();
			return answer().ok ? 'ok' : answer().code;
		}
	};
}

it('refuses it by default, also when the subscribe hook allows it', async () => {
	await start(realtime({ subscribe: () => true }));
	const page = await visit('ann');
	expect(await page.subscribe('lobby')).toBe('FORBIDDEN');
	expect(await page.read('shop/news')).toBe('ok');
});

it('works with the hook that the guide prints, and nobody else gets a personal topic', async () => {
	const body = printed.replace(/^import .*$/m, '').replace(/export const (\{[^}]*\}) = realtime\(/, 'return realtime(');
	const hooks = new Function('realtime', body)(realtime);
	await start(hooks);
	const page = await visit('ann');
	expect(await page.subscribe('lobby')).toBe('subscribed');
	expect(await page.subscribe('admin-feed')).toBe('FORBIDDEN');
	expect(await page.subscribe('orders:bob')).toBe('FORBIDDEN');
	// The hook allows documents, which only the server can join.
	expect(await page.subscribe('__crdt:paper')).toBe('INVALID_TOPIC');
	expect(await hooks.subscribe({ getUserData: () => ({ id: 'ann' }) }, '__crdt:paper', { platform: server.platform })).toBe(true);
	expect(await page.read('shop/news')).toBe('ok');
	expect(await page.read('shop/orders')).toBe('ok');
});

describe('the line in the log of a development server', () => {
	it.each([
		["import { on } from 'svelte-adapter-uws/client';", 'on()'],
		['import { status, crud as list } from "svelte-adapter-uws/client";', 'crud()'],
		["import { presence } from 'svelte-adapter-uws/plugins/presence/client';", 'the presence plugin of the adapter'],
		["import { status, ready } from 'svelte-adapter-uws/client';", null],
		["// import { on } from 'svelte-adapter-uws/client';", null],
		["import { messages } from '$live/chat';", null]
	])('%s', (code, way) => { expect(_ownTopicImport(code)).toBe(way); });

	it('names the file and the switch once, and stays quiet once the switch is set', async () => {
		_resetOwnTopicNotice();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const code = "import { on } from 'svelte-adapter-uws/client';";
		await _noticeOwnTopics(code, 'src/routes/+page.svelte', async () => false);
		expect(warn).not.toHaveBeenCalled();
		for (const file of ['src/routes/+page.svelte', 'src/routes/b/+page.svelte']) await _noticeOwnTopics(code, file, async () => true);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0][0]).toMatch(/src\/routes\/\+page\.svelte uses on\(\).*FORBIDDEN.*authorizeWireSubscribe: false.*refuses all others/);
		warn.mockRestore();
	});

	it('comes when a page of the app is served, and not for the server or a build', async () => {
		_resetOwnTopicNotice();
		const root = mkdtempSync(resolve('test/__own-topics-'));
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const lines = () => warn.mock.calls.filter(([line]) => String(line).includes('uses crud()')).length;
		let vite;
		try {
			mkdirSync(join(root, 'src/live'), { recursive: true });
			writeFileSync(join(root, 'src/page.js'), "import { crud } from 'svelte-adapter-uws/client';\nexport const list = crud('lobby');\n");
			vite = await createServer({ root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true },
				plugins: [realtimePlugin({ typedImports: false, devtools: false })] });
			await vite.transformRequest('/src/page.js', { ssr: true });
			await new Promise((done) => setTimeout(done, 50));
			expect(lines()).toBe(0);
			await vite.transformRequest('/src/page.js');
			await expect.poll(lines).toBe(1);
			expect(warn.mock.calls.map(([line]) => String(line)).join()).toContain('src/page.js uses crud()');
		} finally {
			await vite?.close();
			warn.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
