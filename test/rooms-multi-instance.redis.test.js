import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;
const crashTiming = { leaseMs: 2500, tickMs: 300 };

// Keep forwarding writes while withholding their replies from one worker.
async function redisProxy(onTestFinished) {
	const endpoint = new URL(url);
	const target = { host: endpoint.hostname.replace(/^\[|\]$/g, ''), port: Number(endpoint.port || 6379) };
	const upstreams = new Set();
	let paused = false;
	const server = net.createServer(client => {
		const upstream = net.connect(target);
		upstreams.add(upstream);
		const close = () => {
			upstreams.delete(upstream);
			client.destroy();
			upstream.destroy();
		};
		for (const socket of [client, upstream]) socket.once('error', close).once('close', close);
		client.pipe(upstream);
		upstream.pipe(client);
		if (paused) upstream.pause();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	onTestFinished(() => {
		server.close();
		for (const upstream of upstreams) upstream.destroy();
	});
	endpoint.hostname = '127.0.0.1';
	endpoint.port = String(server.address().port);
	return {
		redisUrl: endpoint.href,
		pauseReplies() {
			paused = true;
			for (const upstream of upstreams) upstream.pause();
		},
		resumeReplies() {
			paused = false;
			for (const upstream of upstreams) upstream.resume();
		}
	};
}

describe.skipIf(!url)('multi-instance rooms across real Redis-backed processes', () => {
	let keyPrefix;
	const sockets = [];
	const received = [];
	const workers = [];

	beforeEach(() => {
		keyPrefix = 'rt-rooms-test:' + randomUUID() + ':';
	});

	async function connect(wsUrl, userId, name) {
		const socket = new WebSocket(wsUrl + '?id=' + encodeURIComponent(userId) + (name ? '&name=' + encodeURIComponent(name) : ''));
		sockets.push(socket);
		const frames = [];
		received.push(frames);
		socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
		await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
		let seq = 0;
		async function rpc(path, args, stream = false) {
			const id = 'r' + ++seq;
			socket.send(JSON.stringify({ rpc: path, id, args, ...(stream ? { stream: true } : {}) }));
			const reply = () => frames.find(f => f.topic === '__rpc' && f.event === id)?.data;
			await expect.poll(reply, { timeout: 5000, interval: 10 }).toBeDefined();
			return reply();
		}
		return {
			socket,
			frames,
			subscribe: async (path, args = []) => {
				const r = await rpc(path, args, true);
				expect(r.ok).toBe(true);
				return r.data;
			},
			call: (path, args = [], stream = false) => rpc(path, args, stream),
			close: async () => {
				if (socket.readyState === WebSocket.CLOSED) return;
				const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) }).catch(() => {});
				socket.close(1000, 'bye');
				await closed;
			}
		};
	}

	async function spawnWorker(slot, { redisUrl = url, ...timing } = {}) {
		const child = fork(
			new URL('./helpers/rooms-multi-instance-worker.mjs', import.meta.url),
			[slot, keyPrefix, JSON.stringify(timing)],
			{ execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, REDIS_URL: redisUrl } }
		);
		const gone = new AbortController();
		child.once('exit', code => gone.abort(new Error('Worker ' + slot + ' exited with code ' + code)));
		const receive = () => once(child, 'message', { signal: AbortSignal.any([gone.signal, AbortSignal.timeout(10_000)]) });
		let last = Promise.resolve();
		// One at a time: an answer does not say what it belongs to.
		function request(op, value) {
			const answer = last.catch(() => {}).then(async () => {
				const response = receive();
				child.send({ op, value });
				const [message] = await response;
				if (message.error) throw new Error(message.error.message);
				return message.result;
			});
			last = answer;
			return answer;
		}
		const handle = { child, wsUrl: '', request };
		workers.push(handle);
		const [{ wsUrl }] = await receive();
		handle.wsUrl = wsUrl;
		return handle;
	}

	async function killWorker({ child }) {
		const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
		child.kill('SIGKILL');
		await exit;
	}

	async function observeRedis(onTestFinished) {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const client = createRedisClient({ url, autoShutdown: false });
		onTestFinished(() => client.quit());
		await client.redis.ping();
		return client.redis;
	}

	async function storedRoom(redis, id) {
		const topic = 'room:' + id;
		const [presence, owner, count] = await Promise.all([
			redis.hgetall(keyPrefix + '__live-presence:' + topic),
			redis.hgetall(keyPrefix + '__live-room-owner:' + topic),
			redis.hget(keyPrefix + '__live-rooms:multi/room', 'c:' + topic)
		]);
		const counts = (hash, prefix) => Object.fromEntries(Object.entries(hash).filter(([field]) => field.startsWith(prefix)));
		return { presence: counts(presence, 'c:'), members: counts(owner, 'n:'), owner: owner.o, count };
	}

	async function waitForReap(redis, id) {
		await expect.poll(() => storedRoom(redis, id), { timeout: 10_000, interval: 100 }).toEqual({
			presence: { 'c:bob': '1' }, members: { 'n:bob': '1' }, owner: 'bob', count: '1'
		});
	}

	async function expectBobAlone(bob, id) {
		expect(await bob.subscribe('room/__owner', [id])).toMatchObject({ key: 'bob' });
		expect((await bob.subscribe('room/__presence', [id])).map(e => e.key)).toEqual(['bob']);
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ topic: 'room:' + id, count: 1 }]);
		expect(await bob.call('room/start', [id])).toMatchObject({ ok: true, data: { started: id, by: 'bob' } });
	}

	afterEach(async () => {
		// What the servers tell each other stays between them.
		for (const frames of received.splice(0)) expect(JSON.stringify(frames)).not.toMatch(/__roomVersion|resync/);
		for (const s of sockets.splice(0)) {
			try { s.close(); } catch {}
		}
		try {
			await Promise.all(workers.splice(0).map(async ({ child, request }) => {
				if (child.exitCode !== null || child.killed) return;
				try {
					const exit = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
					await Promise.all([exit, request('stop')]);
				} catch {
					try { child.kill('SIGKILL'); } catch {}
				}
			}));
		} finally {
			const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
			const client = createRedisClient({ url, autoShutdown: false });
			try {
				await client.redis.ping();
				let cursor = '0';
				do {
					const [next, keys] = await client.redis.scan(cursor, 'MATCH', keyPrefix + '*');
					if (keys.length) await client.redis.del(...keys);
					cursor = next;
				} while (cursor !== '0');
			} finally {
				await client.quit();
			}
		}
	}, 20_000);

	it('preserves host role across graceful shutdown reconnect within 5s, and hands off when the host leaves', async () => {
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b');

		const aliceA = await connect(workerA.wsUrl, 'alice');
		await aliceA.subscribe('room/__data', ['g1']);
		expect(await aliceA.subscribe('room/__owner', ['g1'])).toMatchObject({ key: 'alice' });

		const bobB = await connect(workerB.wsUrl, 'bob');
		await bobB.subscribe('room/__data', ['g1']);
		expect((await bobB.subscribe('room/__presence', ['g1'])).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		expect(await bobB.subscribe('room/__owner', ['g1'])).toMatchObject({ key: 'alice' });
		expect(await bobB.subscribe('room/__rooms', [])).toMatchObject([{ topic: 'room:g1', count: 2 }]);

		// Gracefully shut down worker A (simulating a rolling deploy).
		const exitA = once(workerA.child, 'exit', { signal: AbortSignal.timeout(10_000) });
		await Promise.all([exitA, workerA.request('stop')]);

		// Alice reconnects to worker B within the 5-second grace window.
		const aliceB = await connect(workerB.wsUrl, 'alice');
		await aliceB.subscribe('room/__data', ['g1']);
		expect(await aliceB.subscribe('room/__owner', ['g1'])).toMatchObject({ key: 'alice' });

		// Wait past the 5-second shutdown lease expiry: Alice stays online & host,
		// and rooms() settles back to 2 (never stuck at 3, never drops Alice).
		await new Promise(r => setTimeout(r, 5600));
		await expect.poll(
			async () => (await bobB.subscribe('room/__rooms', [])).find(r => r.topic === 'room:g1')?.count,
			{ timeout: 4000, interval: 100 }
		).toBe(2);
		expect((await bobB.subscribe('room/__presence', ['g1'])).map(e => e.key).sort()).toEqual(['alice', 'bob']);
		expect(await bobB.subscribe('room/__owner', ['g1'])).toMatchObject({ key: 'alice' });
		expect(await aliceB.call('room/start', ['g1'])).toMatchObject({ ok: true, data: { started: 'g1', by: 'alice' } });

		// Now Alice closes her connection on B: after 5s she disappears from
		// presence & rooms(), and Bob succeeds as host and can run ownerOnly start.
		await aliceB.close();
		await expect.poll(
			async () => (await bobB.subscribe('room/__owner', ['g1']))?.key,
			{ timeout: 8000, interval: 200 }
		).toBe('bob');
		expect((await bobB.subscribe('room/__presence', ['g1'])).map(e => e.key)).toEqual(['bob']);
		expect(await bobB.subscribe('room/__rooms', [])).toMatchObject([{ topic: 'room:g1', count: 1 }]);
		expect(await bobB.call('room/start', ['g1'])).toMatchObject({ ok: true, data: { started: 'g1', by: 'bob' } });
	}, 30_000);

	it.for(['shared', 'local'])('keeps the new owner on the original connection when replay refused the transfer (%s room)', async (mode, { onTestFinished }) => {
		const localRooms = mode === 'local';
		const redis = localRooms ? null : await observeRedis(onTestFinished);
		// The first claim fits. The transfer to the longer key does not.
		const workerA = await spawnWorker('a', { maxDataBytes: 36, localRooms });
		const workerB = localRooms ? workerA : await spawnWorker('b', { maxDataBytes: 36 });
		const alice = await connect(workerA.wsUrl, 'alice');
		const next = 'next-owner';
		const bob = await connect(workerB.wsUrl, next);
		const id = 'transfer';
		await alice.subscribe('room/__data', [id]);
		const claim = { key: 'alice', reason: 'claimed' };
		const read = () => workerA.request('ownerReplay', id);
		await expect.poll(read, { timeout: 5000 }).toMatchObject({ seq: 1, events: [{ data: claim }] });
		// Replay seeds the first response without running the owner loader.
		expect(await alice.subscribe('room/__owner', [id])).toMatchObject([{ data: claim }]);
		await bob.subscribe('room/__data', [id]);
		expect(await alice.call('room/give', [id, next])).toMatchObject({ ok: true, data: true });
		await expect.poll(() => alice.frames.find(f => f.topic === 'room:transfer:owner' && f.data?.key === next), { timeout: 5000 })
			.toMatchObject({ event: 'set', data: { reason: 'transferred' } });
		if (redis) expect((await storedRoom(redis, id)).owner).toBe(next);
		expect((await workerA.request('ownerChanges')).at(-1)).toMatchObject({ owner: next, reason: 'transferred' });
		expect(await read()).toMatchObject({ seq: 1, events: [{ data: claim }] });
		// A full load on the original connection must not restore its first claim.
		expect(await alice.subscribe('room/__owner', [id])).toEqual({ key: next, reason: null });
		expect(await bob.subscribe('room/__owner', [id])).toEqual({ key: next, reason: null });
		if (redis) {
			// A wrong-type owner record makes Redis refuse the read while
			// the stale replay value is still available.
			const key = keyPrefix + '__live-room-owner:room:' + id;
			await redis.multi().rename(key, key + ':saved').set(key, 'unreadable').exec();
			try {
				const unavailable = await alice.call('room/__owner', [id], true);
				expect(unavailable).toMatchObject({
					ok: true, degraded: true, data: { key: null, reason: null }
				});
			} finally {
				await redis.rename(key + ':saved', key);
			}
			expect(await alice.subscribe('room/__owner', [id])).toEqual({ key: next, reason: null });
		}
	}, 30_000);

	it('reaps a hard-crashed instance (SIGKILL) and passes host role to the surviving member', async () => {
		const workerA = await spawnWorker('a', crashTiming);
		const workerB = await spawnWorker('b', crashTiming);

		const aliceA = await connect(workerA.wsUrl, 'alice');
		await aliceA.subscribe('room/__data', ['g2']);
		const bobB = await connect(workerB.wsUrl, 'bob');
		await bobB.subscribe('room/__data', ['g2']);
		expect(await bobB.subscribe('room/__owner', ['g2'])).toMatchObject({ key: 'alice' });
		expect(await bobB.subscribe('room/__rooms', [])).toMatchObject([{ topic: 'room:g2', count: 2 }]);

		// Hard kill worker A without running shutdown hooks.
		const exitA = once(workerA.child, 'exit', { signal: AbortSignal.timeout(5000) });
		workerA.child.kill('SIGKILL');
		await exitA;

		// After worker A's per-instance lease expires, worker B automatically
		// reaps Alice and promotes Bob to host.
		await expect.poll(
			async () => (await bobB.subscribe('room/__owner', ['g2']))?.key,
			{ timeout: 6000, interval: 150 }
		).toBe('bob');
		expect((await bobB.subscribe('room/__presence', ['g2'])).map(e => e.key)).toEqual(['bob']);
		expect(await bobB.subscribe('room/__rooms', [])).toMatchObject([{ topic: 'room:g2', count: 1 }]);
		expect(await bobB.call('room/start', ['g2'])).toMatchObject({ ok: true, data: { started: 'g2', by: 'bob' } });
	}, 20_000);

	it('hands ownership directly to the survivor once when 200 members crash together', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a', crashTiming);
		// All 200 members precede Bob in the succession order.
		for (let i = 0; i < 200; i++) {
			const member = await connect(workerA.wsUrl, 'member' + i);
			await member.subscribe('room/__data', ['large']);
		}
		const workerB = await spawnWorker('b', crashTiming);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['large']);
		expect(await bob.subscribe('room/__owner', ['large'])).toMatchObject({ key: 'member0' });
		expect(await bob.subscribe('room/__presence', ['large'])).toHaveLength(201);
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ topic: 'room:large', count: 201 }]);

		await killWorker(workerA);
		await waitForReap(redis, 'large');
		await expectBobAlone(bob, 'large');
		expect(await workerB.request('ownerChanges')).toEqual([
			{ topic: 'room:large', previous: 'member0', owner: 'bob', reason: 'succeeded' }
		]);
		expect(bob.frames.filter(f => f.topic === 'room:large:owner')).toMatchObject([
			{ event: 'set', data: { key: 'bob', reason: 'succeeded' } }
		]);
	}, 30_000);

	it.each([
		['shows the host', async (eve) => { await eve.subscribe('room/__owner', ['view']); }],
		['asks for it later', null]
	])('calls onOwnerChange once on a server without a member that %s', async (_what, watch) => {
		const workerA = await spawnWorker('a', crashTiming);
		const workerB = await spawnWorker('b', crashTiming);
		const alice = await connect(workerA.wsUrl, 'alice');
		await alice.subscribe('room/__data', ['view']);
		const eve = await connect(workerB.wsUrl, 'eve');
		if (watch) await watch(eve);
		await killWorker(workerA);
		if (!watch) await new Promise(resolve => setTimeout(resolve, crashTiming.leaseMs + 500));
		await expect.poll(async () => {
			if (!watch) expect(await eve.call('room/start', ['view'])).toMatchObject({ code: 'FORBIDDEN' });
			return workerB.request('ownerChanges');
		}, { timeout: 10_000 }).toEqual([{ topic: 'room:view', previous: 'alice', owner: null, reason: 'vacated' }]);
		await new Promise(resolve => setTimeout(resolve, 1500));
		expect(await workerB.request('ownerChanges')).toHaveLength(1);
	}, 30_000);

	it('calls onOwnerChange once for a transfer from a tab that never joined, on a server without members', async () => {
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b');
		for (const name of ['alice', 'bob']) await (await connect(workerA.wsUrl, name)).subscribe('room/__data', ['give']);
		const second = await connect(workerB.wsUrl, 'alice');
		expect(await second.call('room/give', ['give', 'bob'])).toMatchObject({ ok: true, data: true });
		expect(await workerB.request('ownerChanges')).toEqual([{ topic: 'room:give', previous: 'alice', owner: 'bob', reason: 'transferred' }]);
		expect(await workerA.request('ownerChanges')).toEqual([{ topic: 'room:give', previous: null, owner: 'alice', reason: 'claimed' }]);
	}, 30_000);

	it('calls onOwnerChange once for a host whose last tab here closed while Redis did not answer', async ({ onTestFinished }) => {
		const proxy = await redisProxy(onTestFinished);
		const workerA = await spawnWorker('a', { redisUrl: proxy.redisUrl });
		const workerB = await spawnWorker('b');
		const alice = await connect(workerA.wsUrl, 'alice');
		await alice.subscribe('room/__data', ['away']);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['away']);
		await bob.subscribe('room/__owner', ['away']);
		proxy.pauseReplies();
		try {
			await alice.close();
			// The grace, and then the time the client waits for an answer.
			await new Promise(resolve => setTimeout(resolve, 11_000));
		} finally {
			proxy.resumeReplies();
		}
		await expect.poll(() => workerA.request('ownerChanges'), { timeout: 15_000 }).toEqual([
			{ topic: 'room:away', previous: null, owner: 'alice', reason: 'claimed' },
			{ topic: 'room:away', previous: 'alice', owner: 'bob', reason: 'succeeded' }
		]);
		await new Promise(resolve => setTimeout(resolve, 1500));
		expect(await workerA.request('ownerChanges')).toHaveLength(2);
		expect(await workerB.request('ownerChanges')).toEqual([]);
		expect(bob.frames.filter(f => f.topic === 'room:away:owner').at(-1)).toMatchObject({ data: { key: 'bob', reason: 'succeeded' } });
	}, 45_000);

	it('shows the right number in every lobby after people came and left on both servers at once', async () => {
		const servers = [await spawnWorker('a'), await spawnWorker('b')];
		const eyes = [];
		for (const { wsUrl } of servers) {
			const eye = await connect(wsUrl, 'eye' + eyes.length);
			await eye.subscribe('room/__rooms');
			eyes.push(eye);
		}
		// What the client's list holds: it takes no update of a room it does not know.
		const shown = (eye, topic) => {
			let count = 0;
			for (const { topic: channel, event, data } of eye.frames) {
				if (channel !== 'rooms-enum:multi/room' || data.topic !== topic) continue;
				if (event === 'created' || (event === 'updated' && count > 0)) count = data.count;
				else if (event === 'deleted') count = 0;
			}
			return count;
		};
		const people = await Promise.all(Array.from({ length: 12 }, (_, i) => connect(servers[i % 2].wsUrl, 'p' + i)));
		for (let round = 0; round < 25; round++) {
			const id = 'lobby' + round;
			await Promise.all(people.map(person => person.subscribe('room/__data', [id])));
			await expect.poll(() => eyes.map(eye => shown(eye, 'room:' + id)), { timeout: 1000, message: id }).toEqual([12, 12]);
		}
		const [stays, ...others] = people;
		await Promise.all(others.map(person => person.close()));
		for (let round = 0; round < 25; round++) {
			await expect.poll(() => eyes.map(eye => shown(eye, 'room:lobby' + round)), { timeout: 2000 }).toEqual([1, 1]);
		}
		await stays.close();
	}, 60_000);

	it('opens a closed room with a clean first snapshot whose server died long ago', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a');
		for (const name of ['alice', 'eve']) {
			const member = await connect(workerA.wsUrl, name);
			await member.subscribe('room/__data', ['idle']);
		}
		await killWorker(workerA);

		// The leases are gone too: nobody was alive to clean the room up.
		expect(await redis.del(keyPrefix + '__live-inst:leases')).toBe(1);
		expect(await storedRoom(redis, 'idle')).toEqual({
			presence: { 'c:alice': '1', 'c:eve': '1' }, members: { 'n:alice': '1', 'n:eve': '1' }, owner: 'alice', count: '2'
		});

		const workerB = await spawnWorker('b');
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['idle']);
		await expectBobAlone(bob, 'idle');
		await waitForReap(redis, 'idle');
	}, 20_000);

	it('expires the old host and payload before admitting the same user outside grace', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b', { tickMs: 60_000 });
		const alice = await connect(workerA.wsUrl, 'alice');
		await alice.subscribe('room/__data', ['late']);
		const leases = await redis.zrange(keyPrefix + '__live-inst:leases', 0, -1);
		expect(leases).toHaveLength(1);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['late']);
		expect(await bob.subscribe('room/__owner', ['late'])).toMatchObject({ key: 'alice' });
		await killWorker(workerA);
		await redis.zadd(keyPrefix + '__live-inst:leases', Date.now() - 1_000, leases[0]);

		const returning = await connect(workerB.wsUrl, 'alice');
		await returning.subscribe('room/__data', ['late']);
		expect(await bob.subscribe('room/__owner', ['late'])).toMatchObject({ key: 'bob' });
		const users = await bob.subscribe('room/__presence', ['late']);
		expect(users.find(e => e.key === 'alice').data.worker).toBe('b');
		expect(await bob.call('room/start', ['late'])).toMatchObject({ ok: true });
		expect(await returning.call('room/start', ['late'])).toMatchObject({ ok: false });
	}, 15_000);

	it('retries a committed join after the Redis reply times out without adding the socket twice', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const proxy = await redisProxy(onTestFinished);
		const workerA = await spawnWorker('a', { redisUrl: proxy.redisUrl });
		const workerB = await spawnWorker('b');
		const alice = await connect(workerA.wsUrl, 'alice');
		await alice.subscribe('room/__data', ['slow']);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['slow']);
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ count: 2 }]);
		const eve = await connect(workerA.wsUrl, 'eve');
		proxy.pauseReplies();
		try {
			eve.socket.send(JSON.stringify({ rpc: 'room/__data', args: ['slow'], stream: true, id: 'slow' }));
			await expect.poll(() => redis.hget(keyPrefix + '__live-rooms:multi/room', 'c:room:slow')).toBe('3');
			// The command has landed, but the client has a five-second deadline.
			await new Promise(resolve => setTimeout(resolve, 5500));
		} finally {
			proxy.resumeReplies();
		}
		await expect.poll(() => eve.frames.find(f => f.topic === '__rpc' && f.event === 'slow')?.data.ok,
			{ timeout: 10_000 }).toBe(true);
		await expect.poll(() => bob.frames.filter(f => f.topic === 'rooms-enum:multi/room').at(-1),
			{ timeout: 10_000 }).toMatchObject({ event: 'updated', data: { topic: 'room:slow', count: 3 } });
		expect(await storedRoom(redis, 'slow')).toEqual({
			presence: { 'c:alice': '1', 'c:bob': '1', 'c:eve': '1' },
			members: { 'n:alice': '1', 'n:bob': '1', 'n:eve': '1' }, owner: 'alice', count: '3'
		});
		await alice.close();
		await eve.close();
		await waitForReap(redis, 'slow');
	}, 35_000);

	it('cleans up a burst of joins that Redis took before the worker died without an answer', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const proxy = await redisProxy(onTestFinished);
		const workerB = await spawnWorker('b', crashTiming);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['burst']);
		const workerA = await spawnWorker('a', { ...crashTiming, redisUrl: proxy.redisUrl });
		const alice = await connect(workerA.wsUrl, 'alice');
		await alice.subscribe('room/__data', ['burst']);
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ topic: 'room:burst', count: 2 }]);
		const joiners = await Promise.all(Array.from({ length: 32 }, (_, i) => connect(workerA.wsUrl, 'member' + i)));

		proxy.pauseReplies();
		try {
			const join = JSON.stringify({ rpc: 'room/__data', args: ['burst'], stream: true, id: 'join' });
			for (const { socket } of joiners) socket.send(join);
			await expect.poll(async () => Object.keys((await storedRoom(redis, 'burst')).presence).length, {
				timeout: 2000, interval: 20
			}).toBe(2 + joiners.length);
			// The count waits for its first answer, then goes up to the total.
			expect((await storedRoom(redis, 'burst')).count).toBe('3');
			expect(joiners.some(({ frames }) => frames.some(f => f.topic === '__rpc' && f.event === 'join'))).toBe(false);
		} finally {
			await killWorker(workerA);
		}
		await waitForReap(redis, 'burst');
		await expectBobAlone(bob, 'burst');
	}, 25_000);

	it('keeps a user with a tab on each server until the second tab closes', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b');
		const tabA = await connect(workerA.wsUrl, 'alice');
		await tabA.subscribe('room/__data', ['tabs']);
		const tabB = await connect(workerB.wsUrl, 'alice');
		await tabB.subscribe('room/__data', ['tabs']);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['tabs']);
		expect(await bob.subscribe('room/__presence', ['tabs'])).toHaveLength(2);
		expect(await bob.subscribe('room/__owner', ['tabs'])).toMatchObject({ key: 'alice' });
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ count: 3 }]);

		// The tab that made the user host closes. The other one keeps both.
		await tabA.close();
		await expect.poll(() => redis.hget(keyPrefix + '__live-presence:room:tabs', 'c:alice'), { timeout: 8_000 }).toBe('1');
		expect(bob.frames.filter(f => f.topic === 'room:tabs:presence' && f.event === 'leave')).toEqual([]);
		expect(bob.frames.filter(f => f.topic === 'room:tabs:owner')).toEqual([]);
		expect(await tabB.call('room/start', ['tabs'])).toMatchObject({ ok: true });
		expect(await bob.subscribe('room/__rooms')).toMatchObject([{ count: 2 }]);

		await tabB.close();
		await waitForReap(redis, 'tabs');
		await expect.poll(() => bob.frames.filter(f => f.event === 'leave').map(f => f.data)).toEqual([{ key: 'alice' }]);
		expect(bob.frames.filter(f => f.topic === 'room:tabs:owner').map(f => f.data)).toEqual([{ key: 'bob', reason: 'succeeded' }]);
		expect([await workerA.request('ownerChanges'), await workerB.request('ownerChanges')]).toEqual([
			[{ topic: 'room:tabs', previous: null, owner: 'alice', reason: 'claimed' }],
			[{ topic: 'room:tabs', previous: 'alice', owner: 'bob', reason: 'succeeded' }]
		]);
	}, 30_000);

	it('shows the name of the newest tab, whichever server it is on', async () => {
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b');
		const bob = await connect(workerA.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['name']);
		await bob.subscribe('room/__presence', ['name']);
		const ann = await connect(workerA.wsUrl, 'ann', 'Ann');
		await ann.subscribe('room/__data', ['name']);
		const newest = () => bob.frames.filter(f => f.topic === 'room:name:presence' && f.data.key === 'ann').at(-1);
		await expect.poll(newest).toMatchObject({ event: 'join', data: { data: { name: 'Ann' } } });
		const listed = async (visitor) => (await visitor.subscribe('room/__presence', ['name'])).find(e => e.key === 'ann').data.name;
		for (const [worker, name] of [[workerB, 'Anna'], [workerA, 'Ann'], [workerB, 'Annette']]) {
			const tab = await connect(worker.wsUrl, 'ann', name);
			await tab.subscribe('room/__data', ['name']);
			await expect.poll(newest, { timeout: 1000 }).toMatchObject({ event: 'update', data: { data: { name } } });
			expect(await listed(tab)).toBe(name);
			for (const { wsUrl } of [workerA, workerB]) expect(await listed(await connect(wsUrl, 'late'))).toBe(name);
		}
	}, 30_000);

	it('clears what a closed tab held, but not what a tab on another server holds', async () => {
		const workerA = await spawnWorker('a', crashTiming);
		const workerB = await spawnWorker('b', crashTiming);
		const open = async (worker, id) => {
			const tab = await connect(worker.wsUrl, id);
			await tab.subscribe('board/__data', ['tabs']);
			const people = await tab.subscribe('board/__presence', ['tabs']);
			return { ...tab, bob: people.find(e => e.key === 'bob'), set: (fields) => tab.call('board/__presence/update', ['tabs', fields]) };
		};
		const ann = await open(workerA, 'ann');
		const here = await open(workerA, 'bob'), there = await open(workerB, 'bob');
		const range = { start: 1, end: 3 }, plain = { key: 'bob', data: { name: 'bob' } };
		await here.set({ 'lock:both': true, 'lock:here': true, selection: range, typing: true });
		await there.set({ 'lock:both': true, 'lock:there': true });
		for (const worker of [workerA, workerB]) {
			expect((await open(worker, 'late')).bob).toEqual({ ...plain, 'lock:both': true, 'lock:here': true, 'lock:there': true, selection: range });
		}
		const updates = () => ann.frames.filter(f => f.topic === 'board:tabs:presence' && f.event === 'update').map(({ data: { _p, _n, ...data } }) => data);
		await expect.poll(updates).toHaveLength(2);
		await here.close();
		await expect.poll(updates, { timeout: 8_000 }).toHaveLength(3);
		expect(updates().at(-1)).toEqual({ key: 'bob', 'lock:here': null, selection: null, typing: null });
		for (const worker of [workerA, workerB]) expect((await open(worker, 'late')).bob).toEqual({ ...plain, 'lock:both': true, 'lock:there': true });

		// The other server dies while bob has a tab here again.
		await open(workerA, 'bob');
		await killWorker(workerB);
		await expect.poll(updates, { timeout: 8_000 }).toHaveLength(4);
		expect(updates().at(-1)).toEqual({ key: 'bob', 'lock:both': null, 'lock:there': null });
		expect((await open(workerA, 'late')).bob).toEqual(plain);
		expect(ann.frames.filter(f => f.event === 'leave' && f.data.key === 'bob')).toEqual([]);
	}, 40_000);

	it('gives up what a tab held when it closes, and everything with the last tab, on one server and on two', async () => {
		const workerA = await spawnWorker('a');
		const workerB = await spawnWorker('b');
		const range = { start: 1, end: 3 };
		const place = async (room, second) => {
			const open = async (worker, id, join = true) => {
				const tab = await connect(worker.wsUrl, id);
				if (join) await tab.subscribe('board/__data', [room]);
				const seen = {};
				for (const kind of ['presence', 'owner', 'cursors']) seen[kind] = await tab.subscribe('board/__' + kind, [room]);
				const frames = (kind) => tab.frames.filter(f => f.topic === 'board:' + room + ':' + kind).map(({ event, data: { _p, _n, ...data } }) => [event, data]);
				return { ...tab, seen, of: (kind) => frames(kind).filter(([, data]) => data.key === 'bob'), set: (fields) => tab.call('board/__presence/update', [room, fields]) };
			};
			const bobs = (seen) => ({ entry: seen.presence.filter(({ key }) => key === 'bob'), host: seen.owner.key, cursors: seen.cursors.length });
			const plain = { key: 'bob', data: { name: 'bob' } };
			const first = await open(workerA, 'bob');
			const other = await open(second, 'bob');
			const ann = await open(workerB, 'ann');
			await other.set({ 'lock:body': true });
			await first.set({ 'lock:title': true, 'lock:body': true, selection: range, typing: true });
			await first.call('board/__cursor/move', [room, { x: 1, y: 2 }]);
			const order = first.call('shop/order', ['order-' + room]);
			await expect.poll(() => ann.of('cursors')).toHaveLength(1);
			await expect.poll(async () => [...await workerA.request('orders'), ...await workerB.request('orders')]).toContain('order-' + room);
			order.catch(() => {});
			first.socket.close(1000, 'bye');

			// The open tab gets the result of the call that the closed one began.
			expect(await other.call('shop/order', ['order-' + room])).toMatchObject({ ok: true, data: { id: 'order-' + room, by: 'a' } });
			await expect.poll(() => ann.of('presence').at(-1), { timeout: 8_000 }).toEqual(['update', { key: 'bob', 'lock:title': null, selection: null, typing: null }]);
			expect(ann.of('presence').filter(([event]) => event === 'leave')).toEqual([]);
			expect(ann.of('cursors').map(([event]) => event)).toEqual(['update']);
			expect(ann.of('owner')).toEqual([]);
			for (const worker of [workerA, workerB]) {
				expect(bobs((await open(worker, 'late', false)).seen)).toEqual({ entry: [{ ...plain, 'lock:body': true }], host: 'bob', cursors: 0 });
			}

			// The page is loaded again and has not set anything yet.
			other.socket.close(1000, 'bye');
			const page = await open(second, 'bob');
			await expect.poll(() => ann.of('presence').at(-1), { timeout: 8_000 }).toEqual(['update', { key: 'bob', 'lock:body': null }]);
			for (const worker of [workerA, workerB]) {
				expect(bobs((await open(worker, 'late', false)).seen)).toEqual({ entry: [plain], host: 'bob', cursors: 0 });
			}

			page.socket.close(1000, 'bye');
			await expect.poll(() => ann.of('presence').at(-1), { timeout: 8_000 }).toEqual(['leave', { key: 'bob' }]);
			await expect.poll(() => ann.of('cursors').at(-1)).toEqual(['remove', { key: 'bob' }]);
			for (const worker of [workerA, workerB]) {
				expect(bobs((await open(worker, 'late', false)).seen)).toEqual({ entry: [], host: 'ann', cursors: 0 });
			}
			const changes = [...await workerA.request('ownerChanges'), ...await workerB.request('ownerChanges')].filter(({ topic }) => topic === 'board:' + room);
			expect(changes).toEqual([
				{ topic: 'board:' + room, previous: null, owner: 'bob', reason: 'claimed' },
				{ topic: 'board:' + room, previous: 'bob', owner: 'ann', reason: 'succeeded' }
			]);
		};
		await Promise.all([place('one', workerA), place('two', workerB)]);
		const orders = [...await workerA.request('orders'), ...await workerB.request('orders')];
		expect(orders.sort()).toEqual(['order-one', 'order-two']);
	}, 40_000);

	it('does not bring an erased user back from a server where a tab is still open', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a', { repairMs: 500 });
		const workerB = await spawnWorker('b', { repairMs: 500 });
		const tabA = await connect(workerA.wsUrl, 'alice');
		await tabA.subscribe('room/__data', ['erase']);
		const tabB = await connect(workerB.wsUrl, 'alice');
		await tabB.subscribe('room/__data', ['erase']);
		const bob = await connect(workerB.wsUrl, 'bob');
		await bob.subscribe('room/__data', ['erase']);
		await bob.subscribe('room/__presence', ['erase']);
		await workerB.request('forget', 'alice');
		await expect.poll(() => bob.frames.filter(f => f.event === 'leave').map(f => f.data), { timeout: 5_000 }).toEqual([{ key: 'alice' }]);
		// Two rounds in which each server compares what it holds with Redis.
		await new Promise(resolve => setTimeout(resolve, 1_500));
		await tabA.close();
		await tabB.close();
		await waitForReap(redis, 'erase');
		for (const hash of ['__live-presence:room:erase', '__live-room-owner:room:erase']) {
			expect(JSON.stringify(await redis.hgetall(keyPrefix + hash))).not.toContain('alice');
		}
		expect(bob.frames.filter(f => f.topic === 'room:erase:presence' && f.event === 'join')).toEqual([]);
	}, 30_000);

	it('writes a room again that one part of Redis lost', async ({ onTestFinished }) => {
		const redis = await observeRedis(onTestFinished);
		const workerA = await spawnWorker('a', { repairMs: 500 });
		const workerB = await spawnWorker('b', { repairMs: 500 });
		for (const [worker, user] of [[workerA, 'alice'], [workerA, 'dora'], [workerB, 'bob']]) {
			await (await connect(worker.wsUrl, user)).subscribe('room/__data', ['lost']);
		}
		const watcher = await connect(workerB.wsUrl, 'eve');
		expect(await watcher.subscribe('room/__presence', ['lost'])).toHaveLength(3);
		const before = await storedRoom(redis, 'lost');
		await redis.del(...['__live-presence:room:lost', '__live-room-owner:room:lost', '__live-rooms:multi/room'].map(key => keyPrefix + key));
		// The scripts are gone as well after a restart.
		await redis.script('FLUSH');
		await expect.poll(async () => {
			const { owner, ...room } = await storedRoom(redis, 'lost');
			return { ...room, owner: typeof owner };
		}, { timeout: 8_000 }).toEqual({ ...before, owner: 'string' });
		await expect.poll(() => watcher.frames.filter(f => f.topic === 'room:lost:presence' && f.event === 'set').at(-1)?.data.length).toBe(3);
	}, 30_000);
});
