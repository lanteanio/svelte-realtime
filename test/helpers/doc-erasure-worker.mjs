// One server of a cluster for doc-erasure-cluster.redis.test.js: documents in
// Redis, the Redis relay between servers and the Redis erasure store.
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';
import { __register, configureForget, createRedisDocAdmissionStore, createRedisForgetClusterStore, live, realtime, startForgetCluster } from '../../src/server.js';

const [worker, namespace, keyPrefix] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
await redis.redis.ping();
const crdt = Object.assign(createCrdtCluster(redis), { binaryBytes: true });
const admissionStore = createRedisDocAdmissionStore(redis, { namespace });
const copy = topic => redis.key('copy:' + topic);
const declare = (path, options) => {
	const notes = live.doc({ guard: () => true, debounceWait: 10, debounceMaxWait: 20, snapshotEvery: 1, ...options });
	for (const [name, fn] of [['sync', notes.__docSync], ['update', notes.__docUpdate], ['close', notes.__docClose]]) __register(`${path}/notes/__doc/${name}`, fn, path);
};
declare('admissionStore', { topic: (_ctx, id) => 'admissionStore:' + id, admissionStore });
declare('persist', { topic: (_ctx, id) => 'persist:' + id, persist: {
	async load(topic) { const stored = await redis.redis.get(copy(topic)); return stored && Buffer.from(stored, 'base64'); },
	async store(topic, bytes) { await redis.redis.set(copy(topic), Buffer.from(bytes).toString('base64')); }
} });

// Each server deletes the stored copies once its own replica is gone.
let failures = 0;
configureForget({ store: { async purgeUser() {
	if (failures-- > 0) throw new Error('Database is away');
	return redis.redis.del(...['admissionStore:d', 'persist:d'].flatMap(topic => [admissionStore.key(topic), copy(topic)]));
} } });

const handler = realtime();
const server = await createTestServer({ handler: { ...handler, init(ctx) {
	ctx.platform.crdt = crdt;
	return handler.init(ctx);
} } });
let member;
const commands = {
	async join() {
		member = await startForgetCluster({
			store: createRedisForgetClusterStore(redis.redis, { namespace, workers: ['a', 'b'] }), worker, pollIntervalMs: 25, timeoutMs: 8000
		});
	},
	leave: () => member?.close(),
	failPurge(times) { failures = times; },
	forget: topic => live.forget('ann', { tenantId: null, cascade: { crdt: [topic] } }),
	stored: topic => redis.redis.exists(admissionStore.key(topic), copy(topic)),
	async stop() {
		await member?.close();
		await server.close();
		crdt.destroy();
		await redis.quit();
	}
};
process.on('message', async ({ id, op, arg }) => {
	let reply;
	try { reply = { id, result: await commands[op](arg) ?? null }; }
	catch (error) { reply = { id, error: String(error?.stack ?? error) }; }
	process.send(reply, () => { if (op === 'stop') process.exit(0); });
});
process.on('disconnect', () => process.exit(1));
process.send({ url: server.wsUrl });
