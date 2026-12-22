import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { clear, receive, stop } from './helpers/replica-process.mjs';

const replica = new URL('./helpers/flag-replica.mjs', import.meta.url);
const call = async (worker, action, value) => {
	const answer = receive(worker);
	worker.send({ action, value });
	return (await answer).value;
};

/** A way to Redis that can be cut and opened again. */
async function redisProxy(target) {
	const sockets = new Set();
	const server = net.createServer((socket) => {
		const upstream = net.connect(Number(target.port || 6379), target.hostname);
		for (const [from, to] of [[socket, upstream], [upstream, socket]]) {
			sockets.add(from);
			from.on('error', () => {});
			from.on('close', () => { sockets.delete(from); to.destroy(); });
			from.pipe(to);
		}
	});
	const open = async (port) => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); };
	const cut = async () => {
		const closed = new Promise((resolve) => server.close(resolve));
		for (const socket of sockets) socket.destroy();
		await closed;
	};
	await open(0);
	const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
	const url = new URL(target);
	url.hostname = '127.0.0.1';
	url.port = String(port);
	return { url: url.href, cut, restore: () => open(port) };
}

it.skipIf(!process.env.REDIS_URL)('gives a server the flag value it missed while its Redis connection was down', async () => {
	const name = 'flags_' + randomBytes(10).toString('hex');
	const proxy = await redisProxy(new URL(process.env.REDIS_URL));
	const workers = [process.env.REDIS_URL, proxy.url].map((url) => fork(replica, [name, url], { execArgv: [] }));
	const [first, second] = workers;
	try {
		expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
		await proxy.cut();
		await call(first, 'set', false);
		await expect.poll(() => call(first, 'latest')).toBe(false);
		await sleep(1500);
		await proxy.restore();
		await expect.poll(() => call(second, 'latest'), { timeout: 10000 }).toBe(false);
		// The bus delivers again, but the set of the outage never arrives.
		await sleep(300);
		expect(await call(second, 'get')).toBe(true);
		await expect.poll(() => call(second, 'get'), { timeout: 12000 }).toBe(false);
	} finally {
		await Promise.all(workers.map(stop));
		await proxy.cut();
		await clear(name);
	}
}, 60000);

it.skipIf(!process.env.REDIS_URL)('agrees on one value after two servers set the flag at the same moment', async () => {
	const name = 'flags_' + randomBytes(10).toString('hex');
	const workers = ['one', 'two'].map(() => fork(replica, [name, process.env.REDIS_URL], { execArgv: [] }));
	const all = (action) => Promise.all(workers.map((worker) => call(worker, action)));
	try {
		expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
		await Promise.all(workers.map((worker, i) => call(worker, 'set', 'server ' + i)));
		await sleep(300);
		const [stored] = await all('latest');
		expect(stored).toMatch(/^server [01]$/);
		await expect.poll(() => all('get'), { timeout: 12000 }).toEqual([stored, stored]);
	} finally {
		await Promise.all(workers.map(stop));
		await clear(name);
	}
}, 60000);
