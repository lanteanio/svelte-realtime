import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;

describe.skipIf(!url)('live.forget across independent workers backed by Redis', () => {
	let namespace;
	const sockets = [];
	const workers = [];
	beforeEach(() => { namespace = randomUUID(); });

	async function join(wsUrl, user) {
		const socket = new WebSocket(wsUrl + '?id=' + user);
		sockets.push(socket);
		const frames = [];
		socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
		await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
		let next = 0;
		async function subscribe(path) {
			const id = 's' + ++next;
			socket.send(JSON.stringify({ rpc: 'board/__' + path, id, args: [], stream: true }));
			const reply = () => frames.find(frame => frame.topic === '__rpc' && frame.event === id)?.data;
			await expect.poll(reply, { timeout: 3000, interval: 5 }).toMatchObject({ ok: true });
			return reply().data;
		}
		await subscribe('data');
		return {
			roster: async () => (await subscribe('presence')).map(row => row.key).sort(),
			leaves: () => frames.filter(f => f.topic === 'board:presence' && f.event === 'leave').map(f => f.data.key)
		};
	}

	async function launch(slot) {
		const child = fork(new URL('./helpers/forget-cluster-worker.mjs', import.meta.url), [slot, namespace], {
			execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
		});
		const gone = new AbortController();
		child.once('exit', code => gone.abort(new Error('Worker ' + slot + ' exited with code ' + code)));
		const receive = () => once(child, 'message', { signal: AbortSignal.any([gone.signal, AbortSignal.timeout(10_000)]) });
		async function request(op, arg) {
			const response = receive();
			child.send({ op, arg });
			const [message] = await response;
			if (message.error) throw Object.assign(new Error(message.error.message), message.error);
			return message.result;
		}
		workers.push({ child, request });
		const [{ wsUrl }] = await receive();
		const { incarnation } = await request('start');
		await join(wsUrl, 'u');
		const observer = await join(wsUrl, slot);
		expect(await observer.roster()).toEqual([slot, 'u']);
		return { ...observer, request, incarnation };
	}

	async function launchPair() {
		// Finish both attempts before teardown can close their sockets and workers.
		const pair = await Promise.allSettled(['a', 'b'].map(launch));
		return pair.map(result => {
			if (result.status === 'rejected') throw result.reason;
			return result.value;
		});
	}

	afterEach(async () => {
		for (const socket of sockets.splice(0)) socket.close();
		try {
			await Promise.all(workers.splice(0).map(async ({ child, request }) => {
				if (!child.connected) return;
				try {
					const exit = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
					const [status] = await Promise.all([exit, request('stop')]);
					expect(status).toEqual([0, null]);
				} finally {
					if (child.connected) child.kill();
				}
			}));
		} finally {
			const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
			const client = createRedisClient({ url, autoShutdown: false });
			try {
				await client.redis.ping();
				let cursor = '0';
				do {
					const [next, keys] = await client.redis.scan(cursor, 'MATCH', 'svelte-realtime:{forget:' + namespace + '}:*');
					if (keys.length) await client.redis.del(...keys);
					cursor = next;
				} while (cursor !== '0');
			} finally { await client.quit(); }
		}
	}, 15_000);

	function completed(incarnation) {
		return { status: 'completed', incarnation, rowsAffected: 1, surfaces: { presence: 1 } };
	}

	it('confirms both removals and notifies each surviving observer once', async () => {
		const [a, b] = await launchPair();
		const result = await a.request('forget');
		expect(result).toMatchObject({
			ok: true, job: expect.any(String), at: expect.any(Number), rowsAffected: 2, surfaces: { presence: 2 },
			workers: { a: completed(a.incarnation), b: completed(b.incarnation) }
		});
		expect(await b.request('status', result.job)).toEqual({ id: result.job, origin: 'a', workers: result.workers });
		expect(await a.roster()).toEqual(['a']);
		expect(await b.roster()).toEqual(['b']);
		expect(a.leaves()).toEqual(['u']);
		expect(b.leaves()).toEqual(['u']);
	}, 25_000);

	it('reports a pending worker and erases on restart while the origin is offline', async () => {
		const [a, b] = await launchPair();
		await b.request('pause');
		const error = await a.request('forget').catch(error => error);
		expect(error).toMatchObject({
			code: 'FORGET_INCOMPLETE', job: expect.any(String),
			workers: { a: completed(a.incarnation), b: { status: 'pending' } }
		});
		expect(await a.roster()).toEqual(['a']);
		expect(a.leaves()).toEqual(['u']);
		expect(await b.roster()).toEqual(['b', 'u']);
		expect(b.leaves()).toEqual([]);
		await a.request('pause');
		const restarted = await b.request('start', error.job);
		expect(restarted.incarnation).not.toBe(b.incarnation);
		expect(restarted.status).toMatchObject({
			id: error.job, origin: 'a',
			workers: { a: completed(a.incarnation), b: completed(restarted.incarnation) }
		});
		expect(await b.roster()).toEqual(['b']);
		expect(b.leaves()).toEqual(['u']);
	}, 25_000);
});
