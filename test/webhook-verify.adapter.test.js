// A webhook whose verify hands on the boolean of verifyWebhookSignature, on a
// real server with two clients.
import { createHmac } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { verifyWebhookSignature } from 'svelte-adapter-uws/plugins/webhooks';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

const secret = 'receiver-secret';

function signed(body, key = secret) {
	const timestamp = String(Math.floor(Date.now() / 1000));
	return {
		'x-webhook-timestamp': timestamp,
		'x-webhook-signature': 'sha256=' + createHmac('sha256', key).update(timestamp + '.' + body).digest('hex')
	};
}

it('publishes a signed delivery and refuses a forged one', async () => {
	__register('shop/orders', live.stream('orders', () => [], { merge: 'crud', key: 'id' }));
	const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'viewer' }) } });
	onTestFinished(async () => { await server.close(); _prepareHmr(); _resetLifecycle(); });
	const pages = await Promise.all([1, 2].map(async () => {
		const socket = new WebSocket(server.wsUrl);
		onTestFinished(() => socket.close());
		const frames = [];
		socket.addEventListener('message', ({ data }) => {
			if (typeof data !== 'string') return;
			const frame = JSON.parse(data);
			frames.push(...(frame.type === 'batch' ? frame.events : [frame]));
		});
		await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
		socket.send(JSON.stringify({ rpc: 'shop/orders', id: 's', args: [], stream: true }));
		await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ event: 's', data: expect.objectContaining({ ok: true }) })));
		return frames;
	}));
	const orders = live.webhook('orders', {
		verify: ({ body, headers }) => verifyWebhookSignature(headers, body, { secret }) && JSON.parse(body),
		transform: order => ({ event: 'created', data: { id: order.id ?? 'forged' } })
	});
	const body = '{"id":"o-1"}';
	const post = headers => orders.handle({ body, headers, platform: server.platform });
	expect(await post({})).toEqual({ status: 400, body: 'Verification failed' });
	expect(await post(signed(body, 'someone else'))).toEqual({ status: 400, body: 'Verification failed' });
	const transformRejected = vi.fn(() => ({ event: 'created', data: { id: 'unverified' } }));
	const rejected = live.webhook('orders', { verify: () => new Error('bad signature'), transform: transformRejected });
	expect(await rejected.handle({ body, headers: signed(body), platform: server.platform })).toEqual({ status: 400, body: 'Verification failed' });
	expect(transformRejected).not.toHaveBeenCalled();
	expect(await post(signed(body))).toEqual({ status: 200, body: 'OK' });
	for (const frames of pages) {
		await vi.waitFor(() => expect(frames.some(f => f.topic === 'orders' && f.event === 'created')).toBe(true));
		expect(frames.filter(f => f.topic === 'orders' && f.event === 'created').map(f => f.data)).toEqual([{ id: 'o-1' }]);
	}
});
