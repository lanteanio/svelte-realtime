import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import {
	__register, _activateDerived, close, live, message, pushHooks, realtime, setBus, setCronPlatform, unsubscribe
} from '../../src/server.js';

const [kind, channel, wiring] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: channel, autoShutdown: false });
const options = { platformContract: TEST_PLATFORM_CONTRACT };
const bus = kind === 'sharded'
	? createShardedBus(redis, { ...options, channelPrefix: channel })
	: createPubSubBus(redis, { ...options, channel });

__register('shop/orders', live.public(live.stream((ctx, id) => 'orders:' + id, async () => [])));
__register('shop/add', live.public(live((ctx, id, n) => { ctx.publish('orders:' + id, 'created', n); })));
const table = live.room({
	topic: (ctx, id) => 'table:' + id, topicArgs: 1, init: async () => [], guard: () => {},
	presence: ctx => ({ name: ctx.user.id }),
	actions: { say: (ctx, id, n) => { ctx.publish('created', n); } }
});
__register('shop/table/__data', table.__dataStream);
__register('shop/table/__presence', table.__presenceStream);
__register('shop/table/__action/say', table.__actions.say);

const manual = wiring === 'manual';
if (manual) setBus(bus);
const hooks = manual
	? {
		open: pushHooks.open, close, message, unsubscribe,
		async init({ platform }) {
			await bus.activate(platform);
			await setCronPlatform(platform);
			_activateDerived(platform);
		}
	}
	: realtime({ bus });
let visitor = 0;
const server = await createTestServer({ handler: {
	...hooks,
	upgrade: () => ({ id: process.pid + '-' + ++visitor }),
	init(ctx) {
		ctx.platform.redis = redis;
		return hooks.init(ctx);
	}
} });

process.on('message', async ({ action }) => {
	if (action === 'stop') {
		await server.close();
		await bus.deactivate();
		await redis.quit();
		process.disconnect();
		return;
	}
	await hooks.shutdown({ platform: server.platform });
	await hooks.init({ platform: server.platform });
	process.send('restarted');
});
process.send(server.wsUrl);
