import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createRedisDocAdmissionStore } from '../src/server.js';

const url = process.env.REDIS_URL;

it('checks the client and the namespace', () => {
	const client = { eval() {} };
	for (const args of [[null, { namespace: 'a' }], [{}, { namespace: 'a' }], [client], [client, { namespace: 'a:b' }], [client, { namespace: '' }]]) {
		expect(() => createRedisDocAdmissionStore(...args)).toThrow(TypeError);
	}
});

describe.skipIf(!url)('Redis document storage', () => {
	const namespace = 'test_' + randomBytes(8).toString('hex');
	let redis, client, store;
	beforeAll(async () => {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		client = createRedisClient({ url, keyPrefix: namespace + ':', autoShutdown: false });
		redis = client.redis;
		store = createRedisDocAdmissionStore(client, { namespace });
	});
	afterAll(async () => {
		const keys = await redis.keys('*' + namespace + '*');
		if (keys.length) await redis.del(keys);
		await client.quit();
	});

	/** A document and the update each of its edits produced. */
	function writer() {
		const doc = new Y.Doc();
		let revision = null, count = 0;
		return {
			doc,
			get revision() { return revision; },
			async set(topic, key, value, target = store) {
				let update;
				const keep = bytes => { update = bytes; };
				doc.on('update', keep);
				doc.getMap('root').set(key, value);
				doc.off('update', keep);
				const next = 'line.' + ++count;
				const stored = await target.commit(topic, { expected: revision, revision: next, update, snapshot: () => Y.encodeStateAsUpdate(doc) });
				if (stored) revision = next;
				return stored;
			}
		};
	}

	function decode(updates) {
		const doc = new Y.Doc();
		for (const bytes of updates) Y.applyUpdate(doc, bytes);
		expect(doc.store.pendingStructs).toBeNull();
		return doc.getMap('root').toJSON();
	}

	it('returns the whole document or only what follows a known revision', async () => {
		expect(await store.load('a')).toBeNull();
		const a = writer();
		for (let i = 1; i <= 3; i++) expect(await a.set('a', 'k' + i, i)).toBe(true);
		const whole = await store.load('a');
		expect(whole).toMatchObject({ revision: 'line.3', complete: true });
		expect(decode(whole.updates)).toEqual({ k1: 1, k2: 2, k3: 3 });
		expect(await store.load('a', { since: 'line.3' })).toEqual({ revision: 'line.3', complete: false, updates: [] });
		const later = await store.load('a', { since: 'line.1' });
		expect(later).toMatchObject({ revision: 'line.3', complete: false });
		expect(later.updates).toHaveLength(2);
		expect(decode([whole.updates[0], ...later.updates])).toEqual({ k1: 1, k2: 2, k3: 3 });
		expect(await store.load('a', { since: 'unknown.1' })).toMatchObject({ complete: true });
		expect(await redis.ttl(store.key('a'))).toBe(-1);
		expect(store.key('a').startsWith(namespace + ':realtime:doc:')).toBe(true);
	});

	it('lets one of two commits on the same revision through and accepts a resent one', async () => {
		const a = writer();
		await a.set('race', 'base', 1);
		const change = revision => ({ expected: a.revision, revision, update: new Uint8Array([0, 0]), snapshot: () => new Uint8Array([0, 0]) });
		const results = await Promise.all(['x.1', 'x.2', 'x.3'].map(revision => store.commit('race', change(revision))));
		expect(results.filter(Boolean)).toHaveLength(1);
		const won = 'x.' + (results.indexOf(true) + 1);
		expect(await store.commit('race', change(won))).toBe(true);
		expect(await redis.hget(store.key('race'), 'n')).toBe('2');
	});

	it('replaces stored updates with a snapshot and still serves workers that are behind', async () => {
		const a = writer();
		let largest = 0;
		for (let i = 0; i < 200; i++) {
			await a.set('compact', 'value', i + 'x'.repeat(300));
			largest = Math.max(largest, Number(await redis.hlen(store.key('compact'))));
		}
		// Two hundred updates of more than 300 bytes hold one value.
		expect(await redis.memory('USAGE', store.key('compact'))).toBeLessThan(40000);
		expect(largest).toBeLessThan(60);
		const whole = await store.load('compact');
		expect(decode(whole.updates)).toEqual({ value: 199 + 'x'.repeat(300) });
		expect(await store.load('compact', { since: 'line.2' })).toMatchObject({ complete: true, revision: 'line.200' });
		const at = await redis.hget(store.key('compact'), 'br');
		const since = await store.load('compact', { since: at });
		expect(since.complete).toBe(false);
		expect(since.updates).toHaveLength(200 - Number(at.slice(5)));
	}, 30000);

	it('works with a client that only has eval, and after Redis forgot the scripts', async () => {
		const plain = createRedisDocAdmissionStore({ eval: (...args) => redis.eval(...args) }, { namespace });
		const a = writer();
		await a.set('plain', 'a', 1, plain);
		await redis.script('FLUSH');
		await a.set('plain', 'b', 2, plain);
		expect(decode((await plain.load('plain')).updates)).toEqual({ a: 1, b: 2 });
		expect(plain.key('plain')).toBe(store.key('plain').slice(namespace.length + 1));
		await a.set('flushed', 'c', 3);
		expect(a.revision).toBe('line.2');
		const b = writer();
		expect(await b.set('flushed', 'c', 3)).toBe(true);
	});

	it('creates a document from a persisted snapshot once', async () => {
		const doc = new Y.Doc();
		doc.getMap('root').set('old', true);
		const snapshot = Y.encodeStateAsUpdate(doc);
		await expect(store.seed('seeded', new Uint8Array(0))).rejects.toThrow(TypeError);
		expect(await store.seed('seeded', snapshot)).toBe(true);
		expect(await store.seed('seeded', snapshot)).toBe(false);
		const stored = await store.load('seeded');
		expect(stored).toMatchObject({ complete: true });
		expect(decode(stored.updates)).toEqual({ old: true });
	});
});
