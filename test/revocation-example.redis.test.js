import { randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { adapterNewerThan } from './helpers/adapter-features.js';
import { findExample, runExample } from './helpers/doc-example.js';
import { clear, receive, stop } from './helpers/replica-process.mjs';

afterEach(() => vi.unstubAllEnvs());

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

/**
 * The close frame a new connection gets. Read from the socket: the WebSocket of
 * Node reports it only once the server has ended the TCP connection as well.
 */
async function firstClose(url, user) {
	const request = http.get(url.replace('ws:', 'http:') + '?user=' + user, { headers: {
		connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': 13, 'sec-websocket-key': randomBytes(16).toString('base64')
	} });
	const [, socket, head] = await once(request, 'upgrade', { signal: AbortSignal.timeout(10000) });
	const timeout = setTimeout(() => socket.destroy(new Error('No close frame')), 10000);
	try {
		let bytes = head;
		const frame = () => bytes.indexOf(Buffer.from([0x88]));
		if (frame() < 0) for await (const chunk of socket) {
			bytes = Buffer.concat([bytes, chunk]);
			if (frame() >= 0) break;
		}
		const body = bytes.subarray(frame() + 2, frame() + 2 + bytes[frame() + 1]);
		return { code: body.readUInt16BE(0), reason: body.toString('utf8', 2) };
	} finally {
		clearTimeout(timeout);
		socket.destroy();
	}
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
				env: { ...process.env, REVOCATION_KEY, REVOCATION_SERVER_ID: id }
			}));
			urls.push((await receive(workers.at(-1))).url);
		}
		const [here, there, other, numbered] = [await open(0, 'ann'), await open(1, 'ann'), await open(1, 'ben'), await open(1, '7')];
		for (const tab of tabs) await expect.poll(() => tab.status, { timeout: 10000 }).toBe('open');

		const answer = receive(workers[0]);
		workers[0].send({ action: 'revoke', userId: 'ann' });
		expect(await answer).toEqual({ closed: 1 });
		for (const tab of [here, there]) {
			await expect.poll(() => tab.revoked, { timeout: 10000 }).toMatchObject({ code: 4403, reason: 'user_banned' });
		}
		if (adapterNewerThan('0.6.0-next.99')) {
			// Only an upgrade that had begun before the command is refused. This one is for the upgrade hook to judge.
			const again = await open(1, 'ann');
			await expect.poll(() => again.status, { timeout: 10000 }).toBe('open');
		} else expect(await firstClose(urls[1], 'ann')).toEqual({ code: 4403, reason: 'user_banned' });
		expect([other.status, other.revoked, numbered.status, numbered.revoked]).toEqual(['open', null, 'open', null]);

		const second = receive(workers[0]);
		workers[0].send({ action: 'revoke', userId: '7' });
		expect(await second).toEqual({ closed: 0 });
		await expect.poll(() => numbered.revoked, { timeout: 10000 }).toMatchObject({ code: 4403, reason: 'user_banned' });
		expect([other.status, other.revoked]).toEqual(['open', null]);
	} finally {
		for (const tab of tabs) tab.close();
		await Promise.all(workers.map(stop));
		await clear(name);
	}
	expect(workers.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
}, 60000);

/** The hooks of the example with a registry whose `ready` the test decides. */
async function exampleHooks(registry) {
	const calls = [];
	const realtime = () => Object.fromEntries(['message', 'unsubscribe', 'init', 'open', 'close', 'shutdown'].map((name) => [name, async () => { calls.push(name); }]));
	const hooks = await runExample(findExample('docs/revoke.md', 'registry.hooks.open(ws)'), {
		'svelte-realtime/server': { realtime },
		'#lib/server/revocations.js': { startRevocations: (workerData) => { calls.push(workerData); return registry; } },
		'#lib/server/sessions.js': { findUser: (session) => ({ userId: session }) }
	});
	return { hooks, calls };
}

it('lets nobody in before the revocation example is ready, and refuses in a way the client retries', async () => {
	let answer = Promise.withResolvers();
	const { hooks, calls } = await exampleHooks({ ready: () => answer.promise });
	const early = hooks.upgrade({ cookies: { session: 'ann' } });
	const init = hooks.init({ workerData: 'numbers' });
	const pending = Symbol('pending');
	expect(await Promise.race([early, new Promise((resolve) => setTimeout(resolve, 50, pending))])).toBe(pending);
	answer.resolve();
	await init;
	expect(await early).toEqual({ userId: 'ann' });
	expect(calls).toEqual(['init', 'numbers']);

	answer = Promise.withResolvers();
	answer.reject(new Error('transport_unavailable'));
	await expect(hooks.upgrade({ cookies: { session: 'ann' } })).rejects.toThrow('transport_unavailable');
});

it('gives the revocation example one ID per worker and needs no settings for a build', async () => {
	const created = [];
	const load = (number) => runExample(findExample('docs/revoke.md', 'export function startRevocations'), {
		'svelte-adapter-uws-extensions/redis': { createRedisClient: () => ({}) },
		'svelte-adapter-uws-extensions/redis/revocation': { createRevocation: (_, options) => { created.push(options); return {}; } },
		'#lib/server/worker-number.js': { workerNumber: () => number }
	});
	const { startRevocations } = await load(0);
	expect(() => startRevocations(null)).toThrow('Set REVOCATION_SERVER_ID');
	vi.stubEnv('REVOCATION_SERVER_ID', 'east');
	vi.stubEnv('REVOCATION_KEY', randomBytes(32).toString('base64'));
	startRevocations(null);
	(await load(1)).startRevocations(null);
	expect(created.map(({ workerId }) => workerId)).toEqual(['east-0', 'east-1']);
	const [{ key, secret }] = created;
	expect(secret).toHaveLength(32);
	expect([{ userId: 'ann' }, { id: 7 }, { userId: 0 }, {}].map(key)).toEqual(['ann', '7', '0', undefined]);
});
