// Each process owns an independent server registry, Redis subscriber and
// client connection. Both use the same replay log and topic.
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';
import { __register, live, realtime } from '../../src/server.js';
import { __rpc, __stream } from '../../src/client.js';
import { connect } from 'svelte-adapter-uws/client';

const [keyPrefix, writer] = process.argv.slice(2);
const client = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
const bus = createPubSubBus(client, { platformContract: TEST_PLATFORM_CONTRACT });
const replay = createReplay(client, { size: 512, forgetUserId: () => 'reader' });
const topic = keyPrefix + 'items';
let loads = 0;
__register('replica/list', live.public(live.stream(topic, () => {
	loads++;
	return [];
}, { merge: 'crud', key: 'id', replay: true })));
__register('replica/write', live.public(live(async (ctx, id) => {
	await ctx.publish(topic, 'created', { id });
	return id;
})));
const hooks = realtime({ bus });
const server = await createTestServer({ handler: {
	...hooks,
	init(ctx) {
		ctx.platform.replay = replay;
		return hooks.init(ctx);
	},
	upgrade: () => ({ id: 'reader' })
} });
const socket = connect({ url: server.wsUrl });
const store = __stream('replica/list', { merge: 'crud', key: 'id' });
await store.attach();
const send = __rpc('replica/write');
process.on('message', async count => {
	try {
		if (!count) {
			store.detach();
			socket.close();
			await server.close();
			await bus.deactivate();
			replay.destroy();
			await client.quit();
			process.disconnect();
			return;
		}
		for (let i = 0; i < count; i++) {
			const id = writer + '-' + i;
			if (await send(id) !== id) throw new Error('Write was not acknowledged');
		}
		const deadline = Date.now() + 5000;
		while (store.current.length !== count * 2 && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		process.send({ loads, ids: store.current.map(row => row.id) });
	} catch (error) {
		process.send({ error: error.stack });
	}
});
process.send('ready');
