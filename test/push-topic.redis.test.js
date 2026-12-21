import { randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createTopicBroadcast } from 'svelte-adapter-uws-extensions/redis/topic-broadcast';

const url = process.env.REDIS_URL;
const topic = 'room:42';

async function worker(name, keyPrefix, mode = 'before init') {
	// Each server needs its own captured platform, and each viewer its own connection.
	vi.resetModules();
	const api = await import('../src/server.js');
	const { connect } = await import('svelte-adapter-uws/client');
	const { onPush } = await import('../src/client.js');
	const redis = keyPrefix && createRedisClient({ url, keyPrefix, autoShutdown: false });
	const coordinator = redis && createTopicBroadcast(redis);
	if (redis) onTestFinished(async () => {
		await coordinator.destroy();
		await redis.quit();
	});
	const bus = mode === 'after bus activation' ? createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT }) : undefined;
	const hooks = mode.startsWith('manual') ? null : api.realtime({ bus });
	const early = mode === 'before init' || mode === 'manual';
	const subscribed = Promise.withResolvers();
	const server = await createTestServer({ handler: {
		...hooks,
		async init(ctx) {
			if (coordinator && early) ctx.platform.topicBroadcast = coordinator;
			if (hooks) await hooks.init(ctx);
			else api.setCronPlatform(ctx.platform);
			if (!early && mode !== 'open') ctx.platform.topicBroadcast = coordinator;
		},
		open(ws, ctx) {
			if (mode === 'open') server.platform.topicBroadcast = coordinator;
			hooks?.open(ws, ctx);
			subscribed.resolve(ctx.platform.subscribe(ws, topic));
		}
	} });
	onTestFinished(() => server.close());
	// A coordinator assigned in init must already listen before the first socket.
	if (redis && mode !== 'open') await waitForSubscribers(redis, name === 'a' ? 1 : 2);
	const connection = connect({ url: server.wsUrl });
	onTestFinished(() => connection.close());
	const received = [];
	onTestFinished(onPush('question', data => {
		received.push(data);
		return name;
	}));
	expect(await subscribed.promise).toBeNull();
	if (mode === 'open') await waitForSubscribers(redis, 2);
	return { api, server, redis, hooks, received };
}

it('keeps topic requests local without a coordinator', async () => {
	const a = await worker('a');
	const b = await worker('b');
	const result = await a.api.live.push({ topic }, 'question', 1);
	expect(result).toEqual({ count: 1, delivered: 1, replies: ['a'], errors: [] });
	expect(a.received).toEqual([1]);
	expect(b.received).toEqual([]);
}, 15000);

it.each(['active', 'draining'])('checks late registration only on an active worker (%s)', async status => {
	const { api, server: { platform }, hooks } = await worker('a');
	await new Promise(setImmediate);
	const failures = [];
	onTestFinished(api.setOperationalEventSink(record => {
		if (record.severity === 'error') failures.push(record);
	}));
	api.setCronPlatform(platform);
	Object.defineProperty(platform, 'topicBroadcast', {
		configurable: true,
		get() { throw new Error('private configuration'); }
	});
	if (status === 'draining') await hooks.shutdown({ platform });
	await new Promise(setImmediate);
	delete platform.topicBroadcast;
	expect(failures.map(entry => entry.event)).toEqual(status === 'active' ? ['topic-broadcast.registration.failed'] : []);
	expect(JSON.stringify(failures)).not.toContain('private configuration');
}, 15000);

it('keeps visitors connected while a coordinator cannot register', async () => {
	const { api, server } = await worker('a');
	const failures = [];
	onTestFinished(api.setOperationalEventSink(record => {
		if (record.severity === 'error') failures.push(record);
	}));
	let broken = true;
	let registrations = 0;
	server.platform.topicBroadcast = {
		broadcast: async () => [],
		onRequest() {
			if (broken) throw new Error('private configuration');
			registrations++;
		}
	};
	// The server answers a subscribe frame only after its open hook succeeded.
	const visit = () => new Promise(resolve => {
		const visitor = new WebSocket(server.wsUrl);
		onTestFinished(() => visitor.close());
		visitor.onclose = event => resolve('closed ' + event.code);
		visitor.onmessage = event => { if (String(event.data).includes('"ref":7')) resolve('answered'); };
		visitor.onopen = () => visitor.send(JSON.stringify({ type: 'subscribe', topic, ref: 7 }));
	});
	expect(await visit()).toBe('answered');
	expect(await visit()).toBe('answered');
	expect(failures.map(entry => entry.event)).toEqual(['topic-broadcast.registration.failed']);
	expect(JSON.stringify(failures)).not.toContain('private configuration');
	broken = false;
	expect(await visit()).toBe('answered');
	expect(await visit()).toBe('answered');
	expect(registrations).toBe(1);
	expect(failures).toHaveLength(1);
}, 15000);

// Redis acknowledges SUBSCRIBE asynchronously. Observe the actual subscriptions
// without sending any requests that could start a worker's coordinator.
async function waitForSubscribers(redis, count) {
	const channel = redis.key('topic-broadcast:events');
	await expect.poll(() => redis.redis.pubsub('NUMSUB', channel), { timeout: 5000 }).toEqual([channel, count]);
}

describe.skipIf(!url)('topic broadcasts between Redis workers', () => {
	it('does not subscribe a coordinator after a cancelled bus activation', async () => {
		vi.resetModules();
		const { realtime } = await import('../src/server.js');
		const redis = createRedisClient({ url, keyPrefix: 'rt-topic-' + randomUUID() + ':', autoShutdown: false });
		const coordinator = createTopicBroadcast(redis);
		const bus = createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
		onTestFinished(async () => {
			await coordinator.destroy();
			await bus.deactivate();
			await redis.quit();
		});
		const server = await createTestServer({ handler: {} });
		onTestFinished(() => server.close());
		const hooks = realtime({ bus });
		const register = coordinator.onRequest;
		let registrations = 0;
		coordinator.onRequest = fn => { registrations++; return register(fn); };
		server.platform.topicBroadcast = coordinator;
		const activation = hooks.init({ platform: server.platform });
		await Promise.all([
			expect(activation).rejects.toMatchObject({ code: 'BUS_DEACTIVATED' }),
			bus.deactivate()
		]);
		await new Promise(setImmediate);
		expect(registrations).toBe(0);
		await waitForSubscribers(redis, 0);
	});

	for (const mode of ['before init', 'after init', 'after bus activation', 'manual', 'manual after capture', 'open']) {
		it.each(['notify', 'push'])('delivers the first live.%s to a passive worker (' + mode + ')', async method => {
			const keyPrefix = 'rt-topic-' + randomUUID() + ':';
			const a = await worker('a', keyPrefix);
			const b = await worker('b', keyPrefix, mode);
			const result = await a.api.live[method]({ topic }, 'question', { id: 1 });
			if (method === 'push') {
				expect(result).toEqual({ count: 2, delivered: 2, replies: ['a', 'b'], errors: [] });
			} else {
				expect(result).toBeUndefined();
			}
			await expect.poll(() => a.received).toEqual([{ id: 1 }]);
			await expect.poll(() => b.received).toEqual([{ id: 1 }]);
		}, 15000);
	}

	it('registers a replacement once and stops serving through the old coordinator', async () => {
		const keyPrefix = 'rt-topic-' + randomUUID() + ':';
		const a = await worker('a', keyPrefix);
		const b = await worker('b', keyPrefix);
		const replacement = createTopicBroadcast(b.redis);
		onTestFinished(() => replacement.destroy());
		const register = replacement.onRequest;
		let registrations = 0;
		replacement.onRequest = fn => { registrations++; return register(fn); };
		b.api.setCronPlatform(b.server.platform);
		b.server.platform.topicBroadcast = replacement;
		await waitForSubscribers(a.redis, 3);
		b.api.setCronPlatform(b.server.platform);
		expect(registrations).toBe(1);
		const result = await a.api.live.push({ topic }, 'question', 2);
		expect(result).toEqual({ count: 2, delivered: 2, replies: ['a', 'b'], errors: [] });
		expect(b.received).toEqual([2]);
	}, 15000);
});
