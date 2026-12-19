import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;

// Real-Redis pins for the reap branch of the fencing scripts: a peer holds the
// reap lock while the dead instance's held ledger is still populated (mid-reap).
describe.skipIf(!url)('fencing scripts on real Redis while a peer is mid-reap', () => {
	async function setup(roomConfig) {
		const keyPrefix = 'rt-fence-test:' + randomUUID() + ':';
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const { live } = await import('../src/server.js');
		const { _presenceRefForTest } = await import('../src/server/presence.js');
		const inst = await import('../src/server/room-instances.js');
		const client = createRedisClient({ url, keyPrefix, autoShutdown: false });
		const noopPublish = () => true;
		const makePlatform = () => ({ redis: client, publish: noopPublish });
		const makeCtx = (userId, platform) => ({
			user: { id: userId },
			ws: { getUserData: () => ({ id: userId }), subscribe: () => true, unsubscribe: () => true },
			platform, tenantId: null, publish: noopPublish, _publishWire: noopPublish
		});
		const room = live.room({ topic: (_ctx, id) => 'fence-room:' + id, init: async () => [], ...roomConfig });
		if (roomConfig.enumerable) room.__setEnumId('test/fence-room');
		inst._setRoomInstanceTimingForTests({ leaseTtlMs: 45_000, heartbeatMs: 15_000, reconcileMs: 60_000, recoveryBaseMs: 60_000, recoveryMaxMs: 60_000 });
		return { keyPrefix, client, room, inst, makePlatform, makeCtx, refs: _presenceRefForTest() };
	}
	async function teardown(t) {
		const { _resetOwnerForTests } = await import('../src/server/room-owner.js');
		t.refs.clear();
		t.inst._setRoomInstanceTimingForTests(null);
		t.inst._resetRoomInstancesForTests();
		_resetOwnerForTests();
		const keys = await t.client.redis.keys(t.keyPrefix + '*');
		if (keys.length) await t.client.redis.del(...keys);
		await t.client.quit();
	}

	it('does not decrement presence or owner when the reap lock is held', async () => {
		const t = await setup({ presence: ctx => ({ id: ctx.user.id }), owner: true });
		try {
			const ds = t.room.__dataStream;
			const platformA = t.makePlatform();
			const platformB = t.makePlatform();
			const ctxA = t.makeCtx('alice', platformA);
			const ctxB = t.makeCtx('alice', platformB);
			await ds.__onSubscribe(ctxA, 'fence-room:m', ['m']);
			const refA = t.refs.get('fence-room:m\0alice');
			t.refs.delete('fence-room:m\0alice');
			await ds.__onSubscribe(ctxB, 'fence-room:m', ['m']);
			t.refs.set('fence-room:m\0alice', refA);
			const idA = t.inst._getRoomInstanceIdForTests(platformA);
			const p = t.keyPrefix;
			expect((await t.client.redis.hgetall(p + '__live-presence:fence-room:m'))['c:alice']).toBe('2');
			expect((await t.client.redis.hgetall(p + '__live-room-owner:fence-room:m'))['n:alice']).toBe('2');
			expect(await t.client.redis.hget(p + '__live-inst:held:{' + idA + '}', 'm:fence-room:m\0alice')).toBe('3');

			// A peer claimed the reap of A and has not reached A's ledger fields yet.
			await t.client.redis.set(p + '__live-inst:reap:{' + idA + '}', '1', 'PX', 60_000);
			await ds.__onUnsubscribe(ctxA, 'fence-room:m', 0);
			await expect.poll(() => t.refs.has('fence-room:m\0alice'), { timeout: 10_000, interval: 50 }).toBe(false);

			// The reaper owns those decrements; A must not apply them as well.
			expect((await t.client.redis.hgetall(p + '__live-presence:fence-room:m'))['c:alice']).toBe('2');
			expect((await t.client.redis.hgetall(p + '__live-room-owner:fence-room:m'))['n:alice']).toBe('2');
			expect(await t.client.redis.hget(p + '__live-inst:held:{' + idA + '}', 'm:fence-room:m\0alice')).toBe('3');
			expect(t.inst._getRoomInstanceIdForTests(platformA)).not.toBe(idA);
		} finally {
			await teardown(t);
		}
	}, 20_000);

	it('does not decrement the room directory when the reap lock is held', async () => {
		const t = await setup({ enumerable: true });
		try {
			const ds = t.room.__dataStream;
			const platformA = t.makePlatform();
			const platformB = t.makePlatform();
			const ctxA = t.makeCtx('alice', platformA);
			const ctxB = t.makeCtx('bob', platformB);
			await ds.__onSubscribe(ctxA, 'fence-room:r', ['r']);
			await ds.__onSubscribe(ctxB, 'fence-room:r', ['r']);
			const idA = t.inst._getRoomInstanceIdForTests(platformA);
			const p = t.keyPrefix;
			expect(await t.client.redis.hget(p + '__live-rooms:test/fence-room', 'c:fence-room:r')).toBe('2');
			expect(await t.client.redis.hget(p + '__live-inst:held:{' + idA + '}', 'r:test/fence-room\0fence-room:r')).toBe('1');

			await t.client.redis.set(p + '__live-inst:reap:{' + idA + '}', '1', 'PX', 60_000);
			await ds.__onUnsubscribe(ctxA, 'fence-room:r', 0);

			expect(await t.client.redis.hget(p + '__live-rooms:test/fence-room', 'c:fence-room:r')).toBe('2');
			expect(await t.client.redis.hget(p + '__live-inst:held:{' + idA + '}', 'r:test/fence-room\0fence-room:r')).toBe('1');
			expect(t.inst._getRoomInstanceIdForTests(platformA)).not.toBe(idA);
		} finally {
			await teardown(t);
		}
	}, 20_000);
});
