import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';

const connectionString = process.env.INTEGRATION_POSTGRES_URL;

it.skipIf(!connectionString)('replays committed RPCs from PostgreSQL within each caller and tenant', async () => {
	const { createPgClient } = await import('svelte-adapter-uws-extensions/postgres');
	const { createIdempotencyStore } = await import('svelte-adapter-uws-extensions/postgres/idempotency');
	const client = createPgClient({ connectionString, autoShutdown: false });
	const table = 'rt_idem_' + randomUUID().replaceAll('-', '').slice(0, 16);
	const store = createIdempotencyStore(client, { table, cleanupInterval: 0 });
	const sockets = [];
	let server, calls = 0;
	try {
		const hooks = realtime({ tenant: user => user.org ?? null });
		const run = ctx => ({ user: ctx.user.id ?? null, tenant: ctx.tenantId ?? null, count: ++calls });
		__register('orders/save', live.public(live.idempotent({ store }, run)));
		__register('orders/shared', live.public(live.idempotent({ store, keyFrom: () => 'a:\0order:1' }, run)));
		const users = [{}, { id: 'alice' }, { id: 'bob' }, { org: 'orders' }, { org: 'orders', id: 'alice' }, { org: 'a', id: 'alice' }];
		server = await createTestServer({ handler: {
			...hooks,
			upgrade: req => ({ ...users[Number(new URL(req.url, 'http://localhost').searchParams.get('user'))] })
		} });
		async function connect(index) {
			const socket = new WebSocket(server.wsUrl + '?user=' + index);
			sockets.push(socket);
			const replies = new Map();
			socket.onmessage = ({ data }) => {
				const frame = JSON.parse(data);
				if (frame.topic === '__rpc') replies.set(frame.event, frame.data);
			};
			await once(socket, 'open');
			return async (rpc = 'orders/save', n = 1, idempotencyKey = 'a:order:1') => {
				const id = randomUUID();
				socket.send(JSON.stringify({ rpc, id, args: [n], idempotencyKey }));
				await expect.poll(() => replies.has(id), { timeout: 5000 }).toBe(true);
				return replies.get(id);
			};
		}
		for (const [i, user] of users.entries()) {
			const call = await connect(i);
			const expected = { ok: true, data: { user: user.id ?? null, tenant: user.org ?? null, count: i + 1 } };
			expect(await call()).toMatchObject(expected);
			expect(await call()).toMatchObject(expected);
			expect(await call('orders/save', 2)).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' });
		}
		const anonymous = await connect(0);
		expect(await anonymous('orders/save', 1, 'bad\0key')).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		const shared = await anonymous('orders/shared');
		expect(shared).toMatchObject({ ok: true, data: { count: users.length + 1 } });
		const signedIn = await connect(1);
		expect(await signedIn('orders/shared')).toMatchObject({ ok: true, data: shared.data });
		expect(calls).toBe(users.length + 1);
		const { rows } = await client.query(`SELECT svti_idempotency_key FROM ${table}`);
		expect(rows).toHaveLength(calls);
		for (const row of rows) expect(row.svti_idempotency_key).not.toContain('\0');
		expect(await store.purgeUser('orders', 'alice')).toBe(1);
		expect(await signedIn()).toMatchObject({ ok: true, data: { count: 2 } });
	} finally {
		for (const socket of sockets) socket.close();
		await server?.close();
		_prepareHmr();
		_resetTenantResolver();
		store.destroy();
		try {
			await client.query(`DROP TABLE IF EXISTS ${table}`);
			const { rows } = await client.query("SELECT to_regclass('svti_schema_migrations') AS ledger");
			if (rows[0].ledger) await client.query('DELETE FROM svti_schema_migrations WHERE table_name = $1', [table]);
		} finally { await client.end(); }
	}
}, 30000);
