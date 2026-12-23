import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;
const script = fileURLToPath(new URL('./helpers/erasure-replica.mjs', import.meta.url));

describe.skipIf(!url)('the servers of the cluster erasure guide', () => {
	const running = new Set();
	let namespace;
	beforeEach(() => { namespace = 't' + randomUUID().replaceAll('-', ''); });

	afterEach(async () => {
		await Promise.all([...running].map((server) => server.kill()));
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const client = createRedisClient({ url, autoShutdown: false });
		try {
			const keys = await client.redis.keys('svelte-realtime:{forget:' + namespace + '}:*');
			if (keys.length) await client.redis.del(...keys);
		} finally { await client.quit(); }
	});

	/** Start the server of one slot. `answer` is what its start came to. */
	async function start(slot, env = {}) {
		const child = fork(script, [], {
			stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
			env: { ...process.env, WORKER_SLOT: slot, ERASURE_NAMESPACE: namespace, ...env }
		});
		const exit = once(child, 'exit').then(([code]) => { running.delete(server); return code; });
		/** The next message, or the next one with `key`. The others tell how far a stop is. */
		const until = (key) => new Promise((resolve, reject) => {
			const limit = setTimeout(reject, 20000, new Error('No answer of ' + slot));
			child.on('message', function listen(message) {
				if (key ? !(key in message) : 'saving' in message || 'stopping' in message) return;
				clearTimeout(limit);
				child.off('message', listen);
				resolve(message);
			});
		});
		const next = () => until();
		const ask = (action, id) => { const reply = next(); child.send({ action, id }); return reply; };
		const server = {
			ask, exit, until,
			async stop() { child.send({ action: 'stop' }); return exit; },
			kill() { child.kill('SIGKILL'); return exit; }
		};
		running.add(server);
		return Object.assign(server, { answer: await next() });
	}

	it('start again after a normal stop and finish what was opened meanwhile', async () => {
		const first = await start('east_1');
		const second = await start('east_2');
		expect([first.answer, second.answer]).toEqual([{ ready: true }, { ready: true }]);
		expect(await first.stop()).toBe(0);
		const { code, job } = await second.ask('forget');
		expect(code).toBe('FORGET_INCOMPLETE');

		const again = await start('east_1');
		expect(again.answer).toEqual({ ready: true });
		const { status } = await again.ask('status', job);
		expect(Object.values(status.workers).map((worker) => worker.status)).toEqual(['completed', 'completed']);
	}, 60000);

	it.each([
		['while its handlers run', { HANDLER_MS: '1500' }, 'stopping'],
		['while it saves the document', { STORE_MS: '1500' }, 'saving']
	])('confirm the erasure of a document only when a stopping server cannot store it any more, %s', async (_when, env, moment) => {
		const stopping = await start('east_1', env);
		const other = await start('east_2');
		await stopping.ask('type', 'secret of ann');
		const reached = stopping.until(moment);
		const stopped = stopping.stop();
		await reached;
		const erased = other.ask('forget');
		await stopped;
		const next = await start('east_1');
		expect(next.answer).toEqual({ ready: true });
		const { workers } = await erased;
		expect(Object.values(workers).map(({ status }) => status)).toEqual(['completed', 'completed']);
		expect(await other.ask('read')).toEqual({ text: '' });
	}, 60000);

	it('save a document before they stop', async () => {
		const first = await start('east_1', { STORE_MS: '300' });
		await first.ask('type', 'last words');
		expect(await first.stop()).toBe(0);
		expect(await (await start('east_1')).ask('read')).toEqual({ text: 'last words' });
	}, 60000);

	it('are refused after a crash with the way out, which also works on a free slot', async () => {
		const server = await start('east_1');
		const { owner } = await server.ask('owner');
		await server.kill();
		const refused = await start('east_1');
		expect(refused.answer.refused).toBe(`Redis cluster erasure: worker slot east_1 is still held by ${owner}. If that process has stopped for certain, `
			+ "start with replace: await store.owner('east_1'). Every running process needs a slot of its own.");
		expect(await refused.exit).toBe(1);

		const taken = await start('east_1', { AFTER_CRASH: '1' });
		expect(taken.answer).toEqual({ ready: true });
		expect((await taken.ask('owner')).owner).not.toBe(owner);
		expect(await taken.stop()).toBe(0);
		expect((await start('east_1', { AFTER_CRASH: '1' })).answer).toEqual({ ready: true });
	}, 60000);

	it('name the job that keeps them from starting, and leave the slot free', async () => {
		const server = await start('east_1', { FAILING_STORE: '1' });
		const { job } = await server.ask('forget');
		expect(await server.stop()).toBe(0);
		const refused = await start('east_1', { FAILING_STORE: '1' });
		expect(refused.answer.job).toBe(job);
		expect(refused.answer.refused).toContain(`job ${job} is still open on worker slot east_1. Not done: durable.`);
		expect(refused.answer.refused).not.toContain('startForgetCluster');
		await refused.exit;
		expect((await start('east_1')).answer).toEqual({ ready: true });
	}, 60000);

	it('stop in time while Redis does not answer, and keep the slot', async () => {
		const { hostname, port } = new URL(url);
		const sockets = new Set();
		const proxy = net.createServer((socket) => {
			const redis = net.connect(Number(port || 6379), hostname);
			for (const side of [socket, redis]) {
				sockets.add(side);
				side.on('error', () => {});
			}
			socket.pipe(redis).pipe(socket);
		});
		await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
		try {
			const frozen = new URL(url);
			frozen.host = '127.0.0.1:' + proxy.address().port;
			const server = await start('east_1', { REDIS_URL: frozen.href });
			expect(server.answer).toEqual({ ready: true });
			for (const socket of sockets) { socket.unpipe(); socket.pause(); }
			const before = performance.now();
			expect(await server.stop()).toBe(0);
			expect(performance.now() - before).toBeLessThan(15000);
			expect((await start('east_1')).answer.refused).toContain('worker slot east_1 is still held by');
		} finally {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => proxy.close(resolve));
		}
	}, 60000);
});
