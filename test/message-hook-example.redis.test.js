import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { clear, receive, stop } from './helpers/replica-process.mjs';

const script = fileURLToPath(new URL('./helpers/message-hook-replica.mjs', import.meta.url));

async function openTab(url) {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { __rpc, __stream } = await import('../src/client.js');
	const connection = connect({ url });
	const tab = { ids: undefined, post: __rpc('chat/post'), close: () => connection.close() };
	__stream('chat/posts', { merge: 'crud', key: 'id' }).subscribe((rows) => { tab.ids = rows?.map(({ id }) => id); });
	await expect.poll(() => tab.ids, { timeout: 10000 }).toEqual([]);
	return tab;
}

it.skipIf(!process.env.REDIS_URL)('relays posts between two servers and limits calls with the createMessage example', async () => {
	const name = 'rt_hook_' + randomUUID().replaceAll('-', '');
	const workers = [], tabs = [];
	try {
		for (let index = 0; index < 2; index++) {
			workers.push(fork(script, [name], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
			tabs.push(await openTab((await receive(workers[index])).url));
		}
		const [first, second] = tabs;
		await first.post('from first');
		await expect.poll(() => second.ids, { timeout: 10000 }).toEqual(['from first']);
		await second.post('from second');
		await expect.poll(() => first.ids, { timeout: 10000 }).toEqual(['from first', 'from second']);

		const calls = await Promise.allSettled(Array.from({ length: 31 }, (_, index) => first.post('burst ' + index)));
		const refused = calls.filter(({ status }) => status === 'rejected').map(({ reason }) => reason.code);
		expect(new Set(refused)).toEqual(new Set(['RATE_LIMITED']));
		expect(refused.length).toBeLessThan(31);
	} finally {
		for (const tab of tabs) tab.close();
		await Promise.all(workers.map(stop));
		await clear(name);
	}
}, 60000);
