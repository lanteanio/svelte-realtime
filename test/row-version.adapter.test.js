// The rows of a crud stream whose revision is a BIGINT column: the database
// driver returns it as text, in the loader and in what a handler publishes.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __rpc, __stream } from '../src/client.js';

let server, connection;
beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'ann' }) } });
	connection = connect({ url: server.wsUrl });
});
afterAll(async () => {
	connection?.close();
	await server?.close();
	_prepareHmr();
});

it('shows every edit of rows whose revisions have fewer digits', async () => {
	const table = Array.from({ length: 40 }, (_, i) => ({ id: i, rev: String(30 * (i + 1)), title: 'old' }));
	let sequence = 1234;
	__register('bigint/rows', live.public(live.stream('bigint', async () => table.map((row) => ({ ...row })), { rowVersion: 'rev' })));
	__register('bigint/edit', live.public(live(async (ctx, id) => {
		table[id] = { id, rev: String(++sequence), title: 'new' };
		ctx.publish('bigint', 'updated', table[id]);
	})));
	const rows = __stream('bigint/rows', { merge: 'crud', key: 'id', rowVersion: 'rev' });
	const off = rows.subscribe(() => {});
	await expect.poll(() => rows.current?.length).toBe(40);
	const edit = __rpc('bigint/edit');
	for (let id = 0; id < 40; id++) await edit(id);
	await expect.poll(() => rows.current.filter((row) => row.title === 'new').length).toBe(40);
	off();
});
