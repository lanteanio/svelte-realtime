import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as webhooks from 'svelte-adapter-uws/plugins/webhooks';
import { findExample, runExample } from './helpers/doc-example.js';

const modules = { 'svelte-adapter-uws/plugins/webhooks': webhooks };
const secret = 'current-secret';
const sign = (text, key = secret) => 'sha256=' + createHmac('sha256', key).update(text).digest('hex');
let server, received;

beforeEach(async () => {
	received = [];
	server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		received.push({ headers: request.headers, body: Buffer.concat(chunks) });
		response.writeHead(204).end();
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	await new Promise((resolve) => server.close(resolve));
});

/** What the real sender puts on the wire. */
async function deliver(options = { secret }) {
	const config = { url: `http://127.0.0.1:${server.address().port}/`, urlMode: 'off', ...options };
	expect(await webhooks.deliverWebhook(config, 'orders', 'created', { id: 7 })).toEqual({ ok: true });
	return received.at(-1);
}

/** The delivery with its timestamp moved from the header into the body. */
function moved({ headers, body }) {
	const { 'x-webhook-timestamp': timestamp, ...rest } = headers;
	return { headers: rest, body: Buffer.concat([Buffer.from(timestamp + '.'), body]) };
}

it('accepts a delivery once signed and fresh in the receiver of the guide', async () => {
	vi.stubEnv('WEBHOOK_SECRET', secret);
	const events = [];
	const { POST } = await runExample(findExample('docs/outbound-webhooks.md', 'export async function POST'), modules,
		{ handleEvent: async (event) => events.push(event) });
	const post = async ({ headers, body }) =>
		(await POST({ request: new Request('http://localhost/webhooks/orders', { method: 'POST', headers: new Headers(headers), body }) })).status;

	const delivery = await deliver();
	expect(await post(delivery)).toBe(204);
	expect(events).toEqual([{ event: 'created', data: { id: 7 } }]);
	expect(await post(await deliver({ secret: 'next-secret', previousSecret: secret }))).toBe(204);

	expect(await post(moved(delivery))).toBe(401);
	expect(await post({ headers: { ...delivery.headers, 'x-webhook-signature': sign(delivery.body) }, body: delivery.body })).toBe(401);
	expect(await post(await deliver({}))).toBe(401);
	expect(await post(await deliver({ secret: 'other-secret' }))).toBe(401);
	vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 301_000 });
	expect(await post(delivery)).toBe(401);
	expect(events).toHaveLength(2);
});

it('gives every copy of a delivery the same ID', async () => {
	const { deliveryId } = await runExample(findExample('docs/outbound-webhooks.md', 'export function deliveryId'),
		{ 'node:crypto': await import('node:crypto') });
	const first = await deliver();
	const signature = first.headers['x-webhook-signature'];
	for (const changed of [signature, signature + ',x', 'x,' + signature]) {
		const headers = { ...first.headers, 'x-webhook-signature': changed };
		expect(webhooks.verifyWebhookSignature(headers, first.body, { secret })).toBe(true);
		expect(deliveryId(headers, new Uint8Array(first.body).buffer)).toBe(deliveryId(first.headers, first.body));
	}
	expect(deliveryId(first.headers, Buffer.concat([first.body, Buffer.from(' ')]))).not.toBe(deliveryId(first.headers, first.body));
	expect(deliveryId({ ...first.headers, 'x-webhook-timestamp': '1' }, first.body)).not.toBe(deliveryId(first.headers, first.body));
});

it('accepts old and new senders in the receiver of the upgrade guide', async () => {
	const { verifyDuringUpgrade } = await runExample(findExample('docs/0.6-upgrade.md', 'verifyDuringUpgrade'), {
		...modules, 'node:crypto': await import('node:crypto')
	});
	const delivery = await deliver();
	const verify = ({ headers, body }) => verifyDuringUpgrade(headers, body, secret);
	const old = (body, ...keys) => ({ headers: { 'x-webhook-signature': keys.map((key) => sign(body, key)).join(',') }, body: Buffer.from(body) });
	const body = '{"event":"created"}';

	expect(verify(delivery)).toBe(true);
	expect(verify(old(body, secret))).toBe(true);
	expect(verify(old(body, secret, 'previous-secret'))).toBe(true);
	expect(verify(old(body, 'next-secret', secret))).toBe(true);

	expect(verify(moved(delivery))).toBe(false);
	expect(verify(old(body, 'other-secret'))).toBe(false);
	expect(verify(old(body, 'other-secret', 'third-secret'))).toBe(false);
	expect(verifyDuringUpgrade(old(body, '').headers, Buffer.from(body), '')).toBe(false);
	expect(verifyDuringUpgrade(old(body, '').headers, Buffer.from(body), undefined)).toBe(false);
	expect(verify({ headers: {}, body: delivery.body })).toBe(false);
	expect(verify({ headers: { ...delivery.headers, 'x-webhook-signature': sign(delivery.body) }, body: delivery.body })).toBe(false);
	vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 301_000 });
	expect(verify(delivery)).toBe(false);
});
