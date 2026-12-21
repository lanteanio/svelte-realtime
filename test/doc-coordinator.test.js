import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, __register, handleRpc, _resetCrdt } from '../src/server.js';
import { _crdtDecls } from '../src/server/crdt.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

afterEach(() => {
	vi.restoreAllMocks();
	_resetCrdt();
});

function document() {
	// Both instances hold the body. Only one knows about the new title.
	const source = new Y.Doc();
	const fields = source.getMap('fields');
	fields.set('body', 'a'.repeat(120000));
	const base = Y.encodeStateAsUpdate(source);
	const vector = Y.encodeStateVector(source);
	fields.set('title', 'draft');
	const full = Y.encodeStateAsUpdate(source);
	const diff = Y.encodeStateAsUpdate(source, vector);
	return { base, vector, full, diff };
}

function edit(key) {
	const editor = new Y.Doc();
	editor.getMap('fields').set(key, true);
	return Y.encodeStateAsUpdate(editor);
}

let serial = 0;
async function mount(coordinator, snapshot, options = {}) {
	const topic = 'notebook-' + ++serial;
	const declKey = 'topic:' + topic;
	const platform = Object.assign(mockPlatform(), { crdt: coordinator });
	const ws = mockWs({ id: 'editor' });
	const board = live.doc({ topic, guard: () => true, persist: { load: () => snapshot }, ...options });
	const path = topic + '/board/__doc/';
	__register(path + 'sync', board.__docSync, topic);
	__register(path + 'update', board.__docUpdate, topic);
	async function call(method, args = []) {
		const id = 'c' + ++serial;
		expect(handleRpc(ws, toArrayBuffer({ rpc: path + method, id, args }), platform)).toBe(true);
		const response = () => platform.sent.find(frame => frame.event === id)?.data;
		await expect.poll(response, { interval: 5 }).toMatchObject({ ok: true });
		return response().data;
	}
	const sync = await call('sync');
	return { topic, declKey, platform, sync, call };
}

function transport(binaryBytes) {
	return {
		...(binaryBytes && { binaryBytes: true }),
		onMessage: vi.fn(),
		sendSyncReply: vi.fn(),
		relayUpdate: vi.fn(),
		requestSync: vi.fn()
	};
}

it.each([false, true])('returns the exact missing edit for either state vector representation (binaryBytes=%s)', async binary => {
	const coordinator = transport(binary);
	const { base, vector, full, diff } = document();
	const { topic, declKey, sync, call } = await mount(coordinator, full);
	expect(typeof sync.diff === 'string' && typeof sync.sv === 'string').toBe(true);
	expect(coordinator.requestSync.mock.calls[0][2]).toBeInstanceOf(binary ? Uint8Array : Array);
	const [handlers] = coordinator.onMessage.mock.calls[0];
	for (const sv of [vector, Array.from(vector)]) {
		handlers.onSyncRequest(declKey, topic, sv, 'peer');
		const [key, name, update, to] = coordinator.sendSyncReply.mock.calls.at(-1);
		expect([key, name, to]).toEqual([declKey, topic, 'peer']);
		expect(update.length).toBe(diff.length);
		expect(update).toBeInstanceOf(binary || sv === vector ? Uint8Array : Array);
		const reader = new Y.Doc();
		Y.applyUpdate(reader, base);
		Y.applyUpdate(reader, new Uint8Array(update));
		expect(Y.encodeStateAsUpdate(reader, vector)).toEqual(diff);
		expect(reader.getMap('fields').get('title')).toBe('draft');
	}
	// The coordinator also reads a snapshot with an empty vector and
	// captures the synchronous reply before onSyncRequest returns.
	handlers.onSyncRequest(declKey, topic, new Uint8Array(0), 'self');
	const snapshot = coordinator.sendSyncReply.mock.calls.at(-1)[2];
	expect(snapshot).toBeInstanceOf(Uint8Array);
	expect(Buffer.compare(snapshot, full)).toBe(0);
	const update = edit('local');
	await call('update', [Array.from(update)]);
	const relayed = coordinator.relayUpdate.mock.calls.at(-1)[2];
	expect(relayed).toBeInstanceOf(binary ? Uint8Array : Array);
	expect(new Uint8Array(relayed)).toEqual(update);
});

it('relays recovered edits as typed updates on a fresh persistence lease', async () => {
	const coordinator = transport(true);
	let first = true;
	coordinator.acquirePersistDetailed = async () => {
		const fresh = first;
		first = false;
		return { acquired: true, fresh };
	};
	const save = vi.fn();
	let stored = null;
	const { call } = await mount(coordinator, null, {
		snapshotEvery: 1,
		persist: { load: () => stored, store: save }
	});
	stored = edit('previousWriter');
	await call('update', [Array.from(edit('local'))]);
	await expect.poll(() => save.mock.calls.length).toBeGreaterThan(0);
	const peer = new Y.Doc();
	for (const [, , bytes] of coordinator.relayUpdate.mock.calls) {
		expect(bytes).toBeInstanceOf(Uint8Array);
		Y.applyUpdate(peer, bytes);
	}
	expect(peer.getMap('fields').toJSON()).toEqual({ previousWriter: true, local: true });
});

it('checks current ownership without encoding and merges both byte formats without echo', async () => {
	const coordinator = transport(true);
	const { topic, declKey, platform, call } = await mount(coordinator, null);
	const [handlers] = coordinator.onMessage.mock.calls[0];
	const diff = vi.spyOn(_crdtDecls.get(declKey).authority, 'diff');
	expect(handlers.hasTopic(declKey, topic)).toBe(true);
	expect(handlers.hasTopic(declKey, 'absent')).toBe(false);
	expect(handlers.hasTopic('absent', topic)).toBe(false);
	handlers.onSyncRequest(declKey, 'absent', new Uint8Array(0), 'peer');
	expect(diff).not.toHaveBeenCalled();
	expect(coordinator.sendSyncReply).not.toHaveBeenCalled();
	handlers.onUpdate(declKey, topic, edit('typed'));
	handlers.onUpdate(declKey, topic, Array.from(edit('array')));
	handlers.onSyncReply(declKey, topic, edit('typedReply'));
	handlers.onSyncReply(declKey, topic, Array.from(edit('arrayReply')));
	const replica = new Y.Doc();
	Y.applyUpdate(replica, Buffer.from((await call('sync')).diff, 'base64'));
	expect(replica.getMap('fields').toJSON()).toEqual({ typed: true, array: true, typedReply: true, arrayReply: true });
	expect(platform.published.filter(m => m.event === 'crdt')).toHaveLength(4);
	expect(coordinator.relayUpdate).not.toHaveBeenCalled();
	_resetCrdt();
	expect(handlers.hasTopic(declKey, topic)).toBe(false);
});

// REDIS_URL points to a real Redis instance. Each test owns a unique channel.
const url = process.env.REDIS_URL;
it.skipIf(!url)('exchanges a differential sync and incremental edits via two Redis coordinators', async ({ onTestFinished }) => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const { createCrdtCluster } = await import('svelte-adapter-uws-extensions/redis/crdt');
	const keyPrefix = 'rt-doc-' + randomUUID() + ':';
	const clients = [0, 1].map(() => createRedisClient({ url, keyPrefix, autoShutdown: false }));
	const [origin, peer] = clients.map(client => Object.assign(createCrdtCluster(client), { binaryBytes: true }));
	onTestFinished(async () => {
		origin.destroy();
		peer.destroy();
		await Promise.all(clients.map(client => client.quit()));
	});
	const reply = Promise.withResolvers();
	const update = Promise.withResolvers();
	peer.onMessage({
		onSyncReply: (_key, _topic, bytes) => reply.resolve(new Uint8Array(bytes)),
		onUpdate: (_key, _topic, bytes) => update.resolve(new Uint8Array(bytes))
	});
	const { base, vector, full, diff } = document();
	const { topic, declKey, platform, call } = await mount(origin, full);
	const channel = clients[0].key('crdt:events');
	// Both coordinators connect and subscribe within the test's own deadline,
	// not the one second expect.poll allows by default.
	await expect.poll(async () => Number((await clients[0].redis.pubsub('NUMSUB', channel))[1]), { timeout: 10000 }).toBe(2);
	peer.requestSync(declKey, topic, vector);
	const received = await reply.promise;
	expect(received.length).toBe(diff.length);
	expect(received).toEqual(diff);
	const reader = new Y.Doc();
	Y.applyUpdate(reader, base);
	Y.applyUpdate(reader, received);
	expect(reader.getMap('fields').get('title')).toBe('draft');
	const local = edit('local');
	await call('update', [Array.from(local)]);
	expect(await update.promise).toEqual(local);
	// Wait for the actual publication under the test's overall deadline.
	// An unrelated message must not count as receipt of the remote edit.
	const publication = Promise.withResolvers();
	const publish = platform.publish;
	vi.spyOn(platform, 'publish').mockImplementation((...args) => {
		const result = publish.apply(platform, args);
		if (args[1] === 'crdt') publication.resolve();
		return result;
	});
	const remote = edit('remote');
	peer.relayUpdate(declKey, topic, remote);
	await publication.promise;
	expect(platform.published.filter(m => m.event === 'crdt')).toHaveLength(2);
	expect(platform.published.at(-1).data.bytes).toEqual(Array.from(remote));
}, 15000);
