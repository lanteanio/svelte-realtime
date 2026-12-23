import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, configureForget, _resetForget } from '../src/server.js';
import { _presenceByTopic, _presenceRef, state } from '../src/server/state.js';
import { _resetOwnerForTests, _ownerGet } from '../src/server/room-owner.js';
import { _clusterPresenceList } from '../src/server/presence.js';
import { _tenantTopic } from '../src/server/tenant.js';
import { _resetRoomInstancesForTests } from '../src/server/room-instances.js';
import { createRoomRedis, roomFields } from './helpers/room-redis.js';

const ROSTER = '__live-presence:room:one';
const OWNER = '__live-room-owner:room:one';

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

it('lists only local room members in eviction order through replacement, rejoin and teardown', async () => {
	const add = (topic, key, data) => _presenceRef.set(topic + '\0' + key, { data });
	const scan = vi.spyOn(_presenceRef, Symbol.iterator);
	try {
		add('room', 'a', 1);
		add('room', 'b\0c', 2);
		add('room', 'a', 3);
		add('room-other', 'a', 4);
		add('\0cursors:room', 'a', null);
		expect(await _clusterPresenceList(null, 'room')).toEqual([{ key: 'a', data: 3 }, { key: 'b\0c', data: 2 }]);
		_presenceRef.delete('room\0a');
		add('room', 'a', 5);
		expect(await _clusterPresenceList(null, 'room')).toEqual([{ key: 'b\0c', data: 2 }, { key: 'a', data: 5 }]);
		_presenceRef.get('room\0a').data = null;
		expect(await _clusterPresenceList(null, 'room')).toEqual([{ key: 'b\0c', data: 2 }]);
		_presenceRef.delete('room\0b\0c');
		_presenceRef.delete('room\0a');
		expect([..._presenceByTopic.keys()]).toEqual(['room-other']);
		expect(scan).not.toHaveBeenCalled();
		_presenceRef.clear();
		expect(await _clusterPresenceList(null, 'room-other')).toEqual([]);
	} finally {
		scan.mockRestore();
		_presenceRef.clear();
	}
});

function setup() {
	const redis = createRoomRedis();
	const publish = vi.fn();
	const platform = { redis, publish };
	const changes = vi.fn();
	const room = live.room({ topic: (_ctx, id) => 'room:' + id, topicArgs: 1, init: async () => [],
		presence: ctx => ({ name: ctx.user.id }), owner: true, onOwnerChange: changes });
	const context = (id, tenantId = null) => ({ user: { id }, ws: {}, tenantId, platform, publish, _publishWire: publish });
	const join = async (id, name = 'one', tenant = null) => {
		const ctx = context(id, tenant);
		await room.__dataStream.__onSubscribe(ctx, _tenantTopic(tenant, 'room:' + name), [name]);
		return ctx;
	};
	const durable = vi.fn(async () => 0);
	configureForget({ platform, store: { purgeUser: durable } });
	return { redis, platform, room, changes, publish, context, join, durable };
}
beforeEach(() => { _resetForget(); _presenceRef.clear(); _resetOwnerForTests(); });
afterEach(() => { for (const ref of _presenceRef.values()) if (ref.timer) clearTimeout(ref.timer); _presenceRef.clear(); _resetOwnerForTests(); _resetRoomInstancesForTests(); _resetForget(); vi.useRealTimers(); });

describe('presence erasure confirmation and retry', () => {
	it.each(['before', 'after'])('retains a scrubbed retry target when roster deletion fails %s applying', async when => {
		const env = setup();
		const alice = await env.join('alice');
		await env.join('bob');
		expect(env.room.__isMember(null, 'room:one', 'alice', alice.ws)).toBe(true);
		let broken = true;
		const commands = [];
		env.redis.state.onRoom = (op, run) => {
			commands.push(op);
			if (!broken || op.hash !== ROSTER || op.mode !== 'purge') return run();
			if (when === 'after') run();
			throw new Error('unconfirmed delete');
		};
		const completed = vi.fn();
		await expect(live.forget('alice', { tenantId: null, onForget: completed })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(completed).not.toHaveBeenCalled();
		expect(env.durable).toHaveBeenCalledOnce();
		expect(_presenceRef.get('room:one\0alice')).toMatchObject({ count: 0, data: null, gone: true });
		expect(env.room.__isMember(null, 'room:one', 'alice', alice.ws)).toBe(false);
		expect(await _clusterPresenceList(null, 'room:one')).toEqual([{ key: 'bob', data: { name: 'bob' } }]);
		expect(await _ownerGet(env.platform, 'room:one')).toBe('bob');
		await env.room.__dataStream.__onUnsubscribe(alice, 'room:one', 1);
		await expect(env.join('alice')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		broken = false;
		await expect(live.forget('alice', { tenantId: null })).resolves.toMatchObject({ ok: true, surfaces: { presence: 1 } });
		expect(_presenceRef.has('room:one\0alice')).toBe(false);
		expect(await roomFields(env.redis, ROSTER)).toEqual({ 'c:bob': '1', 'd:bob': '{"name":"bob"}' });
		expect(commands.filter(({ mode }) => mode !== 'purge')).toEqual([]);
		expect(env.changes.mock.calls.filter(([change]) => change.reason === 'succeeded')).toHaveLength(1);
	});

	it('retries owner cleanup after roster cleanup succeeds and ownership deletion fails', async () => {
		const env = setup();
		await env.join('alice'); await env.join('bob');
		let broken = true;
		env.redis.state.onRoom = (op, run) => {
			if (broken && op.hash === OWNER) throw new Error('owner unavailable');
			return run();
		};
		await expect(live.forget('alice', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(await env.redis.hget('__live-presence:room:one', 'd:alice')).toBeNull();
		expect(await _ownerGet(env.platform, 'room:one')).toBe('alice');
		broken = false;
		await expect(live.forget('alice', { tenantId: null })).resolves.toMatchObject({ ok: true });
		expect(await _ownerGet(env.platform, 'room:one')).toBe('bob');
		expect(await env.redis.hget('__live-room-owner:room:one', 'n:alice')).toBeNull();
	});

	it('repairs a lost owner-write reply without repeating the authoritative succession', async () => {
		const env = setup(); await env.join('alice'); await env.join('bob');
		let lost = true;
		const replies = [];
		env.redis.state.onRoom = (op, run) => {
			const reply = run();
			if (op.hash !== OWNER) return reply;
			replies.push(reply.slice(0, 3));
			if (lost) { lost = false; throw new Error('reply lost'); }
			return reply;
		};
		await expect(live.forget('alice', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(await _ownerGet(env.platform, 'room:one')).toBe('bob');
		env.publish.mockClear();
		await live.forget('alice', { tenantId: null });
		expect(replies).toEqual([['bob', 'succeeded', 'alice'], ['bob', '', '']]);
		expect(env.publish.mock.calls.map(call => call.slice(0, 3))).toContainEqual(['room:one:owner', 'set', { key: 'bob', reason: 'succeeded' }]);
		expect(env.changes.mock.calls.filter(([change]) => change.reason === 'succeeded')).toHaveLength(0);
	});

	it('continues other refs and scopes retry targets to the requested tenant', async () => {
		const env = setup();
		await env.join('alice', 'broken', 'one'); await env.join('alice', 'healthy', 'one'); await env.join('alice', 'broken', 'two');
		const brokenKey = '__live-presence:' + _tenantTopic('one', 'room:broken');
		env.redis.state.onRoom = (op, run) => { if (op.hash === brokenKey) throw new Error('down'); return run(); };
		await expect(live.forget('alice', { tenantId: 'one' })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect(_presenceRef.has(_tenantTopic('one', 'room:healthy') + '\0alice')).toBe(false);
		expect(await env.redis.hget('__live-presence:' + _tenantTopic('one', 'room:healthy'), 'd:alice')).toBeNull();
		expect(_presenceRef.get(_tenantTopic('two', 'room:broken') + '\0alice').data).toEqual({ name: 'alice' });
	});

	it('removes the identity across replicas for known rooms without decrementing uncertain counts', async () => {
		const env = setup();
		await env.join('alice'); await env.join('bob');
		await env.redis.hincrby('__live-presence:room:one', 'c:alice', 3);
		await env.redis.hincrby('__live-room-owner:room:one', 'n:alice', 3);
		await live.forget('alice', { tenantId: null });
		expect(await env.redis.hget('__live-presence:room:one', 'd:alice')).toBeNull();
		expect(await env.redis.hget('__live-room-owner:room:one', 'j:alice')).toBeNull();
		expect(await _ownerGet(env.platform, 'room:one')).toBe('bob');
	});

	it('waits for an in-flight join before confirming erasure and suppresses its late join publication', async () => {
		const env = setup();
		const gate = deferred(); const entered = deferred();
		env.redis.state.onRoom = async (op, run) => {
			if (op.hash === ROSTER && op.mode === 'set') { entered.resolve(); await gate.promise; }
			return run();
		};
		const joining = env.join('alice'); await entered.promise;
		const erasing = live.forget('alice', { tenantId: null });
		await Promise.resolve(); gate.resolve();
		await Promise.all([joining, erasing]);
		expect(await roomFields(env.redis, ROSTER)).toEqual({});
		expect(_presenceRef.has('room:one\0alice')).toBe(false);
		expect(env.publish.mock.calls.filter(([, event]) => event === 'join')).toEqual([]);
	});

	it('retains a disconnect already awaiting Redis so concurrent erasure can retry its failed release', async () => {
		vi.useFakeTimers();
		const env = setup(); const alice = await env.join('alice'); await env.join('bob');
		const gate = deferred(); const entered = deferred();
		env.redis.state.onRoom = async (op, run) => {
			if (op.hash === ROSTER && op.mode === 'set') { entered.resolve(); await gate.promise; throw new Error('lost release'); }
			return run();
		};
		await env.room.__dataStream.__onUnsubscribe(alice, 'room:one', 1);
		vi.advanceTimersByTime(5001); await entered.promise;
		const erasing = live.forget('alice', { tenantId: null });
		await Promise.resolve(); gate.resolve(); await erasing;
		expect(await env.redis.hget('__live-presence:room:one', 'd:alice')).toBeNull();
		expect(_presenceRef.has('room:one\0alice')).toBe(false);
	});

	it('keeps failed cleanup within the existing ref cap and cannot evict it as a grace timer', async () => {
		const env = setup(); await env.join('alice');
		const cap = state.maxPresenceRef; state.maxPresenceRef = 1;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		env.redis.state.onRoom = (op, run) => { if (op.kind === 'presence' && op.mode === 'purge') throw new Error('down'); return run(); };
		try {
			await expect(live.forget('alice', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
			await env.join('bob', 'other');
			expect(_presenceRef.size).toBe(1);
			expect(_presenceRef.get('room:one\0alice').gone).toBe(true);
		} finally { state.maxPresenceRef = cap; state.presenceRefWarnFired = false; warn.mockRestore(); }
	});

	it('coalesces concurrent same-identity joins while cap eviction awaits Redis', async () => {
		const env = setup(); const alice = await env.join('alice');
		await env.room.__dataStream.__onUnsubscribe(alice, 'room:one', 0);
		const cap = state.maxPresenceRef; state.maxPresenceRef = 1;
		const gate = deferred(); const entered = deferred();
		env.redis.state.onRoom = async (op, run) => {
			if (op.hash === ROSTER && op.count === 0) { entered.resolve(); await gate.promise; }
			return run();
		};
		try {
			const first = env.join('bob', 'two'); await entered.promise;
			const second = env.join('bob', 'two');
			await Promise.resolve(); gate.resolve(); await Promise.all([first, second]);
			expect(_presenceRef.get('room:two\0bob').count).toBe(2);
			expect(await env.redis.hget('__live-presence:room:two', 'c:bob')).toBe('1');
			expect(await env.redis.hget('__live-room-owner:room:two', 'n:bob')).toBe('1');
		} finally { gate.resolve(); state.maxPresenceRef = cap; state.presenceRefWarnFired = false; }
	});

	it('shares an active erasure attempt across concurrent callers', async () => {
		const env = setup(); await env.join('alice'); await env.join('bob');
		const gate = deferred(); const entered = deferred();
		let erasures = 0;
		env.redis.state.onRoom = async (op, run) => {
			if (op.hash === ROSTER && op.mode === 'purge') { erasures++; entered.resolve(); await gate.promise; }
			return run();
		};
		const first = live.forget('alice', { tenantId: null }); await entered.promise;
		const second = live.forget('alice', { tenantId: null }); await Promise.resolve(); gate.resolve();
		await Promise.all([first, second]);
		expect(erasures).toBe(1);
		expect(env.changes.mock.calls.filter(([change]) => change.reason === 'succeeded')).toHaveLength(1);
	});
});
