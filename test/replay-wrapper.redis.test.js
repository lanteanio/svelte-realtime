// The replay wrapper printed in docs/delta-sync.md, taken from the page as it
// is, on a real server with a real Redis: a client that was away gets every
// event it missed, like in an app without a wrapper.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { WRAPPED_FOR_REPLAY, createMessage, live, realtime, setOperationalEventSink, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

const url = process.env.REDIS_URL;

function documentedWrapper() {
	const page = readFileSync(new URL('../docs/delta-sync.md', import.meta.url), 'utf8');
	const [, code] = page.match(/## Keep your own replay wrapper[\s\S]*?```js\r?\n([\s\S]*?)```/);
	const body = code.replace(/^import .*$/m, '').replace('export function', 'function');
	return new Function('WRAPPED_FOR_REPLAY', body + '\nreturn wrapWithReplay;')(WRAPPED_FOR_REPLAY);
}

async function connect(wsUrl) {
	const socket = new WebSocket(wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		frames.push(...(frame.type === 'batch' ? frame.events : [frame]));
	});
	await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
	onTestFinished(() => socket.close());
	let serial = 0;
	return {
		socket, frames,
		async call(rpc, extra = {}) {
			const id = 'c' + ++serial;
			socket.send(JSON.stringify({ rpc, id, args: [], ...extra }));
			const reply = () => frames.find(frame => frame.topic === '__rpc' && frame.event === id && typeof frame.data?.ok === 'boolean')?.data;
			await vi.waitFor(() => expect(reply()).toMatchObject({ ok: true }), { timeout: 5000 });
			return reply();
		},
		received: () => frames.filter(frame => frame.topic === 'news').map(frame => frame.data.id)
	};
}

it.skipIf(!url).each(['no wrapper', 'the documented wrapper'])('replays what a client missed with %s', async kind => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const { createReplay } = await import('svelte-adapter-uws-extensions/redis/replay');
	const redis = createRedisClient({ url, keyPrefix: 'rt-wrapper-' + randomUUID() + ':', autoShutdown: false });
	const replay = createReplay(redis, { size: 50 });
	const diagnostics = [];
	onTestFinished(setOperationalEventSink(({ severity, event }) => {
		if (severity !== 'info') diagnostics.push({ severity, event });
	}));
	const hooks = realtime();
	const message = kind === 'no wrapper' ? hooks.message : createMessage({ platform: documentedWrapper() });
	const rows = [{ id: 0 }];
	__register('news/list', live.stream('news', () => rows, { merge: 'crud', key: 'id', replay: true }));
	__register('news/first', live(ctx => { ctx.publish('news', 'created', { id: 1 }); }));
	__register('news/more', live(ctx => {
		ctx.publish('news', 'created', { id: 2 }, { seq: false });
		ctx.batch([{ topic: 'news', event: 'created', data: { id: 3 } }, { topic: 'news', event: 'created', data: { id: 4 } }]);
		ctx.publishBatched([{ topic: 'news', event: 'created', data: { id: 5 } }], { compress: true });
		ctx.publish('news', 'created', { id: 6 }, { compress: true });
	}));
	const server = await createTestServer({ handler: {
		...hooks, message,
		upgrade: () => ({ id: 'reader' }),
		init(ctx) { ctx.platform.replay = replay; return hooks.init(ctx); }
	} });
	onTestFinished(async () => {
		await server.close();
		_prepareHmr();
		_resetLifecycle();
		await replay.clear();
		replay.destroy();
		await redis.quit();
	});
	const startup = replay.tellsLostEvents === true ? [] : [{ severity: 'warn', event: 'replay.buffer.silent' }];
	expect(diagnostics).toEqual(startup);
	const [page, writer] = [await connect(server.wsUrl), await connect(server.wsUrl)];
	expect((await page.call('news/list', { stream: true })).data).toEqual([{ id: 0 }]);
	await writer.call('news/list', { stream: true });
	await writer.call('news/first');
	await vi.waitFor(() => expect(page.received()).toEqual([1]));
	const { seq } = page.frames.find(frame => frame.topic === 'news');
	const epoch = await replay.currentEpoch('news');
	page.socket.close();

	await writer.call('news/more');
	await vi.waitFor(() => expect(writer.received()).toEqual([1, 2, 3, 4, 5, 6]));
	const back = await connect(server.wsUrl);
	const answer = await back.call('news/list', { stream: true, seq, epoch });
	expect(answer.replay).toBe(true);
	expect(answer.data.map(event => event.data.id)).toEqual([2, 3, 4, 5, 6]);
	expect(diagnostics).toEqual(startup);
}, 20000);
