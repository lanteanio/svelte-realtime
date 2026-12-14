import { once } from 'node:events';

const url = process.env.REDIS_URL;
const connectionString = process.env.POSTGRES_URL;

function receive(worker) {
	return new Promise((resolve, reject) => {
		const exit = code => reject(new Error('Replica exited before answering with code ' + code));
		worker.once('exit', exit);
		once(worker, 'message', { signal: AbortSignal.timeout(30000) }).then(([message]) => {
			worker.off('exit', exit);
			if (message.error) reject(new Error(message.error));
			else resolve(message);
		}, reject);
	});
}

async function stop(worker) {
	if (worker.exitCode !== null || worker.signalCode) return;
	const exited = once(worker, 'exit');
	const kill = setTimeout(() => worker.kill(), 5000);
	try {
		if (worker.connected) worker.send({ action: 'stop' });
		await exited;
	} finally { clearTimeout(kill); }
}

async function clear(name, storage) {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const client = createRedisClient({ url, keyPrefix: name + ':', autoShutdown: false });
	try {
		let cursor = '0';
		do {
			const [next, keys] = await client.redis.scan(cursor, 'MATCH', name + ':*');
			cursor = next;
			if (keys.length) await client.redis.del(...keys);
		} while (cursor !== '0');
	} finally { await client.quit(); }
	if (storage === 'postgres') {
		const { createPgClient } = await import('svelte-adapter-uws-extensions/postgres');
		const pg = createPgClient({ connectionString, autoShutdown: false });
		try {
			// Both identifiers belong to the random table created for this run.
			await pg.query('DROP TABLE IF EXISTS ' + name + ', ' + name + '_seq');
		} finally { await pg.end(); }
	}
}

export { receive, stop, clear };
