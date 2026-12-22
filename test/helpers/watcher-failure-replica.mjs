import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import {
	__directCall, __register, __registerAggregate, __registerEffect,
	live, onError, publish, realtime
} from '../../src/server.js';

const [channel, kind] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: channel + ':', autoShutdown: false });
const bus = kind === 'sharded'
	? createShardedBus(redis, { platformContract: TEST_PLATFORM_CONTRACT })
	: createPubSubBus(redis, { channel, platformContract: TEST_PLATFORM_CONTRACT });

const rows = [];
const errors = [];
onError((name, _error, source) => { errors.push(name + ' ' + source.path); });
for (const topic of ['orders', 'history']) {
	__registerAggregate('m/' + topic, live.aggregate(topic, {
		n: { init: () => 0, reduce() { throw new Error('reducer'); } }
	}, { topic: topic + '-total' }));
	__registerEffect('m/' + topic + '-rows', live.effect([topic], (_event, data) => { rows.push(data.id); }));
}
const event = (id) => ({ topic: 'orders', event: 'created', data: { id } });
__register('m/batch', live.public(live((ctx) => ctx.batch([event('batch-1'), event('batch-2')]))));
__register('m/history', live.public(live.stream('history', () => [], { replay: true })));
__register('m/keep', live.public(live((ctx) => ctx.publish('history', 'created', { id: 'replayed' }))));

const replay = createReplay({ size: 50 });
const hooks = realtime({ bus });
const server = await createTestServer({ handler: { ...hooks, init(ctx) {
	ctx.platform.replay = replay;
	return hooks.init(ctx);
} } });
process.send('ready');

process.on('message', async ({ action }) => {
	try {
		if (action === 'stop') {
			await server.close();
			await redis.quit();
			process.disconnect();
		} else if (action === 'publish') {
			const { platform } = server;
			platform.publish('orders', 'created', { id: 'publish' });
			platform.batch([event('list-1'), event('list-2')]);
			platform.publishBatched([event('batched')]);
			publish('orders', 'created', { id: 'module' });
			await sleep(20);
			await __directCall('m/batch', [], platform);
			await __directCall('m/keep', [], platform);
			process.send('published');
		} else if (action === 'stats') {
			process.send({ rows, errors, kept: replay.since('history', 0).map((message) => message.data.id) });
		}
	} catch (error) {
		process.send({ error: error.message });
	}
});
