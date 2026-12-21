import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { onPush } from '../src/client.js';
import {
	live,
	realtime,
	pushHooks,
	__register,
	_prepareHmr,
	_resetCoalesceRegistry,
	_resetRedactRegistry,
	_resetReplayRouting,
	_resetTransformRegistry,
	_resetLifecycle,
	_resetStaleWatch,
	_resetInvalidationWatch,
	_cleanupTestConnection
} from '../src/server.js';
import {
	_closedWs,
	_topicWsCounts,
	_topicStaleWatch,
	_topicInvalidationWatch,
	_topicRedact,
	state
} from '../src/server/state.js';
import { _pushRegistry } from '../src/server/push.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _clearEnumGatesForTests } from '../src/server/rooms-gate.js';
import { _registeredReplayTopicCount } from '../src/server/replay-routing.js';
import { createTestEnv } from '../src/testing.js';
import { mockWs } from './helpers/mock-ws.js';

const servers = [];
const sockets = [];

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

async function waitFor(predicate, label, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
		await new Promise((r) => setTimeout(r, 10));
	}
}

async function openClient(url) {
	const frames = [];
	const ws = new WebSocket(url);
	sockets.push(ws);
	ws.addEventListener('message', ({ data }) => {
		const parsed = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
		if (parsed.type === 'batch' && Array.isArray(parsed.events)) frames.push(...parsed.events);
		else frames.push(parsed);
	});
	await waitFor(() => ws.readyState === WebSocket.OPEN, 'websocket open');
	return {
		ws,
		frames,
		sendRpc(rpc, args = [], stream = false) {
			const id = 'id-' + Math.random().toString(36).slice(2, 10);
			ws.send(JSON.stringify({ rpc, id, args, ...(stream ? { stream: true } : {}) }));
			return id;
		},
		rpc(rpc, args = [], stream = false) {
			const id = this.sendRpc(rpc, args, stream);
			return waitFor(() => frames.find((f) => f.topic === '__rpc' && f.event === id), `rpc ${rpc}`).then(
				() => frames.find((f) => f.topic === '__rpc' && f.event === id).data
			);
		},
		closeAndWait(code) {
			return new Promise((resolve) => {
				if (ws.readyState === WebSocket.CLOSED) return resolve();
				ws.addEventListener('close', () => resolve(), { once: true });
				if (code !== undefined) ws.close(code);
				else ws.close();
			});
		}
	};
}

beforeEach(() => {
	_resetLifecycle();
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) {
		if (ws.readyState !== WebSocket.CLOSED) ws.close();
	}
	for (const srv of servers.splice(0)) await srv.close();
	_prepareHmr();
	_resetCoalesceRegistry();
	_resetTransformRegistry();
	_resetRedactRegistry();
	_resetReplayRouting();
	_resetStaleWatch();
	_resetInvalidationWatch();
	_resetTenantResolver();
	_clearEnumGatesForTests();
	_resetLifecycle();
	vi.restoreAllMocks();
});

describe('closed socket during async subscribe/access/open checks (real adapter)', () => {
	it.each(['access', 'gate', 'subscribe hook'])('runs no onSubscribe or loader when socket closes while %s awaits, and reports remainingSubscribers 0 on next real leave', async (mode) => {
		const entered = deferred();
		const release = deferred();
		const closeRan = deferred();
		const onSubscribeCalls = [];
		const onUnsubscribeCalls = [];
		let loaderCalls = 0;

		let first = true;
		const check = async () => {
			if (first) {
				first = false;
				entered.resolve();
				await release.promise;
			}
			return true;
		};

		const topic = 'ghost-stream:' + mode;
		const path = mode === 'subscribe hook' ? 'ghost/hook' : 'ghost/' + mode;
		const baseOpts = {
			merge: 'crud',
			onSubscribe: (_ctx, t) => { onSubscribeCalls.push(t); },
			onUnsubscribe: (_ctx, t, remaining) => { onUnsubscribeCalls.push({ topic: t, remaining }); },
			...(mode === 'access' ? { access: check } : {})
		};
		const streamFn = mode === 'gate'
			? live.gate(check, live.stream(topic, () => { loaderCalls++; return []; }, baseOpts))
			: live.stream(topic, () => { loaderCalls++; return []; }, baseOpts);
		__register(path, streamFn);

		const hooks = realtime(mode === 'subscribe hook' ? { subscribe: check } : {});
		let closeCount = 0;
		const server = await createTestServer({
			handler: {
				...hooks,
				close(ws, ctx) {
					hooks.close(ws, ctx);
					closeCount++;
					if (closeCount === 1) closeRan.resolve();
				}
			}
		});
		servers.push(server);

		const c1 = await openClient(server.wsUrl);
		c1.sendRpc(path, [], true);
		await entered.promise;

		// Close c1 BEFORE releasing the async access/gate check.
		await c1.closeAndWait();
		await closeRan.promise;
		release.resolve();
		await new Promise((r) => setTimeout(r, 40));

		expect(onSubscribeCalls).toEqual([]);
		expect(loaderCalls).toBe(0);
		expect(_topicWsCounts.has(topic)).toBe(false);

		// A second real connection subscribes and leaves: remainingSubscribers must be 0.
		const c2 = await openClient(server.wsUrl);
		const sub2 = await c2.rpc(path, [], true);
		expect(sub2.ok).toBe(true);
		expect(onSubscribeCalls).toEqual([topic]);
		expect(loaderCalls).toBe(1);

		await c2.closeAndWait();
		await waitFor(() => onUnsubscribeCalls.length === 1, 'second client unsubscribe');
		expect(onUnsubscribeCalls).toEqual([{ topic, remaining: 0 }]);
		expect(_topicWsCounts.has(topic)).toBe(false);
	});

	it('leaves no ghost presence, owner, or rooms() entry when a socket closes during a room guard, and passes ownership cleanly', async () => {
		const annEntered = deferred();
		const annRelease = deferred();
		const annClosed = deferred();
		const bobClosed = deferred();
		let annFirst = true;

		let nextUser = { id: 'ann', name: 'Ann' };
		const room = live.room({
			topic: (_ctx, id) => `room:ghost-lobby:${id}`,
			presence: (ctx) => ({ name: ctx.user.name }),
			owner: true,
			enumerable: true,
			guard: async (ctx) => {
				if (ctx.user.id === 'ann' && annFirst) {
					annFirst = false;
					annEntered.resolve();
					await annRelease.promise;
				}
				return true;
			},
			init: () => [{ id: '1', ok: true }]
		});
		__register('ghost-room/room/__data', room.__dataStream);
		__register('ghost-room/room/__presence', room.__presenceStream);
		__register('ghost-room/room/__owner', room.__ownerStream);
		__register('ghost-room/room/__rooms', room.__roomsStream);
		__register('ghost-room/room/__roomsSync', room.__roomsSync);
		room.__setEnumId('ghost-room/room');

		const hooks = realtime();
		let closeIndex = 0;
		const server = await createTestServer({
			handler: {
				...hooks,
				upgrade() { return nextUser; },
				close(ws, ctx) {
					hooks.close(ws, ctx);
					closeIndex++;
					if (closeIndex === 1) annClosed.resolve();
					if (closeIndex === 3) bobClosed.resolve();
				}
			}
		});
		servers.push(server);

		// Ann connects, starts joining room 'r1', closes while guard awaits.
		nextUser = { id: 'ann', name: 'Ann' };
		const annGhost = await openClient(server.wsUrl);
		annGhost.sendRpc('ghost-room/room/__data', ['r1'], true);
		await annEntered.promise;
		await annGhost.closeAndWait();
		await annClosed.promise;
		annRelease.resolve();
		await new Promise((r) => setTimeout(r, 40));

		// Ann reconnects properly and joins 'r1'; Bob also joins 'r1'.
		nextUser = { id: 'ann', name: 'Ann' };
		const annLive = await openClient(server.wsUrl);
		expect((await annLive.rpc('ghost-room/room/__data', ['r1'], true)).ok).toBe(true);
		const pres1 = await annLive.rpc('ghost-room/room/__presence', ['r1'], true);
		expect(pres1.ok).toBe(true);
		expect(pres1.data.map((m) => m.data.name)).toEqual(['Ann']);
		const owner1 = await annLive.rpc('ghost-room/room/__owner', ['r1'], true);
		expect(owner1.data?.key).toBe('ann');

		nextUser = { id: 'bob', name: 'Bob' };
		const bob = await openClient(server.wsUrl);
		expect((await bob.rpc('ghost-room/room/__data', ['r1'], true)).ok).toBe(true);
		expect((await bob.rpc('ghost-room/room/__presence', ['r1'], true)).ok).toBe(true);
		expect((await bob.rpc('ghost-room/room/__owner', ['r1'], true)).ok).toBe(true);
		const roomsSnap = await bob.rpc('ghost-room/room/__rooms', [], true);
		expect(roomsSnap.ok).toBe(true);
		expect(roomsSnap.data.find((r) => r.topic === 'room:ghost-lobby:r1')?.count).toBe(2);

		// Ann leaves with non-hold close code 4000: Ann is removed immediately and Bob becomes owner; then Bob leaves and count drops to 0.
		await annLive.closeAndWait(4000);
		await waitFor(
			() => bob.frames.some((f) => f.topic === 'room:ghost-lobby:r1:owner' && f.data?.key === 'bob'),
			'owner passes to bob'
		);
		const presAfterAnn = await bob.rpc('ghost-room/room/__presence', ['r1'], true);
		expect(presAfterAnn.data.map((m) => m.data.name)).toEqual(['Bob']);

		await bob.closeAndWait(4000);
		await bobClosed.promise;
		nextUser = { id: 'carol', name: 'Carol' };
		const carol = await openClient(server.wsUrl);
		await waitFor(async () => {
			const snap = await carol.rpc('ghost-room/room/__rooms', [], true);
			return Array.isArray(snap.data) && snap.data.length === 0;
		}, 'rooms list emptied after bob closed');
		const emptyRooms = await carol.rpc('ghost-room/room/__rooms', [], true);
		expect(emptyRooms.data).toEqual([]);
	});

	it('leaves no staleAfterMs/invalidateOn watchers, releases replay/redact/delivery reservations, and emits no tenant warning', async () => {
		const entered = deferred();
		const release = deferred();
		const closeRan = deferred();
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		let loaderCalls = 0;

		let firstAccess = true;
		const topic = 'watched-ghost';
		__register('watch/stream', live.stream(
			(_ctx, id) => `${topic}:${id}`,
			() => { loaderCalls++; return [{ id: '1', secret: 'x' }]; },
			{
				merge: 'crud',
				replay: true,
				piiRedact: { fields: { secret: 'omit' } },
				staleAfterMs: 40,
				invalidateOn: 'trigger:*',
				access: async () => {
					if (firstAccess) {
						firstAccess = false;
						entered.resolve();
						await release.promise;
					}
					return true;
				}
			}
		));

		const deliveryChecks = [];
		let nextUserId = 'u1';
		const hooks = realtime({
			tenant: (u) => u?.tenant || 'acme',
			authorizeDelivery: (ctx, delivery) => {
				deliveryChecks.push({ userId: ctx.user?.id, topic: delivery.topic });
				return true;
			}
		});
		const replay = createReplay({ size: 10 });
		let closedFirst = false;
		const server = await createTestServer({
			handler: {
				...hooks,
				upgrade() { return { id: nextUserId, tenant: 'acme' }; },
				close(ws, ctx) {
					hooks.close(ws, ctx);
					if (!closedFirst) {
						closedFirst = true;
						closeRan.resolve();
					}
				}
			}
		});
		servers.push(server);
		server.platform.replay = replay;

		const c1 = await openClient(server.wsUrl);
		c1.sendRpc('watch/stream', ['r9'], true);
		await entered.promise;
		await c1.closeAndWait();
		await closeRan.promise;
		release.resolve();
		await new Promise((r) => setTimeout(r, 90));

		const wireTopic = '@t/acme/watched-ghost:r9';
		expect(loaderCalls).toBe(0);
		expect(_topicStaleWatch.has(wireTopic)).toBe(false);
		expect(_topicInvalidationWatch.size).toBe(0);
		expect(_topicRedact.has(wireTopic)).toBe(false);
		expect(_registeredReplayTopicCount()).toBe(0);
		expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/no verified tenant admission/);

		// Confirm authorizeDelivery is genuinely armed: a live subscriber triggers it (and c1 never does).
		nextUserId = 'u2';
		const c2 = await openClient(server.wsUrl);
		expect((await c2.rpc('watch/stream', ['r9'], true)).ok).toBe(true);
		server.platform.publish(wireTopic, 'updated', { id: '2' });
		await waitFor(() => deliveryChecks.some((d) => d.userId === 'u2' && d.topic === wireTopic), 'live authorizeDelivery check');
		expect(deliveryChecks.some((d) => d.userId === 'u1')).toBe(false);
	});

	it("ignores a late open hook for an already-closed socket so live.push keeps reaching the user's other open tab and leaves no stale route", async () => {
		const tab2OpenEntered = deferred();
		const tab2OpenRelease = deferred();
		const tab2Closed = deferred();
		let openCall = 0;
		const user = { userId: 'u-push', id: 'u-push' };

		const hooks = realtime();
		const server = await createTestServer({
			handler: {
				...hooks,
				upgrade() { return user; },
				async open(ws, ctx) {
					openCall++;
					if (openCall === 2) {
						tab2OpenEntered.resolve();
						await tab2OpenRelease.promise;
					}
					return hooks.open(ws, ctx);
				},
				close(ws, ctx) {
					hooks.close(ws, ctx);
					if (openCall === 2) tab2Closed.resolve();
				}
			}
		});
		servers.push(server);

		// Tab 1 opens normally via the real client (call connect() BEFORE onPush()).
		const tab1Conn = connect({ url: server.wsUrl });
		const offPush = onPush('ping', (data) => ({ tab: 1, got: data }));
		try {
			await waitFor(() => _pushRegistry.has('u-push'), 'tab1 registered in push registry');

			// Tab 2 starts opening, closes while its async open hook awaits, then open resumes and calls hooks.open.
			const tab2 = await openClient(server.wsUrl);
			await tab2OpenEntered.promise;
			await tab2.closeAndWait();
			await tab2Closed.promise;
			tab2OpenRelease.resolve();
			await new Promise((r) => setTimeout(r, 40));

			// Tab 1 must still be the live push route!
			const pushRes = await live.push({ userId: 'u-push' }, 'ping', { ok: true }, { timeoutMs: 1000 });
			expect(pushRes).toEqual({ tab: 1, got: { ok: true } });

			// Closing Tab 1 leaves no route behind in the push registry.
			tab1Conn.close();
			await waitFor(() => !_pushRegistry.has('u-push'), 'push registry cleared after last tab closed');
			expect(_pushRegistry.has('u-push')).toBe(false);
		} finally {
			offPush();
			tab1Conn.close();
		}
	});

	it('does not mark a socket closed during _cleanupTestConnection and lets createTestEnv reconnect reuse streams, smooth, docs, and enumerable rooms', async () => {
		// Verify _cleanupTestConnection does NOT set _closedWs.
		const testSock = mockWs({ id: 'u-clean' });
		_cleanupTestConnection(testSock, { platform: { publish() {}, send() {}, unsubscribe() {} } });
		expect(_closedWs.has(testSock)).toBe(false);

		const env = createTestEnv();
		try {
			const feed = live.stream('reconn-feed', () => [{ id: '1', text: 'hello' }], { merge: 'crud' });
			const world = live.smooth({
				topic: 'reconn-world',
				initial: () => ({ x: 0 }),
				apply: (s, cmd) => ({ x: s.x + (cmd?.dx || 0) })
			});
			const doc = live.doc({
				topic: 'reconn-doc',
				persistOnEmpty: false
			});
			let enumPredicateCalls = 0;
			const lobby = live.room({
				topic: (_ctx, id) => `room:reconn-lobby:${id}`,
				presence: (ctx) => ({ id: ctx.user.id }),
				cursors: true,
				enumerable: (ctx) => {
					enumPredicateCalls++;
					return ctx.user?.id === 'u-reconn';
				},
				init: () => [{ id: '1', ready: true }]
			});
			env.register('reconn', { feed, world, doc, lobby });

			const client = env.connect({ id: 'u-reconn' });
			const s1 = client.subscribe('reconn/feed');
			await waitFor(() => s1.value?.length === 1, 'initial feed');
			const sync1 = await client.call('reconn/world/__smooth/sync');
			expect(sync1).toBeTruthy();
			const doc1 = await client.call('reconn/doc/__doc/sync', new Uint8Array([0]));
			expect(doc1).toBeTruthy();
			const r1 = client.subscribe('reconn/lobby/__data', 'a');
			await waitFor(() => r1.value?.length === 1, 'initial room');
			const list1 = client.subscribe('reconn/lobby/__rooms');
			await waitFor(() => Array.isArray(list1.value), 'initial enumerable rooms');

			// Disconnect (runs real close hook) then reconnect reusing the same harness socket.
			client.disconnect();
			client.reconnect();
			const enumBefore = enumPredicateCalls;

			const s2 = client.subscribe('reconn/feed');
			await waitFor(() => s2.value?.length === 1, 'reconnected feed');
			const sync2 = await client.call('reconn/world/__smooth/sync');
			expect(sync2).toBeTruthy();
			const doc2 = await client.call('reconn/doc/__doc/sync', new Uint8Array([0]));
			expect(doc2).toBeTruthy();
			const r2 = client.subscribe('reconn/lobby/__data', 'b');
			await waitFor(() => r2.value?.length === 1, 'reconnected room');
			const list2 = client.subscribe('reconn/lobby/__rooms');
			await waitFor(() => Array.isArray(list2.value) && list2.value.some((x) => x.topic === 'room:reconn-lobby:b'), 'reconnected enumerable rooms');
			expect(enumPredicateCalls).toBeGreaterThan(enumBefore);
		} finally {
			env.cleanup();
		}
	});

	it('publishes cursor samples and counts replies as delivered after createTestEnv reconnect', async () => {
		const outcomes = [];
		live.metrics({
			counter: ({ name }) => ({ inc(labels) { if (name === 'svelte_realtime_rpc_delivery_total') outcomes.push(labels.outcome); } }),
			gauge: () => ({ inc() {}, dec() {}, set() {} }),
			histogram: () => ({ observe() {} })
		});
		const env = createTestEnv();
		try {
			// No presence: the board tracks this connection as a cursor-only publisher.
			const board = live.multiplayer({ topic: (_ctx, id) => `reconn-board:${id}`, topicArgs: 1, init: () => [], cursors: true });
			env.register('reconn', { board, ping: live(() => 'pong') });
			const viewer = env.connect({ id: 'viewer' });
			const cursors = viewer.subscribe('reconn/board/__cursors', 'a');
			await waitFor(() => Array.isArray(cursors.value), 'cursor stream');

			const client = env.connect({ id: 'mover' });
			client.disconnect();
			client.reconnect();
			await client.call('reconn/board/__cursor/move', 'a', { x: 3, y: 4 });
			await waitFor(() => cursors.value.some((c) => c.key === 'mover' && c.x === 3), 'cursor sample after reconnect');

			outcomes.length = 0;
			expect(await client.call('reconn/ping')).toBe('pong');
			expect(outcomes).toEqual(['delivered']);
		} finally {
			env.cleanup();
			state.metricsInstruments = null;
		}
	});
});
