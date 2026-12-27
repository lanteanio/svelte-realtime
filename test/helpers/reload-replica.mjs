import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';
import { createReplay as createPgReplay } from 'svelte-adapter-uws-extensions/postgres/replay';
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres';
import { __register, live, publish, realtime } from '../../src/server.js';

// One server of an application whose rows lie in Redis.
const [name, kind, storage] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const bus = (kind === 'sharded' ? createShardedBus : createPubSubBus)(redis, {
	platformContract: TEST_PLATFORM_CONTRACT, ...(kind === 'sharded' ? { channelPrefix: name + ':' } : { channel: name })
});
// Each writer uses one connection so its writes reach PostgreSQL in call order,
// including with extensions that race for a sequence number across connections.
const pg = storage === 'postgres' ? createPgClient({ connectionString: process.env.POSTGRES_URL, options: { max: 1 }, autoShutdown: false }) : null;
const replay = pg ? createPgReplay(pg, { table: name.replaceAll('-', '_') }) : createReplay(redis, { storage });
await replay.ready?.();

const db = name + ':rows';
const topic = name + '-orders';
let loads = 0, slow = 0;
const read = async () => Object.entries(await redis.redis.hgetall(db)).map(([id, text]) => ({ id, text })).sort((a, b) => a.id - b.id);
__register('shop/orders', live.public(live.stream(topic, async () => {
	loads++;
	const rows = await read();
	if (slow) await new Promise(resolve => setTimeout(resolve, slow));
	return rows;
}, { merge: 'crud', replay: true, invalidateOn: name + '-import:*' })));

const hooks = realtime({ bus });
const server = await createTestServer({ handler: { ...hooks, init(ctx) {
	ctx.platform.replay = replay;
	return hooks.init(ctx);
} } });

const actions = {
	/** A change that no event tells about, and the trigger that does. */
	async import(rows) {
		await redis.redis.hset(db, rows);
		publish(name + '-import:done', 'done', {});
	},
	async write([id, text]) {
		await redis.redis.hset(db, id, text);
		publish(topic, 'created', { id, text });
	},
	slow: ms => { slow = ms; },
	state: async () => ({ loads, connections: server.platform.connections, rows: await read() })
};

process.on('message', async ({ action, value }) => {
	if (action === 'stop') {
		await server.close();
		await bus.deactivate();
		replay.destroy?.();
		await pg?.end();
		await redis.quit();
		process.disconnect();
		return;
	}
	try { process.send({ answer: await actions[action](value) ?? null }); }
	catch (error) { process.send({ error: error.stack }); }
});
process.send(server.wsUrl);
