import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, onTestFinished } from 'vitest';
import { get } from 'svelte/store';
import { connect, on } from 'svelte-adapter-uws/client';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { __stream } from '../src/client.js';
import {
	__register, __registerAggregate, __registerDerived, __registerEffect, __registerWebhookOut,
	_prepareHmr, _resetLifecycle, live, realtime, setBus, sourceGap
} from '../src/server.js';

const topic = 'orders';
const gap = '__realtime.gap';

async function watch(read, bus) {
	_resetLifecycle();
	const effects = [], reductions = [], transforms = [], posts = [];
	const receiver = createServer(async (req, res) => {
		let body = '';
		for await (const chunk of req) body += chunk;
		posts.push(JSON.parse(body).amount);
		res.end();
	});
	receiver.listen(0, '127.0.0.1');
	await once(receiver, 'listening');
	onTestFinished(async () => {
		await new Promise(resolve => receiver.close(resolve));
		_prepareHmr();
		setBus(null);
	});

	__registerEffect('orders/effect', live.effect([topic], (_event, data) => effects.push(data.amount)));
	const sum = live.aggregate(topic, {
		total: { init: () => 0, reduce(total, _event, data) { reductions.push(data); return total + data.amount; } }
	}, { topic: 'order-total', forget: 'retain' });
	__registerAggregate('orders/sum', sum);
	__registerWebhookOut('orders/webhook', live.webhooks.outbound([topic], {
		url: 'http://127.0.0.1:' + receiver.address().port, urlMode: 'off', maxConcurrent: 1,
		transform(_event, data) { transforms.push(data.amount); return data; }
	}));
	const stats = live.public(live.derived([topic], read));
	__register('orders/stats', stats);
	__registerDerived('orders/stats', stats);
	const server = await createTestServer({ handler: realtime({ bus }) });
	onTestFinished(() => server.close());

	async function check(expected) {
		// The last application event passes through the same serial webhook queue.
		await expect.poll(() => posts.at(-1)).toBe(expected.at(-1));
		expect({ effects, reductions: reductions.map(data => data.amount), transforms, posts }).toEqual({
			effects: expected, reductions: expected, transforms: expected, posts: expected
		});
		expect(await sum()).toEqual({ total: expected.reduce((a, b) => a + b) });
	}
	return { server, sum, check, reductions };
}

it.each(['publish', 'deliverReceived', 'sourceGap'])('refreshes only derived streams for a notice via %s', async method => {
	let runs = 0;
	const { server: { platform }, sum, check } = await watch(() => ++runs);
	platform.publish(topic, 'created', { amount: 10 });
	platform.publish(topic, 'created', { amount: 20 });
	expect(await sum()).toEqual({ total: 30 });
	const data = { source: 'postgres-notify', reason: 'reconnected' };
	if (method === 'sourceGap') sourceGap(platform, topic, { ...data, jitterMs: 100 });
	else platform[method](topic, gap, data, { seq: false, relay: false });
	expect(await sum()).toEqual({ total: 30 });
	expect(runs).toBe(3);
	platform.publish(topic, 'created', { amount: 40 });
	await check([10, 20, 40]);
});

it('keeps sequenced and malformed events with the reserved name in application delivery', async () => {
	let runs = 0;
	const { server: { platform }, check } = await watch(() => ++runs);
	const options = { seq: false };
	const data = { source: 'bridge' };
	const events = [
		[gap, data], [gap, data, { seq: null }], [gap, data, { seq: 42, relay: false }],
		[gap, {}, options], [gap, { source: '   ' }, options], [gap, { source: 42 }, options],
		[gap, { ...data, reason: 7 }, options], ['created', data, options]
	];
	const amounts = [];
	for (const [event, payload, opts] of events) {
		const amount = amounts.length + 1;
		platform.publish(topic, event, { ...payload, amount }, opts);
		amounts.push(amount);
		await Promise.resolve();
		expect(runs).toBe(amount);
	}
	await check(amounts);
});

const batches = ['batch', 'publishBatched'];
if (TEST_PLATFORM_CONTRACT.members.deliverReceivedBatch) batches.push('deliverReceivedBatch');
it.each(batches)('checks the sequence option of each %s entry', async method => {
	let runs = 0;
	const { server: { platform }, check } = await watch(() => ++runs);
	platform[method]([
		{ topic, event: gap, data: { source: 'bridge' }, options: { seq: false } },
		{ topic, event: gap, data: { source: 'bridge', amount: 10 }, options: { seq: 42, relay: false } }
	]);
	await check([10]);
	expect(runs).toBe(2);
});

function publishOne(platform, method, data, options) {
	if (batches.includes(method)) platform[method]([{ topic, event: gap, data, options }]);
	else platform[method](topic, gap, data, options);
}

it.each(['publish', 'batch', 'publishBatched'])('classifies %s before commit callbacks change the inputs', async method => {
	const { server: { platform }, check } = await watch(() => 1);
	const commits = [];
	for (const [seq, source, amount] of [[42, 'pg', 10], [false, 'pg', 20], [false, '', 30], [false, 'pg', 40]]) {
		const data = { source, amount };
		const options = { seq, relay: false, onCommit(receipt) {
			commits.push(receipt.seq);
			if (amount <= 20) options.seq = seq === false ? 42 : false;
			else data.source = source ? '' : 'pg';
		} };
		publishOne(platform, method, data, options);
	}
	expect(commits).toEqual([42, null, null, null]);
	platform.publish(topic, 'created', { amount: 50 });
	await check([10, 30, 50]);
});

it.skipIf(!process.env.REDIS_URL)('recognizes notices when a Redis commit receipt wraps the payload', async () => {
	const client = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
	onTestFinished(() => client.quit());
	const bus = createPubSubBus(client, { channel: randomUUID(), platformContract: TEST_PLATFORM_CONTRACT });
	const { server: { platform }, check, reductions } = await watch(() => 1, bus);
	let commits = 0;
	for (const method of ['publish', 'batch']) {
		publishOne(platform, method, { source: 'pg' }, { seq: false, onCommit() { commits++; } });
		publishOne(platform, method, { source: '', amount: 10 }, { seq: false, onCommit() { commits++; } });
		publishOne(platform, method, { source: 'pg' }, { seq: false });
		publishOne(platform, method, { source: '', amount: 20 }, { seq: false });
	}
	expect(commits).toBe(4);
	const original = { source: '', amount: 25 };
	const receipts = [];
	platform.batch([{ topic, event: gap, data: original, options: { seq: false } }], { onCommit: entry => receipts.push(entry.data) });
	expect(receipts[0]).toBe(original);
	expect(reductions.at(-1)).toBe(original);
	platform.publish(topic, 'created', { amount: 5 });
	await check([10, 20, 10, 20, 25, 5]);
});

it.skipIf(!process.env.REDIS_URL)('refreshes an open stream after Redis reconnects without forwarding the notice', async () => {
	const channel = randomUUID();
	const client = createRedisClient({
		url: process.env.REDIS_URL, autoShutdown: false,
		options: { connectionName: channel, retryStrategy: () => 1000 }
	});
	const { redis } = client;
	onTestFinished(async () => {
		try { await redis.del(channel); }
		finally { await client.quit(); }
	});
	const bus = createPubSubBus(client, { channel, platformContract: TEST_PLATFORM_CONTRACT });
	await redis.set(channel, 10);
	const read = async () => Number(await redis.get(channel));
	__register('orders/list', live.public(live.stream(topic, read, { merge: 'set' })));
	const { server, check } = await watch(read, bus);
	const connection = connect({ url: server.wsUrl });
	const orders = __stream('orders/list', { merge: 'set' });
	const stats = __stream('orders/stats', { merge: 'set' });
	const updates = [], notices = [];
	const stops = [
		orders.subscribe(() => {}), stats.subscribe(() => {}),
		on(topic).subscribe(frame => { if (frame?.sourceGap) notices.push(frame.data); }),
		on('orders/stats').subscribe(frame => { if (frame?.event === 'set') updates.push(frame.data); })
	];
	onTestFinished(() => { for (const stop of stops) stop(); connection.close(); });
	await expect.poll(() => [get(orders), get(stats)]).toEqual([10, 10]);

	// Disconnect only this bus's subscriber. The database changes while the channel is empty.
	const subscribers = await redis.client('LIST', 'TYPE', 'pubsub');
	const id = subscribers.split('\n').find(line => line.includes(' name=' + channel + ' '))?.match(/^id=(\d+) /)?.[1];
	expect(id).toBeDefined();
	expect(await redis.client('KILL', 'ID', id)).toBe(1);
	await redis.set(channel, 30);
	expect(await redis.pubsub('NUMSUB', channel)).toEqual([channel, 0]);
	// A snapshot reload of the output topic alone must not satisfy this check.
	await expect.poll(() => [get(orders), get(stats), updates], { timeout: 8000 }).toEqual([30, 30, [30]]);
	expect(notices).toEqual([{ source: 'redis-pubsub', reason: 'reconnected' }]);
	server.platform.publish(topic, 'created', { amount: 5 });
	await check([5]);
}, 15000);
