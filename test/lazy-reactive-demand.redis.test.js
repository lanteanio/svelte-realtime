import http from 'node:http';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { receive, stop } from './helpers/replica-process.mjs';

it.skipIf(!process.env.REDIS_URL)('runs leader webhooks, leaderOnly effects and leaderOnly derived streams across createPubSubBus without any browser call on the leader', async () => {
	const channel = randomUUID();
	const redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
	const webhookPosts = [];
	const hookServer = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', chunk => chunks.push(chunk));
		req.on('end', () => {
			webhookPosts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end('{"ok":true}');
		});
	});
	await new Promise((resolve, reject) => {
		hookServer.once('error', reject);
		hookServer.listen(0, '127.0.0.1', resolve);
	});
	const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
	const servers = [];

	async function start(role) {
		const replica = fork(
			new URL('./helpers/lazy-reactive-replica.mjs', import.meta.url),
			[channel, role, hookUrl],
			{ execArgv: [] }
		);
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
		await redis.redis.set(channel + ':count', '0', 'EX', 60);
		const leader = await start('leader');
		const follower = await start('follower');

		// Only the follower has a browser WebSocket client; zero calls are made to the leader.
		expect(await request(follower, 'publish3')).toBe('published');

		await expect.poll(() => webhookPosts.map(p => p.id), { timeout: 8000 }).toEqual([1, 2, 3]);
		await expect.poll(async () => (await request(leader, 'stats')).effectIds, { timeout: 8000 }).toEqual([1, 2, 3]);
		await expect.poll(async () => (await request(follower, 'stats')).derivedValues.at(-1), { timeout: 8000 }).toBe(3);

		const leaderStats = await request(leader, 'stats');
		const followerStats = await request(follower, 'stats');
		expect(leaderStats.browserCalls).toBe(0);
		expect(followerStats.effectIds).toEqual([]);
	} finally {
		await Promise.all(servers.map(stop));
		await new Promise(resolve => hookServer.close(resolve));
		await redis.redis.del(channel + ':count');
		await redis.quit();
	}
}, 25000);
