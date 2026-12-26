import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { __register, _prepareHmr, live, realtime, setBus } from '../src/server.js';
import { clear, receive, stop } from './helpers/replica-process.mjs';

const url = process.env.REDIS_URL;
const replica = new URL('./helpers/page-replica.mjs', import.meta.url);
const wait = { timeout: 5000, interval: 20 };
const sockets = [];

async function page(wsUrl) {
	const socket = new WebSocket(wsUrl);
	sockets.push(socket);
	const frames = [];
	socket.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		for (const entry of frame.events ?? [frame]) frames.push({ topic: frame.topic, ...entry });
	};
	await once(socket, 'open');
	async function call(rpc, args, stream = false) {
		const id = randomUUID();
		socket.send(JSON.stringify({ rpc, args, stream, id }));
		await expect.poll(() => frames.some(frame => frame.topic === '__rpc' && frame.event === id && 'ok' in frame.data), wait).toBe(true);
		return frames.findLast(frame => frame.event === id).data;
	}
	return {
		socket, call,
		open: (rpc, ...args) => call(rpc, args, true),
		leave: topic => socket.send(JSON.stringify({ type: 'unsubscribe', topic })),
		got: (topic, event = 'created') => frames.filter(frame => frame.topic === topic && frame.event === event).map(frame => frame.data)
	};
}

afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close();
});

describe.skipIf(!url)('pages of two servers', () => {
	const workers = [];
	let name, redis;

	async function start(kind, wiring) {
		name = 'pages-' + randomUUID();
		redis = createRedisClient({ url, autoShutdown: false });
		for (let i = 0; i < 2; i++) workers.push(fork(replica, [kind, name + ':', wiring], { execArgv: [], windowsHide: true }));
		return Promise.all(workers.map(receive));
	}
	const followers = async topic => Number((await redis.redis.pubsub('SHARDNUMSUB', name + ':' + topic))[1]);

	afterEach(async () => {
		await Promise.all(workers.splice(0).map(stop));
		await redis?.quit();
		await clear(name);
	});

	for (const [kind, wiring] of [['pubsub', 'factory'], ['sharded', 'factory'], ['sharded', 'manual']]) {
		it(`reaches streams and rooms of both servers once (${kind}, ${wiring})`, async () => {
			const urls = await start(kind, wiring);
			const pages = await Promise.all(urls.map(page));
			for (const visitor of pages) {
				expect(await visitor.open('shop/orders', 'a')).toMatchObject({ ok: true });
				expect(await visitor.open('shop/table/__data', 'one')).toMatchObject({ ok: true });
				expect(await visitor.open('shop/table/__presence', 'one')).toMatchObject({ ok: true });
			}
			expect(pages[0].got('table:one:presence', 'join')).toHaveLength(1);
			for (const [i, visitor] of pages.entries()) {
				await visitor.call('shop/add', ['a', i]);
				await visitor.call('shop/table/__action/say', ['one', i]);
				for (const peer of pages) {
					const expected = pages.slice(0, i + 1).map((_, n) => n);
					await expect.poll(() => peer.got('orders:a'), wait).toEqual(expected);
					await expect.poll(() => peer.got('table:one'), wait).toEqual(expected);
				}
			}
		}, 45000);
	}

	it('joins the topic once for each server, until its last page leaves', async () => {
		const [first, second] = await start('sharded', 'factory');
		const [a, b, other] = await Promise.all([page(first), page(first), page(second)]);
		await Promise.all([a.open('shop/orders', 'x'), a.open('shop/orders', 'x'), b.open('shop/orders', 'x')]);
		expect(await followers('orders:x')).toBe(1);
		await other.open('shop/orders', 'x');
		expect(await followers('orders:x')).toBe(2);

		a.leave('orders:x');
		b.socket.close();
		await expect.poll(() => followers('orders:x'), wait).toBe(1);
		await a.open('shop/orders', 'x');
		await other.call('shop/add', ['x', 1]);
		await expect.poll(() => a.got('orders:x'), wait).toEqual([1]);
		a.socket.close();
		other.socket.close();
		await expect.poll(() => followers('orders:x'), wait).toBe(0);
	}, 45000);

	it('keeps an open page current when the server starts its bus again', async () => {
		const [first, second] = await start('sharded', 'factory');
		const [a, b] = await Promise.all([page(first), page(second)]);
		await a.open('shop/orders', 'x');
		const restarted = receive(workers[0]);
		workers[0].send({ action: 'restart' });
		expect(await restarted).toBe('restarted');
		await b.call('shop/add', ['x', 1]);
		await expect.poll(() => a.got('orders:x'), wait).toEqual([1]);
	}, 45000);
});

describe('a bus with topics to follow', () => {
	/** A bus whose answers the test gives. */
	function manualBus() {
		const asked = [], left = [];
		return {
			asked, left,
			wrap: platform => platform,
			activate() {},
			deactivate() {},
			followBatch: topics => new Promise((resolve, reject) => asked.push({ topics, resolve, reject })),
			unfollow: async topic => { left.push(topic); }
		};
	}
	async function serve(bus, handler = realtime({ bus })) {
		let loads = 0;
		__register('shop/items', live.public(live.stream('items', async () => ++loads, { merge: 'set' })));
		const server = await createTestServer({ handler });
		return { server, visitor: await page(server.wsUrl), loads: () => loads };
	}
	async function end(server) {
		await server.close();
		setBus(null);
		_prepareHmr();
	}

	it('reads the data of a page only after the bus follows its topic', async () => {
		const bus = manualBus();
		const { server, visitor, loads } = await serve(bus);
		try {
			const answer = visitor.open('shop/items');
			await expect.poll(() => bus.asked.map(ask => ask.topics), wait).toEqual([['items']]);
			expect(loads()).toBe(0);
			bus.asked[0].resolve();
			expect(await answer).toMatchObject({ ok: true, data: 1 });
			// Nothing to wait for the second time.
			expect(await (await page(server.wsUrl)).open('shop/items')).toMatchObject({ ok: true, data: 2 });
			expect(bus.asked).toHaveLength(1);
		} finally { await end(server); }
	});

	it('refuses the stream when the bus refuses its topic', async () => {
		const bus = manualBus();
		const { server, visitor, loads } = await serve(bus);
		try {
			const answer = visitor.open('shop/items');
			await expect.poll(() => bus.asked, wait).toHaveLength(1);
			bus.asked[0].reject(new Error('NOPERM private'));
			const refused = await answer;
			expect(refused).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			expect(JSON.stringify(refused)).not.toContain('private');
			expect(loads()).toBe(0);
			expect(server.platform.subscribers('items')).toBe(0);
			const again = visitor.open('shop/items');
			await expect.poll(() => bus.asked, wait).toHaveLength(2);
			bus.asked[1].resolve();
			expect(await again).toMatchObject({ ok: true });
			expect(bus.left).toEqual([]);
		} finally { await end(server); }
	});

	it('leaves a topic whose page closed while the bus was joining it', async () => {
		const bus = manualBus();
		const { server, visitor, loads } = await serve(bus);
		try {
			visitor.open('shop/items').catch(() => {});
			await expect.poll(() => bus.asked, wait).toHaveLength(1);
			visitor.socket.close();
			await expect.poll(() => server.platform.subscribers('items'), wait).toBe(0);
			bus.asked[0].resolve();
			await expect.poll(() => bus.left, wait).toEqual(['items']);
			expect(loads()).toBe(0);
		} finally { await end(server); }
	});

	it('serves pages of a bus that was never started, and follows them once it is', async () => {
		const bus = manualBus();
		setBus(bus);
		const { server, visitor } = await serve(bus, realtime());
		try {
			const answer = visitor.open('shop/items');
			await expect.poll(() => bus.asked, wait).toHaveLength(1);
			bus.asked[0].reject(Object.assign(new Error('not active'), { code: 'BUS_NOT_ACTIVE' }));
			expect(await answer).toMatchObject({ ok: true });
			__register('shop/more', live.public(live.stream('more', async () => 1, { merge: 'set' })));
			const more = visitor.open('shop/more');
			await expect.poll(() => bus.asked[1]?.topics, wait).toEqual(['more']);
			bus.asked[1].resolve();
			expect(await more).toMatchObject({ ok: true });
			await expect.poll(() => bus.asked[2]?.topics, wait).toEqual(['items']);
			bus.asked[2].resolve();
			visitor.socket.close();
			await expect.poll(() => bus.left.toSorted(), wait).toEqual(['items', 'more']);
		} finally { await end(server); }
	});
});
