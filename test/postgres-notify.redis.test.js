import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres';
import { createNotifyBridge } from 'svelte-adapter-uws-extensions/postgres/notify';
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import { live, realtime, __register, __registerEffect } from '../src/server.js';
import { openTab, start, stopAll } from './helpers/example-app.js';

const project = Symbol.for('svelte-realtime.project-notify.v1');
const connectionString = process.env.POSTGRES_URL;
const url = process.env.REDIS_URL;
const row = { id: 27, email: 'ada@example.com', secret: 'private' };
const options = {
	merge: 'set',
	transform: ({ id, email }) => ({ order: id, email }),
	piiRedact: { fields: { email: 'mask', order: 'hash' }, hashSalt: 'orders' }
};

it('uses the active stream declarations even before a local subscription', async () => {
	const server = await createTestServer({ handler: realtime() });
	try {
		const apply = server.platform[project];
		expect(apply('updates', row)).toEqual({ data: row });
		__register('updates/latest', live.stream('updates', async () => row, options));
		expect(apply('updates', row)).toEqual({ data: { order: expect.stringMatching(/^[0-9a-f]{16}$/), email: '***' } });
		__register('updates/price', live.stream('price', async () => row, { transform: value => value.price }));
		expect(apply('price', { price: null })).toEqual({ data: null });
		expect(apply('price', { price: 0 })).toEqual({ data: 0 });
		expect(apply('price', null)).toEqual({ data: null });
		expect(apply('price', [{ price: 1 }, { price: 2 }])).toEqual({ data: [1, 2] });
		const failures = [];
		__register('updates/deferred', live.stream('deferred', async () => row, {
			...options,
			transform() { return Promise.reject(new Error('failed')); },
			async onError(error) { failures.push(error.message); throw new Error('report failed'); }
		}));
		expect(apply('deferred', row)).toBeNull();
		expect(apply('deferred', [row, row])).toBeNull();
		expect(failures).toEqual([expect.stringMatching(/synchronous/), expect.stringMatching(/synchronous/)]);
	} finally {
		await server.close();
	}
});

it.skipIf(!connectionString).each(['all', 'advisory'])('does not reload a stream while PostgreSQL notifies its topic (%s)', async mode => {
	const channel = 'stale_' + randomUUID().replaceAll('-', '');
	const topic = 'orders:' + channel;
	let loads = 0, received = 0;
	__register('stale/' + channel, live.public(live.stream(topic, async () => { loads++; return []; }, { staleAfterMs: 1500 })));
	const pg = createPgClient({ connectionString, autoShutdown: false });
	const bridge = createNotifyBridge(pg, {
		channel, platformContract: TEST_PLATFORM_CONTRACT,
		...(mode === 'advisory' ? { multiListener: 'advisory', lockId: randomInt(1, 2 ** 31), gapTopics: [] } : {})
	});
	const server = await createTestServer({ handler: realtime() });
	const socket = new WebSocket(server.wsUrl);
	try {
		socket.onmessage = ({ data }) => { if (JSON.parse(data).event === 'changed') received++; };
		await once(socket, 'open');
		await bridge.activate(server.platform);
		socket.send(JSON.stringify({ rpc: 'stale/' + channel, id: 'load', stream: true }));
		await expect.poll(() => loads).toBe(1);
		for (let i = 1; i <= 30; i++) {
			await pg.query('SELECT pg_notify($1, $2)', [channel, JSON.stringify({ topic, event: 'changed', data: row })]);
			await new Promise(resolve => setTimeout(resolve, 150));
		}
		await expect.poll(() => received).toBe(30);
		expect(loads).toBe(1);
		await expect.poll(() => loads, { timeout: 5000 }).toBe(2);
	} finally {
		socket.close();
		await bridge.deactivate();
		await pg.end();
		await server.close();
	}
}, 30000);

// Through 0.6.0-next.66 the bridge named only topics that it had forwarded before.
const namesOpenTopics = existsSync(new URL('../node_modules/svelte-adapter-uws-extensions/src/shared/gap-topics.js', import.meta.url));
it.skipIf(!connectionString || !namesOpenTopics)('shows the first order of a user whose LISTEN connection was away', async () => {
	const channel = 'away_' + randomUUID().replaceAll('-', '');
	const orders = { ann: [], bob: [] };
	const loads = { ann: 0, bob: 0 };
	__register('away/orders', live.stream((ctx) => channel + ':' + ctx.user.id, async ({ user }) => { loads[user.id]++; return [...orders[user.id]]; }, { access: live.access.owner() }));
	const pg = createPgClient({ connectionString, autoShutdown: false });
	const bridge = createNotifyBridge(pg, { channel, platformContract: TEST_PLATFORM_CONTRACT, reconnectInterval: 200 });
	const order = async (user, id) => {
		orders[user].push({ id });
		await pg.query('SELECT pg_notify($1, $2)', [channel, JSON.stringify({ topic: channel + ':' + user, event: 'created', data: { id } })]);
	};
	const listeners = async () => (await pg.query(`SELECT pid FROM pg_stat_activity WHERE query ILIKE 'LISTEN%${channel}%'`)).rows;
	const server = await start();
	try {
		await bridge.activate(server.platform);
		const shown = {};
		for (const user of ['ann', 'bob']) {
			const tab = await openTab(server, user);
			shown[user] = tab.watch(tab.__stream('away/orders', { merge: 'crud', key: 'id' }));
			await expect.poll(() => shown[user].value).toEqual([]);
		}
		// Bob has had no order since the server started.
		await order('ann', 1);
		await expect.poll(() => shown.ann.value).toEqual([{ id: 1 }]);
		const [{ pid }] = await listeners();
		await pg.query('SELECT pg_terminate_backend($1)', [pid]);
		await order('ann', 2);
		await order('bob', 3);
		await expect.poll(() => shown.bob.value, { timeout: 10_000 }).toEqual([{ id: 3 }]);
		await expect.poll(() => shown.ann.value, { timeout: 10_000 }).toEqual([{ id: 1 }, { id: 2 }]);
		expect(loads).toEqual({ ann: 2, bob: 2 });
	} finally {
		await bridge.deactivate();
		await pg.end();
		await stopAll();
	}
}, 30_000);

for (const mode of ['all', 'advisory', 'pubsub', 'sharded', 'standalone']) {
	const relay = mode === 'pubsub' || mode === 'sharded';
	const standalone = mode === 'standalone';
	it.skipIf(!connectionString || (relay && !url))(`projects PostgreSQL notifications once (${mode})`, async () => {
		const channel = 'orders_' + randomUUID().replaceAll('-', '');
		const topic = 'orders:' + channel;
		const rpc = 'orders/' + channel;
		const seen = [];
		__register(rpc, live.stream(topic, async () => row, options));
		__register(rpc + '/send', live(ctx => { ctx.publish(topic, 'local', row); }));
		__register(rpc + '/bad', live.stream(topic + ':bad', async () => row, {
			piiRedact() { throw new Error('redaction failed'); }
		}));
		__registerEffect(rpc + '/effect', live.effect([topic, topic + ':bad'], (event, data) => seen.push({ event, data })));

		const pg = createPgClient({ connectionString, autoShutdown: false });
		const metrics = createMetrics();
		const platformContract = TEST_PLATFORM_CONTRACT;
		const bridge = createNotifyBridge(pg, {
			channel, metrics, platformContract,
			...(mode === 'advisory' || relay ? { multiListener: 'advisory', lockId: randomInt(1, 2 ** 31), gapTopics: [] } : {})
		});
		// The published bridge through next.66 has no projection step or drop counter.
		const covered = !standalone && metrics.serialize().includes('notify_projection_dropped_total');
		const servers = [], clients = [], buses = [], sockets = [], received = [];
		let expected;
		try {
			for (let i = 0; i < (relay ? 2 : 1); i++) {
				const server = await createTestServer({ handler: standalone ? { subscribe: () => null } : realtime() });
				servers.push(server);
				if (relay) {
					const client = createRedisClient({ url, autoShutdown: false });
					clients.push(client);
					const bus = mode === 'sharded'
						? createShardedBus(client, { channelPrefix: channel + ':', platformContract })
						: createPubSubBus(client, { channel, platformContract });
					buses.push(bus);
					await bus.activate(server.platform);
					if (i && mode === 'sharded') await bus.follow(topic);
				}
				const socket = new WebSocket(server.wsUrl);
				sockets.push(socket);
				const frames = [];
				received.push(frames);
				socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
				await once(socket, 'open');
				socket.send(JSON.stringify(standalone ? { type: 'subscribe', topic, ref: channel } : { rpc, id: 'load', stream: true }));
				await expect.poll(() => frames.some(frame => standalone ? frame.type === 'subscribed' : frame.event === 'load' && frame.data.ok)).toBe(true);
				if (!standalone) {
					const initial = frames.find(frame => frame.event === 'load' && frame.data.ok).data.data;
					expected ??= initial;
					expect(initial).toEqual({ email: '***', order: expect.stringMatching(/^[0-9a-f]{16}$/) });
					expect(initial).toEqual(expected);
					socket.send(JSON.stringify({ rpc: rpc + '/send', id: 'send' }));
					await expect.poll(() => frames.find(frame => frame.event === 'local')?.data).toEqual(initial);
				}
			}
			const origin = servers[0].platform;
			await bridge.activate(relay ? buses[0].wrap(origin) : origin);
			const notify = name => pg.query('SELECT pg_notify($1, $2)', [channel, JSON.stringify({ topic: name, event: 'changed', data: row })]);
			if (!standalone) await notify(topic + ':bad');
			await notify(topic);
			for (const [i, frames] of received.entries()) {
				// Without its own step, a bridge in advisory mode publishes the raw row
				// here, and a bus wrapped around that platform relays it as it is.
				const projected = covered || (!standalone && mode !== 'all' && i === 0);
				await expect.poll(() => frames.filter(f => f.event === 'changed').map(f => f.data)).toEqual([projected ? expected : row]);
			}
			if (covered) {
				expect(metrics.serialize()).toContain(`notify_projection_dropped_total{channel="${channel}"} 1`);
				expect(seen.filter(e => e.event === 'changed')).toEqual(received.map(() => ({ event: 'changed', data: expected })));
			}
		} finally {
			await bridge.deactivate();
			await pg.end();
			for (const socket of sockets) socket.close();
			await Promise.all(buses.map(bus => bus.deactivate()));
			await Promise.all(clients.map(client => client.quit()));
			await Promise.all(servers.map(server => server.close()));
		}
	}, 15000);
}
