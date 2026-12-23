import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _setRoomInstanceTimingForTests, _resetRoomInstancesForTests } from '../src/server/room-instances.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { __stream, _createStreamAtSchemaVersion, simulateOffline, resumeOnline } from '../src/client.js';
import { createRoomRedis } from './helpers/room-redis.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(check, what, timeout = 3000) {
	const end = Date.now() + timeout;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

describe('multi-instance rooms client stream outage resilience', () => {
	let server, conn, redis;

	beforeAll(async () => {
		_resetLifecycle();
		_resetOwnerForTests();
		_resetRoomInstancesForTests();
		_setRoomInstanceTimingForTests({ retryMs: 30, retryMaxMs: 60 });
		redis = createRoomRedis();
		const room = live.room({
			topic: (ctx, id) => 'outage:' + id,
			topicArgs: 1,
			init: async () => [],
			presence: (ctx) => ({ name: ctx.user.id }),
			owner: true,
			enumerable: true,
			meta: (id) => ({ title: 'Room ' + id })
		});
		room.__setEnumId('outage/room');
		__register('outage/room/__data', room.__dataStream, 'outage/room');
		__register('outage/room/__presence', room.__presenceStream, 'outage/room');
		__register('outage/room/__owner', room.__ownerStream, 'outage/room');
		__register('outage/room/__rooms', room.__roomsStream, 'outage/room');

		const rt = realtime();
		server = await createTestServer({
			handler: {
				...rt,
				upgrade: (req) => ({ id: new URL(req.url, 'http://localhost').searchParams.get('id') || 'alice' }),
				init(ctx) {
					ctx.platform.redis = redis;
					return rt.init(ctx);
				}
			}
		});
		conn = connect({ url: server.wsUrl + '?id=alice', reconnectInterval: 20, maxReconnectInterval: 50 });
	});

	afterEach(() => {
		redis.state.down = false;
		resumeOnline();
	});

	afterAll(async () => {
		conn?.close();
		await server?.close();
		_resetRoomInstancesForTests();
		_resetOwnerForTests();
		_prepareHmr();
	});

	it('preserves connected client presence, owner, and rooms across reconnect during a Redis outage, and recovers fresh subscribers once Redis answers', async () => {
		// Connect a second member ('bob') on a separate raw WebSocket so it does
		// not overwrite svelte-adapter-uws/client's default singleton connection
		// used by Alice's __stream() stores, while ensuring 'presence' carries a
		// peer that cannot be self-injected from Alice's own data reconnect.
		const bobWs = new WebSocket(server.wsUrl + '?id=bob');
		const unsubs = [];
		try {
			const data = __stream('outage/room/__data', { merge: 'crud', key: 'id' }, true)('1');
			const presence = __stream('outage/room/__presence', { merge: 'presence' }, true)('1');
			const owner = __stream('outage/room/__owner', { merge: 'set' }, true)('1');
			const rooms = __stream('outage/room/__rooms', { merge: 'crud', key: 'topic' });

			await new Promise((resolve, reject) => {
				if (bobWs.readyState === WebSocket.OPEN) { resolve(); return; }
				const timer = setTimeout(() => reject(new Error('bob connect timeout')), 3000);
				bobWs.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
				bobWs.addEventListener('error', (err) => { clearTimeout(timer); reject(err); }, { once: true });
			});
			const bobJoin = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('bob join timeout')), 3000);
				const onMessage = ({ data: raw }) => {
					const frame = JSON.parse(raw);
					if (frame.topic === '__rpc' && frame.event === 'bob-join' && frame.data?.attach !== true) {
						clearTimeout(timer);
						bobWs.removeEventListener('message', onMessage);
						resolve(frame.data);
					}
				};
				bobWs.addEventListener('message', onMessage);
				bobWs.send(JSON.stringify({ rpc: 'outage/room/__data', id: 'bob-join', args: ['1'], stream: true }));
			});
			expect((await bobJoin)?.ok).toBe(true);

			const seenPresence = [];
			const seenOwner = [];
			const seenRooms = [];
			unsubs.push(
				data.subscribe(() => {}),
				presence.subscribe(v => { if (v !== undefined) seenPresence.push(v); }),
				owner.subscribe(v => { if (v !== undefined) seenOwner.push(v); }),
				rooms.subscribe(v => { if (v !== undefined) seenRooms.push(v); })
			);

			await until(() => (get(presence)?.length ?? 0) === 2, 'initial presence');
			await until(() => get(owner)?.key === 'bob', 'initial owner');
			await until(() => (get(rooms)?.length ?? 0) === 1 && get(rooms)[0].count === 2, 'initial rooms');

			seenPresence.length = 0;
			seenOwner.length = 0;
			seenRooms.length = 0;

			// Redis outage begins while client reconnects and reloads streams.
			redis.state.down = true;
			simulateOffline();
			await until(
				() => get(presence.status) === 'reconnecting'
					&& get(owner.status) === 'reconnecting'
					&& get(rooms.status) === 'reconnecting',
				'streams marked reconnecting'
			);
			resumeOnline();
			await until(() => get(conn.status) === 'open', 'reconnected');
			await until(
				() => get(data.status) === 'connected'
					&& get(presence.status) === 'connected'
					&& get(owner.status) === 'connected'
					&& get(rooms.status) === 'connected',
				'degraded streams reloaded during outage'
			);

			// Real client streams MUST NOT flash to missing peer, null host, or empty rooms.
			expect(get(presence).map(e => e.key).sort()).toEqual(['alice', 'bob']);
			expect(get(owner)?.key).toBe('bob');
			expect(get(rooms)).toMatchObject([{ topic: 'outage:1', count: 2 }]);
			expect(seenPresence.some(v => Array.isArray(v) && v.length < 2)).toBe(false);
			expect(seenOwner.some(v => v && v.key === null)).toBe(false);
			expect(seenRooms.some(v => Array.isArray(v) && v.length === 0)).toBe(false);

			// Fresh uncached streams opened while Redis is still down resolve without error
			// (page still renders degraded empty state), then receive the full state once
			// Redis answers. Use _createStreamAtSchemaVersion to bypass _streamCache so
			// these are genuinely new subscriptions rather than aliases of existing stores.
			const freshPresence = _createStreamAtSchemaVersion('outage/room/__presence', { merge: 'presence' }, ['1']);
			const freshOwner = _createStreamAtSchemaVersion('outage/room/__owner', { merge: 'set' }, ['1']);
			const freshRooms = _createStreamAtSchemaVersion('outage/room/__rooms', { merge: 'crud', key: 'topic' }, null);
			expect(freshPresence).not.toBe(presence);
			expect(freshOwner).not.toBe(owner);
			expect(freshRooms).not.toBe(rooms);
			unsubs.push(
				freshPresence.subscribe(() => {}),
				freshOwner.subscribe(() => {}),
				freshRooms.subscribe(() => {})
			);
			await until(
				() => get(freshPresence.status) === 'connected'
					&& get(freshOwner.status) === 'connected'
					&& get(freshRooms.status) === 'connected',
				'fresh streams resolve degraded during outage'
			);
			expect(get(freshPresence)).toEqual([]);
			expect(get(freshOwner)).toEqual({ key: null, reason: null });
			expect(get(freshRooms)).toEqual([]);

			redis.state.down = false;
			await until(() => (get(freshPresence)?.length ?? 0) === 2, 'fresh presence recovers after outage');
			await until(() => get(freshOwner)?.key === 'bob', 'fresh owner recovers after outage');
			await until(() => (get(freshRooms)?.length ?? 0) === 1 && get(freshRooms)[0].count === 2, 'fresh rooms recovers after outage');
			expect(get(freshPresence).map(e => e.key).sort()).toEqual(['alice', 'bob']);
			expect(get(presence).map(e => e.key).sort()).toEqual(['alice', 'bob']);
			expect(get(owner)?.key).toBe('bob');
			expect(get(rooms)).toMatchObject([{ topic: 'outage:1', count: 2 }]);
		} finally {
			for (const u of unsubs) u();
			bobWs.close();
		}
	});

	it('recovers a predicate-filtered lobby after a Redis outage without leaking denied rooms', async () => {
		const filtered = live.room({
			topic: (ctx, id) => 'secret:' + id,
			topicArgs: 1,
			init: async () => [],
			meta: (id) => ({ group: id.startsWith('vip') ? 'vip' : 'open' }),
			enumerable: (ctx, entry) => entry.meta?.group === 'open' || ctx.user?.id === 'vip-user'
		});
		filtered.__setEnumId('outage/filtered');
		__register('outage/filtered/__data', filtered.__dataStream, 'outage/filtered');
		__register('outage/filtered/__rooms', filtered.__roomsStream, 'outage/filtered');

		const openData = __stream('outage/filtered/__data', { merge: 'crud', key: 'id' }, true)('public-1');
		const vipData = __stream('outage/filtered/__data', { merge: 'crud', key: 'id' }, true)('vip-1');
		const unsubs = [openData.subscribe(() => {}), vipData.subscribe(() => {})];
		try {
			await until(() => Array.isArray(get(openData)) && Array.isArray(get(vipData)), 'both filtered rooms opened');

			// Subscribe to the predicate-filtered lobby while Redis is down (alice is not vip-user).
			redis.state.down = true;
			const lobby = __stream('outage/filtered/__rooms', { merge: 'crud', key: 'topic' });
			unsubs.push(lobby.subscribe(() => {}));
			await until(() => Array.isArray(get(lobby)), 'degraded filtered lobby renders during outage');

			// Redis recovers: _recoverEnumChannel triggers a per-caller refresh; Alice
			// receives only the open room and never sees the vip room.
			redis.state.down = false;
			await until(() => (get(lobby)?.length ?? 0) === 1, 'filtered lobby recovers');
			expect(get(lobby).map(r => r.topic)).toEqual(['secret:public-1']);
		} finally {
			for (const u of unsubs) u();
		}
	});
});
