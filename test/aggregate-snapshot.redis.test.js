import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { receive, stop } from './helpers/replica-process.mjs';

it.skipIf(!process.env.REDIS_URL)('keeps both pages current while the second replica restores its total', async () => {
	const channel = randomUUID();
	const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
	const servers = [];
	async function start(delay) {
		const replica = fork(new URL('./helpers/aggregate-snapshot-replica.mjs', import.meta.url), [channel, delay], { execArgv: [] });
		servers.push(replica);
		expect(await receive(replica)).toBe('ready');
		return replica;
	}
	function request(worker, action) {
		const reply = receive(worker);
		worker.send({ action });
		return reply;
	}
	try {
		await redis.redis.set(channel, '100', 'EX', 60);
		const first = await start('0');
		const second = await start('1500');
		expect(await request(first, 'write')).toBe('written');
		for (const worker of [first, second]) {
			await expect.poll(async () => {
				const { count, totals } = await request(worker, 'read');
				return [count, totals.at(-1), Math.min(...totals) >= 100];
			}, { timeout: 5000 }).toEqual([140, 140, true]);
		}
	} finally {
		await Promise.all(servers.map(stop));
		await redis.redis.del(channel);
		await redis.quit();
	}
}, 25000);
