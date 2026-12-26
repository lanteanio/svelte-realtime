// One application worker for the document tests: a real adapter server with
// the Redis coordinator, and a real client with the shipped document runes.
// Run with fork(worker, [name, options as JSON]). Only Redis connects workers.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { compileModule } from 'svelte/compiler';
import * as Y from 'yjs';
import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';
import { __rpc, status } from '../../src/client.js';
import { __register, _resetCrdt, createRedisDocAdmissionStore, live, realtime } from '../../src/server.js';
import { _crdtDecls } from '../../src/server/crdt.js';

const src = file => pathToFileURL(resolve(import.meta.dirname, '../../src', file)).href;
const [name, json] = process.argv.slice(2);
const { storage = 'persist', binary = true, reconcile = 0, document = {}, guardMs = 0, storeMs = 0, leaseMs } = JSON.parse(json ?? '{}');
const path = 'rooms/board';
const updatePath = path + '/__doc/update';

// The runes are compiled next to the sources they import, and removed again.
const cache = resolve(import.meta.dirname, '../__doc_worker_rune__');
mkdirSync(cache, { recursive: true });
const directory = mkdtempSync(resolve(cache, 'worker-'));
async function loadRunes() {
	const { js } = compileModule(readFileSync(fileURLToPath(src('client-doc.svelte.js')), 'utf8'), { filename: 'client-doc.svelte.js', generate: 'client' });
	const reactivity = pathToFileURL(resolve(import.meta.dirname, '../../node_modules/svelte/src/reactivity/index-client.js')).href;
	const file = resolve(directory, 'client-doc.js');
	writeFileSync(file, js.code
		.replace("'svelte/reactivity'", JSON.stringify(reactivity))
		.replace(/'(\.\/[^']+\.js)'/g, (_match, relative) => JSON.stringify(src(relative))));
	return import(pathToFileURL(file).href);
}

const errors = [];

const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const coordinator = createCrdtCluster(redis, leaseMs ? { persistLeaseMs: leaseMs } : {});
const store = createRedisDocAdmissionStore(redis, { namespace: 'documents' });
const traffic = { stores: 0, loads: 0, commits: 0, conflicts: 0 };
const admissionStore = {
	async load(...args) {
		traffic.loads++;
		return store.load(...args);
	},
	async commit(...args) {
		const stored = await store.commit(...args);
		traffic[stored ? 'commits' : 'conflicts']++;
		return stored;
	}
};
const persist = {
	load: topic => redis.redis.getBuffer(redis.key('snapshot:' + topic)),
	store: async (topic, bytes) => {
		traffic.stores++;
		if (storeMs) await new Promise(done => setTimeout(done, storeMs));
		await redis.redis.set(redis.key('snapshot:' + topic), Buffer.from(bytes));
	}
};

const board = live.map({
	topic: 'board',
	guard: guardMs ? async () => { await new Promise(done => setTimeout(done, guardMs)); return true; } : () => true,
	...(storage === 'store' ? { admissionStore } : { persist }),
	onError: error => { errors.push(error.code ?? error.message); },
	...document
});
__register(path + '/__doc/sync', board.__docSync, path);
__register(updatePath, board.__docUpdate, path);
__register(path + '/__doc/close', board.__docClose, path);

const handler = realtime();
const server = await createTestServer({ handler: {
	...handler,
	init(ctx) {
		ctx.platform.crdt = coordinator;
		return handler.init(ctx);
	}
} });
const connection = connect({ url: server.wsUrl });
const runes = await loadRunes();
const [sync, update, close] = ['sync', 'update', 'close'].map(method => __rpc(path + '/__doc/' + method));
let mounts = 0;
const acquire = () => runes._acquireDoc(path, 'map', (bindMount, sendUpdate, canSendBinaryUpdate, syncDoc) => {
	let mountId;
	mounts++;
	return createCrdtChannel({
		reconcileIntervalMs: reconcile,
		transport: {
			...(binary && { ingress: { path: updatePath, room: [] }, canSendBinaryUpdate }),
			sendUpdate: bytes => sendUpdate(updatePath, [], bytes, mountId, (...args) => update.send(...args)),
			async sync(vector, id) {
				mountId = id;
				const reply = await syncDoc(vector, id, (...args) => sync(...args));
				bindMount(reply?.topic, id, reply);
				return reply;
			},
			close: id => close.send(id)
		}
	});
}, status);
let view = acquire();

async function until(check, what) {
	const end = Date.now() + 20000;
	while (!check()) {
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what + ': ' + JSON.stringify(state()));
		await new Promise(done => setTimeout(done, 5));
	}
}

const state = () => ({
	keys: view.size, synced: view.synced, degraded: view.degraded, lastRefusal: view.lastRefusal?.code ?? null,
	mounts, errors, traffic, loaded: _crdtDecls.get('topic:board')?.authority.has('board') ?? false
});

/** What the server holds, read through a second mount of its own. */
async function held() {
	const reply = await sync([], 0);
	let bytes = Buffer.from(reply.diff, 'base64');
	if (reply.sync) {
		const full = new Uint8Array(reply.sync.bytes);
		full.set(bytes, 0);
		let offset = bytes.length;
		for (let part = 1; part < reply.sync.parts; part++) {
			const chunk = await sync(null, 0, { token: reply.sync.token, part });
			const piece = Buffer.from(chunk.diff, 'base64');
			full.set(piece, offset);
			offset += piece.length;
		}
		bytes = Buffer.from(full);
	}
	close.send(0);
	return bytes;
}

function entries(bytes) {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, bytes);
	const { size } = doc.getMap('root');
	doc.destroy();
	return size;
}

const actions = {
	async burst({ prefix, count }) {
		for (let i = 0; i < count; i++) view.set(prefix + i, i);
	},
	async set({ key, value }) { view.set(key, value); },
	async settled({ count }) {
		await until(() => view.size >= count && view.synced && !view.degraded, count + ' entries');
		// Another mount does not wait for edits of this one that the store still decides on.
		let server;
		const end = Date.now() + 20000;
		do server = await held(); while (entries(server) < count && Date.now() < end);
		return { ...state(), server: Array.from(server) };
	},
	async state() { return state(); },
	async refusal() { await until(() => view.lastRefusal && view.synced, 'a refusal'); return state(); },
	async stored() {
		if (storage !== 'store') return [Array.from(await persist.load('board') ?? [0, 0])];
		const { updates } = await store.load('board');
		return updates.map(bytes => Array.from(bytes));
	},
	async unmount() { view.destroy(); },
	async remount() { view = acquire(); await until(() => view.synced, 'a new mount'); return state(); }
};

process.on('message', async ({ action, ...args }) => {
	if (action === 'stop') {
		try { view.destroy(); } catch {}
		connection.close();
		await server.close();
		_resetCrdt();
		coordinator.destroy();
		await redis.quit();
		rmSync(directory, { recursive: true, force: true });
		process.exit(0);
	}
	try { process.send({ result: await actions[action](args) ?? null }); }
	catch (error) { process.send({ error: String(error?.stack ?? error) }); }
});
await until(() => view.synced, 'the first sync');
process.send({ result: 'ready' });
