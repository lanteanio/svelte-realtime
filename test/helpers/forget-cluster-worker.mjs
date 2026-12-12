// Each process owns an independent realtime registry and a real socket server.
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { __register, createRedisForgetClusterStore, live, realtime, startForgetCluster } from '../../src/server.js';

const [worker, namespace] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
await redis.redis.ping();
const store = createRedisForgetClusterStore(redis.redis, { namespace, workers: ['a', 'b'] });
const room = live.room({
	topic: () => 'board',
	init: () => [],
	presence: ctx => ({ name: ctx.user.id })
});
__register('board/__data', room.__dataStream, 'board');
__register('board/__presence', room.__presenceStream, 'board');
const server = await createTestServer({
	handler: { ...realtime(), upgrade: req => ({ id: new URL(req.url, 'http://localhost').searchParams.get('id') }) }
});

let client;
const commands = {
	async start(job) {
		// On restart, read the receipt immediately, well before any scheduled poll.
		client = await startForgetCluster({ store, worker, pollIntervalMs: job ? 60_000 : 25, timeoutMs: 5000 });
		return { incarnation: client.incarnation, status: job && await client.status(job) };
	},
	async pause() {
		// Take the erasure consumer offline without losing the live room state.
		await client.close();
		client = undefined;
	},
	forget: () => live.forget('u'),
	status: job => client.status(job),
	async stop() {
		await client?.close();
		await server.close();
		await redis.quit();
	}
};

process.on('message', async ({ op, arg }) => {
	try {
		const result = await commands[op](arg);
		process.send({ result }, () => { if (op === 'stop') process.exit(0); });
	} catch ({ message, code, job, workers }) {
		process.send({ error: { message, code, job, workers } });
	}
});
process.on('disconnect', () => process.exit(1));
process.send({ wsUrl: server.wsUrl });
