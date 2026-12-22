import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { clear, receive, stop } from './helpers/replica-process.mjs';

it.skipIf(!process.env.REDIS_URL).each(['pubsub', 'sharded'])('sends every event to the other server once when a reducer throws (%s)', async (kind) => {
	const channel = 'watchers-' + randomUUID();
	const servers = [];
	const ask = (server, action) => {
		const reply = receive(server);
		server.send({ action });
		return reply;
	};
	try {
		for (let i = 0; i < 2; i++) {
			const server = fork(new URL('./helpers/watcher-failure-replica.mjs', import.meta.url), [channel, kind], { execArgv: [] });
			servers.push(server);
			expect(await receive(server)).toBe('ready');
		}
		expect(await ask(servers[0], 'publish')).toBe('published');
		const all = ['publish', 'list-1', 'list-2', 'batched', 'module', 'batch-1', 'batch-2', 'replayed'].sort();
		for (const server of servers) {
			await expect.poll(async () => (await ask(server, 'stats')).rows.sort(), { timeout: 8000 }).toEqual(all);
			if (server === servers[0]) expect((await ask(server, 'stats')).kept).toEqual(['replayed']);
			expect((await ask(server, 'stats')).errors.sort()).toEqual(['aggregate m/history', ...Array(7).fill('aggregate m/orders')]);
		}
	} finally {
		await Promise.all(servers.map(stop));
		await clear(channel);
	}
}, 30000);
