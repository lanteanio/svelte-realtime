import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, close, __register, onError, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothTopics, _smoothDropForReload, _smoothRestoreForReload } from '../src/server/smooth.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() > deadline) throw Error('Timed out waiting for smooth socket result');
		await sleep(5);
	}
}
function deferred() {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
}
let server, clients, sockets, gates, sequence = 0;
const topic = 'rollback-room';
const wireTopic = smooth.SMOOTH_TOPIC_PREFIX + topic;
const pingPath = 'smooth-rollback/ping';
beforeEach(async () => {
	clients = []; sockets = []; gates = [];
	_setSmoothRuntime(smooth);
	__register(pingPath, live(() => true), 'smooth-rollback');
	server = await createTestServer({ handler: {
		open(ws) { sockets.push(ws); },
		message(ws, ctx) {
			if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
		},
		close(ws, ctx) { close(ws, ctx); }
	} });
});
afterEach(async () => {
	for (const gate of gates) gate.resolve();
	await Promise.all(clients.map(client => new Promise((resolve, reject) => {
		if (client.ws.readyState === WebSocket.CLOSED) return resolve();
		const timer = setTimeout(() => reject(Error('Socket did not close')), 2000);
		client.ws.addEventListener('close', () => { clearTimeout(timer); resolve(); }, { once: true });
		client.ws.close();
	})));
	await server?.close();
	_resetSmooth(); _setSmoothRuntime(null);
});
function shape(initial, extra = {}) {
	const name = 'smooth-rollback-' + ++sequence;
	const value = live.smooth({ topic, tickMs: 10, initial, apply: (state, cmd) => ({ x: state.x + cmd.dx, y: 0 }), ...extra });
	__register(name + '/sync', value.__smoothSync, name);
	__register(name + '/command', value.__smoothCommand, name);
	return name;
}
async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const json = [];
	ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') json.push(JSON.parse(data)); });
	const client = { ws, json, native: null };
	clients.push(client);
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	await until(() => sockets.length >= clients.length);
	client.native = sockets[clients.length - 1];
	return client;
}
async function rpc(client, path, args = []) {
	const id = 'rollback-' + ++sequence;
	client.ws.send(JSON.stringify({ rpc: path, id, args }));
	await until(() => client.json.some(frame => frame.topic === '__rpc' && frame.event === id));
	return client.json.find(frame => frame.topic === '__rpc' && frame.event === id).data;
}
const updates = client => client.json.filter(frame => frame.topic === wireTopic && frame.event === 'update');
function gateSubscribe(select) {
	const base = server.platform.subscribe.bind(server.platform);
	const gate = deferred(); gates.push(gate);
	let entered = 0;
	server.platform.subscribe = async (ws, name) => {
		const result = await base(ws, name);
		if (select(ws, name)) { entered++; await gate.promise; }
		return result;
	};
	return { ...gate, entered: () => entered };
}
async function move(name, author, peer, id) {
	await rpc(author, name + '/command', [[{ id, cmd: { dx: 2 } }]]);
	await until(() => updates(peer).some(frame => frame.data.data.x === id * 2));
}

it.each([false, true])('excludes the joining socket while its owner reply is in flight (pre-v1=%s)', async preV1 => {
	let handlers;
	const state = { x: 0, y: 0 };
	const epoch = preV1 ? undefined : '1';
	server.platform.smooth = {
		...(!preV1 && { ownershipVersion: 1 }), instanceId: 'edge',
		acquireOwner: async () => preV1 ? false : null, renewOwner: async () => preV1 ? false : null, releaseOwner() {},
		onMessage(next) { handlers = next; },
		requestSync(wire, key, origin, corr) {
			const reply = () => handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state }] }, epoch);
			if (key !== 'later') { reply(); return; }
			// A coordinator may deliver either side of the reply in one turn.
			const announce = seq => handlers.onBroadcast(wire, 'update', { key, data: state }, key, seq, 'owner', epoch);
			announce(1);
			reply();
			announce(2);
		}
	};
	const name = shape(state);
	const earlier = await connect(), later = await connect();
	earlier.native.getUserData().id = 'earlier';
	later.native.getUserData().id = 'later';
	expect((await rpc(earlier, name + '/sync')).ok).toBe(true);
	expect((await rpc(later, name + '/sync')).ok).toBe(true);
	await rpc(earlier, pingPath);
	expect(updates(earlier).map(frame => frame.data.key)).toEqual(['later', 'later']);
	expect(updates(later)).toEqual([]);
	handlers.onBroadcast(wireTopic, 'update', { key: 'later', data: { x: 4, y: 0 } }, undefined, 3, 'owner', epoch);
	await rpc(later, pingPath);
	expect(updates(later).map(frame => frame.data.data.x)).toEqual([4]);
	expect(_smoothTopics.get(topic).joiningSockets).toBeNull();
});

it.each([false, true])('excludes both concurrent same-identity joiners from their relayed announcement (pre-v1=%s)', async preV1 => {
	let handlers;
	const state = { x: 0, y: 0 };
	const epoch = preV1 ? undefined : '1';
	const pendingReplies = [];
	server.platform.smooth = {
		...(!preV1 && { ownershipVersion: 1 }), instanceId: 'edge',
		acquireOwner: async () => preV1 ? false : null, renewOwner: async () => preV1 ? false : null, releaseOwner() {},
		onMessage(next) { handlers = next; },
		requestSync(wire, key, origin, corr) {
			const reply = () => handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state }] }, epoch);
			if (key !== 'dup') { reply(); return; }
			pendingReplies.push({ wire, key, reply });
		}
	};
	const name = shape(state);
	const earlier = await connect(), first = await connect(), second = await connect();
	earlier.native.getUserData().id = 'earlier';
	first.native.getUserData().id = 'dup';
	second.native.getUserData().id = 'dup';
	expect((await rpc(earlier, name + '/sync')).ok).toBe(true);
	const syncFirst = rpc(first, name + '/sync');
	const syncSecond = rpc(second, name + '/sync');
	await until(() => pendingReplies.length === 2);
	handlers.onBroadcast(wireTopic, 'update', { key: 'dup', data: state }, 'dup', 1, 'owner', epoch);
	pendingReplies[0].reply();
	pendingReplies[1].reply();
	handlers.onBroadcast(wireTopic, 'update', { key: 'dup', data: { x: 2, y: 0 } }, 'dup', 2, 'owner', epoch);
	expect((await syncFirst).ok).toBe(true);
	expect((await syncSecond).ok).toBe(true);
	await Promise.all([rpc(earlier, pingPath), rpc(first, pingPath), rpc(second, pingPath)]);
	expect(updates(earlier).map(frame => frame.data.data.x)).toEqual([0, 2]);
	expect(updates(first)).toEqual([]);
	expect(updates(second)).toEqual([]);
	expect(_smoothTopics.get(topic).joiningSockets).toBeNull();
	handlers.onBroadcast(wireTopic, 'update', { key: 'dup', data: { x: 9, y: 0 } }, undefined, 3, 'owner', epoch);
	await Promise.all([rpc(earlier, pingPath), rpc(first, pingPath), rpc(second, pingPath)]);
	expect(updates(earlier).map(frame => frame.data.data.x)).toEqual([0, 2, 9]);
	expect(updates(first).map(frame => frame.data.data.x)).toEqual([9]);
	expect(updates(second).map(frame => frame.data.data.x)).toEqual([9]);
});

it('excludes both a committed socket and a fresh same-identity joiner after an owner change', async () => {
	let handlers, releaseJoiner;
	const state = { x: 0, y: 0 };
	let ownerEpoch = '1';
	server.platform.smooth = {
		ownershipVersion: 1, instanceId: 'edge',
		acquireOwner: async () => null, renewOwner: async () => null, releaseOwner() {},
		onMessage(next) { handlers = next; },
		requestSync(wire, key, origin, corr) {
			const replyEpoch = ownerEpoch;
			const reply = () => handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state }] }, replyEpoch);
			if (replyEpoch === '2' && key === 'same') { releaseJoiner = reply; return; }
			reply();
		}
	};
	const name = shape(state);
	const earlier = await connect(), committed = await connect(), joiner = await connect();
	earlier.native.getUserData().id = 'earlier';
	committed.native.getUserData().id = 'same';
	joiner.native.getUserData().id = 'same';
	expect((await rpc(earlier, name + '/sync')).ok).toBe(true);
	expect((await rpc(committed, name + '/sync')).ok).toBe(true);
	const rec = _smoothTopics.get(topic);
	expect(rec.registry.get('same')).toBe(committed.native);
	ownerEpoch = '2';
	const joinSync = rpc(joiner, name + '/sync');
	await until(() => typeof releaseJoiner === 'function');
	handlers.onBroadcast(wireTopic, 'update', { key: 'same', data: { x: 3, y: 0 } }, 'same', 1, 'owner-2', '2');
	releaseJoiner();
	expect((await joinSync).ok).toBe(true);
	await Promise.all([rpc(earlier, pingPath), rpc(committed, pingPath), rpc(joiner, pingPath)]);
	expect(updates(earlier).map(frame => frame.data.data.x)).toEqual([3]);
	expect(updates(committed)).toEqual([]);
	expect(updates(joiner)).toEqual([]);
	expect(rec.registry.get('same')).toBe(joiner.native);
	expect(rec.joiningSockets).toBeNull();
	handlers.onBroadcast(wireTopic, 'update', { key: 'same', data: { x: 11, y: 0 } }, undefined, 2, 'owner-2', '2');
	await Promise.all([rpc(earlier, pingPath), rpc(joiner, pingPath)]);
	expect(updates(earlier).map(frame => frame.data.data.x)).toEqual([3, 11]);
	expect(updates(joiner).map(frame => frame.data.data.x)).toEqual([11]);
});

it('delivers multi-exclude broadcasts to superseded tabs of other identities, packs state once, and fences mid-fanout epoch changes', async () => {
	let handlers;
	let packCalls = 0;
	const state = { x: 0, y: 0 };
	const pendingReplies = [];
	server.platform.smooth = {
		ownershipVersion: 1, instanceId: 'edge',
		acquireOwner: async () => null, renewOwner: async () => null, releaseOwner() {},
		onMessage(next) { handlers = next; },
		requestSync(wire, key, origin, corr) {
			const reply = (epoch = '1') => handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state }] }, epoch);
			if (key !== 'dup') { reply(); return; }
			pendingReplies.push(reply);
		}
	};
	const name = shape(state, { wire: { state: { pack(s) { packCalls++; return s; }, unpack: s => s } } });
	const otherOld = await connect(), otherNew = await connect();
	otherOld.native.getUserData().id = 'other';
	otherNew.native.getUserData().id = 'other';
	expect((await rpc(otherOld, name + '/sync')).ok).toBe(true);
	expect((await rpc(otherNew, name + '/sync')).ok).toBe(true);
	expect(_smoothTopics.get(topic).registry.get('other')).toBe(otherNew.native);

	const dup1 = await connect(), dup2 = await connect();
	dup1.native.getUserData().id = 'dup';
	dup2.native.getUserData().id = 'dup';
	const sync1 = rpc(dup1, name + '/sync');
	const sync2 = rpc(dup2, name + '/sync');
	await until(() => pendingReplies.length === 2);

	packCalls = 0;
	handlers.onBroadcast(wireTopic, 'update', { key: 'dup', data: { x: 5, y: 0 } }, 'dup', 1, 'owner', '1');
	expect(packCalls).toBe(1);
	await Promise.all([rpc(otherOld, pingPath), rpc(otherNew, pingPath), rpc(dup1, pingPath), rpc(dup2, pingPath)]);
	expect(updates(otherOld).map(frame => frame.data.data.x)).toEqual([5]);
	expect(updates(otherNew).map(frame => frame.data.data.x)).toEqual([5]);
	expect(updates(dup1)).toEqual([]);
	expect(updates(dup2)).toEqual([]);

	// A re-entrant epoch advance during fan-out stops remaining recipients from seeing the stale frame.
	const origSendWire = server.platform.sendWire.bind(server.platform);
	let deliveredOnStale = 0;
	server.platform.sendWire = (ws, t, ev, d, codec, opts) => {
		if (t === wireTopic && ev === 'update' && d?.data?.x === 6) {
			deliveredOnStale++;
			handlers.onBroadcast(wireTopic, 'event', { type: 'takeover' }, undefined, 0, 'owner-2', '2');
		}
		return origSendWire(ws, t, ev, d, codec, opts);
	};
	try {
		handlers.onBroadcast(wireTopic, 'update', { key: 'dup', data: { x: 6, y: 0 } }, 'dup', 2, 'owner', '1');
	} finally {
		server.platform.sendWire = origSendWire;
	}
	expect(deliveredOnStale).toBe(1);
	pendingReplies.forEach(reply => reply());
	expect(_smoothTopics.get(topic).pendingSync.size).toBe(2);
	pendingReplies.forEach(reply => reply('2'));
	expect((await Promise.all([sync1, sync2])).every(reply => reply.ok)).toBe(true);
});

describe('smooth observer placement against the installed adapter', () => {
	const all = '__smoothcell:' + topic + '#all';
	const near = '__smoothcell:' + topic + '#0,0';
	const view = { __smoothView: '6272b072-8612-4c12-b2e6-f044b22dd234' };
	const ctx = (client, id = 'pat') => ({ ws: client.native, platform: server.platform, user: { id } });
	function observerRoom(observer) {
		return live.smooth({
			topic, tickMs: 16, initial: { x: 5, y: 5 }, apply: (_, cmd) => cmd,
			interest: { cells: true, radius: 2, cell: 10, position: state => state, observer }
		});
	}

	it.each(['standalone', 'cluster owner', 'demotion'])('preserves the current player when a replacement cannot subscribe (%s)', async mode => {
		if (mode === 'cluster owner') {
			const lease = async () => ({ epoch: '1', leaseMs: 10000 });
			server.platform.smooth = { ownershipVersion: 1, acquireOwner: lease, renewOwner: lease, releaseOwner() {} };
		}
		let spectator = false;
		const room = observerRoom(() => spectator);
		const first = await connect(), next = await connect();
		await room.__smoothSync(ctx(first), view);
		spectator = mode === 'demotion';
		const rec = _smoothTopics.get(topic);
		const subscribe = server.platform.subscribe;
		server.platform.subscribe = (ws, name) => {
			// A player's spatial grant can still be in flight when #all fails.
			if (ws === next.native && name === all) throw Error('cell refused');
			return subscribe.call(server.platform, ws, name);
		};
		try {
			const replacement = { __smoothView: '9fcc633a-66e2-40c1-bc17-c53bc050dd61' };
			await expect(room.__smoothSync(ctx(next), replacement)).rejects.toThrow('cell refused');
		} finally { server.platform.subscribe = subscribe; }
		await rpc(next, pingPath);
		expect(next.native.isSubscribed(near)).toBe(false);
		expect(first.native.isSubscribed(near)).toBe(true);
		expect(rec.registry.get('pat')).toBe(first.native);
		expect(rec.authority.get('pat')?.ws).toBe(first.native);
		expect(rec.closeMembers.has(next.native)).toBe(false);
		close(next.native, { platform: server.platform });
		spectator = false;
		await room.__smoothCommand(ctx(first), [{ id: 1, cmd: { x: 6, y: 5 } }], view);
		await until(() => rec.authority.get('pat')?.state.x === 6);
	});

	it('uses the admitted observer role throughout a sync and evaluates it afresh on resync', async () => {
		const lookup = vi.fn(() => { throw Error('lookup unavailable'); }).mockReturnValueOnce(true);
		const room = observerRoom(lookup);
		const viewer = await connect();
		const basis = await room.__smoothSync(ctx(viewer), view);
		await rpc(viewer, pingPath);
		expect(basis.states).toEqual([]);
		expect(viewer.native.isSubscribed(all)).toBe(true);
		expect(lookup).toHaveBeenCalledTimes(1);
		await expect(room.__smoothSync(ctx(viewer), view)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		expect(viewer.native.isSubscribed(all)).toBe(true);
		expect(_smoothTopics.get(topic).authority.size).toBe(0);
	});

	it('transfers a pre-sync camera even when the previous tab has no registry entry', async () => {
		const room = observerRoom(() => true);
		const first = await connect(), next = await connect();
		await room.__smoothSync(ctx(await connect(), 'kept'));
		await room.__smoothCenter(ctx(first), { x: 5, y: 5 });
		await rpc(first, pingPath);
		expect(first.native.isSubscribed(near)).toBe(true);
		await room.__smoothSync(ctx(next), view);
		await rpc(next, pingPath);
		for (const name of [near, all]) {
			expect(first.native.isSubscribed(name)).toBe(false);
			expect(next.native.isSubscribed(name)).toBe(true);
		}
		close(first.native, { platform: server.platform });
		expect(_smoothTopics.get(topic).registry.get('pat')).toBe(next.native);
	});

	it('clears spatial subscriptions even if the role lookup fails after a camera report', async () => {
		let fail = false;
		const room = observerRoom(() => {
			if (fail) throw Error('lookup unavailable');
			return true;
		});
		const viewer = await connect();
		await room.__smoothSync(ctx(viewer), view);
		await room.__smoothCenter(ctx(viewer), { x: 5, y: 5 }, view);
		await rpc(viewer, pingPath);
		expect(viewer.native.isSubscribed(near)).toBe(true);
		fail = true;
		await room.__smoothCenter(ctx(viewer), null, view);
		await rpc(viewer, pingPath);
		expect(viewer.native.isSubscribed(near)).toBe(false);
		expect(viewer.native.isSubscribed(all)).toBe(true);
	});
});

describe('failed smooth sync against the installed adapter', () => {
	for (const asyncSubscribe of [false, true]) {
		it(`rolls back initial failure, excludes the refused peer, and permits retry (async subscribe: ${asyncSubscribe})`, async () => {
			let fail = true;
			const name = shape(() => { if (fail) throw Error('initial refused'); return { x: 0, y: 0 }; });
			const refused = await connect();
			let gate;
			if (asyncSubscribe) gate = gateSubscribe(ws => ws === refused.native);
			const pending = rpc(refused, name + '/sync');
			if (gate) { await until(() => gate.entered() === 1); gate.resolve(); }
			expect((await pending).ok).toBe(false);
			expect(refused.native.isSubscribed(wireTopic)).toBe(false);
			expect(_smoothTopics.has(topic)).toBe(false);
			fail = false;
			const author = await connect(), peer = await connect();
			expect((await rpc(author, name + '/sync')).ok).toBe(true);
			expect((await rpc(peer, name + '/sync')).ok).toBe(true);
			await move(name, author, peer, 1);
			await rpc(refused, pingPath); // An ordered wire barrier follows the publication.
			expect(updates(refused)).toEqual([]);
			expect((await rpc(refused, name + '/sync')).ok).toBe(true);
			await move(name, author, refused, 2);
		});
	}
	it('preserves an already accepted membership and entity when a resync initial throws', async () => {
		let fail = false;
		const name = shape(() => { if (fail) throw Error('resync refused'); return { x: 0, y: 0 }; });
		const accepted = await connect(), author = await connect();
		const first = await rpc(accepted, name + '/sync');
		await rpc(author, name + '/sync');
		const rec = _smoothTopics.get(topic), entity = rec.authority.get(first.data.you);
		fail = true;
		expect((await rpc(accepted, name + '/sync')).ok).toBe(false);
		expect(accepted.native.isSubscribed(wireTopic)).toBe(true);
		expect(rec.authority.get(first.data.you)).toBe(entity);
		await move(name, author, accepted, 1);
	});
	it('keeps the shared record while another socket is awaiting subscribe', async () => {
		let fail = true;
		const name = shape(() => { if (fail) throw Error('initial refused'); return { x: 0, y: 0 }; });
		const refused = await connect(), pendingPeer = await connect();
		const gate = gateSubscribe(ws => ws === pendingPeer.native);
		const pending = rpc(pendingPeer, name + '/sync');
		await until(() => gate.entered() === 1);
		const rec = _smoothTopics.get(topic);
		expect((await rpc(refused, name + '/sync')).ok).toBe(false);
		expect(_smoothTopics.get(topic)).toBe(rec);
		fail = false; gate.resolve();
		expect((await pending).ok).toBe(true);
		expect(_smoothTopics.get(topic)).toBe(rec);
		const author = await connect(); await rpc(author, name + '/sync');
		await move(name, author, pendingPeer, 1);
	});
	it('does not roll back a successful overlapping sync on the same socket', async () => {
		let initialCalls = 0;
		const name = shape(() => { if (++initialCalls === 2) throw Error('late initial refused'); return { x: 0, y: 0 }; });
		const peer = await connect();
		let subscribeCalls = 0;
		const gate = gateSubscribe(ws => ws === peer.native && ++subscribeCalls === 1);
		const first = rpc(peer, name + '/sync');
		await until(() => gate.entered() === 1);
		expect((await rpc(peer, name + '/sync')).ok).toBe(true);
		gate.resolve(); expect((await first).ok).toBe(false);
		expect(peer.native.isSubscribed(wireTopic)).toBe(true);
		const author = await connect(); await rpc(author, name + '/sync');
		await move(name, author, peer, 1);
	});
	it('releases an inert cluster owner and its registry after initial failure', async () => {
		const releaseOwner = vi.fn();
		server.platform.smooth = { ownershipVersion: 1, renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }), acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }), releaseOwner };
		let fail = true;
		const name = shape(() => { if (fail) throw Error('cluster initial refused'); return { x: 0, y: 0 }; });
		const peer = await connect();
		expect((await rpc(peer, name + '/sync')).ok).toBe(false);
		expect(peer.native.isSubscribed(wireTopic)).toBe(false);
		expect(_smoothTopics.has(topic)).toBe(false);
		expect(releaseOwner).toHaveBeenCalledWith(wireTopic, '1');
		fail = false;
		const retry = await rpc(peer, name + '/sync');
		expect(retry.ok).toBe(true);
		expect(_smoothTopics.get(topic).registry.get(retry.data.you)).toBe(peer.native);
	});
	it('preserves a live cluster member when another socket with the same identity fails initial', async () => {
		server.platform.smooth = { ownershipVersion: 1, renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }), acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }), releaseOwner() {} };
		let fail = false;
		const name = shape(() => { if (fail) throw Error('replacement refused'); return { x: 0, y: 0 }; });
		const accepted = await connect(), refused = await connect();
		accepted.native.getUserData().id = 'shared-user'; refused.native.getUserData().id = 'shared-user';
		await rpc(accepted, name + '/sync');
		const rec = _smoothTopics.get(topic), entity = rec.authority.get('shared-user');
		fail = true;
		expect((await rpc(refused, name + '/sync')).ok).toBe(false);
		expect(refused.native.isSubscribed(wireTopic)).toBe(false);
		expect(rec.registry.get('shared-user')).toBe(accepted.native);
		expect(rec.authority.get('shared-user')).toBe(entity);
	});
	it('keeps a parked join in the same record when the last accepted socket closes', async () => {
		const name = shape({ x: 0, y: 0 });
		const accepted = await connect(), pendingPeer = await connect();
		await rpc(accepted, name + '/sync');
		const rec = _smoothTopics.get(topic);
		const gate = gateSubscribe(ws => ws === pendingPeer.native);
		const pending = rpc(pendingPeer, name + '/sync');
		await until(() => gate.entered() === 1);
		const closed = new Promise(resolve => accepted.ws.addEventListener('close', resolve, { once: true }));
		accepted.ws.close(); await closed;
		expect(_smoothTopics.get(topic)).toBe(rec);
		gate.resolve(); expect((await pending).ok).toBe(true);
		expect(_smoothTopics.get(topic)).toBe(rec);
		const author = await connect(); await rpc(author, name + '/sync');
		await move(name, author, pendingPeer, 1);
	});

	it('keeps unsynced commands on a forwarding edge from allocating rooms or leaving ghost members', async () => {
		const client = await connect();
		const acquireOwner = vi.fn(async () => null), relayCommand = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge',
			acquireOwner, relayCommand, onMessage() {}
		};
		const value = live.smooth({ topic: (_ctx, room) => 'unsynced:' + room, topicArgs: 1, initial: {}, apply: state => state });
		const ctx = { ws: client.native, platform: server.platform, user: { id: 'early' } };
		for (const room of ['one', 'two']) {
			await value.__smoothCommand(ctx, room, [{ id: 1, cmd: {} }]);
			expect(_smoothTopics.has('unsynced:' + room)).toBe(false);
		}
		close(client.native, { platform: server.platform });
		expect(_smoothTopics.size).toBe(0);
		expect(acquireOwner).not.toHaveBeenCalled();
		expect(relayCommand).not.toHaveBeenCalled();
	});

	it('removes all native identities and visits only rooms joined by the closing socket', async () => {
		const value = live.smooth({ topic: (_ctx, room) => 'indexed:' + room, topicArgs: 1, initial: {}, apply: state => state });
		const closing = await connect(), survivor = await connect();
		const join = (client, id, room) => value.__smoothSync({ ws: client.native, platform: server.platform, user: { id } }, room);
		await join(closing, 'one', 'first');
		await join(closing, 'two', 'first');
		await join(closing, 'replaced', 'second');
		await join(survivor, 'replaced', 'second');
		await join(survivor, 'third', 'unrelated');
		const unrelated = _smoothTopics.get('indexed:unrelated');
		const probes = [vi.spyOn(unrelated.registry, Symbol.iterator), vi.spyOn(unrelated.pendingSync, Symbol.iterator),
			vi.spyOn(unrelated.authority, 'removeWs'), vi.spyOn(unrelated.authority, 'get')];
		close(closing.native, { platform: server.platform });
		for (const probe of probes) { expect(probe).not.toHaveBeenCalled(); probe.mockRestore(); }
		expect(_smoothTopics.has('indexed:first')).toBe(false);
		expect(_smoothTopics.get('indexed:second').authority.get('replaced').ws).toBe(survivor.native);
		expect(unrelated.authority.get('third').ws).toBe(survivor.native);
	});

	it('restores only live broadcast entities when a socket closes during hot reload', async () => {
		const name = shape({ x: 0, y: 0 });
		const closing = await connect(), survivor = await connect();
		expect((await rpc(closing, name + '/sync')).ok).toBe(true);
		expect((await rpc(survivor, name + '/sync')).ok).toBe(true);
		const saved = new Map(_smoothTopics);
		_smoothDropForReload();
		close(closing.native, { platform: server.platform });
		_smoothRestoreForReload(saved);
		expect(_smoothTopics.get(topic).authority.size).toBe(1);
		close(survivor.native, { platform: server.platform });
		expect(_smoothTopics.has(topic)).toBe(false);
	});

	it.each([false, true])('releases pre-sync spectator cells and keeps a replacement during close (reload %s)', async reload => {
		const room = live.smooth({
			topic, initial: { x: 1, y: 1 }, apply: state => state,
			interest: { cells: true, radius: 2, cell: 10, position: state => state }
		});
		const closing = await connect(), survivor = await connect();
		const ctx = (client, id) => ({ ws: client.native, platform: server.platform, user: { id } });
		await room.__smoothSync(ctx(survivor, 'member'));
		await room.__smoothCenter(ctx(closing, 'viewer'), { x: 20, y: 20 });
		await room.__smoothCenter(ctx(closing, 'replaced'), { x: 30, y: 30 });
		await room.__smoothCenter(ctx(survivor, 'replaced'), { x: 40, y: 40 });
		const rec = _smoothTopics.get(topic);
		expect(rec.cells.subs.has('viewer')).toBe(true);
		const saved = new Map(_smoothTopics);
		if (reload) _smoothDropForReload();
		close(closing.native, { platform: server.platform });
		if (reload) _smoothRestoreForReload(saved);
		expect(rec.cells.subs.has('viewer')).toBe(false);
		expect(rec.cells.centers.has('viewer')).toBe(false);
		expect(rec.cells.bounds.get('replaced')?.ws).toBe(survivor.native);
		expect(rec.closeMembers.has(closing.native)).toBe(false);
	});

	it('keeps pre-sync cameras independent from a moving owner and releases them on clear', async () => {
		const room = live.smooth({
			topic, tickMs: 16, initial: { x: 1, y: 1 }, apply: (_, cmd) => cmd,
			interest: { cells: true, radius: 2, cell: 10, position: state => state }
		});
		const owner = await connect();
		const ctx = client => ({ ws: client.native, platform: server.platform, user: { id: 'moving' } });
		const { you } = await room.__smoothSync(ctx(owner));
		const rec = _smoothTopics.get(topic);
		await until(() => rec.cells.entityCell.has(you));
		for (let id = 1; id <= 3; id++) {
			const tab = await connect();
			await room.__smoothCenter(ctx(tab), { x: 100, y: 1 });
			const camera = '__smoothcell:' + topic + '#10,0';
			expect(tab.native.isSubscribed(camera)).toBe(true);
			expect(owner.native.isSubscribed(camera)).toBe(false);
			expect(rec.cells.bounds.get(you)?.ws).toBe(owner.native);
			await room.__smoothCommand(ctx(owner), [{ id, cmd: { x: id * 10, y: 1 } }]);
			await until(() => rec.authority.get(you)?.state.x === id * 10);
			expect(tab.native.isSubscribed(camera)).toBe(true);
			expect(owner.native.isSubscribed('__smoothcell:' + topic + '#' + id + ',0')).toBe(true);
			await room.__smoothCenter(ctx(tab), null);
			expect(tab.native.isSubscribed(camera)).toBe(false);
			expect(rec.closeMembers.has(tab.native)).toBe(false);
			close(tab.native, { platform: server.platform });
			expect(rec.closeMembers.size).toBe(1);
			expect(rec.authority.get(you)?.ws).toBe(owner.native);
			expect(rec.cells.bounds.get(you)?.ws).toBe(owner.native);
		}
	});

	it('keeps a spectator tracked if a forwarded sync rolls its cell placement back', async () => {
		let handlers;
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null,
			onMessage(value) { handlers = value; }, relayLeave() {},
			requestSync(wire, identity, origin, corr) { handlers.onSyncReply(wire, corr, { ack: 0, states: [] }, '1'); }
		};
		const room = live.smooth({
			topic, initial: { x: 1, y: 1 }, apply: state => state,
			interest: { cells: true, radius: 2, cell: 10, position: state => state }
		});
		const viewer = await connect(), replacement = await connect();
		const ctx = (client, id) => ({ ws: client.native, platform: server.platform, user: { id } });
		await room.__smoothSync(ctx(replacement, 'member'));
		await room.__smoothCenter(ctx(viewer, 'viewer'), { x: 25, y: 25 });
		const rec = _smoothTopics.get(topic);
		const previous = [...rec.cells.subs.get('viewer').keys()];
		const subscribe = server.platform.subscribe;
		server.platform.subscribe = (ws, name) => {
			if (name.startsWith('__smoothcell:')) throw Error('placement refused');
			return subscribe.call(server.platform, ws, name);
		};
		try {
			await expect(room.__smoothSync(ctx(replacement, 'viewer'))).rejects.toThrow('placement refused');
		} finally { server.platform.subscribe = subscribe; }
		expect(rec.cells.bounds.get('viewer')?.ws).toBe(viewer.native);
		expect([...rec.cells.subs.get('viewer').keys()]).toEqual(previous);
		expect(rec.closeMembers.get(viewer.native)?.keys.has('viewer')).toBe(true);
		close(viewer.native, { platform: server.platform });
		expect(rec.cells.bounds.has('viewer')).toBe(false);
		expect(rec.registry.get('member')).toBe(replacement.native);
	});

	it('drains every identity and room before surfacing a failed cell removal', async () => {
		const room = live.smooth({
			topic: (_, id) => 'depart:' + id, topicArgs: 1, tickMs: 16, initial: { x: 1, y: 1 }, apply: state => state,
			interest: { cells: true, radius: 2, cell: 10, position: state => state }
		});
		const departing = await connect(), survivor = await connect();
		const join = (client, id, name) => room.__smoothSync({ ws: client.native, platform: server.platform, user: { id } }, name);
		await join(departing, 'first', 'active');
		await join(departing, 'second', 'active');
		await join(survivor, 'kept', 'active');
		await join(departing, 'third', 'empty');
		const rec = _smoothTopics.get('depart:active');
		await until(() => rec.cells.entityCell.size === 3 && _smoothTopics.get('depart:empty').cells.entityCell.size === 1);
		const failure = new Error('removal failed');
		const deliveries = [];
		const publish = server.platform.publishWire;
		server.platform.publishWire = (topic, event, data, ...rest) => {
			if (event === 'remove') {
				deliveries.push(data.key);
				if (deliveries.length === 1) throw failure;
			}
			return publish.call(server.platform, topic, event, data, ...rest);
		};
		try {
			expect(() => close(departing.native, { platform: server.platform })).toThrow(failure);
			expect(deliveries).toEqual(['first', 'second', 'third']);
			expect(_smoothTopics.has('depart:empty')).toBe(false);
			expect(rec.closeMembers.has(departing.native)).toBe(false);
			expect(rec.authority.catalog().map(row => row.key)).toEqual(['kept']);
			for (const map of [rec.registry, rec.cells.bounds, rec.cells.subs, rec.cells.entityCell, rec.cells.entityEntry]) {
				expect([...map.keys()]).toEqual(['kept']);
			}
		} finally { server.platform.publishWire = publish; }
	});

	it('relays one leave when the socket closes between a remote reply and registry commit', async () => {
		let handlers;
		const client = await connect(), relayLeave = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null, relayLeave,
			onMessage(value) { handlers = value; },
			requestSync(wire, identity, origin, corr) {
				handlers.onSyncReply(wire, corr, { ack: 0, states: [] }, '1');
				close(client.native, { platform: server.platform });
			}
		};
		const value = live.smooth({ topic, initial: {}, apply: state => state });
		const ctx = { ws: client.native, platform: server.platform, user: { id: 'early' } };
		await expect(value.__smoothSync(ctx)).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
		expect(relayLeave.mock.calls).toEqual([[wireTopic, 'early', 'edge']]);
		expect(_smoothTopics.has(topic)).toBe(false);
	});

	it.each([false, true])('releases all forwarded identities registered on a single socket (throwing relay %s)', async fail => {
		let handlers;
		const client = await connect(), relayLeave = vi.fn();
		const failure = new Error('leave failed');
		if (fail) relayLeave.mockImplementationOnce(() => { throw failure; });
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null, relayLeave,
			onMessage(value) { handlers = value; },
			requestSync(wire, identity, origin, corr) { handlers.onSyncReply(wire, corr, { ack: 0, states: [] }, '1'); }
		};
		const value = live.smooth({ topic, initial: {}, apply: state => state });
		for (const id of ['one', 'two']) await value.__smoothSync({ ws: client.native, platform: server.platform, user: { id } });
		const disconnect = () => close(client.native, { platform: server.platform });
		if (fail) expect(disconnect).toThrow(failure);
		else disconnect();
		expect(relayLeave.mock.calls).toEqual([[wireTopic, 'one', 'edge'], [wireTopic, 'two', 'edge']]);
		expect(_smoothTopics.has(topic)).toBe(false);
	});

	it('rolls back overlapping detached joins once if the socket closes during reload', async () => {
		const client = await connect(), relayLeave = vi.fn(), requestSync = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null,
			relayLeave, requestSync, onMessage() {}
		};
		const value = live.smooth({ topic, initial: {}, apply: state => state });
		const ctx = { ws: client.native, platform: server.platform, user: { id: 'parked' } };
		const settled = Promise.allSettled([value.__smoothSync(ctx), value.__smoothSync(ctx)]);
		await until(() => requestSync.mock.calls.length === 2);
		_smoothDropForReload();
		close(client.native, { platform: server.platform });
		expect((await settled).map(outcome => outcome.reason.code)).toEqual(['UNAVAILABLE', 'UNAVAILABLE']);
		expect(relayLeave.mock.calls).toEqual([[wireTopic, 'parked', 'edge']]);
	});

	it('relays one leave when a failed reply resumes before a closed same-identity join', async () => {
		let handlers;
		const relayLeave = vi.fn(), requestSync = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null,
			relayLeave, requestSync, onMessage(value) { handlers = value; }
		};
		const value = live.smooth({ topic, initial: {}, apply: state => state, wire: { state: {
			pack() { throw Error('packing refused'); }, unpack: state => state
		} } });
		const closing = await connect(), refused = await connect();
		const join = client => value.__smoothSync({ ws: client.native, platform: server.platform, user: { id: 'shared' } });
		const settled = Promise.allSettled([join(closing), join(refused)]);
		await until(() => requestSync.mock.calls.length === 2);
		const corr = requestSync.mock.calls[1][3];
		handlers.onSyncReply(wireTopic, corr, { ack: 0, states: [{ key: 'shared', state: {} }] }, '1');
		close(closing.native, { platform: server.platform });
		const [closed, failed] = await settled;
		expect(closed.reason.code).toBe('CONNECTION_CLOSED');
		expect(failed.reason.message).toContain('packing refused');
		expect(relayLeave.mock.calls).toEqual([[wireTopic, 'shared', 'edge']]);
		expect(_smoothTopics.has(topic)).toBe(false);
	});

	for (const sameIdentity of [false, true]) {
	it(`settles only the closing non-owner join (same identity: ${sameIdentity})`, async () => {
		let handlers;
		const requests = [], relayLeave = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null, relayLeave,
			onMessage(value) { handlers = value; },
			requestSync(wire, identity, origin, corr) { requests.push({ wire, identity, corr }); }
		};
		const name = shape({ x: 0, y: 0 });
		const closing = await connect(), remaining = await connect();
		if (sameIdentity) { closing.native.getUserData().id = 'shared-pending'; remaining.native.getUserData().id = 'shared-pending'; }
		closing.ws.send(JSON.stringify({ rpc: name + '/sync', id: 'closing-sync', args: [] }));
		await until(() => requests.length === 1);
		const pending = rpc(remaining, name + '/sync');
		await until(() => requests.length === 2);
		const rec = _smoothTopics.get(topic);
		const closed = new Promise(resolve => closing.ws.addEventListener('close', resolve, { once: true }));
		closing.ws.close(); await closed;
		await until(() => rec.pendingSync.size === 1);
		expect(relayLeave).toHaveBeenCalledTimes(sameIdentity ? 0 : 1);
		expect(_smoothTopics.get(topic)).toBe(rec);
		expect(rec.pendingSync.size).toBe(1);
		const request = requests[1];
		handlers.onSyncReply(request.wire, request.corr, { ack: 0, states: [] }, '1');
		expect((await pending).ok).toBe(true);
		expect(rec.registry.get(request.identity)).toBe(remaining.native);
		if (!sameIdentity) expect(relayLeave.mock.calls[0][1]).toBe(requests[0].identity);
	});

	}
	for (const clustered of [false, true]) {
		it('rolls back throwing wire packing without taking an existing entity (clustered: ' + clustered + ')', async () => {
			if (clustered) server.platform.smooth = { ownershipVersion: 1, renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }), acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }), releaseOwner() {} };
			let fail = true;
			const name = shape({ x: 0, y: 0 }, { tickMs: 60000, wire: { state: {
				pack(state) { if (fail) throw Error('packing refused'); return state; }, unpack: state => state
			} } });
			const accepted = await connect(); accepted.native.getUserData().id = 'shared-pack';
			expect((await rpc(accepted, name + '/sync')).ok).toBe(false);
			expect(accepted.native.isSubscribed(wireTopic)).toBe(false);
			expect(_smoothTopics.has(topic)).toBe(false);
			fail = false; expect((await rpc(accepted, name + '/sync')).ok).toBe(true);
			await rpc(accepted, name + '/command', [[{ id: 1, cmd: { dx: 2 } }]]);
			const rec = _smoothTopics.get(topic), entity = rec.authority.get('shared-pack');
			const queue = entity.queue.slice();
			fail = true;
			expect((await rpc(accepted, name + '/sync')).ok).toBe(false);
			expect(accepted.native.isSubscribed(wireTopic)).toBe(true);
			const refused = await connect(); refused.native.getUserData().id = 'shared-pack';
			expect((await rpc(refused, name + '/sync')).ok).toBe(false);
			expect(refused.native.isSubscribed(wireTopic)).toBe(false);
			expect(rec.authority.get('shared-pack')).toBe(entity);
			expect(entity.ws).toBe(accepted.native);
			expect(entity.queue).toEqual(queue);
			if (clustered) expect(rec.registry.get('shared-pack')).toBe(accepted.native);
		});
	}
	it('releases a rejected non-owner reply without dropping an accepted same-identity subscriber', async () => {
		let handlers, fail = true;
		const relayLeave = vi.fn();
		server.platform.smooth = {
			ownershipVersion: 1, renewOwner: async () => null, releaseOwner() {}, instanceId: 'edge', acquireOwner: async () => null, relayLeave,
			onMessage(value) { handlers = value; },
			requestSync(wire, identity, origin, corr) {
				queueMicrotask(() => handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key: identity, state: { x: 0, y: 0 } }] }, '1'));
			}
		};
		const name = shape({ x: 0, y: 0 }, { wire: { state: {
			pack(state) { if (fail) throw Error('packing refused'); return state; }, unpack: state => state
		} } });
		const accepted = await connect(); accepted.native.getUserData().id = 'shared-pack';
		expect((await rpc(accepted, name + '/sync')).ok).toBe(false);
		expect(accepted.native.isSubscribed(wireTopic)).toBe(false);
		expect(_smoothTopics.has(topic)).toBe(false);
		expect(relayLeave).toHaveBeenCalledTimes(1);
		fail = false; expect((await rpc(accepted, name + '/sync')).ok).toBe(true);
		const rec = _smoothTopics.get(topic);
		fail = true;
		const refused = await connect(); refused.native.getUserData().id = 'shared-pack';
		expect((await rpc(refused, name + '/sync')).ok).toBe(false);
		expect(refused.native.isSubscribed(wireTopic)).toBe(false);
		expect(rec.registry.get('shared-pack')).toBe(accepted.native);
		expect(rec.joiningSockets).toBeNull();
		expect(relayLeave).toHaveBeenCalledTimes(1);
		fail = false;
		handlers.onBroadcast(wireTopic, 'update', { key: 'shared-pack', data: { x: 7, y: 0 } }, undefined, 1, 'owner', '1');
		handlers.onBroadcast(wireTopic, 'update', { key: 'shared-pack', data: { x: 8, y: 0 } }, 'shared-pack', 2, 'owner', '1');
		await Promise.all([rpc(accepted, pingPath), rpc(refused, pingPath)]);
		expect(updates(accepted).map(frame => frame.data.data.x)).toEqual([7]);
		expect(updates(refused)).toEqual([]);
	});

	it.each(['single', 'owner', 'forwarder'])('syncs past an unpackable peer state (%s)', async mode => {
		const initial = key => ({ x: 0, y: 0, label: key });
		if (mode === 'owner') {
			server.platform.smooth = {
				ownershipVersion: 1, renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
				acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }), releaseOwner() {}
			};
		} else if (mode === 'forwarder') {
			let handlers;
			server.platform.smooth = {
				ownershipVersion: 1, acquireOwner: async () => null, renewOwner: async () => null,
				instanceId: 'edge', onMessage(value) { handlers = value; }, releaseOwner() {}, relayLeave() {},
				requestSync(wire, identity, _origin, corr) {
					const states = [...new Set(['calibration', 'scout', identity])].map(key => ({ key, state: initial(key) }));
					queueMicrotask(() => handlers.onSyncReply(wire, corr, { ack: 0, states }, '1'));
				}
			};
		}

		let failPeer = false;
		const failure = Error('application codec temporarily unavailable');
		const name = shape(initial, {
			tickMs: 60000,
			interest: { radius: 32, cell: 16, position: state => state },
			wire: { state: {
				pack(state) {
					if (failPeer && state.label === 'calibration') throw failure;
					return [state.x, state.y];
				},
				unpack: ([x, y]) => ({ x, y })
			} }
		});
		const join = async (id) => {
			const client = await connect();
			client.native.getUserData().id = id;
			return client;
		};
		const peer = await join('calibration');
		expect((await rpc(peer, name + '/sync')).ok).toBe(true);
		const scout = await join('scout');
		expect((await rpc(scout, name + '/sync')).ok).toBe(true);
		failPeer = true;
		const report = vi.fn();
		onError(report);
		try {
			const observer = await join('observer');
			const reply = await rpc(observer, name + '/sync');
			expect(reply.ok).toBe(true);
			expect(reply.data.states).toEqual([
				{ key: 'scout', state: [0, 0] },
				{ key: 'observer', state: [0, 0] }
			]);
			expect(observer.native.isSubscribed(wireTopic)).toBe(true);
			expect(report).toHaveBeenCalledExactlyOnceWith(topic, failure);
			expect((await rpc(peer, name + '/sync')).ok).toBe(false);
			expect(peer.native.isSubscribed(wireTopic)).toBe(true);
			failPeer = false;
			const recovered = await rpc(observer, name + '/sync');
			expect(recovered.ok).toBe(true);
			expect(recovered.data.states.map(({ key }) => key)).toEqual(['calibration', 'scout', 'observer']);
		} finally {
			onError(null);
		}
	});

	it('packs each visible state once before accepting a single-instance sync', async () => {
		let calls = 0;
		let callsAtReply;
		const send = server.platform.send.bind(server.platform);
		server.platform.send = (ws, topic, event, data) => {
			if (topic === '__rpc') callsAtReply = calls;
			return send(ws, topic, event, data);
		};
		const name = shape({ x: 0, y: 0 }, { wire: { state: {
			pack(state) { calls++; return state; }, unpack: state => state
		} } });
		const peer = await connect();
		const result = await rpc(peer, name + '/sync');
		expect(result.ok).toBe(true);
		expect(result.data.states).toHaveLength(1);
		expect(callsAtReply).toBe(1);
	});

	for (const failure of ['synchronous throw', 'async rejection', 'throwing then getter']) {
		it('rolls back adapter admission failure: ' + failure, async () => {
			const name = shape({ x: 0, y: 0 });
			const peer = await connect();
			const subscribe = server.platform.subscribe.bind(server.platform);
			server.platform.subscribe = (ws, topic) => {
				subscribe(ws, topic);
				if (failure === 'synchronous throw') throw Error('admission failed');
				if (failure === 'async rejection') return Promise.reject(Error('admission failed'));
				return { get then() { throw Error('admission failed'); } };
			};
			expect((await rpc(peer, name + '/sync')).ok).toBe(false);
			expect(peer.native.isSubscribed(wireTopic)).toBe(false);
			expect(_smoothTopics.has(topic)).toBe(false);
			server.platform.subscribe = subscribe;
			expect((await rpc(peer, name + '/sync')).ok).toBe(true);
		});
	}

});
