import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { findExample } from './helpers/doc-example.js';

const connectionString = process.env.INTEGRATION_POSTGRES_URL;
const guide = 'docs/postgres-notify.md';

it.skipIf(!connectionString)('fails the write of a large row with the row trigger and not with the ID trigger', async () => {
	const { default: { Client } } = await import('pg');
	const schema = 'rt_notify_' + randomUUID().replaceAll('-', '').slice(0, 16);
	const client = new Client({ connectionString });
	const received = [];
	client.on('notification', ({ payload }) => received.push(JSON.parse(payload)));
	await client.connect();
	try {
		await client.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}; LISTEN table_changes;`);
		await client.query('CREATE TABLE orders (id int PRIMARY KEY, user_id text NOT NULL, note text)');
		await client.query(findExample(guide, 'row_to_json(NEW)').content);
		await client.query('CREATE TRIGGER orders_changed AFTER INSERT OR UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION notify_order_change()');
		const insert = (id, length) => client.query('INSERT INTO orders VALUES ($1, $2, $3)', [id, 'u1', 'x'.repeat(length)]);

		await insert(1, 5);
		await expect(insert(2, 8000)).rejects.toThrow('payload string too long');
		expect((await client.query('SELECT id FROM orders')).rows).toEqual([{ id: 1 }]);

		await client.query(findExample(guide, "json_build_object('id', NEW.id)").content);
		await insert(2, 8000);
		await expect.poll(() => received).toEqual([
			{ topic: 'orders:u1', event: 'created', data: { id: 1, user_id: 'u1', note: 'xxxxx' } },
			{ topic: 'order-changes:u1', event: 'set', data: { id: 2 } }
		]);
	} finally {
		await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).finally(() => client.end());
	}
});
