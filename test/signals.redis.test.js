import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { receive, stop } from './helpers/replica-process.mjs';

const url = process.env.REDIS_URL;
const replica = new URL('./helpers/signal-replica.mjs', import.meta.url);
const topic = '__signal:alice';
const wait = { timeout: 5000, interval: 20 };

describe.skipIf(!url)('signals between Redis replicas', () => {
	const workers = [], clients = [];
	let redis, supportsSignals;

	beforeAll(() => {
		redis = createRedisClient({ url, autoShutdown: false });
		supportsSignals = typeof createShardedBus(redis)[Symbol.for('svelte-realtime.follow-signals.v1')] === 'function';
	});

	afterAll(() => redis?.quit());

	afterEach(async () => {
		for (const socket of clients.splice(0)) socket.close();
		await Promise.all(workers.splice(0).map(stop));
	});

	async function start(kind, channel, role) {
		const worker = fork(replica, [kind, channel, role], { execArgv: [], windowsHide: true });
		workers.push(worker);
		const wsUrl = await receive(worker);
		return {
			request(action = 'status') {
				const result = receive(worker);
				worker.send({ action });
				return result;
			},
			async connect() {
				const socket = new WebSocket(wsUrl);
				clients.push(socket);
				const offers = [];
				socket.onmessage = ({ data }) => {
					const frame = JSON.parse(data);
					if (frame.topic === topic && frame.event === 'call:offer') offers.push(frame.data);
				};
				await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
				return { socket, offers, send: n => socket.send(JSON.stringify({ rpc: 'call/send', id: randomUUID(), args: [n] })) };
			}
		};
	}

	for (const kind of ['pubsub', 'sharded']) {
		it(`delivers once to each connection over ${kind} and releases the last subscription`, async context => {
			if (!supportsSignals) context.skip('Installed Redis buses predate signal support');
			const channel = randomUUID() + ':';
			const followers = async () => (await redis.redis.pubsub('SHARDNUMSUB', channel + topic))[1];
			const [a, b] = await Promise.all(['sender', 'receiver'].map(role => start(kind, channel, role)));
			const [caller, first, second] = await Promise.all([a.connect(), b.connect(), b.connect()]);
			if (kind === 'sharded') await expect.poll(followers, wait).toBe(1);
			const offer = { from: 'bob', n: 1 };
			caller.send(1);
			await expect.poll(() => [first.offers, second.offers], wait).toEqual([[offer], [offer]]);
			first.socket.close();
			await expect.poll(async () => (await b.request()).sockets, wait).toBe(1);
			caller.send(2);
			await expect.poll(() => second.offers, wait).toEqual([offer, { from: 'bob', n: 2 }]);
			expect((await b.request()).metrics).not.toMatch(/pubsub_parse_errors_total [1-9]/);
			second.socket.close();
			if (kind === 'sharded') await expect.poll(followers, wait).toBe(0);
		}, 20000);
	}

	it('moves an enabled socket to the new bus when enabled again after setBus', async context => {
		if (!supportsSignals) context.skip('Installed Redis buses predate signal support');
		const channel = randomUUID() + ':';
		const replica = await start('sharded', channel, 'manual');
		const { socket } = await replica.connect();
		const counts = () => redis.redis.pubsub('SHARDNUMSUB', channel + topic, channel + 'new:' + topic);
		await expect.poll(counts, wait).toEqual([channel + topic, 1, channel + 'new:' + topic, 0]);
		await replica.request('swap');
		await expect.poll(counts, wait).toEqual([channel + topic, 0, channel + 'new:' + topic, 1]);
		socket.close();
		await expect.poll(counts, wait).toEqual([channel + topic, 0, channel + 'new:' + topic, 0]);
	}, 20000);

	it('releases the shard on close after setBus(null) while the subscriber is still active', async context => {
		if (!supportsSignals) context.skip('Installed Redis buses predate signal support');
		const channel = randomUUID() + ':';
		const replica = await start('sharded', channel, 'manual');
		const { socket } = await replica.connect();
		const followers = async () => (await redis.redis.pubsub('SHARDNUMSUB', channel + topic))[1];
		await expect.poll(followers, wait).toBe(1);
		await replica.request('detach');
		socket.close();
		await expect.poll(followers, wait).toBe(0);
	}, 15000);

	for (const role of ['manual', 'managed']) {
		it(`keeps the new shard subscription when a socket from before a ${role} restart closes`, async context => {
			if (!supportsSignals) context.skip('Installed Redis buses predate signal support');
			const channel = randomUUID() + ':';
			const followers = async () => (await redis.redis.pubsub('SHARDNUMSUB', channel + topic))[1];
			const [a, b] = await Promise.all(['sender', role].map(name => start('sharded', channel, name)));
			const [caller, first] = await Promise.all([a.connect(), b.connect()]);
			await expect.poll(followers, wait).toBe(1);
			await b.request('restart');
			await expect.poll(followers, wait).toBe(0);
			const second = await b.connect();
			await expect.poll(followers, wait).toBe(1);
			first.socket.close();
			await expect.poll(async () => (await b.request()).sockets, wait).toBe(1);
			caller.send(1);
			await expect.poll(() => second.offers, wait).toEqual([{ from: 'bob', n: 1 }]);
			second.socket.close();
			await expect.poll(followers, wait).toBe(0);
		}, 20000);
	}

	it('releases the shard when the socket closes during SSUBSCRIBE', async context => {
		if (!supportsSignals) context.skip('Installed Redis buses predate signal support');
		const channel = randomUUID() + ':';
		const closing = await start('sharded', channel, 'closing');
		await closing.connect();
		await expect.poll(async () => (await closing.request()).metrics, wait).toContain('sharded_pubsub_sunsubscribes_total 1');
		expect((await redis.redis.pubsub('SHARDNUMSUB', channel + topic))[1]).toBe(0);
	}, 10000);

	it('keeps local delivery without following a shard when allowSystemTopics is false', async () => {
		const channel = randomUUID() + ':';
		const local = await start('sharded', channel, 'local');
		const alice = await local.connect();
		alice.send(1);
		await expect.poll(() => alice.offers, wait).toEqual([{ from: 'alice', n: 1 }]);
		expect((await local.request()).metrics).not.toMatch(/sharded_pubsub_ssubscribes_total [1-9]/);
	});
});
