import { setTimeout as wait } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register } from '../../src/server.js';
import { _rpcIdempotencyKey } from '../../src/server/idempotency.js';

const [backend, name, role] = process.argv.slice(2);
const pg = backend === 'postgres';
const { createIdempotencyStore } = await import('svelte-adapter-uws-extensions/' + backend + '/idempotency');
const client = pg
	? (await import('svelte-adapter-uws-extensions/postgres')).createPgClient({ connectionString: process.env.INTEGRATION_POSTGRES_URL || process.env.POSTGRES_URL, autoShutdown: false })
	: (await import('svelte-adapter-uws-extensions/redis')).createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const store = createIdempotencyStore(client, { acquireTtl: 1, ...(pg ? { table: name, cleanupInterval: 0 } : {}) });
// Hold real replies after the database has started the lease. A renewal
// interval measured from the reply would exceed the one-second lifetime.
const slowReplies = {
	async acquire(...args) {
		const slot = await store.acquire(...args);
		if (!slot.acquired) return slot;
		await wait(750);
		return {
			...slot,
			async renew() {
				const renewed = await slot.renew();
				await wait(750);
				return renewed;
			}
		};
	}
};
// Hold the abort request before it reaches the real store. The failed
// handler must no longer keep the claim alive during this delay.
const slowAbort = {
	async acquire(...args) {
		const slot = await store.acquire(...args);
		if (!slot.acquired) return slot;
		return {
			...slot,
			async abort() {
				process.send('aborting');
				await wait(2000);
				await slot.abort();
			}
		};
	}
};
const backendStore = role === 'delayed' ? slowReplies : role === 'aborting' ? slowAbort : store;
__register('jobs/import', live.idempotent({ store: backendStore, ttlSeconds: 10 }, async () => {
	process.send('started');
	if (role === 'aborting') {
		await wait(450);
		throw new Error('cancel import');
	}
	if (role === 'active' || role === 'delayed') await wait(2300);
	return role;
}));
const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'alice' }) } });
process.on('message', async op => {
	if (op === 'remaining') {
		// Read the backend directly. The retry loop itself can wait five
		// seconds and would hide a claim that outlived its owner too long.
		const key = _rpcIdempotencyKey(null, 'jobs/import', 'alice', false, name);
		const ms = pg
			? (await client.query(`SELECT EXTRACT(EPOCH FROM expires_at - clock_timestamp()) * 1000 AS ms
				FROM ${name} WHERE svti_idempotency_key = $1 AND status = 'pending'`, [key])).rows[0]?.ms
			: await client.redis.pttl(client.key('idem:' + key));
		process.send(Number(ms ?? -1));
		return;
	}
	await server.close();
	if (pg) {
		store.destroy();
		if (role === 'second') {
			await client.query(`DROP TABLE IF EXISTS ${name}`);
			await client.query('DELETE FROM svti_schema_migrations WHERE table_name = $1', [name]);
		}
		await client.end();
	} else await client.quit();
	process.disconnect();
});
process.send(server.wsUrl);
