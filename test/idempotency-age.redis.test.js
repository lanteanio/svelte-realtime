// How long the shared stores remember a call from an offline queue, and what
// happens to a repeat they no longer know. With real Redis and PostgreSQL.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr } from '../src/server.js';
import { openRpcSocket, prepareStore } from './helpers/rpc-socket.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const run = randomUUID().replaceAll('-', '').slice(0, 12);

/** Each backend: its store, the milliseconds a result has left, and a way to drop all results. */
const backends = {
	async Redis() {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const { createIdempotencyStore } = await import('svelte-adapter-uws-extensions/redis/idempotency');
		const client = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: run + ':', autoShutdown: false });
		const store = createIdempotencyStore(client);
		const keys = () => client.redis.keys(run + ':idem:rpc2:*');
		return {
			store,
			async left() { const found = await keys(); return found.length === 1 ? client.redis.pttl(found[0]) : found.length; },
			forget: () => store.clear(),
			async close() { await store.clear(); await client.quit(); }
		};
	},
	async PostgreSQL() {
		const { createPgClient } = await import('svelte-adapter-uws-extensions/postgres');
		const { createIdempotencyStore } = await import('svelte-adapter-uws-extensions/postgres/idempotency');
		const client = createPgClient({ connectionString: process.env.INTEGRATION_POSTGRES_URL, autoShutdown: false });
		const table = 'rt_age_' + run;
		const store = createIdempotencyStore(client, { table, cleanupInterval: 0 });
		return {
			store,
			async left() {
				const { rows } = await client.query(`SELECT extract(epoch FROM expires_at - now()) * 1000 AS ms FROM ${table}`);
				return rows.length === 1 ? Number(rows[0].ms) : rows.length;
			},
			forget: () => store.clear(),
			async close() { store.destroy(); await client.query(`DROP TABLE IF EXISTS ${table}`); await client.end(); }
		};
	}
};

describe.each([['Redis', 'REDIS_URL'], ['PostgreSQL', 'INTEGRATION_POSTGRES_URL']])('a call from an offline queue with %s', (name, variable) => {
	const given = !!process.env[variable];
	let backend, server, socket, runs = 0, aheadMs = 0;
	const path = name.toLowerCase();

	beforeAll(async () => {
		if (!given) return;
		// The clock of this server. That of the store is the real one.
		setRuntimeEnv({ clock: { now: () => Date.now() + aheadMs } });
		backend = await backends[name]();
		await prepareStore(backend.store);
		__register(path + '/save', live.public(live.idempotent({ store: backend.store }, () => ++runs)));
		__register(path + '/named', live.public(live.idempotent({ store: backend.store, ttlSeconds: 48 * 3600 }, () => ++runs)));
		server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'ann' }) } });
		socket = await openRpcSocket(server.wsUrl);
	}, 60_000);
	afterAll(async () => {
		await socket?.close();
		await server?.close();
		await backend?.close();
		_prepareHmr();
		resetRuntimeEnv();
	}, 60_000);

	const call = (rpc, retry) => socket.call({ rpc: path + '/' + rpc, args: [1], idempotencyKey: 'off-1', retry });
	const mark = async () => (await socket.call({ rpc: '__offline/mark' })).data;

	it.skipIf(!given)('is remembered as long as the queue can repeat it, up to seven days', async () => {
		for (const [retry, wanted] of [[undefined, 2 * DAY], [{ keep: DAY }, 2 * DAY], [{ keep: 5 * DAY }, 5 * DAY], [{ keep: WEEK }, WEEK], [{ keep: 90 * DAY }, WEEK], [{ keep: 'x' }, 2 * DAY]]) {
			await backend.forget();
			expect(await call('save', retry)).toMatchObject({ ok: true });
			expect(Math.abs(await backend.left() - wanted)).toBeLessThan(60_000);
		}
		await backend.forget();
		expect(await call('named', { keep: WEEK })).toMatchObject({ ok: true });
		expect(Math.abs(await backend.left() - 2 * DAY)).toBeLessThan(60_000);
	}, 60_000);

	it.skipIf(!given)('gets its first answer again, and is refused once that may be gone', async () => {
		await backend.forget();
		runs = 0;
		aheadMs = 0;
		const since = await mark();
		expect(await call('save', { keep: WEEK })).toMatchObject({ ok: true, data: 1 });
		aheadMs = 3 * DAY;
		expect(await call('save', { keep: WEEK, since })).toMatchObject({ ok: true, data: 1 });
		await backend.forget();
		// Up to an hour before the end the clock of the server can be off.
		for (const [rpc, retry, days] of [['save', { since }, 7], ['save', { since }, 7 - 1 / 25], ['named', { since }, 3], ['named', { since }, 2], ['named', { since }, 2 - 1 / 25],
			['save', { age: WEEK }, 0], ['named', { age: 3 * DAY }, 0], ['save', { age: null }, 0], ['save', { since: 'nonsense' }, 0], ['save', { since: 1 }, 0]]) {
			aheadMs = days * DAY;
			expect(await call(rpc, { keep: WEEK, ...retry }), JSON.stringify([rpc, retry, days])).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_EXPIRED' });
			// The refusal leaves the key free.
			expect(await backend.left()).toBe(0);
		}
		expect(runs).toBe(1);
		aheadMs = 3 * DAY;
		expect(await call('save', { keep: WEEK, since })).toMatchObject({ ok: true, data: 2 });
	}, 60_000);
});
