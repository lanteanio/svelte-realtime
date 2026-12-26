import { expect, it } from 'vitest';
import { parseExpressionAt } from 'acorn';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderViteConfig } from '../src/cli-utils.js';
import { terminateChild } from './chaos/process-lifecycle.js';
import { execFileSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';

const fixture = join(import.meta.dirname, 'fixture');
const WebSocket = createRequire(join(fixture, 'package.json'))('ws');
const prefix = 'realtime-cluster-publish-';

function buildCounter(app, env) {
	mkdirSync(join(app, 'src/live'), { recursive: true });
	mkdirSync(join(app, 'src/routes'));
	for (const file of ['package.json', 'src/app.html', 'src/hooks.ws.js']) {
		copyFileSync(join(fixture, file), join(app, file));
	}
	writeFileSync(join(app, 'vite.config.ts'), renderViteConfig());

	// Read the actual template literals without executing the CLI or installing packages.
	const cli = readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
	for (const file of ['src/live/counter.ts', 'src/routes/+page.svelte']) {
		const marker = "join(dest, '" + file.split('/').join("', '") + "'),";
		const index = cli.indexOf(marker);
		expect(index, file).toBeGreaterThan(-1);
		const template = parseExpressionAt(cli, index + marker.length, { ecmaVersion: 'latest' });
		expect(template.expressions).toEqual([]);
		writeFileSync(join(app, file), template.quasis[0].value.cooked);
	}
	writeFileSync(join(app, 'src/live/probe.js'), `// realtime-allow-public
import { threadId, workerData } from 'node:worker_threads';
import { live } from 'svelte-realtime/server';
export const worker = live(() => ({ threadId, totalWorkers: workerData?.totalWorkers }));
export const log = live.stream('log', () => [], { replay: true, delta: { fromSeq: () => [] } });
export const order = live.idempotent({ keyFrom: () => 'order-1' }, () => 'ran');
const row = id => ({ topic: 'log', event: 'created', data: { id } });
export const write = live(async ctx => {
	ctx.publish('log', 'created', { id: 1 });
	ctx.publish('log', 'created', { id: 2 }, { seq: 12 });
	ctx.batch([row(3), row(4)]);
	await ctx.batch(async () => { await null; ctx.publish('log', 'created', { id: 5 }); ctx.publishBatched([row(6)]); });
	ctx.platform.publish('log', 'created', { id: 7 });
	return 'saved';
});
`);
	execFileSync(process.execPath, [join(app, 'node_modules/vite/bin/vite.js'), 'build'], {
		cwd: app, env, timeout: 60_000
	});
}

async function connect(origin, sockets) {
	const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { origin, handshakeTimeout: 5000 });
	sockets.push(socket);
	const replies = new Map();
	const counts = [], ids = [], numbers = [];
	socket.on('message', data => {
		const parsed = JSON.parse(data.toString());
		for (const entry of parsed.events ?? [parsed]) receive(entry.topic === undefined ? { topic: parsed.topic, ...entry } : entry);
	});
	function receive(frame) {
		if (frame.topic === '__rpc') replies.set(frame.event, frame.data);
		if (frame.topic === 'count' && frame.event === 'set') counts.push(frame.data);
		if (frame.topic === 'log' && frame.event === 'created') ids.push(frame.data.id);
		if ((frame.topic === 'log' || frame.topic === 'count') && frame.seq !== undefined) numbers.push(frame.seq);
	}
	await once(socket, 'open');
	let next = 0;
	async function call(rpc, stream = false) {
		const id = 'c' + ++next;
		socket.send(JSON.stringify({ rpc, id, args: [], stream }));
		await expect.poll(() => replies.has(id), { timeout: 5000, interval: 10, message: rpc }).toBe(true);
		return replies.get(id);
	}
	const worker = await call('probe/worker');
	expect(worker).toMatchObject({ ok: true, data: { totalWorkers: 2, threadId: expect.any(Number) } });
	return { thread: worker.data.threadId, counts, ids, numbers, call };
}

it('delivers the generated counter and every form of publish to the pages of both workers, once and in order', async () => {
	const app = mkdtempSync(join(tmpdir(), prefix));
	const deps = join(app, 'node_modules');
	const sockets = [];
	const env = { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0',
		CLUSTER_MODE: 'acceptor', CLUSTER_WORKERS: '2', REDIS_URL: '', SSL_CERT: '', SSL_KEY: '' };
	let server, linked = false, log = '';
	try {
		symlinkSync(join(fixture, 'node_modules'), deps, process.platform === 'win32' ? 'junction' : 'dir');
		linked = true;
		buildCounter(app, env);
		server = spawn(process.execPath, ['build/index.js'], { cwd: app, env, windowsHide: true });
		const capture = chunk => { log += chunk; };
		server.stdout.on('data', capture);
		server.stderr.on('data', capture);
		// The acceptor may start listening when only one worker is ready.
		await expect.poll(() => log.match(/Worker thread \d+ registered/g)?.length, { timeout: 20_000 }).toBe(2);
		const origin = log.match(/Acceptor listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
		expect(origin).toBeDefined();
		const writer = await connect(origin, sockets);
		let reader;
		for (let i = 0; i < 10; i++) {
			reader = await connect(origin, sockets);
			if (reader.thread !== writer.thread) break;
		}
		expect(reader.thread).not.toBe(writer.thread);
		for (const peer of [writer, reader]) {
			expect(await peer.call('counter/counter', true)).toMatchObject({ ok: true, topic: 'count', data: 0 });
			expect(await peer.call('probe/log', true)).toMatchObject({ ok: true, topic: 'log', data: [] });
			// Neither worker knows whether the other one has run this order.
			expect(await peer.call('probe/order')).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		}

		// The example stores its count in a module variable. Keep one writer.
		expect(await writer.call('counter/increment')).toMatchObject({ ok: true, data: 1 });
		expect(await writer.call('probe/write')).toMatchObject({ ok: true, data: 'saved' });
		expect(await writer.call('counter/increment')).toMatchObject({ ok: true, data: 2 });
		for (const peer of [writer, reader]) {
			await expect.poll(() => peer.counts, { timeout: 5000 }).toEqual([1, 2]);
			await expect.poll(() => peer.ids, { timeout: 5000 }).toEqual([1, 2, 3, 4, 5, 6, 7]);
			expect(peer.numbers).toEqual([]);
			expect(await peer.call('probe/worker')).toMatchObject({ ok: true, data: { threadId: peer.thread } });
		}
		expect(log.match(/event=publish\.sequence\.unrelayed/g)).toHaveLength(1);
	} catch (error) {
		if (log) console.error(log);
		throw error;
	} finally {
		for (const socket of sockets) socket.terminate();
		if (server) await terminateChild(server);
		if (linked) unlinkSync(deps);
		removeFixture(app, prefix);
	}
}, PROCESS_TEST_TIMEOUT);
