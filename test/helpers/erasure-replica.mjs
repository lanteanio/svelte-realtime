// A server with the files of docs/erasure-jobs.md as they are printed.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { inventoryMarkdown } from '../../scripts/check-doc-code.js';
import * as Y from 'yjs';
import { __register, configureForget, live, onShutdown } from '../../src/server.js';

const { ERASURE_NAMESPACE, AFTER_CRASH, FAILING_STORE, STORE_MS = 0, HANDLER_MS = 0 } = process.env;
const guide = inventoryMarkdown(await readFile(new URL('../../docs/erasure-jobs.md', import.meta.url), 'utf8'), 'docs/erasure-jobs.md');
const folder = await mkdtemp(join(tmpdir(), 'rt-erasure-'));

/** Write the one example that contains `text`. */
async function place(name, text, change = (code) => code) {
	const found = guide.filter(({ content }) => content.includes(text));
	if (found.length !== 1) throw new Error(found.length + ' examples with ' + text);
	await writeFile(join(folder, name), change(found[0].content)
		.replace('svelte-realtime/server', new URL('../../src/server.js', import.meta.url).href)
		.replace(/#lib\/server\/(\w+)\.js/, './$1.mjs'));
}

await writeFile(join(folder, 'redis.mjs'), `import { createRedisClient } from ${JSON.stringify(import.meta.resolve('svelte-adapter-uws-extensions/redis'))};
export const client = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
export const { redis } = client;`);
// Only the namespace separates this run from others on the same Redis.
await place('erasure.mjs', 'export const startErasure', (code) => code.replace('accounts_prod', ERASURE_NAMESPACE) + '\nexport { store };');
await place('hooks.mjs', 'await startErasure();', (code) => AFTER_CRASH ? code.replace('server/erasure.js', 'server/start.js') : code);
await writeFile(join(folder, 'start.mjs'), "export const startErasure = () => import('./crashed.mjs');");
await place('crashed.mjs', 'replace: await store.owner(worker)', (code) => "import { store } from './erasure.mjs';\n" + code);

let server, client, store, read;
/** Somebody types into the document of this server and keeps the page open. */
async function type(body) {
	const socket = new WebSocket(server.wsUrl);
	await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
	const doc = new Y.Doc();
	doc.getText('body').insert(0, body);
	for (const [rpc, args] of [['sync', [[], 1]], ['update', [Array.from(Y.encodeStateAsUpdate(doc)), 1]]]) {
		const answered = new Promise((resolve) => socket.addEventListener('message', ({ data }) => { if (JSON.parse(data).event === rpc) resolve(JSON.parse(data).data); }));
		socket.send(JSON.stringify({ rpc: 'page/page/__doc/' + rpc, id: rpc, args }));
		if (!(await answered).ok) throw new Error(rpc + ' refused');
	}
}
try {
	const load = (name) => import(pathToFileURL(join(folder, name)).href);
	({ client } = await load('redis.mjs'));
	({ store } = await load('erasure.mjs'));
	const saved = 'svelte-realtime:{forget:' + ERASURE_NAMESPACE + '}:page';
	const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, Number(ms)); });
	configureForget({ store: { purgeUser: async () => { if (FAILING_STORE) throw new Error('store is away'); return client.redis.del(saved); } } });
	const page = live.doc({
		topic: 'page', guard: () => true, debounceWait: 60000, debounceMaxWait: 60000,
		persist: {
			load: () => client.redis.getBuffer(saved),
			store: async (_topic, bytes) => { process.send({ saving: true }); await wait(STORE_MS); await client.redis.set(saved, Buffer.from(bytes)); }
		}
	});
	__register('page/page/__doc/sync', page.__docSync, 'page');
	__register('page/page/__doc/update', page.__docUpdate, 'page');
	onShutdown(async () => { process.send({ stopping: true }); await wait(HANDLER_MS); });
	read = async () => {
		const doc = new Y.Doc();
		const bytes = await client.redis.getBuffer(saved);
		if (bytes) Y.applyUpdate(doc, bytes);
		return doc.getText('body').toString();
	};
	const { upgrade = () => ({}), ...hooks } = await load('hooks.mjs');
	server = await createTestServer({ handler: { ...hooks, upgrade } });
	process.send({ ready: true });
} catch (error) {
	// As the adapter does when `init` throws.
	process.send({ refused: error.message, job: error.job }, () => process.exit(1));
} finally {
	await rm(folder, { recursive: true, force: true });
}

process.on('message', async ({ action, id }) => {
	if (action === 'type') return type(id).then(() => process.send({ typed: true }));
	if (action === 'read') return process.send({ text: await read() });
	if (action === 'owner') return process.send({ owner: await store.owner(process.env.WORKER_SLOT) });
	if (action === 'status') return process.send({ status: await store.get(id) });
	if (action === 'forget') {
		return live.forget('ann', { tenantId: null, cascade: { crdt: ['page'] } }).then(
			({ job, workers }) => process.send({ job, workers }), ({ code, job, workers }) => process.send({ code, job, workers }));
	}
	await server.close();
	client.redis.disconnect();
	process.exit(0);
});
