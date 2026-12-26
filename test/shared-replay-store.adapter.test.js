// A replay buffer of a shared topic holds events of every tenant. A store that
// erases by the plain user id would keep or delete the wrong ones, so with
// tenants such a store is refused.

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import {
	WRAPPED_FOR_REPLAY, __register, __registerAggregate, __registerDerived, _prepareHmr, _resetAggregates, _resetLifecycle, _resetReplayRouting, live, realtime,
	setBus, setCronPlatform
} from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';

const REFUSED = {
	code: 'VALIDATION',
	message: 'Shared streams with replay need a replay store that erases by tenant. Set forgetUserId and forgetTenantId on the replay store, or turn replay off.'
};
let server, socket;

beforeEach(() => { _resetLifecycle(); });
afterEach(async () => {
	socket?.close();
	const closing = server;
	server = socket = undefined;
	await closing?.close();
	_prepareHmr();
	_resetAggregates();
	_resetReplayRouting();
	_resetOwnerForTests();
	_resetTenantResolver();
	setBus(null);
	setCronPlatform(null);
	vi.restoreAllMocks();
});

/** The buffer of the adapter, with the erasure of a durable store. */
const store = (extra = { purgeUser: async () => 0 }) => Object.assign(createReplay({ size: 10 }), extra);

/** The method that Realtime stores with: newer buffers answer the outcome from `publish` itself. */
const watchStored = replay => vi.spyOn(replay, typeof replay.publishOutcome === 'function' ? 'publishOutcome' : 'publish');

async function start({ replay, tenants = true, late = false, wrapped = false }) {
	const hooks = realtime(tenants ? { tenant: user => user?.tenant ?? null } : {});
	server = await createTestServer({ handler: {
		...hooks,
		upgrade: () => ({ id: 'ann', tenant: tenants ? 'a' : undefined }),
		async init(ctx) {
			if (wrapped) ctx.platform[WRAPPED_FOR_REPLAY] = true;
			if (!late) ctx.platform.replay = replay;
			await hooks.init(ctx);
			ctx.platform.replay = replay;
		}
	} });
	socket = new WebSocket(server.wsUrl);
	const replies = new Map();
	socket.addEventListener('message', ({ data }) => {
		const frame = JSON.parse(data);
		for (const { event, data: reply } of frame.type === 'batch' ? frame.events : [frame]) replies.get(event)?.(reply);
	});
	await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
	return (rpc, args = [], stream = false) => new Promise((resolve) => {
		const id = randomUUID();
		replies.set(id, resolve);
		socket.send(JSON.stringify({ rpc, id, args, ...(stream && { stream }) }));
	});
}

const both = (watch, fn) => {
	__register('shared/read', live.public(fn));
	watch('shared/read', fn);
};
const kinds = {
	stream: () => __register('shared/read', live.public(live.stream('gallery', () => [], { scope: 'shared', replay: true }))),
	'topic function': () => __register('shared/read', live.public(live.stream((_ctx, room) => 'gallery:' + room, () => [], { scope: 'shared', replay: true }))),
	'derived stream': () => both(__registerDerived, (live.derived(['source'], () => 1, { topic: 'gallery', scope: 'shared', replay: true }))),
	aggregate: () => both(__registerAggregate, (live.aggregate('source', { n: { init: () => 0, reduce: n => n + 1 } }, { topic: 'gallery', scope: 'shared', replay: true, forget: 'retain' }))),
	'window of an aggregate': () => {
		const views = live.aggregate('source', { n: { init: () => 0, reduce: n => n + 1 } }, { topic: 'gallery', scope: 'shared', replay: true, forget: 'retain', windows: { total: { type: 'lifetime' } } });
		__registerAggregate('shared/views', views);
		__register('shared/read', live.public(views.__windowStreams.total));
	}
};

it.each(Object.keys(kinds))('does not start with a shared %s on a store that erases by plain id', async (kind) => {
	kinds[kind]();
	await expect(start({ replay: store() })).rejects.toMatchObject(REFUSED);
});

// A built app loads most live files on demand, so nothing is registered yet.
const shared = { topic: 'gallery', scope: 'shared', replay: true }, count = { n: { init: () => 0, reduce: n => n + 1 } };
it.each([
	['stream', () => live.stream('gallery', () => [], { scope: 'shared', replay: true })],
	['derived stream', () => live.derived(['source'], () => 1, shared)],
	['aggregate', () => live.aggregate('source', count, { ...shared, forget: 'retain' })],
	['window of an aggregate', () => live.aggregate('source', count, { ...shared, forget: 'retain', windows: { total: { type: 'lifetime' } } })]
])('does not start with a shared %s that is only declared', async (_kind, declare) => {
	declare();
	await expect(start({ replay: store() })).rejects.toMatchObject(REFUSED);
});

it.each(Object.keys(kinds))('refuses a shared %s when the store is set after the start', async (kind) => {
	kinds[kind]();
	const call = await start({ replay: store(), late: true });
	expect(await call('shared/read', kind === 'topic function' ? ['1'] : [], true)).toMatchObject({ ok: false, code: REFUSED.code, error: REFUSED.message });
});

it('refuses a publish to a shared stream and stores nothing, while tenant streams go on', async () => {
	__register('shared/read', live.public(live.stream('gallery', () => [], { scope: 'shared', replay: true })));
	__register('own/read', live.public(live.stream('notes', () => [], { replay: true })));
	__register('own/post', live.public(ctx => { ctx.publish('notes', 'created', { id: 1 }); }));
	__register('shared/post', live.public(ctx => { ctx.shared.publish('gallery', 'created', { id: 1 }); }));
	__register('shared/batch', live.public(ctx => { ctx.shared.batch([{ topic: 'gallery', event: 'created', data: { id: 1 } }]); }));
	const replay = store();
	const stored = watchStored(replay);
	const call = await start({ replay, late: true });
	expect(await call('own/read', [], true)).toMatchObject({ ok: true });
	expect(await call('own/post')).toMatchObject({ ok: true });
	expect(await call('shared/post')).toMatchObject({ ok: false, code: 'VALIDATION' });
	expect(await call('shared/batch')).toMatchObject({ ok: false, code: 'VALIDATION' });
	expect(stored.mock.calls.map(([, topic]) => topic)).toEqual(['@t/a/notes']);
});

it('refuses a shared topic behind other entries of a batch when the platform stores by itself', async () => {
	kinds.stream();
	__register('shared/batch', live.public((ctx) => { ctx.shared.batch([{ topic: 'free', event: 'created', data: { id: 1 } }, { topic: 'gallery', event: 'created', data: { id: 1 } }]); }));
	const call = await start({ replay: store(), late: true, wrapped: true });
	expect(await call('shared/batch')).toMatchObject({ ok: false, code: 'VALIDATION' });
});

it.each([
	['the store compares tenants', { replay: () => store({ purgeUser: async () => 0, sharedParticipantKeys: true }) }],
	['the store has no erasure', { replay: () => store({}) }],
	['there are no tenants', { replay: () => store(), tenants: false }]
])('stores shared events when %s', async (_why, { replay: make, tenants }) => {
	kinds.stream();
	__register('shared/post', live.public(ctx => { ctx.shared.publish('gallery', 'created', { id: 1 }); }));
	const replay = make();
	const stored = watchStored(replay);
	const call = await start({ replay, tenants });
	expect(await call('shared/read', [], true)).toMatchObject({ ok: true });
	expect(await call('shared/post')).toMatchObject({ ok: true });
	expect(stored.mock.calls.map(([, topic]) => topic)).toEqual(['@s/gallery']);
});

it('keeps the buffers that Realtime itself uses in shared rooms and flags', async () => {
	const flag = live.flag('banner', false, { scope: 'shared' });
	__register('shared/flag', live.public(flag));
	__register('shared/set', live.public(() => { flag.set(true); }));
	const room = live.room({ scope: 'shared', topic: (_ctx, id) => 'stage:' + id, topicArgs: 1, init: () => [], presence: ctx => ({ id: ctx.user.id }), owner: true });
	__register('shared/room/__data', live.public(room.__dataStream));
	__register('shared/room/__owner', live.public(room.__ownerStream));
	const replay = store();
	const stored = watchStored(replay);
	const call = await start({ replay });
	expect(await call('shared/flag', [], true)).toMatchObject({ ok: true });
	expect(await call('shared/set')).toMatchObject({ ok: true });
	expect(await call('shared/room/__data', ['1'], true)).toMatchObject({ ok: true });
	expect(await call('shared/room/__owner', ['1'], true)).toMatchObject({ ok: true });
	await expect.poll(() => stored.mock.calls.map(([, topic]) => topic).sort()).toEqual(['@s/banner', '@s/stage:1:owner']);
	// Only Realtime writes there.
	__register('shared/fake', live.public(live.stream((_ctx, id) => 'stage:' + id + ':owner', () => [], { scope: 'shared', replay: true })));
	__register('shared/claim', live.public(ctx => { ctx.shared.publish('stage:1:owner', 'set', { key: 'bob' }); }));
	expect(await call('shared/claim')).toMatchObject({ ok: false, code: 'VALIDATION' });
});
