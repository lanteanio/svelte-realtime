import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import {
	live,
	realtime,
	setBus,
	__register,
	_prepareHmr,
	_resetCoalesceRegistry,
	_resetRedactRegistry,
	_resetReplayRouting,
	_resetTransformRegistry,
	_resetLifecycle
} from '../src/server.js';
import { build } from 'vite';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import svelteRealtime from '../src/vite.js';

const nativeImport = createRequire(import.meta.url)('./helpers/native-import.cjs');
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
let root, producer;

async function buildPublisher(topic, declaration, unrelated) {
	root = mkdtempSync(join(tmpdir(), 'realtime-projection-'));
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(packageRoot, join(root, 'node_modules/svelte-realtime'), 'junction');
	mkdirSync(join(root, 'src/live'), { recursive: true });
	writeFileSync(join(root, 'package.json'), '{"type":"module"}');
	writeFileSync(join(root, 'src/live/rows.js'), `import { live } from 'svelte-realtime/server';
		const project = row => ({ id: row.id, passes: (row.passes ?? 0) + 1 });
		const options = { replay: true, transform: project };
		const name = ${JSON.stringify(topic)};
		${declaration}`);
	if (unrelated) {
		writeFileSync(join(root, 'src/live/unrelated.js'), unrelated);
		writeFileSync(join(root, 'src/live/validated.js'), `import { live } from 'svelte-realtime/server';
			export const write = live.validated({}, (_ctx, value) => value);
			export const scoped = live.scoped(() => true, (_ctx, value) => value);
			throw new Error('RPC-only module evaluated');`);
	}
	writeFileSync(join(root, 'src/live/writer.js'), `import { live } from 'svelte-realtime/server';
		export const add = live.public((ctx, topic, row, method) => {
			if (method === 'batch') return ctx.batch([{ topic, event: 'created', data: row }]);
			if (method === 'publishBatched') return ctx.publishBatched([{ topic, event: 'created', data: row }]);
			return ctx.publish(topic, 'created', row);
		});`);
	// Native Node and Vitest load distinct runtime instances. Only the built
	// production registry can install the producer's stream metadata.
	await build({ root, configFile: false, logLevel: 'silent',
		plugins: [svelteRealtime({ typedImports: false, devtools: false })],
		build: { ssr: true, minify: true, rollupOptions: { output: { entryFileNames: '[name].mjs' } } }
	});
	producer = await nativeImport(pathToFileURL(join(packageRoot, 'src/server.js')).href);
	expect(producer.__register).not.toBe(__register);
	producer._resetLifecycle();
	await nativeImport(pathToFileURL(join(root, 'dist/__live-registry.mjs')).href);
}

let sequence = 0;
const servers = [];
const sockets = [];
const timers = [];

beforeEach(() => {
	_resetLifecycle();
});

afterEach(async () => {
	setBus(null);
	for (const timer of timers.splice(0)) clearTimeout(timer);
	for (const socket of sockets.splice(0)) {
		if (socket.readyState !== WebSocket.CLOSED) socket.close();
	}
	for (const server of servers.splice(0)) await server.close();
	producer?._prepareHmr();
	producer?._resetReplayRouting();
	if (root) {
		unlinkSync(join(root, 'node_modules/svelte-realtime'));
		rmSync(root, { recursive: true, force: true });
		root = null;
	}
	_prepareHmr();
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
});

async function waitFor(predicate, label) {
	const deadline = Date.now() + 3000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

async function startWorkers() {
	let workerB;
	const workerA = await createTestServer({
		__onPublish(frame) {
			timers.push(setTimeout(() => workerB?.platform.__relayReceive(frame), 0));
		},
		handler: producer.realtime()
	});
	servers.push(workerA);
	workerB = await createTestServer({ handler: realtime() });
	servers.push(workerB);
	return { workerA, workerB };
}

async function openSocket(url) {
	const frames = [];
	const ws = new WebSocket(url);
	sockets.push(ws);
	ws.addEventListener('message', ({ data }) => {
		const parsed = JSON.parse(data);
		if (parsed.type === 'batch' && Array.isArray(parsed.events)) frames.push(...parsed.events);
		else frames.push(parsed);
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
	return { ws, frames };
}

async function rpcCall(client, rpc, args = [], stream = false, cursor = {}) {
	const id = 'rpc-' + ++sequence;
	client.ws.send(JSON.stringify({ rpc, id, args, stream, ...cursor }));
	await waitFor(() => client.frames.some(frame => frame.topic === '__rpc' && frame.event === id), 'rpc ' + rpc);
	const reply = client.frames.find(frame => frame.topic === '__rpc' && frame.event === id);
	expect(reply.data, JSON.stringify(reply.data)).toMatchObject({ ok: true });
	return reply.data;
}

describe('two-worker stream transforms', () => {
	it('keeps an unrelated plain stream lazy when the only projection is static', async () => {
		await buildPublisher('rows',
			"export const rows = live.stream('rows', () => [], { transform: project });",
			"import { live } from 'svelte-realtime/server'; export const plain = live.stream('plain', () => []); throw new Error('plain module evaluated');"
		);
		const writes = [];
		const platform = { publish(_topic, _event, row) { writes.push(row); return true; } };
		await producer.__directCall('writer/add', ['rows', { id: 1, secret: true }], platform);
		expect(writes).toEqual([{ id: 1, passes: 1 }]);
		await expect(producer.__directCall('unrelated/plain', [], platform)).rejects.toThrow('plain module evaluated');
	});

	it.each([
		['publish', 'export const rows = live.public(live.stream(name, () => [], options));'],
		['publish', 'const feed = live.stream(name, () => [], options); export const rows = live.public(feed);'],
		['batch', 'function makeFeed() { return live.stream(name, () => [], options); } export const rows = live.public(makeFeed());'],
		['publishBatched', 'export const rows = live.stream(name, () => [], { ...options });'],
		['publish', 'export const rows = live.stream((_ctx, id) => "private-rows-" + id, () => [], options);'],
		['batch', 'export const rows = live.stream(ctx => ctx.user.feed, () => [], { ...options, transformTopic: topic => topic === name });']
	])('projects relayed and replayed rows through %s without a publisher-side subscriber (%s)', async (method, declaration) => {
		const id = ++sequence;
		const topic = 'private-rows-' + id;
		const streamRoute = 'rows/stream-' + id;
		await buildPublisher(topic, declaration);
		const { workerA, workerB } = await startWorkers();
		const replay = createReplay({ size: 10 });
		workerA.platform.replay = replay;
		workerB.platform.replay = replay;

		__register(streamRoute, live.public(live.stream(topic, () => [], {
			merge: 'crud',
			replay: true,
			transform: row => ({ id: row.id, passes: (row.passes ?? 0) + 1 })
		})));
		const publisher = await openSocket(workerA.wsUrl);
		const subscriber = await openSocket(workerB.wsUrl);
		const initial = await rpcCall(subscriber, streamRoute, [], true);
		subscriber.frames.length = 0;
		await rpcCall(publisher, 'writer/add', [topic, { id: 1, secret: 'must-not-leak' }, method]);
		await waitFor(() => subscriber.frames.some(frame => frame.topic === topic), 'relayed row');
		const delivered = subscriber.frames.filter(frame => frame.topic === topic);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].data).toEqual({ id: 1, passes: 1 });
		expect(JSON.stringify(delivered[0])).not.toContain('must-not-leak');

		const resumed = await openSocket(workerB.wsUrl);
		const replayed = await rpcCall(resumed, streamRoute, [], true, { seq: initial.seq, epoch: initial.epoch });
		expect(replayed.replay).toBe(true);
		expect(replayed.data).toHaveLength(1);
		expect(replayed.data[0].data).toEqual({ id: 1, passes: 1 });
		expect(JSON.stringify(replayed.data[0])).not.toContain('must-not-leak');
	});
});
