import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _unregisterForTest, _resetLifecycle } from '../src/server.js';
import { _topicWsCounts } from '../src/server/state.js';

// What an unsubscribe hook is told about the sockets that are left, on the real
// adapter: an app stops its upstream feed at zero.

const TOPIC = 'feed:leave';
const sockets = [], servers = [];
/** Gets the answer to the next subscribe, when set. */
let park = null;

async function start(register) {
	const rt = realtime(), byName = new Map();
	const server = await createTestServer({ handler: {
		...rt,
		upgrade: (req) => ({ id: new URL(req.url, 'http://x').searchParams.get('id') }),
		message(ws, ctx) {
			const { platform } = ctx;
			byName.set(ws.getUserData().id, { ws, platform });
			return rt.message(ws, { ...ctx, platform: { __proto__: platform, subscribe: (...args) => new Promise((resolve) => {
				platform.subscribe(...args).then((reply) => { if (park) park(() => resolve(reply)); else resolve(reply); });
			}) } });
		}
	} });
	servers.push(server);
	register();
	return { server, leave: (name) => { const { ws, platform } = byName.get(name); platform.unsubscribe(ws, TOPIC); }, end: (name) => byName.get(name).ws.end(1000, 'bye') };
}
async function open(server, id) {
	const socket = new WebSocket(server.wsUrl + '?id=' + id), replies = new Map();
	sockets.push(socket);
	socket.onmessage = ({ data }) => { const frame = JSON.parse(data); if (frame.topic === '__rpc') replies.get(frame.event)?.(frame.data); };
	await new Promise((resolve) => { socket.onopen = resolve; });
	let n = 0;
	return (path, args = []) => new Promise((resolve) => { const rpc = id + ++n; replies.set(rpc, resolve); socket.send(JSON.stringify({ rpc: path, id: rpc, args, stream: true })); });
}
/** The next subscribe is admitted, but the server goes on only when the returned function is called. */
const hold = () => new Promise((resolve) => { park = (go) => { park = null; resolve(go); }; });
/** The turns of the microtask queue between the two, from both sides of the moment that matters. */
const TURNS = [0, 1, 2, 3, 4, 5, 6];
const idle = () => new Promise((resolve) => setTimeout(resolve, 50));

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	for (const server of servers.splice(0)) await server.close();
	for (const path of ['leave/feed', 'leave/other']) _unregisterForTest(path);
	park = null;
	_resetLifecycle();
	expect(_topicWsCounts.has(TOPIC)).toBe(false);
});

describe('sockets left when an unsubscribe hook runs', () => {
	/** An app with one upstream feed per topic. */
	function feed(onSubscribe) {
		const log = [];
		let running = false;
		__register('leave/feed', live.stream(TOPIC, () => [], {
			async onSubscribe(ctx) { await onSubscribe?.(ctx); log.push('join ' + ctx.user.id); if (!running) { running = true; log.push('start'); } },
			onUnsubscribe(ctx, _topic, remaining) { log.push('leave ' + ctx.user.id + ' ' + remaining); if (remaining === 0) { running = false; log.push(_topicWsCounts.has(TOPIC) ? 'stop with a socket there' : 'stop'); } }
		}));
		return { log, running: () => running };
	}

	it.each(['unsubscribes', 'closes'].flatMap((how) => TURNS.map((turns) => [how, turns])))('keeps the feed of a socket that joins when another one %s %i turns later', async (how, turns) => {
		let app;
		const { server, leave, end } = await start(() => { app = feed(); });
		const ann = await open(server, 'ann'), bob = await open(server, 'bob');
		await ann('leave/feed');
		const held = hold();
		const joined = bob('leave/feed');
		const go = await held;
		go();
		for (let i = 0; i < turns; i++) await null;
		const joins = _topicWsCounts.get(TOPIC).size;
		if (how === 'closes') end('ann'); else leave('ann');
		await joined;
		await idle();
		if (joins === 2) expect(app.log).toContain('leave ann 1');
		expect(app.log).not.toContain('stop with a socket there');
		expect(app.running()).toBe(true);
		expect(server.platform.subscribers(TOPIC)).toBe(1);
		end('bob');
		await idle();
		expect(app.log.slice(-2)).toEqual(['leave bob 0', 'stop']);
	});

	it('tells exactly one of several sockets that close at once that nobody is left', async () => {
		let app;
		const { server, end } = await start(() => { app = feed(); });
		for (const id of ['ann', 'bob', 'cid']) await (await open(server, id))('leave/feed');
		for (const id of ['ann', 'bob', 'cid']) end(id);
		await idle();
		expect(app.log.slice(4)).toEqual(['leave ann 2', 'leave bob 1', 'leave cid 0', 'stop']);
	});

	it.each(['ends later', 'never ends'])('stops the feed after a socket whose subscribe hook %s', async (how) => {
		let app, go;
		const { server, end } = await start(() => { app = feed((ctx) => ctx.user.id === 'ann' ? new Promise((resolve) => { go = resolve; }) : undefined); });
		(await open(server, 'ann'))('leave/feed');
		await vi.waitFor(() => expect(go).toBeDefined());
		await (await open(server, 'bob'))('leave/feed');
		end('ann');
		end('bob');
		await idle();
		expect(app.log).toEqual(['join bob', 'start', 'leave bob 0', 'stop']);
		if (how === 'ends later') {
			// The late hook starts the feed again, so its own leave has to stop it.
			go();
			await idle();
			expect(app.log.slice(4)).toEqual(['join ann', 'start', 'leave ann 0', 'stop']);
		} else {
			await (await open(server, 'cid'))('leave/feed');
			end('cid');
			await idle();
			expect(app.log.slice(4)).toEqual(['join cid', 'start', 'leave cid 0', 'stop']);
		}
	});

	it('gives all hooks of one leave the same number', async () => {
		let app;
		const { server, leave } = await start(() => { app = feed(); });
		const ann = await open(server, 'ann'), bob = await open(server, 'bob');
		await ann('leave/feed');
		await ann('leave/feed');
		await bob('leave/feed');
		leave('ann');
		await idle();
		expect(app.log.filter((line) => line.startsWith('leave'))).toEqual(['leave ann 1', 'leave ann 1']);
	});

	it('counts the other sockets when a stream fails and the socket keeps the topic through another one', async () => {
		let app;
		const seen = [];
		const { server } = await start(() => {
			app = feed();
			__register('leave/other', live.stream(TOPIC, () => { throw new Error('no data'); }, { onUnsubscribe: (_ctx, _topic, remaining) => { seen.push(remaining); } }));
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const ann = await open(server, 'ann');
		await ann('leave/feed');
		expect((await ann('leave/other')).ok).toBe(false);
		await (await open(server, 'bob'))('leave/feed');
		expect((await ann('leave/other')).ok).toBe(false);
		await idle();
		expect(seen).toEqual([0, 1]);
		expect(app.log.some((line) => line.startsWith('leave'))).toBe(false);
	});

	it.each(TURNS)('keeps a room in the lobby when somebody joins and the last one leaves %i turns later', async (turns) => {
		const room = live.room({ topic: () => TOPIC, init: () => [], enumerable: true });
		room.__setEnumId('leave/room');
		const { server, end } = await start(() => { __register('leave/feed', room.__dataStream); __register('leave/other', room.__roomsStream); });
		const ann = await open(server, 'ann'), bob = await open(server, 'bob');
		await ann('leave/feed');
		const held = hold();
		const joined = bob('leave/feed');
		const go = await held;
		go();
		for (let i = 0; i < turns; i++) await null;
		end('ann');
		await joined;
		await idle();
		expect((await bob('leave/other')).data.map(({ topic, count }) => [topic, count])).toEqual([[TOPIC, 1]]);
	});
});
