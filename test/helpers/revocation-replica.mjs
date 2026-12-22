import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRevocation } from 'svelte-adapter-uws-extensions/redis/revocation';
import * as serverExports from '../../src/server.js';
import { findExample, runExample } from './doc-example.js';

const [name] = process.argv.slice(2);
let redis, revocations, destroyed = false;
const closed = [];
const lib = await runExample(findExample('docs/revoke.md', 'export function startRevocations'), {
	// Only what separates this run from others on the same Redis is added.
	'svelte-adapter-uws-extensions/redis': {
		createRedisClient: () => redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false })
	},
	'svelte-adapter-uws-extensions/redis/revocation': { createRevocation },
	'#lib/server/worker-number.js': { workerNumber: () => 0 }
});
const hooks = await runExample(findExample('docs/revoke.md', 'registry.hooks.open(ws)'), {
	'svelte-realtime/server': serverExports,
	'#lib/server/revocations.js': { startRevocations(workerData) {
		revocations = lib.startRevocations(workerData);
		const { destroy } = revocations;
		revocations.destroy = async () => { await destroy(); destroyed = true; };
		return revocations;
	} },
	// The user "7" has a number under the name `id`, as many databases give it.
	'#lib/server/sessions.js': { findUser: (user) => user === '7' ? { id: 7 } : { userId: user } }
});
const server = await createTestServer({ handler: {
	...hooks,
	close(ws, ctx) {
		const { userId, id } = ws.getUserData();
		closed.push([userId ?? id, ctx.code]);
		return hooks.close(ws, ctx);
	},
	upgrade: (ctx) => hooks.upgrade({ ...ctx, cookies: { session: new URL(ctx.url, 'http://localhost').searchParams.get('user') } })
} });

process.on('message', async ({ action, userId }) => {
	if (action === 'closed') return process.send(closed);
	if (action === 'revoke') return process.send({ closed: await revocations.revoke(userId, { reason: 'user_banned' }) });
	await server.close();
	await redis.quit();
	if (!destroyed) process.exitCode = 1;
	process.disconnect();
});
process.send({ url: server.wsUrl });
