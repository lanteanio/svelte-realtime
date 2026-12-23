// Real-socket tenant namespace boundary checks: an unscoped (null-tenant)
// connection must never enter another tenant's `@t/<tenant>/` namespace through
// a pass-through topic function on live.doc, live.smooth, live.room,
// live.multiplayer, live.channel, or dynamic live.derived, while ordinary names
// for null-tenant connections and `@t/`-prefixed names for scoped tenants stay
// isolated in their own namespaces.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import {
	live, realtime, __register, __registerDerived, __directCall, _prepareHmr,
	_resetCrdt, _resetSmooth, _setSmoothRuntime, _resetLifecycle
} from '../src/server.js';
import { _resetTenantResolver, _resolveTenantTopic } from '../src/server/tenant.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { _derivedBySource, _presenceRef } from '../src/server/state.js';

let server;
let users = [];
const sockets = [];
let seq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what = 'condition') {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

async function startServer() {
	const hooks = realtime({ tenant: (user) => (user && typeof user.tid === 'string' ? user.tid : null) });
	server = await createTestServer({
		handler: {
			...hooks,
			upgrade() { return users.shift() ?? {}; }
		}
	});
	_setSmoothRuntime(smooth);
}

async function connect(user) {
	users.push(user);
	const ws = new WebSocket(server.wsUrl);
	const frames = [];
	const calls = new Map();
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		const list = frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame];
		for (const item of list) {
			frames.push(item);
			if (item.topic === '__rpc' && calls.has(item.event)) {
				const pending = calls.get(item.event);
				calls.delete(item.event);
				clearTimeout(pending.timer);
				pending.resolve(item.data);
			}
		}
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return {
		ws,
		frames,
		rpc(path, args = [], extra = {}) {
			const id = 'tnb-' + (++seq);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					calls.delete(id);
					reject(new Error('Timed out waiting for RPC ' + path));
				}, 4000);
				calls.set(id, { resolve, timer });
				ws.send(JSON.stringify({ rpc: path, id, args, ...extra }));
			});
		},
		fire(path, args = []) {
			ws.send(JSON.stringify({ rpc: path, args }));
		}
	};
}

beforeEach(() => {
	_resetLifecycle();
	users = [];
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
	await server?.close();
	server = undefined;
	_resetCrdt();
	_resetSmooth();
	_setSmoothRuntime(null);
	_resetTenantResolver();
	_prepareHmr();
});

describe('tenant namespace boundary on null-tenant connections', () => {
	it('refuses @t/ and non-string names on live.doc across sync, update, and close', async () => {
		const doc = live.doc({
			topic: (_ctx, room) => room,
			topicArgs: 1,
			guard: () => ({ read: true, write: true }),
			persistOnEmpty: false
		});
		__register('ns/doc/__doc/sync', live.public(doc.__docSync), 'ns');
		__register('ns/doc/__doc/update', live.public(doc.__docUpdate), 'ns');
		__register('ns/doc/__doc/close', live.public(doc.__docClose), 'ns');
		await startServer();

		const tenantB = await connect({ id: 'b1', tid: 'B' });
		const guest = await connect({ id: 'guest1' });
		const tenantA = await connect({ id: 'a1', tid: 'A' });

		// Tenant B creates and writes its document for room 'r1' -> '@t/B/r1'.
		const syncB = await tenantB.rpc('ns/doc/__doc/sync', ['r1', [], 1]);
		expect(syncB.ok).toBe(true);
		expect(syncB.data.topic).toBe('@t/B/r1');
		const writer = new Y.Doc();
		writer.getMap('secret').set('token', 'only-for-B');
		tenantB.fire('ns/doc/__doc/update', ['r1', Array.from(Y.encodeStateAsUpdate(writer))]);
		writer.destroy();
		await sleep(30);

		// Null-tenant guest attempting '@t/B/r1' is refused on sync, update, and close.
		expect(await guest.rpc('ns/doc/__doc/sync', ['@t/B/r1', [], 1]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/doc/__doc/sync', [['@t/B/r1'], [], 1]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		const tamper = new Y.Doc();
		tamper.getMap('secret').set('token', 'tampered');
		const tamperBytes = Array.from(Y.encodeStateAsUpdate(tamper));
		tamper.destroy();
		expect(await guest.rpc('ns/doc/__doc/update', ['@t/B/r1', tamperBytes]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		guest.fire('ns/doc/__doc/update', ['@t/B/r1', tamperBytes]);
		expect(await guest.rpc('ns/doc/__doc/close', ['@t/B/r1', 1]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		await sleep(30);

		// Confirm tenant B's document is completely untouched.
		const verifyB = await tenantB.rpc('ns/doc/__doc/sync', ['r1', [], 2]);
		expect(verifyB.ok).toBe(true);
		const checkDoc = new Y.Doc();
		Y.applyUpdate(checkDoc, Buffer.from(verifyB.data.diff, 'base64'));
		expect(checkDoc.getMap('secret').toJSON()).toEqual({ token: 'only-for-B' });
		checkDoc.destroy();

		// Ordinary names still work for null-tenant sockets, isolated from tenant B.
		const guestPlain = await guest.rpc('ns/doc/__doc/sync', ['r1', [], 1]);
		expect(guestPlain.ok).toBe(true);
		expect(guestPlain.data.topic).toBe('r1');
		const guestDoc = new Y.Doc();
		Y.applyUpdate(guestDoc, Buffer.from(guestPlain.data.diff, 'base64'));
		expect(guestDoc.getMap('secret').toJSON()).toEqual({});
		guestDoc.destroy();

		// Scoped tenant A asking for '@t/B/r1' stays inside '@t/A/@t/B/r1'.
		const scopedA = await tenantA.rpc('ns/doc/__doc/sync', ['@t/B/r1', [], 1]);
		expect(scopedA.ok).toBe(true);
		expect(scopedA.data.topic).toBe('@t/A/@t/B/r1');
	});

	it('refuses @t/ names on live.smooth across sync, command, center, and shoot', async () => {
		const applied = [];
		const entity = live.smooth({
			topic: (_ctx, room) => room,
			topicArgs: 1,
			tickMs: 20,
			initial: { x: 0 },
			guard: () => true,
			apply: (s, cmd) => { applied.push(cmd); return { x: s.x + (cmd.dx || 0) }; }
		});
		__register('ns/smooth/__smooth/sync', live.public(entity.__smoothSync), 'ns');
		__register('ns/smooth/__smooth/command', live.public(entity.__smoothCommand), 'ns');
		__register('ns/smooth/__smooth/center', live.public(entity.__smoothCenter), 'ns');
		__register('ns/smooth/__smooth/shoot', live.public(entity.__smoothShoot), 'ns');
		await startServer();

		const tenantB = await connect({ id: 'b1', tid: 'B' });
		const guest = await connect({ id: 'guest1' });
		const tenantA = await connect({ id: 'a1', tid: 'A' });

		const syncB = await tenantB.rpc('ns/smooth/__smooth/sync', ['arena']);
		expect(syncB.ok).toBe(true);
		expect(syncB.data.topic).toBe('@t/B/arena');
		tenantB.fire('ns/smooth/__smooth/command', ['arena', [{ id: 1, cmd: { dx: 7 } }]]);
		await until(() => applied.some((c) => c.dx === 7), 'tenant B command applied');

		// Null-tenant guest targeting '@t/B/arena' is refused across all smooth entry points.
		expect(await guest.rpc('ns/smooth/__smooth/sync', ['@t/B/arena']))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/smooth/__smooth/command', ['@t/B/arena', [{ id: 1, cmd: { dx: 999 } }]]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/smooth/__smooth/center', ['@t/B/arena', { x: 10, y: 20 }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/smooth/__smooth/shoot', ['@t/B/arena', { cmd: { fire: true } }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		guest.fire('ns/smooth/__smooth/command', ['@t/B/arena', [{ id: 1, cmd: { dx: 999 } }]]);
		await sleep(40);
		expect(applied.some((c) => c.dx === 999)).toBe(false);
		expect(_smoothTopics.get('@t/B/arena')?.authority.size).toBe(1);

		// Ordinary names still work for null-tenant sockets.
		const guestPlain = await guest.rpc('ns/smooth/__smooth/sync', ['arena']);
		expect(guestPlain.ok).toBe(true);
		expect(guestPlain.data.topic).toBe('arena');

		// Scoped tenant A stays inside '@t/A/@t/B/arena'.
		const scopedA = await tenantA.rpc('ns/smooth/__smooth/sync', ['@t/B/arena']);
		expect(scopedA.ok).toBe(true);
		expect(scopedA.data.topic).toBe('@t/A/@t/B/arena');
	});

	it('refuses @t/ and non-string names across room sub-streams, actions, multiplayer sends, .load(), and channels', async () => {
		const actionRuns = [];
		const room = live.multiplayer({
			topic: (_ctx, roomId) => roomId,
			topicArgs: 1,
			guard: () => true,
			init: async () => [],
			owner: true,
			presence: (ctx) => ({ id: ctx.user.id }),
			cursors: true,
			typing: true,
			locks: true,
			selections: true,
			reactions: true,
			actions: {
				touch: async (ctx, roomId) => {
					actionRuns.push({ tid: ctx.tenantId, roomId });
					return 'touched';
				}
			}
		});
		__register('ns/mp/__data', live.public(room.__dataStream), 'ns');
		__register('ns/mp/__presence', live.public(room.__presenceStream), 'ns');
		__register('ns/mp/__owner', live.public(room.__ownerStream), 'ns');
		__register('ns/mp/__cursors', live.public(room.__cursorStream), 'ns');
		__register('ns/mp/__reactions', live.public(room.__reactionStream), 'ns');
		__register('ns/mp/touch', live.public(room.__actions.touch), 'ns');
		__register('ns/mp/__cursorMove', live.public(room.__cursorMove), 'ns');
		__register('ns/mp/__cursorViewport', live.public(room.__cursorReportViewport), 'ns');
		__register('ns/mp/__presenceUpdate', live.public(room.__presenceUpdate), 'ns');
		__register('ns/mp/__reactionEmit', live.public(room.__reactionEmit), 'ns');

		// Presence-less / owner-less multiplayer room where _isMember is null.
		const openRoom = live.multiplayer({
			topic: (_ctx, roomId) => roomId,
			topicArgs: 1,
			guard: () => true,
			init: async () => [],
			cursors: true,
			reactions: true
		});
		__register('ns/open/__data', live.public(openRoom.__dataStream), 'ns');
		__register('ns/open/__cursors', live.public(openRoom.__cursorStream), 'ns');
		__register('ns/open/__reactions', live.public(openRoom.__reactionStream), 'ns');
		__register('ns/open/__cursorMove', live.public(openRoom.__cursorMove), 'ns');
		__register('ns/open/__cursorViewport', live.public(openRoom.__cursorReportViewport), 'ns');
		__register('ns/open/__reactionEmit', live.public(openRoom.__reactionEmit), 'ns');

		const chan = live.public(live.channel((_ctx, name) => name));
		__register('ns/chan', chan, 'ns');
		await startServer();

		const tenantB = await connect({ id: 'b1', tid: 'B' });
		// Colliding identity (same user id 'b1', no tenant) proves the boundary is
		// enforced by _resolveTenantTopic and isMember rather than identity mismatch.
		const guest = await connect({ id: 'b1' });
		const tenantA = await connect({ id: 'a1', tid: 'A' });

		// Tenant B subscribes to ALL room sub-streams so any leak reaches its socket.
		expect((await tenantB.rpc('ns/mp/__data', ['room1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/mp/__presence', ['room1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/mp/__owner', ['room1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/mp/__cursors', ['room1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/mp/__reactions', ['room1'], { stream: true })).ok).toBe(true);

		expect((await tenantB.rpc('ns/open/__data', ['open1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/open/__cursors', ['open1'], { stream: true })).ok).toBe(true);
		expect((await tenantB.rpc('ns/open/__reactions', ['open1'], { stream: true })).ok).toBe(true);

		const beforeCount = tenantB.frames.length;
		const rosterBefore = JSON.stringify(_presenceRef.get('@t/B/room1\0b1')?.data);

		// Sub-streams and actions refuse '@t/B/room1' over WebSocket.
		for (const path of ['ns/mp/__presence', 'ns/mp/__owner', 'ns/mp/__cursors', 'ns/mp/__reactions']) {
			expect(await guest.rpc(path, ['@t/B/room1'], { stream: true }))
				.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		}
		expect(await guest.rpc('ns/mp/touch', ['@t/B/room1']))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(actionRuns).toEqual([]);

		// Direct .load() (__directCall) refuses both string and non-string array '@t/' names.
		const directOptions = { user: { id: 'b1' } };
		await expect(__directCall('ns/mp/__presence', ['@t/B/room1'], server.platform, directOptions))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'Reserved topic prefix' });
		await expect(__directCall('ns/mp/__presence', [['@t/B/room1']], server.platform, directOptions))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await expect(__directCall('ns/mp/__owner', ['@t/B/room1'], server.platform, directOptions))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST', message: 'Reserved topic prefix' });
		await expect(__directCall('ns/mp/__owner', [['@t/B/room1']], server.platform, directOptions))
			.rejects.toMatchObject({ code: 'INVALID_REQUEST' });

		// Multiplayer sends with colliding identity refuse '@t/B/room1' and never mutate roster or deliver frames.
		expect(await guest.rpc('ns/mp/__cursorMove', ['@t/B/room1', 10, 20]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/mp/__cursorViewport', ['@t/B/room1', { x: 0, y: 0, width: 100, height: 100 }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/mp/__presenceUpdate', ['@t/B/room1', { typing: true, locks: { field1: true } }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/mp/__reactionEmit', ['@t/B/room1', 'wave']))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });

		// Presence-less multiplayer room (where _isMember is null) also refuses '@t/B/open1'.
		expect(await guest.rpc('ns/open/__cursorMove', ['@t/B/open1', 10, 20]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/open/__cursorViewport', ['@t/B/open1', { x: 0, y: 0, width: 100, height: 100 }]))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/open/__reactionEmit', ['@t/B/open1', 'wave']))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		guest.fire('ns/open/__cursorMove', ['@t/B/open1', 10, 20]);
		guest.fire('ns/open/__reactionEmit', ['@t/B/open1', 'wave']);
		await sleep(40);
		expect(tenantB.frames.length).toBe(beforeCount);
		expect(JSON.stringify(_presenceRef.get('@t/B/room1\0b1')?.data)).toBe(rosterBefore);

		// live.channel refuses '@t/' for null-tenant, allows ordinary names, and isolates scoped tenant A.
		expect(await guest.rpc('ns/chan', ['@t/B/chan1'], { stream: true }))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(await guest.rpc('ns/chan', ['chan1'], { stream: true }))
			.toMatchObject({ ok: true, topic: 'chan1' });
		expect(await tenantA.rpc('ns/chan', ['@t/B/chan1'], { stream: true }))
			.toMatchObject({ ok: true, topic: '@t/A/@t/B/chan1' });

		// Ordinary room action still works for null-tenant guest.
		expect(await guest.rpc('ns/mp/touch', ['room1'])).toMatchObject({ ok: true, data: 'touched' });
	});

	it('validates dynamic live.derived sources once after access filtering and refuses @t/, __, and non-strings', async () => {
		let openFactoryCalls = 0;
		const derived = live.public(live.derived(
			(sourceTopic) => {
				openFactoryCalls++;
				return [sourceTopic];
			},
			async (_ctx, sourceTopic) => ({ sourceTopic }),
			{ merge: 'set' }
		));
		__register('ns/derived', derived, 'ns');
		__registerDerived('ns/derived', derived);

		let scopedFactoryCalls = 0;
		const scopedDerived = live.scoped(
			(ctx) => Boolean(ctx.user && ctx.user.role === 'member'),
			live.derived(
				(filter) => {
					scopedFactoryCalls++;
					return ['orders:' + filter.orgId];
				},
				async (_ctx, filter) => ({ orgId: filter.orgId }),
				{ merge: 'set' }
			)
		);
		__register('ns/scopedDerived', scopedDerived, 'ns');
		__registerDerived('ns/scopedDerived', scopedDerived);
		await startServer();

		const guest = await connect({ id: 'guest1' });
		const tenantA = await connect({ id: 'a1', tid: 'A' });

		// Unauthorized caller on live.scoped(..., live.derived(...)) is refused by the
		// access filter BEFORE sourceFactory runs (even with args that would crash it).
		expect(await guest.rpc('ns/scopedDerived', [null], { stream: true }))
			.toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(scopedFactoryCalls).toBe(0);

		// Null-tenant caller is refused for '@t/', reserved '__', and non-string sources.
		expect(await guest.rpc('ns/derived', ['@t/B/orders'], { stream: true }))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(_derivedBySource.has('@t/B/orders')).toBe(false);

		expect(await guest.rpc('ns/derived', ['__signal:b1'], { stream: true }))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(_derivedBySource.has('__signal:b1')).toBe(false);

		expect(await guest.rpc('ns/derived', ['__crdt:@t/B/r1'], { stream: true }))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(_derivedBySource.has('__crdt:@t/B/r1')).toBe(false);

		expect(await guest.rpc('ns/derived', [['@t/B/orders']], { stream: true }))
			.toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

		// Valid ordinary source on null-tenant runs sourceFactory exactly ONCE.
		openFactoryCalls = 0;
		expect(await guest.rpc('ns/derived', ['orders:public'], { stream: true }))
			.toMatchObject({ ok: true });
		expect(openFactoryCalls).toBe(1);
		expect(_derivedBySource.has('orders:public')).toBe(true);

		// Scoped tenant A asking for '@t/B/orders' watches only '@t/A/@t/B/orders'.
		expect(await tenantA.rpc('ns/derived', ['@t/B/orders'], { stream: true }))
			.toMatchObject({ ok: true });
		expect(_derivedBySource.has('@t/A/@t/B/orders')).toBe(true);
		expect(_derivedBySource.has('@t/B/orders')).toBe(false);
	});
});

it('rejects a reserved marker and non-string before an unscoped topic can be routed', () => {
	expect(() => _resolveTenantTopic(null, '@t/')).toThrow('Reserved topic prefix');
	expect(() => _resolveTenantTopic(null, 42)).toThrow('Topic function must return a string');
});

it.each([
	{ tenant: null, logicalName: 'weekly', wireName: 'weekly' },
	{ tenant: 'research', logicalName: '@t/archive/weekly', wireName: '@t/research/@t/archive/weekly' }
])('routes ordinary document and smooth operations for tenant $tenant', async ({ tenant, logicalName, wireName }) => {
	const loaded = [];
	const stored = [];
	const centers = [];
	const doc = live.doc({
		topic: (_ctx, arg) => arg,
		topicArgs: 1,
		guard: () => ({ read: true, write: true }),
		persist: {
			load(name) { loaded.push(name); return null; },
			store(name) { stored.push(name); }
		},
		persistOnEmpty: true
	});
	const world = live.smooth({
		topic: (_ctx, arg) => arg,
		topicArgs: 1,
		tickMs: 16,
		initial: { x: 0, y: 0 },
		guard: () => true,
		interest: {
			radius: 100,
			position: state => state,
			centerPolicy(_ctx, center) { centers.push(center); return true; }
		},
		apply(state, cmd) { return { ...state, x: state.x + cmd.x }; }
	});
	for (const [path, fn] of Object.entries({
		'ordinary/doc/sync': doc.__docSync,
		'ordinary/doc/update': doc.__docUpdate,
		'ordinary/doc/close': doc.__docClose,
		'ordinary/world/sync': world.__smoothSync,
		'ordinary/world/command': world.__smoothCommand,
		'ordinary/world/center': world.__smoothCenter
	})) __register(path, live.public(fn), 'ordinary');
	await startServer();
	const client = await connect({ id: 'editor', tid: tenant });
	const mountId = 1;

	const joined = await client.rpc('ordinary/doc/sync', [logicalName, [], mountId]);
	expect(joined).toMatchObject({ ok: true, data: { topic: wireName } });
	expect(loaded).toEqual([wireName]);

	const note = new Y.Doc();
	note.getMap('body').set('summary', 'Planning notes');
	expect(await client.rpc('ordinary/doc/update', [
		logicalName, Array.from(Y.encodeStateAsUpdate(note)), mountId
	])).toMatchObject({ ok: true });
	note.destroy();
	expect(await client.rpc('ordinary/doc/close', [logicalName, mountId])).toMatchObject({ ok: true });
	await until(() => stored.includes(wireName), 'namespaced document persisted');
	expect(stored).toEqual([wireName]);

	const synced = await client.rpc('ordinary/world/sync', [logicalName]);
	expect(synced).toMatchObject({ ok: true, data: { topic: wireName, you: 'editor' } });
	expect(await client.rpc('ordinary/world/center', [logicalName, { x: 3, y: 4 }])).toMatchObject({ ok: true });
	expect(centers).toEqual([{ x: 3, y: 4 }]);
	expect(await client.rpc('ordinary/world/command', [logicalName, [{ id: 1, cmd: { x: 1 } }]]))
		.toMatchObject({ ok: true });
	await until(() => _smoothTopics.get(wireName)?.authority.get('editor')?.state?.x === 1, 'namespaced command applied');
});

it.each([
	{ tenant: null, logicalName: 'weekly', wireName: 'weekly' },
	{ tenant: 'research', logicalName: '@t/archive/weekly', wireName: '@t/research/@t/archive/weekly' }
])('routes ordinary multiplayer cursor, viewport, presence and reaction updates for tenant $tenant', async ({ tenant, logicalName, wireName }) => {
	const room = live.multiplayer({
		topic: (_ctx, name) => name,
		topicArgs: 1,
		init: async () => [],
		presence: () => ({}),
		cursors: true,
		typing: true,
		locks: ['title'],
		reactions: true
	});
	const open = live.multiplayer({
		topic: (_ctx, name) => 'open:' + name,
		topicArgs: 1,
		init: async () => [],
		cursors: true
	});
	for (const [path, fn] of Object.entries({
		'ordinary/room/data': room.__dataStream,
		'ordinary/room/cursors': room.__cursorStream,
		'ordinary/room/presence': room.__presenceStream,
		'ordinary/room/reactions': room.__reactionStream,
		'ordinary/room/move': room.__cursorMove,
		'ordinary/room/viewport': room.__cursorReportViewport,
		'ordinary/room/fields': room.__presenceUpdate,
		'ordinary/room/react': room.__reactionEmit,
		'ordinary/open/cursors': open.__cursorStream,
		'ordinary/open/move': open.__cursorMove
	})) __register(path, live.public(fn), 'ordinary');
	await startServer();
	const sender = await connect({ id: 'editor', tid: tenant });
	const peer = await connect({ id: 'viewer', tid: tenant });

	expect(await sender.rpc('ordinary/room/data', [logicalName], { stream: true })).toMatchObject({ ok: true });
	for (const [stream, suffix] of Object.entries({ cursors: ':cursors', presence: ':presence', reactions: ':reactions' })) {
		expect(await peer.rpc('ordinary/room/' + stream, [logicalName], { stream: true }))
			.toMatchObject({ ok: true, topic: wireName + suffix });
	}

	const receive = async (suffix, event, field, value, topic = wireName) => {
		await until(() => peer.frames.some(frame => frame.topic === topic + suffix && frame.event === event &&
			frame.data?.key === 'editor' && frame.data[field] === value), event + ' on ' + topic + suffix);
	};
	sender.fire('ordinary/room/move', [logicalName, { x: 7, y: 9 }]);
	await receive(':cursors', 'update', 'x', 7);
	sender.fire('ordinary/room/viewport', [logicalName, { width: 100, height: 80 }]);
	await receive(':cursors', 'update', 'viewport', true);
	sender.fire('ordinary/room/fields', [logicalName, { typing: true }]);
	await receive(':presence', 'update', 'typing', true);
	const member = _presenceRef.get(wireName + '\0editor');
	expect(member?.data).toEqual({});
	sender.fire('ordinary/room/fields', [logicalName, { 'lock:title': true }]);
	await receive(':presence', 'update', 'lock:title', true);
	expect(member?.data).toEqual({});
	expect([...member.fields.keys()]).toEqual(['lock:title']);
	sender.fire('ordinary/room/react', [logicalName, 'wave']);
	await receive(':reactions', 'reaction', 'token', 'wave');

	const openWireName = tenant ? '@t/' + tenant + '/open:' + logicalName : 'open:' + logicalName;
	expect(await peer.rpc('ordinary/open/cursors', [logicalName], { stream: true }))
		.toMatchObject({ ok: true, topic: openWireName + ':cursors' });
	sender.fire('ordinary/open/move', [logicalName, { x: 3, y: 5 }]);
	await receive(':cursors', 'update', 'x', 3, openWireName);
});
