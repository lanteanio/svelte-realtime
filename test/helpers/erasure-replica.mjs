// A server with the files of docs/erasure-jobs.md as they are printed.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { inventoryMarkdown } from '../../scripts/check-doc-code.js';
import { configureForget, live } from '../../src/server.js';

const { ERASURE_NAMESPACE, AFTER_CRASH, FAILING_STORE } = process.env;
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

let server, client, store;
try {
	const load = (name) => import(pathToFileURL(join(folder, name)).href);
	({ client } = await load('redis.mjs'));
	({ store } = await load('erasure.mjs'));
	configureForget({ store: { purgeUser: async () => { if (FAILING_STORE) throw new Error('store is away'); return 1; } } });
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
	if (action === 'owner') return process.send({ owner: await store.owner(process.env.WORKER_SLOT) });
	if (action === 'status') return process.send({ status: await store.get(id) });
	if (action === 'forget') {
		return live.forget('ann', { tenantId: null }).then(
			({ job, workers }) => process.send({ job, workers }), ({ code, job, workers }) => process.send({ code, job, workers }));
	}
	await server.close();
	client.redis.disconnect();
	process.exit(0);
});
