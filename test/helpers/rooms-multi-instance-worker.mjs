// Independent realtime worker process backed by real Redis + PubSubBus for
// multi-instance room lifecycle tests (graceful shutdown, SIGKILL crash).
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createIdempotencyStore } from 'svelte-adapter-uws-extensions/redis/idempotency';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { __register, live, realtime } from '../../src/server.js';
import { _setRoomInstanceTimingForTests } from '../../src/server/room-instances.js';

const [slot, keyPrefix, options] = process.argv.slice(2);
const { maxDataBytes, localRooms, ...timing } = JSON.parse(options);
_setRoomInstanceTimingForTests({ tickMs: 500, repairMs: 5_000, ...timing });

const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
await redis.redis.ping();
const bus = createPubSubBus(redis, { channel: keyPrefix + 'pubsub', platformContract: TEST_PLATFORM_CONTRACT });
const replay = maxDataBytes && (await import('svelte-adapter-uws-extensions/redis/replay'))
	.createReplay(redis, { maxDataBytes, forgetUserId: ({ data }) => data.key });

const ownerChanges = [];
const room = live.room({
	topic: (ctx, id) => 'room:' + id,
	topicArgs: 1,
	init: async () => [],
	presence: (ctx) => ({ name: ctx.user.name ?? ctx.user.id, worker: slot }),
	owner: true,
	onOwnerChange: change => ownerChanges.push(change),
	enumerable: true,
	meta: (id) => ({ title: 'Room ' + id }),
	ownerOnly: ['start'],
	actions: {
		start: async (ctx, id) => ({ started: id, by: ctx.user.id }),
		give: async (ctx, id, to) => ctx.transferOwner(to)
	}
});
room.__setEnumId('multi/room');
__register('room/__data', room.__dataStream, 'room');
__register('room/__presence', room.__presenceStream, 'room');
__register('room/__owner', room.__ownerStream, 'room');
__register('room/__rooms', room.__roomsStream, 'room');
__register('room/start', room.__actions.start, 'room');
__register('room/give', room.__actions.give, 'room');
const board = live.multiplayer({
	topic: (ctx, id) => 'board:' + id,
	topicArgs: 1,
	init: async () => [],
	presence: (ctx) => ({ name: ctx.user.id }),
	typing: true, locks: true, selections: true, cursors: true,
	owner: true,
	onOwnerChange: change => ownerChanges.push(change)
});
__register('board/__data', board.__dataStream, 'board');
__register('board/__presence', board.__presenceStream, 'board');
__register('board/__presence/update', board.__presenceUpdate, 'board');
__register('board/__owner', board.__ownerStream, 'board');
__register('board/__cursors', board.__cursorStream, 'board');
__register('board/__cursor/move', board.__cursorMove, 'board');

const orders = [];
__register('shop/order', live.idempotent({ keyFrom: (ctx, id) => id, store: createIdempotencyStore(redis) }, async (ctx, id) => {
	orders.push(id);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	return { id, by: slot };
}), 'shop');

const rt = realtime({ bus });
const server = await createTestServer({
	handler: {
		...rt,
		upgrade: (req) => Object.fromEntries(new URL(req.url, 'http://localhost').searchParams),
		async init(ctx) {
			if (!localRooms) ctx.platform.redis = redis;
			if (replay) ctx.platform.replay = replay;
			return rt.init(ctx);
		}
	}
});

process.on('message', async ({ op, value }) => {
	try {
		if (op === 'stop') {
			await server.close();
			replay?.destroy();
			await redis.quit();
			process.send({ result: 'stopped' }, () => process.exit(0));
			return;
		}
		if (op === 'crash') {
			// Hard process death without running shutdown hooks or closing Redis.
			process.exit(99);
		}
		if (op === 'forget') {
			await live.forget(value, { scope: 'worker' });
			process.send({ result: 'forgotten' });
			return;
		}
		if (op === 'orders') {
			process.send({ result: orders });
			return;
		}
		if (op === 'ownerChanges') {
			process.send({ result: ownerChanges });
			return;
		}
		if (op === 'ownerReplay') {
			process.send({ result: await replay.read('room:' + value + ':owner', 0) });
			return;
		}
		process.send({ result: null });
	} catch (err) {
		process.send({ error: { message: err?.message || String(err) } });
	}
});

process.on('disconnect', () => process.exit(1));
process.send({ wsUrl: server.wsUrl });
