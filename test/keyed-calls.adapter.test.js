// Calls bound to one idempotency key in the same tick, from the real client
// through the adapter's test server to live.idempotent.

import { afterAll, beforeAll, expect, it } from 'vitest';

const { createTestServer } = await import('svelte-adapter-uws/testing');
const { connect } = await import('svelte-adapter-uws/client');
const { live, realtime, __register, _prepareHmr, _resetLifecycle } = await import('../src/server.js');
const { __rpc } = await import('../src/client.js');

let server, conn;
beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl });
});
afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
});

it('answers each payload for itself and refuses the second one under the same key', async () => {
	const charged = [];
	__register('keyed/charge', live.idempotent({}, async (_ctx, { amount }) => { charged.push(amount); return 'charged ' + amount; }));
	const charge = __rpc('keyed/charge').with({ idempotencyKey: 'cart-1' });
	const [first, repeated, other] = await Promise.allSettled([charge({ amount: 10 }), charge({ amount: 10 }), charge({ amount: 25 })]);
	expect(first).toEqual({ status: 'fulfilled', value: 'charged 10' });
	expect(repeated).toEqual(first);
	expect(other).toMatchObject({ status: 'rejected', reason: { code: 'IDEMPOTENCY_KEY_REUSED' } });
	expect(charged).toEqual([10]);
});
