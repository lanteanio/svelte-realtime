import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { __register, _prepareHmr, close, handleRpc, live } from '../src/server.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

// REDIS_URL points to a real Redis. Each run owns a unique namespace, including
// the replay registry and seed keys shared by the two independent connections.
const url = process.env.REDIS_URL;

it.skipIf(!url).each(['sortedset', 'stream'])('resumes application sequences across two Redis %s replay instances', async storage => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const { createReplay } = await import('svelte-adapter-uws-extensions/redis/replay');
	const keyPrefix = 'rt-replay-' + randomUUID() + ':';
	const topic = 'orders:' + storage;
	const userId = 'reader';
	const clients = [0, 1].map(() => createRedisClient({ url, keyPrefix, autoShutdown: false }));
	const [a, b] = clients.map(client => Object.assign(mockPlatform(), {
		replay: createReplay(client, { storage, size: 2, forgetUserId: () => userId })
	}));
	const log = [];
	const loader = vi.fn(() => log.map(event => event.data));
	const fromSeq = vi.fn(async seq => log.filter(event => event.seq > seq));
	let serial = 0;
	async function call(platform, { rpc, args = [], ...options }) {
		const ws = mockWs({ id: userId });
		const id = 'request-' + ++serial;
		try {
			expect(handleRpc(ws, toArrayBuffer({ rpc, id, args, ...options }), platform)).toBe(true);
			const reply = () => platform.sent.find(frame => frame.event === id)?.data;
			await expect.poll(reply, { interval: 5 }).toMatchObject({ ok: true });
			return reply();
		} finally { close(ws, { platform, subscriptions: ws._topics }); }
	}
	async function publish(platform, seq) {
		await call(platform, { rpc: 'orders/write', args: [seq] });
		// The RPC can return while the asynchronous storage write is pending.
		await expect.poll(() => platform.published.at(-1), { interval: 5 }).toMatchObject({
			topic, event: 'created', data: { id: seq }, options: { seq }
		});
	}
	const resume = (platform, seq) => call(platform, { rpc: 'orders/list', stream: true, seq, applicationSeq: true });
	const expectEvents = (reply, numbers, durable) => {
		expect(reply).toMatchObject({ replay: true, applicationSeq: true });
		expect(reply.epoch).toBeUndefined();
		expect(reply.fromSeq === true).toBe(durable);
		expect(reply.data.map(event => [event.seq, event.event, event.data.id]))
			.toEqual(numbers.map(seq => [seq, 'created', seq]));
		if (numbers.length) expect(reply.seq).toBe(numbers.at(-1));
	};
	try {
		await Promise.all(clients.map(client => client.redis.ping()));
		__register('orders/list', live.stream(topic, loader, {
			merge: 'crud', key: 'id', replay: true, delta: { fromSeq }
		}));
		__register('orders/write', live((ctx, seq) => {
			const data = { id: seq };
			log.push({ seq, event: 'created', data });
			ctx.publish(topic, 'created', data, { seq });
		}));
		await publish(a, 10);
		const first = await call(b, { rpc: 'orders/list', stream: true });
		expect(first).toMatchObject({ data: [{ id: 10 }], applicationSeq: true, seq: 10 });
		expect(first.epoch).toBeUndefined();

		// A contiguous answer is complete even after the cursor itself was trimmed.
		await publish(b, 11);
		await publish(a, 12);
		expectEvents(await resume(b, first.seq), [11, 12], false);
		expect(fromSeq).not.toHaveBeenCalled();
		await publish(a, 14);
		await publish(b, 13);
		log.sort((left, right) => left.seq - right.seq);
		expectEvents(await resume(a, 12), [13, 14], true);

		await publish(b, 70);
		expectEvents(await resume(a, first.seq), [11, 12, 13, 14, 70], true);
		await a.replay.clearTopic(topic);
		await publish(a, 110);
		expectEvents(await resume(b, 70), [110], true);

		await publish(b, 160);
		vi.spyOn(a.replay, 'read').mockRejectedValueOnce(new Error('Redis read unavailable'));
		expectEvents(await resume(a, 110), [160], true);
		await b.replay.clearTopic(topic);
		const empty = await resume(a, 160);
		expectEvents(empty, [], true);
		expect(empty.seq).toBeUndefined();
		expect(loader).toHaveBeenCalledTimes(1);

		await publish(a, 230);
		fromSeq.mockRejectedValueOnce(new Error('durable log unavailable'));
		const fresh = await resume(b, 160);
		expect(fresh).toMatchObject({ data: log.map(event => event.data), applicationSeq: false, seq: null });
		expect(fresh.replay).not.toBe(true);
		expect(fromSeq.mock.calls.map(([seq]) => seq)).toEqual([12, 10, 70, 110, 160, 160]);
		expect(loader).toHaveBeenCalledTimes(2);
	} finally {
		_prepareHmr();
		a.replay.destroy();
		b.replay.destroy();
		try {
			const redis = clients[0].redis;
			let cursor = '0';
			do {
				const [next, keys] = await redis.scan(cursor, 'MATCH', keyPrefix + '*');
				cursor = next;
				if (keys.length) await redis.del(...keys);
			} while (cursor !== '0');
		} finally { await Promise.all(clients.map(client => client.quit())); }
	}
}, 15000);
