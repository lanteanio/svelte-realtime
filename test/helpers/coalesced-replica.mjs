// One server of two behind a Redis bus and replay store, with a page of its own.
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';
import { __register, live, realtime } from '../../src/server.js';
import { __rpc, __stream, resumeOnline, simulateOffline } from '../../src/client.js';
import { connect } from 'svelte-adapter-uws/client';

const [name] = process.argv.slice(2);
const client = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const bus = createPubSubBus(client, { platformContract: TEST_PLATFORM_CONTRACT });
const replay = createReplay(client, { size: 512, forgetUserId: () => 'reader' });
const topic = name + '-prices';
const load = async () => Object.entries(await client.redis.hgetall(name + ':db')).map(([id, price]) => ({ id, price }));
__register('prices/list', live.public(live.stream(topic, load, { merge: 'crud', key: 'id', replay: true, coalesceBy: d => d.id })));
__register('prices/set', live.public(live(async (ctx, id, price) => {
	await client.redis.hset(name + ':db', id, price);
	ctx.publish(topic, 'created', { id, price });
})));
const hooks = realtime({ bus });
const server = await createTestServer({ handler: {
	...hooks,
	init(ctx) { ctx.platform.replay = replay; return hooks.init(ctx); },
	upgrade: () => ({ id: 'reader' })
} });
const socket = connect({ url: server.wsUrl });
const store = __stream('prices/list', { merge: 'crud', key: 'id' });
await store.attach();
const actions = {
	shown: () => Object.fromEntries((store.current ?? []).map(row => [row.id, String(row.price)])),
	set: (id, price) => __rpc('prices/set').fresh(id, price),
	offline: () => { simulateOffline(); },
	online: () => { resumeOnline(); },
	async stop() {
		store.detach();
		socket.close();
		await server.close();
		await bus.deactivate();
		replay.destroy();
		await client.quit();
		process.disconnect();
	}
};
process.on('message', async ({ action, args = [] }) => {
	try {
		const result = await actions[action](...args);
		if (process.connected) process.send({ result });
	} catch (error) { process.send({ error: error.stack }); }
});
process.send({ ready: true });
