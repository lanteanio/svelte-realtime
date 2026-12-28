import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';
import { __rpc } from '../src/client.js';
import { live, realtime, __register, _resetCrdt } from '../src/server.js';
import { _crdtDecls } from '../src/server/crdt.js';

const url = process.env.REDIS_URL;
const leaseMs = 600;

function edit(key) {
	const doc = new Y.Doc();
	doc.getMap('body').set(key, true);
	return Y.encodeStateAsUpdate(doc);
}

async function setup(ctx, persistence, { requiresFence = false } = {}) {
	const keyPrefix = 'snapshot-' + randomUUID() + ':';
	const clients = [0, 1].map(() => createRedisClient({ url, keyPrefix, autoShutdown: false }));
	const [writer, peer] = clients.map(c => createCrdtCluster(c, { persistLeaseMs: leaseMs }));
	const client = clients[0];
	const topic = 'page-' + randomUUID();
	const lease = client.key('crdt:persist:' + topic);
	const errors = [];
	let server, connection;
	ctx.onTestFinished(async () => {
		connection?.close();
		await server?.close();
		_resetCrdt();
		writer.destroy();
		peer.destroy();
		const keys = await client.redis.keys(keyPrefix + '*');
		if (keys.length) await client.redis.del(keys);
		await Promise.all(clients.map(c => c.quit()));
	});
	// Closing a dirty document starts a write. A skipped takeover would
	// never reach the finally block that releases its stalled store.
	if (requiresFence && !peer.persistWithLease) ctx.skip('Coordinator predates fenced writes');
	const doc = live.doc({
		topic, guard: () => true, persist: persistence(client), debounceWait: 60000, debounceMaxWait: 60000,
		onError: e => errors.push(e)
	});
	const path = topic + '/page/__doc/';
	__register(path + 'sync', doc.__docSync, topic);
	__register(path + 'update', doc.__docUpdate, topic);
	const hooks = realtime();
	server = await createTestServer({ handler: {
		...hooks, init(ctx) {
			ctx.platform.crdt = writer;
			return hooks.init(ctx);
		}
	} });
	connection = connect({ url: server.wsUrl });
	await __rpc(path + 'sync')([], 1);
	await __rpc(path + 'update')(Array.from(edit('local')), 1);
	const { authority } = _crdtDecls.get('topic:' + topic);
	return { client, lease, peer, topic, errors, flush: () => authority.persistNow(topic) };
}

it.skipIf(!url)('keeps unsaved edits after a refused lease without reporting a storage failure', async ctx => {
	const saved = [];
	const { client, lease, topic, flush, errors } = await setup(ctx, () => ({
		load: () => null, store: (_topic, bytes) => { saved.push(bytes); }
	}));
	await client.redis.set(lease, 'busy', 'PX', 10000);
	expect(await flush()).toMatchObject({ ok: false, failed: [topic], declined: [] });
	expect(saved).toEqual([]);
	expect(errors).toEqual([]);
	await client.redis.del(lease);
	expect((await flush()).ok).toBe(true);
	expect(saved).toHaveLength(1);
}, 15000);

for (const reset of [false, true]) it.skipIf(!url)('renews a stalled write, rejects it after takeover and merges the new snapshot (counter reset: ' + reset + ')', async ctx => {
	const pause = Promise.withResolvers();
	const started = Promise.withResolvers();
	const reads = new WeakMap();
	const attempts = [];
	// The storage transaction checks the revision read under this lease as
	// well as the fence, even if the former writer ignores cancellation.
	let first = true;
	const write = `
		local revision = redis.call('HGET', KEYS[1], 'revision') or '0'
		local fence = redis.call('HGET', KEYS[1], 'fence') or '0'
		if revision ~= ARGV[1] or tonumber(fence) >= tonumber(ARGV[2]) then return 0 end
		redis.call('HSET', KEYS[1], 'fence', ARGV[2], 'state', ARGV[3])
		redis.call('HINCRBY', KEYS[1], 'revision', 1)
		return 1`;
	const persistence = client => ({
		async load(_topic, { signal }) {
			const [revision, state] = await client.redis.hmgetBuffer(client.key('snapshot'), 'revision', 'state');
			reads.set(signal, Number(revision));
			return state;
		},
		async store(_topic, bytes, info) {
			if (first) {
				first = false;
				started.resolve(info);
				await pause.promise;
			}
			const accepted = await client.redis.eval(write, 1, client.key('snapshot'), reads.get(info.signal), info.fence, Buffer.from(bytes));
			attempts.push(accepted === 1);
		}
	});
	const { client, lease, peer, topic, flush } = await setup(ctx, persistence, { requiresFence: true });
	// A replacement Redis server with an older clock and no counter can
	// award a lower fence. Only the revision check then stops this writer.
	const counter = client.key('crdt:persist:fence:{' + lease + '}');
	if (reset) await client.redis.set(counter, '8000000000000000');
	const stale = flush();
	try {
		const info = await started.promise;
		expect(info?.fence).toBeGreaterThan(0);
		expect(reads.get(info.signal)).toBe(0);
		await sleep(leaseMs * 1.5);
		expect((await peer.acquirePersistDetailed(topic)).acquired).toBe(false);
		expect(info.signal.aborted).toBe(false);
		await client.redis.del(lease);
		if (reset) await client.redis.del(counter);
		await expect.poll(() => info.signal.aborted, { timeout: 3000 }).toBe(true);
		const next = await peer.persistWithLease(topic, persistence(client), () => edit('remote'));
		expect(next.stored).toBe(true);
		if (reset) expect(next.fence).toBeLessThan(info.fence);
		else expect(next.fence).toBeGreaterThan(info.fence);
	} finally {
		pause.resolve();
	}
	expect(await stale).toMatchObject({ ok: false, failed: [topic] });
	expect(attempts).toEqual([true, false]);
	// Merging the peer's edit dirties the replica during the retry. Confirm
	// this write, then drain that extra edit as the normal scheduler would.
	expect(await flush()).toMatchObject({ failed: [], declined: [], timedOut: [] });
	expect(attempts).toEqual([true, false, true]);
	expect((await flush()).ok).toBe(true);
	const reader = new Y.Doc();
	Y.applyUpdate(reader, await client.redis.hgetBuffer(client.key('snapshot'), 'state'));
	expect(reader.getMap('body').toJSON()).toEqual({ local: true, remote: true });
	expect(await client.redis.exists(lease)).toBe(0);
}, 15000);
