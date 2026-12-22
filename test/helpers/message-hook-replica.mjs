import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';
import * as serverExports from '../../src/server.js';
import { findExample, runExample } from './doc-example.js';

const [name] = process.argv.slice(2);
const { __register, live } = serverExports;
const posts = [];
let redis, bus;
const hooks = await runExample(findExample('src/server.d.ts', 'const limiter = createRateLimit'), {
	'svelte-realtime/server': serverExports,
	// Only what separates this run from others on the same Redis is added.
	'svelte-adapter-uws-extensions/redis': {
		createRedisClient: () => redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false })
	},
	'svelte-adapter-uws-extensions/redis/pubsub': {
		createPubSubBus: (client) => bus = createPubSubBus(client, { channel: name, platformContract: TEST_PLATFORM_CONTRACT })
	},
	'svelte-adapter-uws-extensions/redis/ratelimit': { createRateLimit }
});
__register('chat/posts', live.public(live.stream('posts', async () => posts, { merge: 'crud', key: 'id' })));
__register('chat/post', live.public(live(async (ctx, id) => {
	const post = { id };
	posts.push(post);
	ctx.publish('posts', 'created', post);
	return post;
})));
const server = await createTestServer({ handler: hooks });

process.on('message', async () => {
	await server.close();
	await bus.deactivate();
	await redis.quit();
	process.disconnect();
});
process.send({ url: server.wsUrl });
