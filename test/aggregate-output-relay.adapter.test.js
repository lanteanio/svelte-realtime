import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { live, realtime, __registerAggregate, _resetAggregates, setBus, setCronPlatform } from '../src/server.js';

const sourceTopic = 'work:completed';
const outputTopic = 'work:counts:total';
const servers = [];
const buses = [];
let socket;

afterEach(async () => {
	socket?.close();
	socket = null;
	await Promise.all(buses.splice(0).map(bus => bus.deactivate()));
	await Promise.all(servers.splice(0).map(server => server.close()));
	_resetAggregates();
	setCronPlatform(null);
	setBus(null);
});

async function receiver() {
	let subscribed;
	const ready = new Promise((resolve) => { subscribed = resolve; });
	const server = await createTestServer({ handler: {
		async open(ws, { platform }) { subscribed(await platform.subscribe(ws, outputTopic)); }
	} });
	servers.push(server);
	const received = [];
	socket = new WebSocket(server.wsUrl);
	socket.addEventListener('message', ({ data }) => received.push(JSON.parse(data)));
	expect(await ready).toBeNull();
	return { server, received };
}

function registerProducer() {
	__registerAggregate('work/counts', live.aggregate(sourceTopic, {
		count: { init: () => 0, reduce: (count) => count + 1 }
	}, { topic: 'work:counts', windows: { total: { type: 'lifetime' } } }));
}

async function expectOutput(received) {
	await vi.waitFor(() => expect(received.filter(frame => frame.topic === outputTopic))
		.toEqual([expect.objectContaining({ event: 'set', data: { count: 1 } })]));
	expect(received.some(frame => frame.topic === sourceTopic)).toBe(false);
}

it('relays output from a compute worker to a subscriber through the adapter IPC model without an application bus', async () => {
	const { createClusterBus, createClusterRelay } = await import(new URL('./runtime/sim-cluster.js', import.meta.resolve('svelte-adapter-uws/testing')));
	const ipc = createClusterBus({ faultEngine: { plan: payload => [{ delayMs: 0, payload }] } });
	const { server: peer, received } = await receiver();
	ipc.register(1, frame => peer.platform.__relayReceive(frame));
	const relay = createClusterRelay({ workerId: 0, bus: ipc });
	registerProducer();
	const producer = await createTestServer({ handler: realtime(), __onPublish: relay.onPublish });
	servers.push(producer);

	producer.platform.publish(sourceTopic, 'complete', { id: 'one' });
	await expectOutput(received);
});

// Model Redis shard subscriptions and pipelines. Both sharded bus instances and
// both WebSocket endpoints use their real package implementations.
function redisTransport() {
	const subscribers = new Set();
	return {
		duplicate() {
			const sub = new EventEmitter();
			const channels = new Set();
			sub.channels = channels;
			sub.ssubscribe = async (...names) => names.forEach(name => channels.add(name));
			sub.sunsubscribe = async (name) => channels.delete(name);
			sub.disconnect = () => subscribers.delete(sub);
			subscribers.add(sub);
			return sub;
		},
		redis: { info: async () => 'redis_version:7.2.0\r\n', pipeline() {
			const commands = [];
			return {
				spublish: (channel, payload) => commands.push([channel, payload]),
				async exec() {
					return commands.map(([channel, payload]) => {
						const receivers = [...subscribers].filter(sub => sub.channels.has(channel));
						for (const sub of receivers) sub.emit('smessage', channel, payload);
						return [null, receivers.length];
					});
				}
			};
		} }
	};
}

it('relays output through the sharded bus to a worker that follows only output', async () => {
	const transport = redisTransport();
	// Both buses activate on createTestServer platforms, which declare the testing contract.
	const producerBus = createShardedBus(transport, { platformContract: TEST_PLATFORM_CONTRACT });
	const receiverBus = createShardedBus(transport, { platformContract: TEST_PLATFORM_CONTRACT });
	buses.push(producerBus, receiverBus);
	const { server: peer, received } = await receiver();
	await receiverBus.activate(peer.platform);
	await receiverBus.follow(outputTopic);
	registerProducer();
	const producer = await createTestServer({ handler: realtime({ bus: producerBus }) });
	servers.push(producer);
	await producerBus.activate(producer.platform);

	producer.platform.publish(sourceTopic, 'complete', { id: 'one' });
	await expectOutput(received);
});
