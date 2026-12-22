import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRevocation } from 'svelte-adapter-uws-extensions/redis/revocation';
import * as serverExports from '../../src/server.js';
import { findExample, runExample } from './doc-example.js';

const [name] = process.argv.slice(2);
let redis;
const { revocations } = await runExample(findExample('docs/revoke.md', 'key: (user) => user.userId'), {
	// Only what separates this run from others on the same Redis is added.
	'svelte-adapter-uws-extensions/redis': {
		createRedisClient: () => redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false })
	},
	'svelte-adapter-uws-extensions/redis/revocation': { createRevocation }
});
const hooks = await runExample(findExample('docs/revoke.md', 'revocations.hooks.open(ws)'), {
	'svelte-realtime/server': serverExports,
	'#lib/server/revocations.js': { revocations }
});
let destroyed = false;
const { destroy } = revocations;
revocations.destroy = async () => { await destroy(); destroyed = true; };
const server = await createTestServer({ handler: {
	...hooks,
	upgrade: ({ url }) => ({ userId: new URL(url, 'http://localhost').searchParams.get('user') })
} });

process.on('message', async ({ action, userId }) => {
	if (action === 'revoke') return process.send({ closed: await revocations.revoke(userId, { reason: 'user_banned' }) });
	await server.close();
	await redis.quit();
	if (!destroyed) process.exitCode = 1;
	process.disconnect();
});
process.send({ url: server.wsUrl });
