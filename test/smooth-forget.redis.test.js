// live.forget with a live.smooth room that two servers share over Redis, for somebody who is
// connected to the server that does not run the room.

import { useSmoothWorkers } from './helpers/smooth-redis-processes.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const url = process.env.REDIS_URL;
const sleep = ms => new Promise(done => setTimeout(done, ms));

describe.skipIf(!url)('live.forget and a live.smooth room on two servers', () => {
	const servers = [], pages = [];
	const start = useSmoothWorkers(servers);

	async function until(check) {
		for (const end = Date.now() + 8000; ;) {
			const value = await check();
			if (value) return value;
			if (Date.now() > end) throw new Error('Timed out waiting for condition');
			await sleep(10);
		}
	}

	async function launch(worker, options) {
		const { child, ready } = await start({ worker, ...options });
		const ask = message => new Promise(resolve => {
			const id = randomUUID();
			child.on('message', function answer(reply) {
				if (reply.id !== id) return;
				child.off('message', answer);
				resolve(reply);
			});
			child.send({ id, ...message });
		});
		return { child, url: ready.url, ask, send: message => child.send(message) };
	}

	async function open(server, user) {
		const ws = new WebSocket(server.url + '?id=' + user);
		pages.push(ws);
		const frames = [], view = randomUUID();
		ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
		await once(ws, 'open');
		const rpc = async (op, args, id = randomUUID()) => {
			ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/' + op, id, args: ['r1', ...args, { __smoothView: view }] }));
			return await until(() => frames.find(frame => frame.topic === '__rpc' && frame.event === id)?.data);
		};
		const joined = await rpc('sync', []);
		expect(joined.ok).toBe(true);
		let steps = 0;
		return {
			frames, catalog: joined.data.states, states: joined.data.states.map(entry => entry.key).sort(),
			move: () => rpc('command', [[{ id: ++steps, cmd: { dx: 1 } }]]),
			async close() { const closed = once(ws, 'close'); ws.close(); await closed; }
		};
	}

	afterEach(async () => {
		for (const ws of pages.splice(0)) ws.close();
		await Promise.all(servers.splice(0).map(child => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const gone = once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch(() => child.kill());
			child.send({ type: 'stop' });
			return gone;
		}));
	});

	it.each([
		['plain', 'standing'], ['plain', 'moving'],
		['interest', 'standing'], ['interest', 'moving'],
		['cells', 'standing'], ['cells', 'moving']
	])('nobody sees the erased person once their page is closed (%s, %s)', async (mode, how) => {
		const name = 'smforget' + randomUUID().replaceAll('-', '');
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, mode, forget: name, snapshot: true };
		const owner = await launch('a', options);
		const edge = await launch('b', options);
		const topic = name + ':r1';
		const state = server => server.ask({ type: 'inspect', topic, key: 'eve' });
		const ann = await open(owner, 'ann');
		await until(async () => (await state(owner)).owned);
		const bob = await open(edge, 'bob');
		const eve = await open(edge, 'eve');
		await eve.move();
		await until(async () => (await state(owner)).entityState?.x === 1);

		let walking = how === 'moving';
		const walk = (async () => { while (walking) { await eve.move(); await sleep(2); } })();
		const { result } = await owner.ask({ type: 'forget', user: 'eve' });
		expect(result).toMatchObject({ ok: true });
		expect(result.workers.b.status).toBe('completed');
		await sleep(100);
		walking = false;
		await walk;
		await eve.close();

		const left = frame => (frame.event === 'remove' && frame.data?.key === 'eve')
			|| (frame.event === 'cell-batch' && frame.data?.entries?.some(entry => entry.key === 'eve' && entry.remove));
		await until(() => ann.frames.some(left) && bob.frames.some(left));
		await until(async () => (await state(owner)).entityState === null);
		const late = [await open(owner, 'carl'), await open(edge, 'dora')];
		expect(late.map(page => page.states)).toEqual([['ann', 'bob', 'carl'], ['ann', 'bob', 'carl', 'dora']]);

		// Everybody leaves: no server keeps the room.
		for (const page of [ann, bob, ...late]) await page.close();
		await until(async () => !(await state(owner)).hasTopic && !(await state(edge)).hasTopic);
	}, 30_000);

	it('includes peers who joined or left while the room roster was on its way', { timeout: 30_000, meta: { workers: 3 } }, async () => {
		const name = 'smjoin' + randomUUID().replaceAll('-', '');
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, mode: 'plain' };
		const owner = await launch('a', options);
		const edge = await launch('b', { ...options, controlSubscriber: true });
		const witness = await launch('c', options);
		const ann = await open(owner, 'ann');
		const leaving = await open(owner, 'leaving');
		const watching = await open(witness, 'watching');
		await open(edge, 'waiting');
		// Hold only the edge's Redis reader. Its request still reaches the
		// owner, which snapshots the room before the next join and departure.
		await edge.ask({ type: 'hold' });
		const saw = (page, event, key) => page.frames.some(f => f.event === event && f.data?.key === key);
		async function changeRoom() {
			try {
				await until(() => saw(ann, 'update', 'bob'));
				await open(owner, 'cat');
				await leaving.close();
				await until(() => saw(watching, 'update', 'cat') && saw(watching, 'remove', 'leaving'));
			} finally {
				await edge.ask({ type: 'resume' });
			}
		}
		const [bob] = await Promise.all([open(edge, 'bob'), changeRoom()]);
		expect(bob.states).toEqual(['ann', 'bob', 'cat', 'waiting', 'watching']);
	});

	it('players resume when their server stops and another one runs the room', async () => {
		const name = 'smforget' + randomUUID().replaceAll('-', '');
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, mode: 'plain', snapshot: true };
		const owner = await launch('a', options);
		const edge = await launch('b', options);
		const ann = await open(owner, 'ann');
		const players = ['bob', 'cat', 'dan'];
		for (const user of players) await (await open(edge, user)).move();
		await ann.close();
		await sleep(300);
		const stopped = once(edge.child, 'exit', { signal: AbortSignal.timeout(5000) });
		edge.send({ type: 'shutdown' });
		await stopped;
		await until(async () => !(await owner.ask({ type: 'inspect', topic: name + ':r1' })).hasTopic);
		for (const user of players) {
			expect((await open(owner, user)).catalog.find(entry => entry.key === user).state).toEqual({ x: 1, y: 0 });
		}
	}, 30_000);

	it.for(['owner', 'edge'])('leaves no saved state behind when the erased person was the last one (erased from the %s)', async (from, { skip }) => {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const { createSmoothCluster } = await import('svelte-adapter-uws-extensions/redis/smooth');
		const client = createRedisClient({ url, autoShutdown: false });
		const { redis } = client;
		// Older coordinators do not say that a leave is an erasure. The state then expires by itself.
		if (createSmoothCluster(client).relayLeave.length < 4) {
			await redis.quit();
			skip();
		}
		const name = 'smforget' + randomUUID().replaceAll('-', '');
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, mode: 'plain', forget: name, snapshot: true };
		const saved = async () => {
			const keys = (await redis.keys('*' + name + '*'));
			const texts = await Promise.all(keys.map(async key => key + ' ' + await redis.get(key).catch(() => '')));
			return texts.filter(text => text.includes('"eve"'));
		};
		try {
			const owner = await launch('a', options);
			const edge = await launch('b', options);
			const ann = await open(owner, 'ann');
			const eve = await open(edge, 'eve');
			await eve.move();
			await until(async () => (await saved()).some(text => text.includes(':snap:')));
			await ann.close();
			expect((await { owner, edge }[from].ask({ type: 'forget', user: 'eve' })).result).toMatchObject({ ok: true });
			await until(async () => !(await owner.ask({ type: 'inspect', topic: name + ':r1' })).hasTopic);
			await vi.waitFor(async () => expect(await saved()).toEqual([]), { timeout: 1000 });
			await eve.close();
			await sleep(200);
			expect(await saved()).toEqual([]);
		} finally { await redis.quit(); }
	}, 30_000);
});
