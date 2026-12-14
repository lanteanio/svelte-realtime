import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { it, expect } from 'vitest';

const url = process.env.REDIS_URL;

it.skipIf(!url)('keeps both readers current through concurrent Redis replay publishers without reloading', async () => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const keyPrefix = 'rt-replicas-' + randomUUID() + ':';
	const count = 64;
	const file = new URL('./helpers/replay-replica.mjs', import.meta.url);
	const workers = ['a', 'b'].map(id => fork(file, [keyPrefix, id], { execArgv: [] }));
	const deadline = AbortSignal.timeout(45000);
	const receive = worker => new Promise((resolve, reject) => {
		const exit = code => reject(new Error('Replica exited before answering with code ' + code));
		worker.once('exit', exit);
		once(worker, 'message', { signal: deadline }).then(([message]) => {
			worker.off('exit', exit);
			resolve(message);
		}, reject);
	});
	try {
		expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
		const results = Promise.all(workers.map(receive));
		for (const worker of workers) worker.send(count);
		const [a, b] = await results;
		for (const result of [a, b]) {
			expect(result.error).toBeUndefined();
			expect(result.loads).toBe(1);
			expect(result.ids).toHaveLength(2 * count);
			expect(new Set(result.ids)).toEqual(new Set(['a', 'b'].flatMap(id =>
				Array.from({ length: count }, (_, i) => id + '-' + i))));
		}
		expect(a.ids).toEqual(b.ids);
	} finally {
		await Promise.all(workers.map(async worker => {
			if (worker.exitCode !== null || worker.signalCode) return;
			const exited = once(worker, 'exit');
			const kill = setTimeout(() => worker.kill(), 3000);
			try {
				if (worker.connected) worker.send(0);
				await exited;
			} finally { clearTimeout(kill); }
		}));
		const client = createRedisClient({ url, keyPrefix, autoShutdown: false });
		try {
			let cursor = '0';
			do {
				const [next, keys] = await client.redis.scan(cursor, 'MATCH', keyPrefix + '*');
				cursor = next;
				if (keys.length) await client.redis.del(...keys);
			} while (cursor !== '0');
		} finally { await client.quit(); }
	}
}, 55000);
