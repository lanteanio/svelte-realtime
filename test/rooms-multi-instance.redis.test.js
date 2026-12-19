import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;

describe.skipIf(!url)('multi-instance rooms across real Redis-backed processes', () => {
	let keyPrefix;
	const sockets = [];
	const workers = [];

	beforeEach(() => {
		keyPrefix = 'rt-rooms-test:' + randomUUID() + ':';
	});

	async function connect(wsUrl, userId) {
		const socket = new WebSocket(wsUrl + '?id=' + encodeURIComponent(userId));
		sockets.push(socket);
		const frames = [];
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
			call: (path, args = []) => rpc(path, args, false),
			close: async () => {
				if (socket.readyState === WebSocket.CLOSED) return;
				const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) }).catch(() => {});
				socket.close(1000, 'bye');
				await closed;
			}
		};
	}

	async function spawnWorker(slot, { leaseTtlMs = 45_000, heartbeatMs = 15_000, reconcileMs = 250 } = {}) {
		const child = fork(
			new URL('./helpers/rooms-multi-instance-worker.mjs', import.meta.url),
			[slot, keyPrefix, String(leaseTtlMs), String(heartbeatMs), String(reconcileMs)],
			{ execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
		);
		const gone = new AbortController();
		child.once('exit', code => gone.abort(new Error('Worker ' + slot + ' exited with code ' + code)));
		const receive = () => once(child, 'message', { signal: AbortSignal.any([gone.signal, AbortSignal.timeout(10_000)]) });
		async function request(op) {
			const response = receive();
			child.send({ op });
			const [message] = await response;
			if (message.error) throw new Error(message.error.message);
			return message.result;
		}
		const handle = { child, wsUrl: '', request };
		workers.push(handle);
		const [{ wsUrl }] = await receive();
		handle.wsUrl = wsUrl;
		return handle;
	}

	afterEach(async () => {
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

	it('reaps a hard-crashed instance (SIGKILL) and passes host role to the surviving member', async () => {
		const workerA = await spawnWorker('a', { leaseTtlMs: 2500, heartbeatMs: 800, reconcileMs: 250 });
		const workerB = await spawnWorker('b', { leaseTtlMs: 2500, heartbeatMs: 800, reconcileMs: 250 });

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

	it('executes real Redis Lua fencing scripts to prevent post-reap double-decrement across presence, owner, and room directory', async () => {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const { live } = await import('../src/server.js');
		const { _clusterPresenceList, _presenceRefForTest } = await import('../src/server/presence.js');
		const { _ownerGet, _resetOwnerForTests } = await import('../src/server/room-owner.js');
		const { _clusterRoomsList } = await import('../src/server/rooms-cluster.js');
		const {
			_getRoomInstanceIdForTests, _reconcileRoomInstanceNowForTests,
			_resetRoomInstancesForTests, _setRoomInstanceTimingForTests
		} = await import('../src/server/room-instances.js');

		const client = createRedisClient({ url, keyPrefix, autoShutdown: false });
		const noopPublish = () => true;
		const makePlatform = () => ({ redis: client, publish: noopPublish });
		const makeCtx = (userId, platform) => ({
			user: { id: userId },
			ws: { getUserData: () => ({ id: userId }), subscribe: () => true, unsubscribe: () => true },
			platform,
			tenantId: null,
			publish: noopPublish,
			_publishWire: noopPublish
		});
		const room = live.room({
			topic: (_ctx, id) => 'lua-room:' + id,
			init: async () => [],
			presence: ctx => ({ id: ctx.user.id }),
			owner: true,
			enumerable: true
		});
		room.__setEnumId('test/lua-room');
		const ds = room.__dataStream;
		const platformA = makePlatform();
		const platformB = makePlatform();
		try {
			await client.redis.ping();
			_setRoomInstanceTimingForTests({ leaseTtlMs: 45_000, heartbeatMs: 15_000, reconcileMs: 5_000 });
			const ctxA = makeCtx('alice', platformA);
			const ctxB = makeCtx('alice', platformB);
			await ds.__onSubscribe(ctxA, 'lua-room:f1', ['f1']);
			const refA = _presenceRefForTest().get('lua-room:f1\0alice');
			_presenceRefForTest().delete('lua-room:f1\0alice');
			await ds.__onSubscribe(ctxB, 'lua-room:f1', ['f1']);
			_presenceRefForTest().set('lua-room:f1\0alice', refA);

			const idA = _getRoomInstanceIdForTests(platformA);
			expect(idA).toBeTruthy();
			// Verify same-slot `{idA}` keys exist in real Redis and both processes acquired.
			expect(await client.redis.get(keyPrefix + '__live-inst:alive:{' + idA + '}')).toBe('1');
			expect(Object.keys(await client.redis.hgetall(keyPrefix + '__live-inst:held:{' + idA + '}'))).not.toEqual([]);
			expect((await client.redis.hgetall(keyPrefix + '__live-presence:lua-room:f1'))['c:alice']).toBe('2');
			expect((await client.redis.hgetall(keyPrefix + '__live-room-owner:lua-room:f1'))['n:alice']).toBe('2');
			expect((await _clusterRoomsList(platformB, 'test/lua-room'))[0]?.count).toBe(2);

			// Expire A's lease and let B reap A using real Redis Lua `_CLAIM_REAP_LUA`.
			await client.redis.del(keyPrefix + '__live-inst:alive:{' + idA + '}');
			await _reconcileRoomInstanceNowForTests(platformB);

			expect((await _clusterPresenceList(platformB, 'lua-room:f1')).map(e => e.key)).toEqual(['alice']);
			expect(await _ownerGet(platformB, 'lua-room:f1')).toBe('alice');
			expect((await _clusterRoomsList(platformB, 'test/lua-room'))[0]?.count).toBe(1);

			// Now Alice disconnects on A. The room-directory release is fenced at once
			// and rotates A's lease; A's recovery then re-registers Alice, who is still
			// inside her grace window, and the grace release takes that count back.
			// Wait for the release to settle instead of a fixed sleep: a stalled event
			// loop fires the grace timer and a 5.3 s sleep in the same tick.
			await ds.__onUnsubscribe(ctxA, 'lua-room:f1', 0);
			await expect.poll(() => _presenceRefForTest().has('lua-room:f1\0alice'), { timeout: 10_000, interval: 50 }).toBe(false);

			expect((await client.redis.hgetall(keyPrefix + '__live-presence:lua-room:f1'))['c:alice']).toBe('1');
			expect((await client.redis.hgetall(keyPrefix + '__live-room-owner:lua-room:f1'))['n:alice']).toBe('1');
			expect(await _ownerGet(platformB, 'lua-room:f1')).toBe('alice');
			expect((await _clusterRoomsList(platformB, 'test/lua-room'))[0]?.count).toBe(1);
		} finally {
			_presenceRefForTest().clear();
			_setRoomInstanceTimingForTests(null);
			_resetRoomInstancesForTests();
			_resetOwnerForTests();
			await client.quit();
		}
	}, 25_000);
});
