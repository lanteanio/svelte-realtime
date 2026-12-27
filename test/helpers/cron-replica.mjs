import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
import { live, realtime, __registerCron } from '../../src/server.js';
import { setRuntimeEnv } from '../../src/shared/runtime.js';

// A server with one cron job that runs every minute, on a clock of its own.
const [name, keyPrefix, offset] = process.argv.slice(2);
setRuntimeEnv({ clock: { wallEpoch: () => Date.now() + Number(offset), now: () => Date.now() + Number(offset) } });
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
const leader = createLeader(redis, { leaseMs: 3000, renewMs: 1000 });
const server = await createTestServer({ handler: realtime({ leader: leader.isLeader }) });
__registerCron('jobs/mail', live.cron('* * * * *', 'mail', async () => { await redis.redis.rpush(keyPrefix + 'runs', name); }));
process.send('ready');

process.on('message', async ({ action, holdMs = 0 }) => {
	try {
		if (action === 'leads') {
			while (!leader.isLeader()) await sleep(10);
			process.send('leads');
		} else {
			await server.close();
			// Requests that are still open keep a real server, and its lease, this long.
			await sleep(holdMs);
			await redis.quit();
			process.disconnect();
		}
	} catch (error) { process.send({ error: error.message }); }
});
