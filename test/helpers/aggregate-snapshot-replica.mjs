import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { live, realtime, __register, __registerAggregate } from '../../src/server.js';

const [channel, delay] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
const bus = createPubSubBus(redis, { channel, platformContract: TEST_PLATFORM_CONTRACT });
const server = await createTestServer({ handler: realtime({ bus }) });
const path = 'sales/total';
const read = Promise.withResolvers();
const fn = live.aggregate('orders', {
	count: { init: () => 0, reduce: count => count + 1 }
}, {
	topic: 'sales',
	snapshot: async () => {
		const count = Number(await redis.redis.get(channel));
		read.resolve();
		if (+delay) await sleep(+delay);
		return { count };
	}
});
__register(path, fn);
__registerAggregate(path, fn);
const totals = [];
const socket = new WebSocket(server.wsUrl);
const attached = Promise.withResolvers();
socket.onmessage = ({ data }) => {
	const frame = JSON.parse(data);
	if (frame.data?.attach) attached.resolve();
	if (frame.topic === 'sales') totals.push(frame.data.count);
	if (frame.data?.ok) totals.push(frame.data.data.count);
};
await once(socket, 'open');
socket.send(JSON.stringify({ rpc: path, id: 'list', stream: true, attach: true }));
await Promise.all([attached.promise, read.promise]);
process.send('ready');

process.on('message', async ({ action }) => {
	try {
		if (action === 'stop') {
			socket.close();
			await server.close();
			await redis.quit();
			process.disconnect();
		} else if (action === 'write') {
			for (let i = 0; i < 40; i++) {
				const id = await redis.redis.incr(channel);
				server.platform.publish('orders', 'created', { id });
				await sleep(50);
			}
			process.send('written');
		} else {
			process.send({ count: (await fn()).count, totals });
		}
	} catch (error) { process.send({ error: error.message }); }
});
