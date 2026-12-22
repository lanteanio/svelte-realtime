import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';
import { __registerFlag, live, realtime } from '../../src/server.js';

const [name, url] = process.argv.slice(2);
const redis = createRedisClient({ url, keyPrefix: name + ':', autoShutdown: false });
const bus = createPubSubBus(redis, { channel: name, platformContract: TEST_PLATFORM_CONTRACT });
const replay = createReplay(redis);
const hooks = realtime({ bus });
__registerFlag('maintenance', true);
const flag = live.flag('maintenance', true);
const server = await createTestServer({ handler: { ...hooks, init(ctx) {
	ctx.platform.replay = replay;
	return hooks.init(ctx);
} } });

process.on('message', async ({ action, value }) => {
	try {
		if (action === 'stop') {
			await server.close();
			redis.redis.disconnect();
			process.disconnect();
			return;
		}
		if (action === 'set') flag.set(value);
		if (action === 'latest') process.send({ value: await flag.getLatest() });
		else process.send({ value: flag.get() });
	} catch (error) {
		process.send({ error: error.stack });
	}
});
process.send('ready');
