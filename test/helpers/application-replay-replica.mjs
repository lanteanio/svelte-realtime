// Each worker has a server, its own client socket, and an independent registry.
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'svelte-adapter-uws/client';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { __register, __registerEffect, live, realtime } from '../../src/server.js';
import { __rpc, __stream, resumeOnline, simulateOffline } from '../../src/client.js';

const [name, storage, writer, history] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const bus = createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
const topic = name + ':items';
const log = redis.key('rows');
const replayOptions = { size: 512, forgetUserId: () => 'reader' };
let replay, pg;
if (storage === 'postgres') {
	const { createPgClient } = await import('svelte-adapter-uws-extensions/postgres');
	const { createReplay } = await import('svelte-adapter-uws-extensions/postgres/replay');
	pg = createPgClient({ connectionString: process.env.POSTGRES_URL, autoShutdown: false });
	replay = createReplay(pg, { ...replayOptions, table: name });
	await replay.ready();
} else if (storage !== 'log') {
	const { createReplay } = await import('svelte-adapter-uws-extensions/redis/replay');
	replay = createReplay(redis, { ...replayOptions, storage });
}

// RPUSH assigns one number per committed row across both processes. Start
// above 100 to distinguish our cursor from any store-generated sequence.
const offset = 100;
let loads = 0;
const cursors = [];
async function rows(after = offset) {
	const start = Math.max(0, after - offset);
	const ids = await redis.redis.lrange(log, start, -1);
	return ids.map((id, i) => ({ id, seq: offset + start + i + 1 }));
}
const merge = { merge: 'latest', max: 512 };
let tailArrived = false;
__registerEffect('items/watch', live.effect([topic], (_event, data) => {
	if (data.id === 'tail') tailArrived = true;
}));
__register('items/read', live.public(live.stream(topic, () => {
	loads++;
	return rows();
}, {
	...merge,
	replay: !!replay,
	delta: {
		async fromSeq(seq) {
			cursors.push(seq);
			return (await rows(seq)).map(data => ({ seq: data.seq, event: 'created', data }));
		}
	}
})));

const reserved = Promise.withResolvers();
const release = Promise.withResolvers();
const heldId = 'held-' + writer;
__register('items/write', live.public(live(async (ctx, id) => {
	if (id === 'repeat') {
		const [base] = await rows();
		ctx.publish(topic, 'created', base, { seq: base.seq });
		return id;
	}
	const seq = offset + await redis.redis.rpush(log, id);
	if (id === heldId) {
		reserved.resolve();
		await release.promise;
	}
	ctx.publish(topic, 'created', { id, seq }, { seq });
	return id;
})));

const hooks = realtime({ bus });
const server = await createTestServer({ handler: {
	...hooks,
	init(ctx) {
		if (replay) ctx.platform.replay = replay;
		return hooks.init(ctx);
	},
	upgrade: () => ({ id: 'reader' })
} });
if (history === 'counted') {
	// One process writes, both start from the same rows.
	if (writer === 'a') for (const id of ['old0', 'old1', 'old2']) {
		const seq = offset + await redis.redis.rpush(log, id);
		await replay.publish({ publish: () => true }, topic, 'created', { id, seq });
	}
	else while (await replay.seq(topic) < 3) await delay(10);
}
const socket = connect({ url: server.wsUrl });
const store = __stream('items/read', merge);
await store.attach();
const write = __rpc('items/write');

async function until(ready) {
	const deadline = Date.now() + 10000;
	while (!ready()) {
		if (Date.now() >= deadline) throw new Error('Rows did not settle: ' + JSON.stringify({ loads, cursors, rows: store.current }));
		await delay(10);
	}
}

let held;
async function command({ action, ids, count }) {
	if (action === 'offline') simulateOffline();
	if (action === 'waitForTail') await until(() => tailArrived);
	if (action === 'resume') resumeOnline();
	if (action === 'hold') {
		held = write(heldId);
		await Promise.race([reserved.promise, held]);
	}
	if (action === 'release') {
		release.resolve();
		if (await held !== heldId) throw new Error('Held write was not acknowledged');
	}
	if (action === 'write') {
		for (const id of ids) {
			if (await write(id) !== id) throw new Error('Write was not acknowledged');
		}
	}
	if (count !== undefined) await until(() => store.phase.current === 'attached' && store.current.length >= count);
	return { loads, cursors, rows: store.current };
}

process.on('message', async request => {
	try {
		if (request.action === 'stop') {
			release.resolve();
			store.detach();
			socket.close();
			await server.close();
			await bus.deactivate();
			replay?.destroy();
			await pg?.end();
			await redis.quit();
			process.disconnect();
			return;
		}
		process.send(await command(request));
	} catch (error) {
		process.send({ error: error.stack });
	}
});
process.send('ready');
