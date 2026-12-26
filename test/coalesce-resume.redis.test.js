import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { clear, receive, stop } from './helpers/replica-process.mjs';

it.skipIf(!process.env.REDIS_URL)('shows the current coalesced values to a page that returns to another server, with a Redis replay store', async () => {
	const name = 'rt-coalesced-' + randomUUID();
	const file = new URL('./helpers/coalesced-replica.mjs', import.meta.url);
	const [a, b] = [0, 1].map(() => fork(file, [name], { execArgv: [] }));
	const ask = async (worker, action, ...args) => {
		const answer = receive(worker);
		worker.send({ action, args });
		return (await answer).result;
	};
	const shown = (worker) => expect.poll(() => ask(worker, 'shown'), { timeout: 5000 });
	try {
		await Promise.all([a, b].map(receive));
		await ask(a, 'set', 'gold', 1);
		await ask(a, 'set', 'silver', 1);
		await shown(b).toEqual({ gold: '1', silver: '1' });
		await ask(b, 'offline');
		await ask(a, 'set', 'gold', 5);
		await ask(a, 'set', 'gold', 6);
		await shown(a).toEqual({ gold: '6', silver: '1' });
		await ask(b, 'online');
		await shown(b).toEqual({ gold: '6', silver: '1' });
	} finally {
		await Promise.all([a, b].map(stop));
		await clear(name);
	}
}, 60000);
