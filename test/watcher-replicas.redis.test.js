import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { __register, __registerDerived, __registerEffect, _prepareHmr, live, publish, realtime, setBus } from '../src/server.js';
import { receive, stop, clear } from './helpers/replica-process.mjs';

const replica = new URL('./helpers/watcher-replica.mjs', import.meta.url);
function call(worker, action, id) {
	const answer = receive(worker);
	worker.send({ action, id });
	return answer;
}

it.skipIf(!process.env.REDIS_URL).each(['pubsub', 'sharded'])(
	'updates server watchers across Redis %s workers without sockets through a leader change',
	async kind => {
		const name = 'watchers_' + randomBytes(10).toString('hex');
		const workers = ['leader', 'follower'].map(role => fork(replica, [name, kind, role], { execArgv: [] }));
		const [first, second] = workers;
		const both = action => Promise.all(workers.map(worker => call(worker, action)));
		const effects = [];
		async function send(publisher, id, firstRuns, secondRuns) {
			await call(publisher, 'publish', id);
			effects.push(id);
			await expect.poll(() => both('snapshot'), { timeout: 5000 }).toEqual(
				[firstRuns, secondRuns].map(runs => ({
					flag: id, effects, derived: id, sales: { count: id }, shipped: { count: id },
					leaderEffects: runs, leaderDerived: runs.length, leaderOutputs: effects
				}))
			);
		}

		try {
			expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
			await send(second, 1, [1], []);
			await send(first, 2, [1, 2], []);
			await both('flip');
			await send(first, 3, [1, 2], [3]);
		} finally {
			await Promise.all(workers.map(stop));
			await clear(name);
		}
	}, 45000
);

it.skipIf(!process.env.REDIS_URL)('does not reload a stream while another server publishes to its topic', async () => {
	const name = 'watchers_' + randomBytes(10).toString('hex');
	const publisher = fork(replica, [name, 'pubsub', 'leader'], { execArgv: [] });
	const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
	const bus = createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
	let loads = 0, received = 0, server, socket;
	__register('stale/orders', live.public(live.stream(name + ':orders', async () => { loads++; return []; }, { staleAfterMs: 1500 })));
	try {
		expect(await receive(publisher)).toBe('ready');
		server = await createTestServer({ handler: realtime({ bus }) });
		socket = new WebSocket(server.wsUrl);
		socket.onmessage = ({ data }) => { if (JSON.parse(data).event === 'created') received++; };
		await once(socket, 'open');
		socket.send(JSON.stringify({ rpc: 'stale/orders', id: 'load', stream: true }));
		await expect.poll(() => loads).toBe(1);
		for (let i = 1; i <= 30; i++) {
			await call(publisher, 'publish', i);
			await new Promise(resolve => setTimeout(resolve, 150));
		}
		await expect.poll(() => received).toBe(30);
		expect(loads).toBe(1);
		await expect.poll(() => loads, { timeout: 5000 }).toBe(2);
	} finally {
		socket?.close();
		await stop(publisher);
		await server?.close();
		await bus.deactivate();
		await redis.quit();
		setBus(null);
		await clear(name);
	}
}, 45000);

it.skipIf(!process.env.REDIS_URL)('keeps a row that another server publishes while a reload reads', async () => {
	const name = 'watchers_' + randomBytes(10).toString('hex');
	const publisher = fork(replica, [name, 'pubsub', 'leader'], { execArgv: [] });
	const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
	const bus = createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
	const received = [], refreshed = [];
	let runs = 0, server, socket;
	__register('reload/orders', live.public(live.stream(name + ':orders', async ctx => {
		if (!ctx.rerun) return [];
		// The write comes after this read, on the other server.
		const id = ++runs;
		await call(publisher, 'publish', id);
		await expect.poll(() => received, { timeout: 5000 }).toContain(id);
		return id === 1 ? [] : [1];
	}, { merge: 'latest', invalidateOn: name + ':import' })));
	try {
		expect(await receive(publisher)).toBe('ready');
		server = await createTestServer({ handler: realtime({ bus }) });
		socket = new WebSocket(server.wsUrl);
		socket.onmessage = ({ data }) => {
			const frame = JSON.parse(data);
			if (frame.event === 'created') received.push(frame.data);
			if (frame.event === 'refreshed') refreshed.push(frame.data);
			if (frame.event === 'load') received.push('loaded');
		};
		await once(socket, 'open');
		socket.send(JSON.stringify({ rpc: 'reload/orders', id: 'load', stream: true }));
		await expect.poll(() => received).toEqual(['loaded']);
		publish(name + ':import', 'done', {});
		await expect.poll(() => refreshed, { timeout: 10000 }).toEqual([[1, 2]]);
		expect(runs).toBe(2);
	} finally {
		socket?.close();
		await stop(publisher);
		await server?.close();
		await bus.deactivate();
		await redis.quit();
		setBus(null);
		await clear(name);
	}
}, 45000);

it.skipIf(!process.env.REDIS_URL)('shares and releases sharded watcher subscriptions independently of socket references', async () => {
	const prefix = 'watch_' + randomBytes(10).toString('hex') + ':';
	const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
	const effect = topic => __registerEffect('events/' + topic, live.effect([topic], () => {}));
	const bus = createShardedBus(redis, {
		channelPrefix: prefix, platformContract: TEST_PLATFORM_CONTRACT,
		shardKey(topic) {
			if (topic === 'orders' && late) {
				late = false;
				effect('stock');
			}
			if (topic === 'private') throw new Error('Rejected source');
			return topic;
		}
	});
	let late = true;
	const count = async topic => Number((await redis.redis.pubsub('SHARDNUMSUB', prefix + topic))[1]);
	const sockets = [];
	let server;
	try {
		const activity = live.public(live.derived(key => [key], () => 'ready'));
		__register('shop/activity', activity);
		__registerDerived('shop/activity', activity);
		const hooks = realtime({ bus, subscribe: () => true });
		server = await createTestServer({ handler: {
			...hooks,
			async subscribe(ws, topic, ctx) {
				const result = await hooks.subscribe(ws, topic, ctx);
				if (result !== false) await bus.hooks.subscribe(ws, topic, ctx);
				return result;
			},
			close(ws, ctx) {
				hooks.close(ws, ctx);
				bus.hooks.close(ws, ctx);
			}
		} });
		effect('orders');
		await expect.poll(() => Promise.all(['orders', 'stock'].map(count))).toEqual([1, 1]);
		const watch = async (socket, key) => {
			const frames = [];
			socket.onmessage = event => frames.push(JSON.parse(event.data));
			socket.send(JSON.stringify({ rpc: 'shop/activity', args: [key], stream: true, id: key }));
			await expect.poll(() => frames.find(f => f.event === key)?.data).toBeDefined();
			return frames.find(f => f.event === key).data;
		};
		for (let i = 0; i < 2; i++) {
			const ws = new WebSocket(server.wsUrl);
			sockets.push(ws);
			await once(ws, 'open');
		}
		const denied = await watch(sockets[0], 'private');
		expect(denied).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(JSON.stringify(denied)).not.toContain('Rejected source');
		const answers = await Promise.all(sockets.map(socket => watch(socket, 'prices')));
		expect(answers.map(answer => answer.ok)).toEqual([true, true]);
		expect(await count('prices')).toBe(1);
		sockets[0].close();
		await once(sockets[0], 'close');
		expect(await count('prices')).toBe(1);
		sockets[1].close();
		await expect.poll(() => count('prices')).toBe(0);

		await bus.follow('orders');
		_prepareHmr();
		__registerEffect('events/new', Object.assign(async () => live.effect(['replacement'], () => {}), { __lazy: true }));
		await expect.poll(() => Promise.all(['orders', 'stock', 'replacement'].map(count))).toEqual([1, 0, 1]);
		await bus.unfollow('orders');
		expect(await count('orders')).toBe(0);
	} finally {
		for (const socket of sockets) socket.close();
		await server?.close();
		await bus.deactivate();
		await redis.quit();
		setBus(null);
		_prepareHmr();
	}
}, 20000);

it('drops a source that lost its last watcher while the bus was still joining it', async () => {
	const joins = [], left = [];
	const bus = {
		wrap: platform => platform,
		activate() {},
		deactivate() {},
		followBatch: topics => new Promise(resolve => joins.push({ topics, resolve })),
		unfollow: async topic => { left.push(topic); }
	};
	const server = await createTestServer({ handler: realtime({ bus }) });
	try {
		__registerEffect('events/late', live.effect(['late'], () => {}));
		await expect.poll(() => joins.map(join => join.topics)).toEqual([['late']]);
		_prepareHmr();
		// Let the refresh see the removed source before the bus answers.
		await new Promise(resolve => setTimeout(resolve, 20));
		joins[0].resolve();
		await expect.poll(() => left).toEqual(['late']);
	} finally {
		await server.close();
		setBus(null);
		_prepareHmr();
	}
});
