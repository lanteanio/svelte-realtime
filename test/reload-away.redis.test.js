// The rows of a page that comes back after a reload by `invalidateOn`, with
// two servers, a bus and the replay buffers of svelte-adapter-uws-extensions.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { connect } from 'svelte-adapter-uws/client';
import { __stream, resumeOnline, simulateOffline } from '../src/client.js';
import { clear, receive, stop } from './helpers/replica-process.mjs';

const replica = new URL('./helpers/reload-replica.mjs', import.meta.url);
const poll = read => expect.poll(read, { timeout: 10000, interval: 20 });
const setups = [['pubsub', 'sortedset'], ['sharded', 'stream']];
if (process.env.POSTGRES_URL) setups.push(['pubsub', 'postgres']);

/** One address for both servers, so that the page can come back to the other one. */
async function balancer(ports) {
	const state = { to: 0 };
	const listener = net.createServer(socket => {
		const upstream = net.connect(ports[state.to], '127.0.0.1');
		socket.on('error', () => upstream.destroy());
		upstream.on('error', () => socket.destroy());
		socket.pipe(upstream).pipe(socket);
	}).listen(0, '127.0.0.1');
	await once(listener, 'listening');
	return Object.assign(state, { listener, url: 'ws://127.0.0.1:' + listener.address().port + '/ws' });
}

describe.skipIf(!process.env.REDIS_URL)('a page that was away during a reload', () => {
	it.each(setups)('shows the rows of the database, %s bus and %s buffer', async (kind, storage) => {
		const name = 'reload' + randomUUID().slice(0, 8);
		const servers = [0, 1].map(() => fork(replica, [name, kind, storage], { execArgv: [] }));
		let door, conn, page, detach;
		const ask = async (server, action, value) => {
			const answer = receive(servers[server]);
			servers[server].send({ action, value });
			return (await answer).answer;
		};
		const rows = async () => (await ask(0, 'state')).rows;
		const loads = async () => (await Promise.all([ask(0, 'state'), ask(1, 'state')])).reduce((sum, state) => sum + state.loads, 0);
		const visitors = [];
		try {
			const urls = await Promise.all(servers.map(receive));
			await ask(0, 'import', { 1: 'old' });
			door = await balancer(urls.map(url => Number(new URL(url).port)));
			// Somebody is on the first server all the time.
			const visitor = new WebSocket(urls[0]);
			visitors.push(visitor);
			await once(visitor, 'open');
			visitor.send(JSON.stringify({ rpc: 'shop/orders', id: 'visit', args: [], stream: true }));
			await poll(async () => (await ask(0, 'state')).loads).toBe(1);

			conn = connect({ url: door.url, reconnectInterval: 20, maxReconnectInterval: 50 });
			page = __stream('shop/orders', { merge: 'crud' });
			detach = page.subscribe(() => {});
			await poll(() => page.current).toEqual([{ id: '1', text: 'old' }]);
			const away = async () => {
				simulateOffline();
				await poll(async () => (await ask(1, 'state')).connections + (await ask(0, 'state')).connections).toBe(1);
			};
			for (const to of [1, 0]) {
				// It comes back to a server that did not reload, then to the one that did.
				await away();
				const { loads: before } = await ask(0, 'state');
				await ask(0, 'import', { 1: 'by import ' + to, [2 + to]: 'new' });
				await poll(async () => (await ask(0, 'state')).loads).toBe(before + 1);
				door.to = to;
				resumeOnline();
				await poll(() => page.current).toEqual(await rows());
			}
			// The reload is told to the page while it is here, and is nothing that it missed.
			await ask(0, 'import', { 1: 'seen' });
			await poll(() => page.current[0].text).toBe('seen');
			await away();
			await ask(1, 'write', ['9', 'event']);
			const before = await loads();
			resumeOnline();
			await poll(() => page.current).toEqual(await rows());
			expect(await loads()).toBe(before);

			// Changes on the other server while the loader has read already.
			await ask(0, 'slow', 30);
			await ask(0, 'import', { 1: 'busy' });
			for (let i = 20; i < 60; i++) await ask(1, 'write', [String(i % 7 + 20), 'write ' + i]);
			await ask(0, 'import', { 1: 'last' });
			for (let i = 60; i < 80; i++) await ask(1, 'write', [String(i % 7 + 20), 'write ' + i]);
			await poll(() => page.current.toSorted((a, b) => a.id - b.id)).toEqual(await rows());
		} finally {
			detach?.();
			conn?.close();
			for (const visitor of visitors) visitor.close();
			door?.listener.close();
			await Promise.all(servers.map(stop));
			await clear(name, storage);
		}
	}, 60000);
});
