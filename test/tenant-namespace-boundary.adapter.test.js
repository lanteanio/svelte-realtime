// Real-socket tenant namespace boundary checks: an unscoped (null-tenant)
// connection must never enter another tenant's `@t/<tenant>/` namespace through
// a pass-through topic function on live.doc, live.smooth, live.room,
// live.multiplayer, or dynamic live.derived, while ordinary names for
// null-tenant connections and `@t/`-prefixed names for scoped tenants stay
// isolated in their own namespaces.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import {
	live, realtime, __register, __registerDerived, _prepareHmr, _resetCrdt, _resetSmooth,
	_setSmoothRuntime, _resetLifecycle
} from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { _derivedBySource } from '../src/server/state.js';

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
	it('refuses @t/ names on live.doc for null-tenant sockets without reading or mutating another tenant', async () => {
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

		// Null-tenant guest attempting '@t/B/r1' is refused and never reads or writes tenant B.
		const attackSync = await guest.rpc('ns/doc/__doc/sync', ['@t/B/r1', [], 1]);
		expect(attackSync).toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		const tamper = new Y.Doc();
		tamper.getMap('secret').set('token', 'tampered');
		guest.fire('ns/doc/__doc/update', ['@t/B/r1', Array.from(Y.encodeStateAsUpdate(tamper))]);
		tamper.destroy();
		await sleep(30);

		// Confirm tenant B's document is completely untouched.
		const verifyB = await tenantB.rpc('ns/doc/__doc/sync', ['r1', [], 2]);
		expect(verifyB.ok).toBe(true);
		const checkDoc = new Y.Doc();
		Y.applyUpdate(checkDoc, Uint8Array.from(verifyB.data.diff));
		expect(checkDoc.getMap('secret').toJSON()).toEqual({ token: 'only-for-B' });
		checkDoc.destroy();

		// Ordinary names still work for null-tenant sockets, isolated from tenant B.
		const guestPlain = await guest.rpc('ns/doc/__doc/sync', ['r1', [], 1]);
		expect(guestPlain.ok).toBe(true);
		expect(guestPlain.data.topic).toBe('r1');
		const guestDoc = new Y.Doc();
		Y.applyUpdate(guestDoc, Uint8Array.from(guestPlain.data.diff));
		expect(guestDoc.getMap('secret').toJSON()).toEqual({});
		guestDoc.destroy();

		// Scoped tenant A asking for '@t/B/r1' stays inside '@t/A/@t/B/r1'.
		const scopedA = await tenantA.rpc('ns/doc/__doc/sync', ['@t/B/r1', [], 1]);
		expect(scopedA.ok).toBe(true);
		expect(scopedA.data.topic).toBe('@t/A/@t/B/r1');
	});

	it('refuses @t/ names on live.smooth for null-tenant sockets without joining or commanding another tenant', async () => {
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
		await startServer();

		const tenantB = await connect({ id: 'b1', tid: 'B' });
		const guest = await connect({ id: 'guest1' });
		const tenantA = await connect({ id: 'a1', tid: 'A' });

		const syncB = await tenantB.rpc('ns/smooth/__smooth/sync', ['arena']);
		expect(syncB.ok).toBe(true);
		expect(syncB.data.topic).toBe('@t/B/arena');
		tenantB.fire('ns/smooth/__smooth/command', ['arena', [{ id: 1, cmd: { dx: 7 } }]]);
		await until(() => applied.some((c) => c.dx === 7), 'tenant B command applied');

		// Null-tenant guest targeting '@t/B/arena' is refused; command is also refused.
		const attackSync = await guest.rpc('ns/smooth/__smooth/sync', ['@t/B/arena']);
		expect(attackSync).toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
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

	it('refuses @t/ names on room actions, multiplayer volatile sends, and dynamic live.derived for null-tenant sockets', async () => {
		const actionRuns = [];
		const room = live.multiplayer({
			topic: (_ctx, roomId) => roomId,
			topicArgs: 1,
			guard: () => true,
			init: async () => [],
			presence: (ctx) => ({ id: ctx.user.id }),
			cursors: true,
			typing: true,
			reactions: true,
			actions: {
				touch: async (ctx, roomId) => {
					actionRuns.push({ tid: ctx.tenantId, roomId });
					return 'touched';
				}
			}
		});
		__register('ns/mp/__data', live.public(room.__dataStream), 'ns');
		__register('ns/mp/touch', live.public(room.__actions.touch), 'ns');
		__register('ns/mp/__cursorMove', live.public(room.__cursorMove), 'ns');
		__register('ns/mp/__presenceUpdate', live.public(room.__presenceUpdate), 'ns');
		__register('ns/mp/__reactionEmit', live.public(room.__reactionEmit), 'ns');

		const derived = live.public(live.derived(
			(sourceTopic) => [sourceTopic],
			async (_ctx, sourceTopic) => ({ sourceTopic }),
			{ merge: 'set' }
		));
		__register('ns/derived', derived, 'ns');
		__registerDerived('ns/derived', derived);
		await startServer();

		const tenantB = await connect({ id: 'b1', tid: 'B' });
		const guest = await connect({ id: 'guest1' });

		// Tenant B joins its room so its roster exists under '@t/B/room1'.
		expect((await tenantB.rpc('ns/mp/__data', ['room1'], { stream: true })).ok).toBe(true);

		// Null-tenant guest calling room action on '@t/B/room1' is refused before handler runs.
		const attackAction = await guest.rpc('ns/mp/touch', ['@t/B/room1']);
		expect(attackAction).toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(actionRuns).toEqual([]);

		// Null-tenant guest calling multiplayer volatile sends targeting '@t/B/room1' does not publish to tenant B.
		const beforeCount = tenantB.frames.length;
		guest.fire('ns/mp/__cursorMove', ['@t/B/room1', 10, 20]);
		guest.fire('ns/mp/__presenceUpdate', ['@t/B/room1', { typing: true }]);
		guest.fire('ns/mp/__reactionEmit', ['@t/B/room1', 'wave']);
		await sleep(40);
		expect(tenantB.frames.length).toBe(beforeCount);

		// Null-tenant guest subscribing to dynamic live.derived watching '@t/B/orders' is refused.
		const attackDerived = await guest.rpc('ns/derived', ['@t/B/orders'], { stream: true });
		expect(attackDerived).toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Reserved topic prefix' });
		expect(_derivedBySource.has('@t/B/orders')).toBe(false);

		// Ordinary room action and derived source still work for null-tenant guest.
		expect(await guest.rpc('ns/mp/touch', ['room1'])).toMatchObject({ ok: true, data: 'touched' });
		expect(await guest.rpc('ns/derived', ['orders:public'], { stream: true })).toMatchObject({ ok: true });
	});
});
