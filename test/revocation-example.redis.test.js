import { randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { clear, receive, stop } from './helpers/replica-process.mjs';

const script = fileURLToPath(new URL('./helpers/revocation-replica.mjs', import.meta.url));

async function openTab(url, user) {
	vi.resetModules();
	const { connect } = await import('svelte-adapter-uws/client');
	const { revoked, status } = await import('../src/client.js');
	const connection = connect({ url: url + '?user=' + user });
	const tab = { close: () => connection.close() };
	status.subscribe((value) => { tab.status = value; });
	revoked.subscribe((value) => { tab.revoked = value; });
	return tab;
}

it.skipIf(!process.env.REDIS_URL)('closes every tab of a user on two servers with the createRevocation example', async () => {
	const name = 'rt_revoke_' + randomUUID().replaceAll('-', '');
	const REVOCATION_KEY = randomBytes(32).toString('base64');
	const workers = [], tabs = [], urls = [];
	const open = async (server, user) => {
		const tab = await openTab(urls[server], user);
		tabs.push(tab);
		return tab;
	};
	try {
		for (const id of ['first', 'second']) {
			workers.push(fork(script, [name], {
				stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
				env: { ...process.env, REVOCATION_KEY, REVOCATION_WORKER_ID: id }
			}));
			urls.push((await receive(workers.at(-1))).url);
		}
		const [here, there, other] = [await open(0, 'ann'), await open(1, 'ann'), await open(1, 'ben')];
		for (const tab of tabs) await expect.poll(() => tab.status, { timeout: 10000 }).toBe('open');

		const answer = receive(workers[0]);
		workers[0].send({ action: 'revoke', userId: 'ann' });
		expect(await answer).toEqual({ closed: 1 });
		for (const tab of [here, there]) {
			await expect.poll(() => tab.revoked, { timeout: 10000 }).toMatchObject({ code: 4403, reason: 'user_banned' });
		}
		const late = await open(1, 'ann');
		await expect.poll(() => late.revoked, { timeout: 10000 }).toMatchObject({ code: 4403 });
		expect([other.status, other.revoked]).toEqual(['open', null]);
	} finally {
		for (const tab of tabs) tab.close();
		await Promise.all(workers.map(stop));
		await clear(name);
	}
	expect(workers.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
}, 60000);
