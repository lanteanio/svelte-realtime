import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { __register, enableSignals, live, realtime, setBus } from '../../src/server.js';

const [kind, channel, role] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
const metrics = createMetrics();
const options = { platformContract: TEST_PLATFORM_CONTRACT, metrics };
if (role === 'local') options.allowSystemTopics = false;
const bus = kind === 'sharded'
	? createShardedBus(redis, { ...options, channelPrefix: channel })
	: createPubSubBus(redis, { ...options, channel });

__register('call/send', live((ctx, n) => {
	ctx.signal('alice', 'call:offer', { from: ctx.user.id, n });
	return true;
}));
const manual = role === 'manual';
if (manual) setBus(bus);
const hooks = realtime(manual ? {} : { bus });
const { close, message, subscribe, subscribeBatch, unsubscribe, init, shutdown } = hooks;
let current = bus, listener;
const server = await createTestServer({ handler: {
	close, message, subscribe, subscribeBatch, unsubscribe, init, shutdown,
	upgrade: () => ({ id: role === 'sender' ? 'bob' : 'alice' }),
	open(ws, ctx) {
		hooks.open(ws, ctx);
		if (role === 'sender') return;
		listener = ws;
		enableSignals(ws);
		enableSignals(ws);
		if (role === 'closing') ws.end(1000);
	}
} });
if (manual) await bus.activate(server.platform);

process.on('message', async ({ action }) => {
	if (action === 'stop') {
		await server.close();
		await bus.deactivate();
		if (current !== bus) await current.deactivate();
		await redis.quit();
		process.disconnect();
		return;
	}
	if (action === 'swap') {
		current = createShardedBus(redis, { ...options, channelPrefix: channel + 'new:' });
		setBus(current);
		await current.activate(server.platform);
		enableSignals(listener);
	}
	if (action === 'detach') setBus(null);
	if (action === 'restart') {
		if (manual) {
			setBus(null);
			await bus.deactivate();
			setBus(bus);
			await bus.activate(server.platform);
		} else {
			await shutdown({ platform: server.platform });
			await init({ platform: server.platform });
		}
	}
	process.send({ metrics: metrics.serialize(), sockets: server.platform.subscribers('__signal:alice') });
});
process.send(server.wsUrl);
