import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import {
	__register, __registerAggregate, __registerDerived, __registerEffect, __registerFlag,
	live, publish, realtime
} from '../../src/server.js';

const [name, kind, role] = process.argv.slice(2);
let leader = role === 'leader';
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const createBus = kind === 'sharded' ? createShardedBus : createPubSubBus;
const bus = createBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
const topic = key => name + ':' + key;
const seen = { effects: [], derived: 0, leaderEffects: [], leaderDerived: 0, leaderOutputs: [] };

// Separate sources keep one watcher's subscription from covering another.
__registerFlag(topic('flag'), 0);
__registerEffect('shop/orders', live.effect([topic('orders')], (_, id) => { seen.effects.push(id); }));
const inventory = live.public(live.derived([topic('stock')], () => ++seen.derived));
__register('shop/inventory', inventory);
__registerDerived('shop/inventory', inventory);
const reducers = { count: { init: () => 0, reduce: n => n + 1 } };
const sales = live.public(live.aggregate(topic('sales'), reducers, { topic: topic('total') }));
__register('shop/sales', sales);
__registerAggregate('shop/sales', sales);

// Sharded startup has to load the deferred declarations before the first publish.
const declaration = load => kind === 'sharded' ? Object.assign(async () => load(), { __lazy: true }) : load();
const leaderOnly = { leaderOnly: true };
__registerEffect('shop/notify', declaration(() => live.effect([topic('payments')], (_, id) => {
	seen.leaderEffects.push(id);
}, leaderOnly)));
const report = declaration(() => live.public(live.derived([topic('returns')], () => ++seen.leaderDerived, leaderOnly)));
__register('shop/report', report);
__registerDerived('shop/report', report);
let shippedCount;
const shipped = declaration(() => {
	shippedCount = live.public(live.aggregate(topic('shipments'), reducers, {
		...leaderOnly, topic: topic('shipped'), relayOutput: false
	}));
	return shippedCount;
});
__register('shop/shipped', shipped);
__registerAggregate('shop/shipped', shipped);
// Local output identifies the publisher. On promotion its count includes earlier shipments.
__registerEffect('shop/observe', live.effect([topic('shipped')], (_, data) => {
	seen.leaderOutputs.push(data.count);
}));

const server = await createTestServer({ handler: realtime({ bus, leader: () => leader }) });
const flag = live.flag(topic('flag'), 0);

process.on('message', async ({ action, id }) => {
	try {
		if (action === 'stop') {
			await server.close();
			await bus.deactivate();
			await redis.quit();
			process.disconnect();
			return;
		}
		if (action === 'flip') leader = !leader;
		if (action === 'publish') {
			flag.set(id);
			for (const source of ['orders', 'stock', 'sales', 'payments', 'returns', 'shipments']) {
				publish(topic(source), 'created', id);
			}
		}
		process.send({ ...seen, flag: flag.get(), sales: await sales(), shipped: await shippedCount?.() });
	} catch (error) {
		process.send({ error: error.stack });
	}
});
process.send('ready');
