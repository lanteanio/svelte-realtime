import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { receive, stop } from './helpers/replica-process.mjs';

// The leader of extensions 0.6.0-next.66 and older leaves no notes about jobs.
const notes = readFileSync(fileURLToPath(import.meta.resolve('svelte-adapter-uws-extensions/redis/leader')), 'utf8')
	.includes('svelte-realtime.cron-slots.v1');

describe.skipIf(!process.env.REDIS_URL || !notes)('a cron job across a change of leader', () => {
	let prefix, redis, servers, offset;
	const runs = () => redis.redis.lrange(prefix + 'runs', 0, -1);
	const clock = () => (Date.now() + offset) % 60_000;

	/** Shift the clock of the servers so that a minute begins in `ms`. */
	function minuteIn(ms) { offset = 60_000 - ms - Date.now() % 60_000; }

	async function start(name) {
		const server = fork(new URL('./helpers/cron-replica.mjs', import.meta.url), [name, prefix, String(offset)], { execArgv: [] });
		servers.push(server);
		expect(await receive(server)).toBe('ready');
		return server;
	}

	async function leads(server) {
		const reply = receive(server);
		server.send({ action: 'leads' });
		expect(await reply).toBe('leads');
	}

	beforeEach(() => {
		prefix = randomUUID() + ':';
		servers = [];
		redis = createRedisClient({ url: process.env.REDIS_URL, autoShutdown: false });
	});
	afterEach(async () => {
		await Promise.all(servers.map(stop));
		await redis.redis.del(...['runs', 'leader', 'leader:handover', 'leader:cron:jobs/mail'].map(key => prefix + key));
		await redis.quit();
	});

	it.each(['stops', 'crashes'])('does not run twice when the server %s and a new one starts in the same minute', async how => {
		minuteIn(0);
		const old = await start('old');
		await expect.poll(runs, { timeout: 10_000 }).toEqual(['old']);
		if (how === 'stops') await stop(old);
		else { old.kill('SIGKILL'); await expect.poll(() => redis.redis.pttl(prefix + 'leader'), { timeout: 5000 }).toBeLessThan(0); }
		const next = await start('new');
		await leads(next);
		// The first look of a new server comes one second after its start.
		await sleep(2000);
		expect(clock()).toBeLessThan(55_000);
		expect(await runs()).toEqual(['old']);
	}, 40_000);

	it('runs in the minute that began while the old server was stopping', async () => {
		minuteIn(12_000);
		const old = await start('old');
		await leads(old);
		await start('new');
		// The old server ran the minute it started in.
		await expect.poll(runs, { timeout: 5000 }).toEqual(['old']);
		expect(clock()).toBeGreaterThan(48_000);
		await sleep(59_000 - clock());
		old.send({ action: 'stop', holdMs: 2500 });
		await expect.poll(runs, { timeout: 10_000 }).toEqual(['old', 'new']);
		await sleep(1500);
		expect(await runs()).toEqual(['old', 'new']);
	}, 40_000);
});
