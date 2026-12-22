import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import {
	live, realtime, configureCron,
	__register, __registerEffect, __registerWebhookOut, __registerDerived
} from '../../src/server.js';

const [channel, role, hookUrl] = process.argv.slice(2);
const isLeader = role === 'leader';
const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
const bus = createPubSubBus(redis, { channel, platformContract: TEST_PLATFORM_CONTRACT });
configureCron({ leader: () => isLeader });

const effectIds = [];
const derivedValues = [];
let browserCalls = 0;

const lazy = loader => Object.assign(loader, { __lazy: true });

const orderEffect = live.effect(['orders'], (_event, data) => {
	effectIds.push(data.id);
}, { leaderOnly: true });

const orderWebhook = live.webhooks.outbound(['orders'], {
	url: hookUrl,
	urlMode: 'off',
	transform: (_event, data) => ({ id: data.id, role })
});

const orderDerived = live.derived(['orders'], async () => {
	return Number((await redis.redis.get(channel + ':count')) || 0);
}, { leaderOnly: true });

const derivedPath = 'orders/summary';
// Register lazily, matching Vite's generated registry.
__register(derivedPath, lazy(async () => orderDerived));
__registerDerived(derivedPath, lazy(async () => orderDerived));
__registerEffect('orders/effect', lazy(async () => orderEffect));
__registerWebhookOut('orders/webhook', lazy(async () => orderWebhook));

const server = await createTestServer({
	handler: realtime({ bus }),
	onConnect: () => { browserCalls++; }
});

let socket = null;
if (!isLeader) {
	socket = new WebSocket(server.wsUrl);
	const opened = Promise.withResolvers();
	socket.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.event === 'init' && frame.data?.ok) {
			derivedValues.push(frame.data.data);
			opened.resolve();
		}
		if (frame.topic === derivedPath && frame.event === 'set') {
			derivedValues.push(frame.data);
		}
	};
	await once(socket, 'open');
	socket.send(JSON.stringify({ rpc: derivedPath, id: 'init', args: [], stream: true, attach: true }));
	await opened.promise;
}

process.send('ready');

process.on('message', async ({ action }) => {
	try {
		if (action === 'stop') {
			socket?.close();
			await server.close();
			await redis.quit();
			process.disconnect();
		} else if (action === 'publish3') {
			for (let i = 1; i <= 3; i++) {
				await redis.redis.incr(channel + ':count');
				server.platform.publish('orders', 'created', { id: i });
				await sleep(25);
			}
			process.send('published');
		} else if (action === 'stats') {
			process.send({ effectIds, derivedValues, browserCalls });
		}
	} catch (error) {
		process.send({ error: error.message });
	}
});
