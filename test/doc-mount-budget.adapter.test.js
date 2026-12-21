import { afterEach, expect, it } from 'vitest';
import * as Y from 'yjs';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect as connectClient } from 'svelte-adapter-uws/client';
import { createCrdtChannel } from 'svelte-adapter-uws/plugins/crdt/channel';
import { __rpc } from '../src/client.js';
import { live, realtime, __register, _prepareHmr, _resetCrdt, _resetLifecycle } from '../src/server.js';
import { _crdtDecls } from '../src/server/crdt.js';

let server, record;
let id = 0;
const sockets = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for document mount boundary');
		await sleep(1);
	}
}
async function connect() {
	const socket = new WebSocket(server.wsUrl);
	const calls = new Map();
	socket.addEventListener('message', event => {
		const frame = JSON.parse(String(event.data));
		if (frame.topic !== '__rpc') return;
		const pending = calls.get(frame.event);
		if (pending) {
			calls.delete(frame.event);
			clearTimeout(pending.timer);
			pending.resolve(frame.data);
		}
	});
	sockets.push(socket);
	await until(() => socket.readyState === WebSocket.OPEN);
	return { socket, calls };
}
async function setup(guard = () => true, open = connect, afterClose) {
	_resetLifecycle();
	const board = live.doc({ topic: (_ctx, room) => 'mount-board:' + room, guard, persistOnEmpty: false });
	const close = afterClose ? live.volatile(async (ctx, ...args) => {
		await board.__docClose(ctx, ...args);
		afterClose();
	}) : board.__docClose;
	for (const [suffix, handler] of [['sync', board.__docSync], ['update', board.__docUpdate], ['close', close]]) {
		__register('mount-budget/' + suffix, live.public(handler));
	}
	server = await createTestServer({ handler: realtime() });
	return open();
}
async function call(peer, suffix, room, mountId) {
	const requestId = 'mount-check-' + id++;
	const result = await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			peer.calls.delete(requestId);
			reject(new Error('Timed out waiting for document mount reply ' + requestId));
		}, 3000);
		peer.calls.set(requestId, { resolve, timer });
		try {
			peer.socket.send(JSON.stringify({ rpc: 'mount-budget/' + suffix, id: requestId,
				args: suffix === 'sync' ? [room, [], mountId] : [room, mountId] }));
		} catch (error) {
			clearTimeout(timer);
			peer.calls.delete(requestId);
			reject(error);
		}
	});
	if (!record) record = [..._crdtDecls.values()][0];
	return result;
}
function gateSubscriptions() {
	const subscribe = server.platform.subscribe;
	const pending = [];
	server.platform.subscribe = function (...args) {
		return new Promise(resolve => { pending.push(() => resolve(subscribe.apply(this, args))); });
	};
	return {
		pending,
		release() { server.platform.subscribe = subscribe; for (const resolve of pending.splice(0)) resolve(); }
	};
}
afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = undefined;
	record = undefined;
	_resetCrdt();
	_prepareHmr();
});

it('bounds distinct document mounts while re-sync and other connections remain usable', async () => {
	const peer = await setup();
	for (let mount = 1; mount <= 128; mount++) expect((await call(peer, 'sync', 'one', mount)).ok).toBe(true);
	expect(await call(peer, 'sync', 'one', 129)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	expect((await call(peer, 'sync', 'one', 128)).ok).toBe(true);
	const other = await connect();
	expect((await call(other, 'sync', 'one', 1)).ok).toBe(true);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(2);
	expect((await call(other, 'close', 'one', 1)).ok).toBe(true);
	expect((await call(peer, 'close', 'one', 1)).ok).toBe(true);
	expect((await call(peer, 'sync', 'one', 129)).ok).toBe(true);
	// Repeated close cannot manufacture another mount slot.
	expect((await call(peer, 'close', 'one', 1)).ok).toBe(true);
	expect(await call(peer, 'sync', 'one', 130)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	for (let mount = 2; mount <= 129; mount++) expect((await call(peer, 'close', 'one', mount)).ok).toBe(true);
	expect(record.authority.has('mount-board:one')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(0);
});

it('concurrent syncs cannot overbook the last per-document mount slot', async () => {
	const peer = await setup();
	for (let mount = 1; mount <= 127; mount++) expect((await call(peer, 'sync', 'one', mount)).ok).toBe(true);
	const gate = gateSubscriptions();
	const refused = [];
	const waiting = Array.from({ length: 8 }, (_, index) => call(peer, 'sync', 'one', 128 + index).then(reply => {
		if (!reply.ok) refused.push(reply);
		return reply;
	}));
	let attempts;
	try {
		await until(() => gate.pending.length + refused.length === 8);
		expect(gate.pending).toHaveLength(1);
		expect(refused.map(reply => reply.code)).toEqual(Array(7).fill('RATE_LIMITED'));
	} finally { gate.release(); attempts = await Promise.all(waiting); }
	expect(attempts.filter(reply => reply.ok)).toHaveLength(1);
	expect(attempts.filter(reply => reply.code === 'RATE_LIMITED')).toHaveLength(7);
	const admitted = 128 + attempts.findIndex(reply => reply.ok);
	for (let mount = 1; mount <= 127; mount++) await call(peer, 'close', 'one', mount);
	await call(peer, 'close', 'one', admitted);
	expect(record.authority.has('mount-board:one')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(0);
});

it('a read-only sync invalidates pending writes before its excess mount is refused', async () => {
	let mode = 'allow', pending;
	const peer = await setup(() => {
		if (mode === 'wait') return new Promise(resolve => { pending = resolve; });
		return { read: true, write: mode !== 'readonly' };
	});
	for (let mount = 1; mount <= 128; mount++) expect((await call(peer, 'sync', 'one', mount)).ok).toBe(true);
	const draft = new Y.Doc(), replica = new Y.Doc();
	try {
		draft.getMap('root').set('stale', 1);
		mode = 'wait';
		const older = call(peer, 'update', 'one', Array.from(Y.encodeStateAsUpdate(draft)));
		await until(() => pending);
		mode = 'readonly';
		expect(await call(peer, 'sync', 'one', 129)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		pending({ read: true, write: true });
		await older;
		mode = 'allow';
		const result = await call(peer, 'sync', 'one', 1);
		expect(result.ok).toBe(true);
		Y.applyUpdate(replica, Buffer.from(result.data.diff, 'base64'));
		expect(replica.getMap('root').toJSON()).toEqual({});
	} finally { draft.destroy(); replica.destroy(); }
});

it('counts duplicate pending mount IDs once at capacity and retires both claims', async () => {
	const peer = await setup();
	for (let mount = 1; mount <= 127; mount++) expect((await call(peer, 'sync', 'one', mount)).ok).toBe(true);
	const gate = gateSubscriptions(), refused = [];
	const waiting = [128, 128, 129].map(mount => call(peer, 'sync', 'one', mount).then(reply => {
		if (!reply.ok) refused.push(reply);
		return reply;
	}));
	let attempts;
	try {
		await until(() => gate.pending.length + refused.length === 3);
		expect(gate.pending).toHaveLength(2);
		expect(refused.map(reply => reply.code)).toEqual(['RATE_LIMITED']);
	} finally { gate.release(); attempts = await Promise.all(waiting); }
	expect(attempts.filter(reply => reply.ok)).toHaveLength(2);
	for (let mount = 1; mount <= 128; mount++) await call(peer, 'close', 'one', mount);
	expect(record.authority.has('mount-board:one')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(0);
});

it('a cancelled pending mount keeps its budget until the admission work settles', async () => {
	const peer = await setup();
	for (let mount = 1; mount <= 127; mount++) expect((await call(peer, 'sync', 'one', mount)).ok).toBe(true);
	const gate = gateSubscriptions();
	const pending = call(peer, 'sync', 'one', 128);
	try {
		await until(() => gate.pending.length === 1);
		await call(peer, 'close', 'one', 128);
		expect(await call(peer, 'sync', 'one', 129)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	} finally { gate.release(); }
	expect(await pending).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	expect((await call(peer, 'sync', 'one', 129)).ok).toBe(true);
	for (let mount = 1; mount <= 127; mount++) await call(peer, 'close', 'one', mount);
	await call(peer, 'close', 'one', 129);
	expect(record.authority.has('mount-board:one')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(0);
});

it('cancels only matching in-flight guards and leaves a new sync with the same ID usable', async () => {
	const waiting = [];
	let pause = true;
	const peer = await setup(() => pause ? new Promise(resolve => waiting.push(resolve)) : true);
	const other = await connect();
	const first = call(peer, 'sync', 'one', 7);
	const duplicate = call(peer, 'sync', 'one', 7);
	const neighbor = call(peer, 'sync', 'two', 7);
	const separate = call(other, 'sync', 'one', 7);
	const sibling = call(peer, 'sync', 'one', 8);
	try {
		await until(() => waiting.length === 5);
		expect((await call(peer, 'close', 'one', 7)).ok).toBe(true);
		expect((await call(peer, 'close', 'one', 9)).ok).toBe(true);
		pause = false;
		expect((await call(peer, 'sync', 'one', 7)).ok).toBe(true);
		expect((await call(peer, 'sync', 'one', 9)).ok).toBe(true);
	} finally {
		pause = false;
		for (const resolve of waiting) resolve(true);
	}
	const replies = await Promise.all([first, duplicate, neighbor, separate, sibling]);
	for (const reply of replies.slice(0, 2)) expect(reply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	for (const reply of replies.slice(2)) expect(reply.ok).toBe(true);
	for (const mount of [8, 9]) await call(peer, 'close', 'one', mount);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(2);
	await call(peer, 'close', 'one', 7);
	await call(other, 'close', 'one', 7);
	await call(peer, 'close', 'two', 7);
	expect(server.platform.subscribers('__crdt:mount-board:one')).toBe(0);
	expect(server.platform.subscribers('__crdt:mount-board:two')).toBe(0);
});

it.for(['before claim', 'after claim'])(
	'releases document mounts when a channel is destroyed during sync (%s)', async (order, context) => {
		let waitAtGuard;
		let handled = 0;
		const conn = await setup(() => {
			const wait = waitAtGuard;
			waitAtGuard = undefined;
			return wait ? wait() : true;
		}, () => connectClient({ url: server.wsUrl }), () => { handled++; });
		const room = 'mid-sync';
		const name = 'mount-board:' + room;
		const topic = '__crdt:' + name;
		const sync = __rpc('mount-budget/sync');
		const update = __rpc('mount-budget/update');
		const close = __rpc('mount-budget/close');
		function mount() {
			let reply, mountId;
			const channel = createCrdtChannel({
				reconcileIntervalMs: 0,
				transport: {
					sendUpdate: bytes => update.send(room, bytes, mountId),
					sync: (vector, id) => {
						mountId = id;
						reply = sync(room, vector, id);
						return reply;
					},
					// Match the generated client: close is a reliable one-way send.
					close: id => close.send(room, id)
				}
			});
			return { channel, reply: () => reply };
		}
		function hasAuthority() {
			return [..._crdtDecls.values()].some(entry => entry.authority.has(name));
		}
		const connectionStates = [];
		let stopTracking;
		try {
			await until(() => get(conn.status) === 'open');
			stopTracking = conn.status.subscribe(status => connectionStates.push(status));
			// Older adapters close only after a successful sync. Probe the actual
			// channel on this open connection without sending any server frames.
			let closed = false, finish;
			const probe = createCrdtChannel({ transport: {
				sendUpdate() {},
				sync: () => new Promise(resolve => { finish = resolve; }),
				close: () => { closed = true; }
			} });
			try { await until(() => finish); } finally { probe.destroy(); finish?.(null); }
			if (!closed) context.skip('Installed adapter does not close channels during initial sync');
			const cycles = 129; // One more than the per-document mount limit.
			for (let cycle = 0; cycle < cycles; cycle++) {
				let resumeGuard;
				if (order === 'before claim') waitAtGuard = () => new Promise(resolve => { resumeGuard = () => resolve(true); });
				const subscribe = order === 'after claim' ? gateSubscriptions() : null;
				const { channel, reply } = mount();
				try {
					await until(() => resumeGuard || subscribe?.pending.length === 1);
					expect(hasAuthority()).toBe(order === 'after claim');
					channel.destroy();
					await until(() => handled === cycle + 1);
					resumeGuard?.();
					subscribe?.release();

					// A successful reply would trigger an adapter follow-up close
					// and conceal a server that ignored the first one.
					await expect(reply()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
					expect(channel.synced).toBe(false);
					expect(hasAuthority()).toBe(false);
					expect(server.platform.subscribers(topic)).toBe(0);
				} finally {
					channel.destroy();
					waitAtGuard = undefined;
					resumeGuard?.();
					subscribe?.release();
				}
			}
			const { channel } = mount();
			try {
				await until(() => channel.synced);
				expect(channel.topic).toBe(topic);
				expect(hasAuthority()).toBe(true);
				expect(server.platform.subscribers(topic)).toBe(1);
			} finally {
				channel.destroy();
				await until(() => handled === cycles + 1);
			}
			expect(hasAuthority()).toBe(false);
			expect(server.platform.subscribers(topic)).toBe(0);
			expect(connectionStates).toEqual(['open']);
		} finally {
			stopTracking?.();
			conn.close();
		}
	}, 30000
);

it('bounds aggregate mounts and rolls back rejected new-document reservations', async () => {
	const peer = await setup();
	for (let room = 0; room < 8; room++) {
		for (let mount = 1; mount <= 128 - (room === 7 ? 1 : 0); mount++) {
			expect((await call(peer, 'sync', String(room), mount)).ok).toBe(true);
		}
	}
	const rooms = Array.from({ length: 8 }, (_, index) => 'new-' + index);
	const gate = gateSubscriptions();
	const refused = [];
	const waiting = rooms.map(room => call(peer, 'sync', room, 1).then(reply => {
		if (!reply.ok) refused.push(reply);
		return reply;
	}));
	let attempts;
	try {
		await until(() => gate.pending.length + refused.length === 8);
		expect(gate.pending).toHaveLength(1);
		expect(refused.map(reply => reply.code)).toEqual(Array(7).fill('RATE_LIMITED'));
	} finally { gate.release(); attempts = await Promise.all(waiting); }
	expect(attempts.filter(reply => reply.ok)).toHaveLength(1);
	expect(attempts.filter(reply => reply.code === 'RATE_LIMITED')).toHaveLength(7);
	for (let index = 0; index < rooms.length; index++) {
		expect(record.authority.has('mount-board:' + rooms[index])).toBe(attempts[index].ok);
		expect(server.platform.subscribers('__crdt:mount-board:' + rooms[index])).toBe(attempts[index].ok ? 1 : 0);
	}
	expect((await call(peer, 'sync', '0', 1)).ok).toBe(true);
	expect(await call(peer, 'sync', 'over-budget', 1)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	await call(peer, 'close', '0', 1);
	expect((await call(peer, 'sync', 'freed-budget', 1)).ok).toBe(true);
	const other = await connect();
	expect((await call(other, 'sync', 'over-budget', 1)).ok).toBe(true);
}, 15000);

it('collapses out-of-domain mount IDs to 0 while keeping valid unsigned 32-bit IDs distinct', async () => {
	const peer = await setup();
	// Absent, fractional, negative, huge, and non-numeric mount IDs all collapse
	// to the shared mount 0 rather than occupying separate mount slots.
	for (const raw of [undefined, null, 1.5, -1, 0x100000000, 1e300, '42', {}, -0, 0]) {
		expect((await call(peer, 'sync', 'domain', raw)).ok).toBe(true);
	}
	// Mount 0 is 1 slot; 127 distinct valid u32 mounts (including 0xFFFFFFFF) fill 128.
	for (let mount = 1; mount <= 126; mount++) {
		expect((await call(peer, 'sync', 'domain', mount)).ok).toBe(true);
	}
	expect((await call(peer, 'sync', 'domain', 0xffffffff)).ok).toBe(true);
	expect(await call(peer, 'sync', 'domain', 0xfffffffe)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	// Closing out-of-domain values closes mount 0, freeing that single slot.
	expect((await call(peer, 'close', 'domain', 1.5)).ok).toBe(true);
	expect((await call(peer, 'sync', 'domain', 0xfffffffe)).ok).toBe(true);
	for (let mount = 1; mount <= 126; mount++) expect((await call(peer, 'close', 'domain', mount)).ok).toBe(true);
	expect((await call(peer, 'close', 'domain', 0xffffffff)).ok).toBe(true);
	expect((await call(peer, 'close', 'domain', 0xfffffffe)).ok).toBe(true);
	expect(record.authority.has('mount-board:domain')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:domain')).toBe(0);
});

it('returns authority references and topic subscriptions to baseline after closing a socket at the 1024-mount ceiling', async () => {
	const peer = await setup();
	for (let room = 0; room < 8; room++) {
		for (let mount = 1; mount <= 128; mount++) {
			const mountId = room === 7 && mount === 128 ? 0xffffffff : mount;
			expect((await call(peer, 'sync', 'hc-' + room, mountId)).ok).toBe(true);
		}
	}
	expect(await call(peer, 'sync', 'hc-overflow', 1)).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	for (let room = 0; room < 8; room++) {
		expect(record.authority.has('mount-board:hc-' + room)).toBe(true);
		expect(server.platform.subscribers('__crdt:mount-board:hc-' + room)).toBe(1);
	}
	peer.socket.close();
	await until(() => {
		for (let room = 0; room < 8; room++) {
			if (record.authority.has('mount-board:hc-' + room)) return false;
			if (server.platform.subscribers('__crdt:mount-board:hc-' + room) !== 0) return false;
		}
		return true;
	});
	// A new connection starts from a clean baseline and can acquire the same documents.
	const fresh = await connect();
	expect((await call(fresh, 'sync', 'hc-0', 1)).ok).toBe(true);
	expect((await call(fresh, 'close', 'hc-0', 1)).ok).toBe(true);
	expect(record.authority.has('mount-board:hc-0')).toBe(false);
	expect(server.platform.subscribers('__crdt:mount-board:hc-0')).toBe(0);
}, 15000);
