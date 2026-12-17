// Binary smooth commands against a real adapter: a client that advertised
// `wire.ingress:1` binds a destination with an `ingress-bind` control frame and
// then sends `0x03` frames for it. The bind target is client input, so the route
// invokes only registered Smooth commands. Policy-free local joins can enqueue
// synchronously under the same occupancy limits. Hooks, middleware, guards,
// rate limits and forwarding retain the full JSON fire-and-forget chain.
// Raw sockets exercise the wire framing alongside the shipped clients.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import * as smoothClient from 'svelte-adapter-uws/plugins/smooth/client';
import {
	live, message, createMessage, handleRpc, realtime, close, getIdentityKey, __register, _setSmoothRuntime, _resetSmooth,
	LiveError, setOperationalEventSink, _prepareHmr
} from '../src/server.js';
import { configureRpc } from '../src/server/rpc-admission.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { __events } from '../src/client.js';
import { cellKeys } from '../src/client/smooth-cell-keys.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

const smoothUrl = new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth'));
const { buildBinaryFrame } = await import(new URL('../../runtime/wire.js', smoothUrl).href);
const { encodeSmoothCommandBatch } = await import(new URL('./codec.js', smoothUrl).href);

const REFUSED = 'smooth.command.frame-refused';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, timeout = 5000) {
	const end = Date.now() + timeout;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let server, sockets, events, unsink, serial = 0;

beforeEach(() => {
	sockets = [];
	events = [];
	unsink = setOperationalEventSink((record) => { events.push(record); });
});

afterEach(async () => {
	for (const ws of sockets) { try { ws.close(); } catch { /* already closed */ } }
	await server?.close();
	server = null;
	unsink();
	_resetSmooth();
	_setSmoothRuntime(null);
	live.rateLimits(null);
	live.configurePush(null);
	configureRpc(null);
	resetRuntimeEnv();
	vi.restoreAllMocks();
});

const refusals = () => events.filter((e) => e.event === REFUSED);

/**
 * Start a real adapter test server. `hook` is a message hook, or 'handleRpc'
 * for a hook that hands JSON frames to handleRpc itself with the server platform.
 */
async function start(hook = message, extra = {}, configured = true, messageAdmission = undefined) {
	const messageHook = hook === 'handleRpc'
		? (ws, ctx) => { if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform); }
		: hook;
	const hooks = configured ? realtime({ message: messageHook }) : realtime();
	const handler = {
		...hooks, ...extra,
		open(ws, ctx) {
			hooks.open(ws, ctx);
			return extra.open?.(ws, ctx);
		}
	};
	server = await createTestServer({ handler, messageAdmission });
	_setSmoothRuntime(smooth);
}

/** Declare a smooth export and register its sync and command paths. */
function declare(extra = {}) {
	const name = 'ingress' + ++serial;
	const applied = [];
	const shape = live.smooth({
		topic: (ctx, room) => name + ':' + room,
		topicArgs: 1,
		tickMs: 20,
		initial: { x: 0 },
		apply: (state, cmd) => { applied.push(cmd); return { x: state.x + (cmd.dx || 0) }; },
		...extra
	});
	const sync = name + '/shape/__smooth/sync';
	const command = name + '/shape/__smooth/command';
	__register(sync, shape.__smoothSync, name);
	__register(command, shape.__smoothCommand, name);
	const action = name + '/shape/__smooth/action';
	const center = name + '/shape/__smooth/center';
	__register(action, shape.__smoothAction, name);
	__register(center, shape.__smoothCenter, name);
	return { name, applied, sync, command, action, center };
}

/** A raw WebSocket client that speaks the frames by hand. */
async function connect({ ingress = true } = {}) {
	const ws = new WebSocket(server.wsUrl);
	ws.binaryType = 'arraybuffer';
	sockets.push(ws);
	const json = [];
	ws.addEventListener('message', (e) => {
		if (typeof e.data === 'string') { try { json.push(JSON.parse(e.data)); } catch { /* not JSON */ } }
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	if (ingress) {
		ws.send(JSON.stringify({ type: 'hello', caps: ['wire.ingress:1'] }));
		await until(() => json.some((m) => m.type === 'ingress-ok'), 'ingress-ok');
	}
	let seq = 0;
	return {
		ws,
		json,
		async rpc(path, args = []) {
			const id = 'r' + ++seq;
			ws.send(JSON.stringify({ rpc: path, id, args }));
			return (await until(() => json.find((m) => m.topic === '__rpc' && m.event === id), 'the reply to ' + path)).data;
		},
		fire(path, args = []) {
			ws.send(JSON.stringify({ rpc: path, args }));
		},
		async bind(id, target, kind = 'smooth.command:1', expected = 'ingress-bound') {
			ws.send(JSON.stringify({ type: 'ingress-bind', id, kind, target }));
			const answer = await until(() => json.find(m =>
				(m.type === 'ingress-bound' || m.type === 'ingress-refused') && m.id === id), expected + ' ' + id);
			expect(answer.type).toBe(expected);
		},
		command(id, batch) {
			ws.send(buildBinaryFrame(1, id, ++seq, encodeSmoothCommandBatch(batch)));
		}
	};
}

it.each([
	['signed-in', { id: '', user_id: 0 }, '0'],
	['guest', {}, undefined]
])('uses the same entity key in the guard and close hook for a %s connection', async (_label, user, expected) => {
	let guardKey, closeKey;
	live.configurePush({ identify: () => null });
	await start(message, {
		upgrade: () => ({ ...user }),
		close: (ws, ctx) => {
			closeKey = getIdentityKey(ws);
			close(ws, ctx);
		}
	});
	const shape = declare({ guard(ctx) { guardKey = getIdentityKey(ctx); } });
	const c = await connect({ ingress: false });
	const reply = await c.rpc(shape.sync, ['r1']);
	expect(reply.ok).toBe(true);
	expect(reply.data.you).toEqual(expect.any(String));
	expect(reply.data.you).toBe(guardKey);
	expect(reply.data.states).toEqual([{ key: guardKey, state: { x: 0 } }]);
	if (expected !== undefined) expect(guardKey).toBe(expected);
	c.ws.close();
	expect(await until(() => closeKey, 'the close hook identity')).toBe(guardKey);
});

it.each(['forward', 'drop', 'custom'])('uses only the mounted message policy with a wrapped open (%s)', async mode => {
	const seen = [];
	const hooks = realtime();
	const fixed = createMessage({ beforeExecute(_ws, path) { seen.push(path); } });
	const mounted = mode === 'custom' ? (ws, ctx) => fixed(ws, ctx) : fixed;
	let attested;
	server = await createTestServer({ handler: {
		...hooks, message: mounted,
		open(ws, ctx) {
			attested = ctx.message;
			hooks.open(ws, mode === 'drop' ? { platform: ctx.platform } : ctx);
		}
	} });
	_setSmoothRuntime(smooth);
	const shape = declare();
	const client = await connect();
	expect(attested).toBe(mounted);
	const view = crypto.randomUUID();
	const offer = { __smoothView: view, commandIngress: 2 };
	const snapshot = await client.rpc(shape.sync, ['a', offer]);
	expect(snapshot.ok).toBe(true);
	if (mode === 'forward') {
		expect(snapshot.data.commandIngress).toBe(typeof smooth.CMD_OP_ACTION === 'number' ? 2 : 1);
		await client.bind(1, { path: shape.command, room: ['a'], view });
		client.command(1, [{ id: 1, cmd: { dx: 4 } }]);
	} else {
		expect(snapshot.data).not.toHaveProperty('commandIngress');
		const target = { path: shape.command, room: ['a'], view, binding: crypto.randomUUID() };
		for (const version of [1, 2]) {
			client.ws.send(JSON.stringify({ type: 'ingress-bind', id: version, kind: 'smooth.command:' + version, target }));
		}
		client.fire(shape.command, ['a', [{ id: 1, cmd: { dx: 4 } }], offer]);
	}
	await until(() => shape.applied.length, 'the command');
	expect(shape.applied).toEqual([{ dx: 4 }]);
	expect(seen).toEqual([shape.sync, shape.command]);
	if (mode !== 'forward') {
		// The command was applied on the server. Its earlier bind refusal
		// may still be in the socket's receive queue.
		await until(() => client.json.some(m => m.type === 'ingress-refused' && m.id === 1), 'the bind refusal');
		expect(client.json.filter(m => m.type === 'ingress-bound')).toEqual([]);
	}
});

it('syncs a peer that comes to rest during cell admission and removes it on departure', async () => {
	let conn, channel, reply, delayed = false, waiting = false, release;
	const gate = new Promise(resolve => { release = resolve; });
	try {
		await start(message, {
			async subscribe(_ws, topic) {
				if (delayed && topic.startsWith(smooth.CELL_TOPIC_PREFIX)) {
					waiting = true;
					await gate;
				}
				return true;
			}
		}, false);
		const initial = { x: 5, y: 5 };
		const apply = (state, cmd) => ({ ...state, ...cmd });
		const shape = declare({
			initial, apply,
			interest: { cells: true, radius: 50, cell: 100, position: state => state, sleepKey: state => state.revision }
		});
		const author = await connect({ ingress: false });
		const key = (await author.rpc(shape.sync, ['r1'])).data.you;
		const { connect: connectAdapter } = await import('svelte-adapter-uws/client');
		const { __rpc } = await import('../src/client.js');
		conn = connectAdapter({ url: server.wsUrl });
		const sync = __rpc(shape.sync);
		delayed = true;
		// Resolve room entity ids the way the shipped client does.
		const keys = cellKeys(__events, () => channel?.resync());
		channel = smoothClient.createSmoothChannel({
			initial, apply, resolveEntityKey: keys.resolveEntityKey,
			transport: { sendCommand() {}, async sync() { reply = await sync('r1'); keys.sync(reply); return reply; } }
		});
		await until(() => waiting, 'cell hook');
		author.fire(shape.command, ['r1', [{ id: 1, cmd: { x: 33, revision: 1 } }]]);
		await until(() => author.json.some(frame => frame.event === 'ack' && frame.data.id === 1), 'final position');
		release();
		await until(() => channel.self, 'viewer sync');
		expect(reply.states.find(row => row.key === key).state.x).toBe(33);
		expect(channel.stats(performance.now()).remoteCount).toBe(1);
		author.ws.close();
		await until(() => channel.stats(performance.now()).remoteCount === 0, 'peer departure');
	} finally {
		release();
		channel?.destroy();
		conn?.close();
	}
}, 20000);

// The test plays the owner on the edge, so both paths end at the real client.
it.each([false, true])('removes resting peers the client met on a camera move when they leave or move away (edge=%s)', async edge => {
	let conn, channel, relay;
	try {
		await start(message, {}, false);
		const initial = { x: 5, y: 5, revision: 0 };
		const apply = (state, cmd) => ({ ...state, ...cmd });
		const shape = declare({
			initial, apply, interest: {
				cells: true, radius: 50, cell: 100, position: state => state, sleepKey: state => state.revision,
				observer: key => key.startsWith('camera')
			}
		});
		const name = shape.name + ':r1';
		const peers = [];
		if (edge) {
			let handlers, seq = 0;
			server.platform.smooth = {
				ownershipVersion: 1, instanceId: 'edge', onMessage(h) { handlers = h; },
				async acquireOwner() { return null; }, async renewOwner() { return null; }, async releaseOwner() { return true; },
				relayLeave() {}, relayCommand() {},
				requestSync(topic, _key, _origin, id) {
					queueMicrotask(() => handlers.onSyncReply(topic, id, { ack: 0, states: [] }, '1'));
				}
			};
			relay = (cell, event, data) => handlers.onBroadcast(smooth.CELL_TOPIC_PREFIX + name + '#' + cell, event, data, undefined, ++seq, 'owner', '1');
			peers.push('p0', 'p1', 'p2');
		} else for (let i = 0; i < 3; i++) {
			const peer = await connect({ ingress: false });
			peers.push((await peer.rpc(shape.sync, ['r1'])).data.you);
			sockets[i].peer = peer;
		}
		const { connect: connectAdapter } = await import('svelte-adapter-uws/client');
		const { __rpc } = await import('../src/client.js');
		conn = connectAdapter({ url: server.wsUrl });
		const sync = __rpc(shape.sync), center = __rpc(shape.center);
		const keys = cellKeys(__events, () => channel?.resync());
		channel = smoothClient.createSmoothChannel({
			initial, apply, resolveEntityKey: keys.resolveEntityKey,
			transport: { sendCommand() {}, sync: async () => { const basis = await sync('r1'); keys.sync(basis); return basis; } }
		});
		await until(() => channel.self, 'viewer sync');
		const shown = () => {
			const keys = new Set();
			channel.forEachRemote(key => { keys.add(key); });
			return keys;
		};
		for (const [i, key] of peers.entries()) {
			const state = { x: 505 + i, y: 5, revision: 1 };
			if (edge) relay('5,0', 'update', { key, t: Date.now(), data: state });
			else sockets[i].peer.fire(shape.command, ['r1', [{ id: 1, cmd: state }]]);
		}
		await until(() => peers.every(key => _smoothTopics.get(name).cells.sleepers.get(key) === '5,0'), 'resting peers');
		await center('r1', { x: 505, y: 5 });
		await until(() => peers.every(key => shown().has(key)), 'first sight');
		// One leaves the room, one jumps to a cell this viewer does not see.
		if (edge) {
			const [left, jumped] = peers;
			const t = Date.now();
			relay('5,0', 'update', { key: left, t, data: { x: 505, y: 5, revision: 1 } });
			relay('5,0', 'remove', { key: left });
			relay('5,0', 'update', { key: jumped, t, data: { x: 506, y: 5, revision: 1 } });
			relay('20,0', 'update', { key: jumped, t, data: { x: 2005, y: 5, revision: 2 } });
			relay('5,0', 'remove', { key: jumped });
		} else {
			sockets[0].close();
			sockets[1].peer.fire(shape.command, ['r1', [{ id: 2, cmd: { x: 2005, revision: 2 } }]]);
		}
		await until(() => !shown().has(peers[0]) && !shown().has(peers[1]), 'departures');
		expect(shown().has(peers[2])).toBe(true);
	} finally {
		channel?.destroy();
		conn?.close();
	}
}, 20000);

it.each([1, 3])('aligns edge catch-up frames to the owner clock under 300 ms skew (peers=%d)', async count => {
	let conn, channel, reply;
	const skewMs = 300;
	const ownerNow = () => Date.now() - skewMs;
	try {
		await start(message, {}, false);
		const initial = { x: 5, y: 5, revision: 0 };
		const apply = (state, cmd) => ({ ...state, ...cmd });
		const shape = declare({
			initial, apply, interest: {
				cells: true, radius: 50, cell: 100, position: state => state, sleepKey: state => state.revision,
				observer: key => key.startsWith('camera')
			}
		});
		const name = shape.name + ':r1';
		let handlers, seq = 0;
		server.platform.smooth = {
			ownershipVersion: 1, instanceId: 'edge', onMessage(h) { handlers = h; },
			async acquireOwner() { return null; }, async renewOwner() { return null; }, async releaseOwner() { return true; },
			relayLeave() {}, relayCommand() {},
			requestSync(topic, _key, _origin, id) {
				queueMicrotask(() => handlers.onSyncReply(topic, id, { ack: 0, states: [], t: ownerNow() }, '1'));
			}
		};
		const relay = (cell, event, data) => handlers.onBroadcast(
			smooth.CELL_TOPIC_PREFIX + name + '#' + cell, event, data, undefined, ++seq, 'owner', '1'
		);
		const { connect: connectAdapter } = await import('svelte-adapter-uws/client');
		const { __rpc } = await import('../src/client.js');
		conn = connectAdapter({ url: server.wsUrl });
		const sync = __rpc(shape.sync), center = __rpc(shape.center);
		channel = smoothClient.createSmoothChannel({
			initial, apply, mode: 'pull', interpolationMs: 40,
			transport: { sendCommand() {}, async sync() { return reply = await sync('r1'); } }
		});
		await until(() => channel.self, 'viewer sync');
		// Sync reply aligns with the owner's clock rather than the edge's +300 ms clock.
		expect(Math.abs(reply.t - ownerNow())).toBeLessThan(150);
		const peers = Array.from({ length: count }, (_, i) => 'p' + i);
		for (const [i, key] of peers.entries()) {
			relay('5,0', 'update', { key, t: ownerNow(), data: { x: 505 + i, y: 5, revision: 1 } });
		}
		await until(() => peers.every(key => _smoothTopics.get(name).cells.sleepers.get(key) === '5,0'), 'resting peers');
		const posOf = key => {
			channel.sample();
			let found = null;
			channel.forEachRemote((k, x) => { if (k === key) found = x; });
			return found;
		};
		await center('r1', { x: 505, y: 5 });
		await until(() => posOf('p0') !== null, 'first sight');
		expect(posOf('p0')).toBeCloseTo(505, 0);
		// Wake p0 on the owner's clock: with a 300 ms unaligned edge clock,
		// these samples would clamp into the future and p0 would stay frozen at 505 for ~300 ms.
		const wakeAt = Date.now();
		relay('5,0', 'update', { key: 'p0', t: ownerNow(), data: { x: 525, y: 5, revision: null } });
		await sleep(40);
		relay('5,0', 'update', { key: 'p0', t: ownerNow(), data: { x: 545, y: 5, revision: null } });
		await until(() => posOf('p0') > 515, 'smooth wakeup on owner clock', 220);
		expect(Date.now() - wakeAt).toBeLessThan(260);
	} finally {
		channel?.destroy();
		conn?.close();
	}
}, 20000);

it('applies packed frames in order for a joined literal topic on the native adapter', async () => {
	await start();
	const shape = declare({
		topic: 'native-literal', topicArgs: 0,
		wire: { command: { pack: cmd => cmd.dx, unpack: dx => ({ dx }) } }
	});
	const c = await connect();
	expect(await c.rpc(shape.sync)).toMatchObject({ ok: true, data: { commandIngress: 1 } });
	await c.bind(1, { path: shape.command });
	c.command(1, [{ id: 1, cmd: 4 }, { id: 2, cmd: 8 }]);
	c.command(1, [{ id: 3, cmd: 16 }]);
	await until(() => shape.applied.length >= 3, 'three packed commands');
	expect(shape.applied).toEqual([{ dx: 4 }, { dx: 8 }, { dx: 16 }]);
});

describe('the binary command route runs only smooth command handlers', () => {
	it('does not run a plain RPC bound by the three-frame sequence', async () => {
		await start();
		const runs = [];
		__register('probe/effect', live((ctx, ...args) => { runs.push(args); }));
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		// Exactly the bytes of the frame sequence: hello, ingress-bind, then a
		// 0x03 frame for id 1 carrying an empty command batch.
		await c.bind(1, { path: 'probe/effect', room: [] });
		const mark = c.json.length;
		c.ws.send(new Uint8Array([0x03, 0x01, 0x01, 0x00, 0x00]));
		// Frames are handled in order: once a later valid command applies, the
		// refused one has been handled.
		await c.bind(2, { path: shape.command, room: ['r1'] });
		c.command(2, [{ id: 1, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the valid command');
		await sleep(60);
		expect(runs).toEqual([]);
		expect(shape.applied).toEqual([{ dx: 1 }]);
		// No answer of any kind on the wire for the refused frame.
		expect(c.json.slice(mark).filter((m) => m.topic === '__rpc' || (m.type !== undefined && m.type !== 'ingress-bound'))).toEqual([]);
		expect(refusals()).toHaveLength(1);
		expect(refusals()[0].attributes).toMatchObject({ reason: 'handler', refused: 1 });
	});

	const targets = [
		['a plain RPC with leading arguments', () => ({ path: 'probe/effect', room: ['a', 1] }), 'handler'],
		['a path with the command suffix that smooth did not register', () => ({ path: 'probe/x/__smooth/command', room: ['r1'] }), 'handler'],
		['the smooth sync handler', (shape) => ({ path: shape.sync, room: ['r1'] }), 'handler'],
		['a stream', () => ({ path: 'probe/feed', room: [] }), 'handler'],
		['an unknown path', () => ({ path: 'probe/nothing-here', room: [] }), 'handler'],
		['a target without a path', () => ({ room: ['r1'] }), 'target'],
		['a target whose path is not a valid RPC path', () => ({ path: '../probe/effect', room: [] }), 'target'],
		['a target whose room is not an array', (shape) => ({ path: shape.command, room: 'r1' }), 'target'],
		['a target whose room has extra arguments beyond topic arity', (shape) => ({ path: shape.command, room: ['r1', [{ id: 1, cmd: { dx: 99 } }]] }), 'target'],
		['a target whose room is empty for a 1-arg smooth handler', (shape) => ({ path: shape.command, room: [] }), 'target'],
		['a target whose room is omitted for a 1-arg smooth handler', (shape) => ({ path: shape.command }), 'target']
	];
	it.each(targets)('runs nothing for %s', async (_label, target, reason) => {
		await start();
		const runs = [];
		let loads = 0;
		__register('probe/effect', live((ctx, ...args) => { runs.push(args); }));
		__register('probe/x/__smooth/command', live.volatile((ctx, ...args) => { runs.push(args); }));
		__register('probe/feed', live.stream('probe-feed', async () => { loads++; return []; }));
		const shape = declare();
		const other = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, target(other));
		await c.bind(2, { path: shape.command, room: ['r1'] });
		const mark = c.json.length;
		c.command(1, [{ id: 1, cmd: { dx: 100 } }]);
		c.command(2, [{ id: 1, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the valid command');
		await sleep(60);
		expect(runs).toEqual([]);
		expect(loads).toBe(0);
		expect(other.applied).toEqual([]);
		expect(_smoothTopics.has(other.name + ':r1')).toBe(false);
		expect(shape.applied).toEqual([{ dx: 1 }]);
		expect(c.json.slice(mark).filter((m) => m.topic === '__rpc' || (m.type !== undefined && m.type !== 'ingress-bound'))).toEqual([]);
		expect(refusals()).toHaveLength(1);
		expect(refusals()[0].attributes.reason).toBe(reason);
	});

	it('keeps a manually dispatched message hook on JSON and refuses the binary binding', async () => {
		await start('handleRpc');
		const shape = declare();
		const c = await connect();
		const reply = await c.rpc(shape.sync, ['r1']);
		expect(reply.ok).toBe(true);
		expect(reply.data).not.toHaveProperty('commandIngress');
		await c.bind(1, { path: shape.command, room: ['r1'] }, 'smooth.command:1', 'ingress-refused');
		c.command(1, [{ id: 1, cmd: { dx: 1 } }]);
		c.fire(shape.command, ['r1', [{ id: 2, cmd: { dx: 2 } }]]);
		await until(() => shape.applied.length === 1, 'the JSON command');
		expect(shape.applied).toEqual([{ dx: 2 }]);
		expect(refusals()).toEqual([]);
	});

	it('refuses a command at exactly the nesting depth the JSON lane refuses', async () => {
		await start();
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		// Inside { rpc, args: ['r1', [{ id, cmd }]] } the cmd object sits at
		// depth 5, so `levels` wrappers put its innermost object at 5 + levels;
		// the default bound is 64.
		const nest = (levels, mark) => { let v = { dx: 1, mark }; for (let i = 0; i < levels; i++) v = { d: v }; return v; };
		const depthOf = (v) => (v !== null && typeof v === 'object' ? 1 + Math.max(0, ...Object.values(v).map(depthOf)) : 0);
		c.fire(shape.command, ['r1', [{ id: 1, cmd: nest(59, 'json-64') }]]);
		await until(() => shape.applied.length === 1, 'the JSON command at depth 64');
		c.fire(shape.command, ['r1', [{ id: 2, cmd: nest(60, 'json-65') }]]);
		c.command(1, [{ id: 3, cmd: nest(59, 'binary-64') }]);
		await until(() => shape.applied.length === 2, 'the binary command at depth 64');
		c.command(1, [{ id: 4, cmd: nest(60, 'binary-65') }]);
		c.command(1, [{ id: 5, cmd: { dx: 1, mark: 'last' } }]);
		await until(() => shape.applied.length === 3, 'the last command');
		await sleep(60);
		expect(shape.applied.map(depthOf)).toEqual([60, 60, 1]);
		expect(JSON.stringify(shape.applied)).not.toContain('-65');
		expect(refusals()).toHaveLength(1);
		expect(refusals()[0].attributes.reason).toBe('depth');
	});

	it('reports refused frames at most once a minute, with the count', async () => {
		let shift = 0;
		setRuntimeEnv({ clock: { monotonic: () => performance.now() + shift } });
		await start();
		__register('probe/effect', live(() => {}));
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: 'probe/effect', room: [] });
		await c.bind(2, { path: shape.command, room: ['r1'] });
		for (let i = 0; i < 50; i++) c.command(1, []);
		c.command(2, [{ id: 1, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the valid command');
		await sleep(30);
		expect(refusals()).toHaveLength(1);
		expect(refusals()[0].attributes.refused).toBe(1);
		expect(refusals()[0]).toMatchObject({ severity: 'warn', component: 'server.smooth' });
		expect(JSON.stringify(refusals()[0].attributes)).not.toContain('probe/effect');
		shift += 61000;
		c.command(1, []);
		await until(() => refusals().length === 2, 'the next report');
		expect(refusals()[1].attributes.refused).toBe(50);
	});

	it('tracks refusal counts and rate limits per reason so one reason never hides another', async () => {
		let shift = 0;
		setRuntimeEnv({ clock: { monotonic: () => performance.now() + shift } });
		await start();
		__register('probe/effect', live(() => {}));
		const shape = declare();
		const c = await connect();
		await c.bind(1, { path: shape.command, room: ['r1'] });
		await c.bind(3, { path: shape.command, room: [] });
		// Initial target refusal and later handler refusals have independent counters.
		c.command(3, []);
		await until(() => refusals().some((r) => r.attributes.reason === 'target'), 'target refusal');

		// Establish the connection lane, then send a burst of 'handler' refusals within the same minute.
		await c.rpc(shape.sync, ['r1']);
		await c.bind(2, { path: 'probe/effect', room: [] });
		for (let i = 0; i < 20; i++) c.command(2, []);
		c.command(1, [{ id: 2, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'valid command after burst');
		await sleep(30);
		const handlerReports = refusals().filter((r) => r.attributes.reason === 'handler');
		expect(handlerReports).toHaveLength(1);
		expect(handlerReports[0].attributes.refused).toBe(1);

		shift += 61000;
		c.command(2, []);
		await until(() => refusals().filter((r) => r.attributes.reason === 'handler').length === 2, 'second handler report');
		expect(refusals().filter((r) => r.attributes.reason === 'handler')[1].attributes.refused).toBe(20);
	});

	it('refuses binary commands when a connection is served under more than one options object', async () => {
		const seenByAdmin = [];
		const seenByUser = [];
		const adminOpts = {
			beforeExecute(_ws, path) {
				seenByAdmin.push(path);
				if (path === 'admin/check') throw new LiveError('FORBIDDEN', 'admin only');
			}
		};
		const userOpts = {
			beforeExecute(_ws, path) {
				seenByUser.push(path);
			}
		};
		await start((ws, ctx) => {
			if (ctx.isBinary || ctx.msg !== undefined) return;
			let parsed;
			try { parsed = JSON.parse(new TextDecoder().decode(ctx.data)); } catch { return; }
			const opts = typeof parsed?.rpc === 'string' && parsed.rpc.startsWith('admin/') ? adminOpts : userOpts;
			handleRpc(ws, ctx.data, ctx.platform, opts);
		});
		__register('admin/check', live(() => 'ok'), 'admin');
		const shape = declare();
		const c = await connect();

		// Sync runs under userOpts; a subsequent admin/check runs under adminOpts (even though refused).
		expect(await c.rpc(shape.sync, ['r1'])).toMatchObject({ ok: true });
		expect(await c.rpc('admin/check')).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		// The adapter refuses the binding before invoking the command handler.
		await c.bind(1, { path: shape.command, room: ['r1'] }, 'smooth.command:1', 'ingress-refused');
		c.command(1, [{ id: 1, cmd: { dx: 99 } }]);
		await sleep(60);
		expect(shape.applied).toEqual([]);
		expect(seenByAdmin).toEqual(['admin/check']);
		expect(seenByUser).toEqual([shape.sync]);
	});
});

describe('a binary command runs the chain of a JSON fire-and-forget frame', () => {
	it('stops at a refusing beforeExecute before anything is enqueued', async () => {
		let refuse = true;
		const seen = [];
		await start(createMessage({
			beforeExecute(ws, path) {
				if (!path.endsWith('/__smooth/command')) return;
				seen.push(path);
				if (refuse) throw new LiveError('FORBIDDEN', 'not now');
			}
		}));
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		c.command(1, [{ id: 1, cmd: { dx: 100 } }]);
		c.fire(shape.command, ['r1', [{ id: 2, cmd: { dx: 50 } }]]);
		await until(() => seen.length === 2, 'both refusals');
		refuse = false;
		c.command(1, [{ id: 3, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the allowed command');
		await sleep(60);
		expect(shape.applied).toEqual([{ dx: 1 }]);
		expect(refusals()).toEqual([]);
	});

	it('hands beforeExecute the socket, path and arguments of the JSON frame', async () => {
		const calls = [];
		await start(createMessage({
			beforeExecute(ws, path, args) {
				if (path.endsWith('/__smooth/command')) calls.push({ ws, path, args: structuredClone(args) });
			}
		}));
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		const batch = [{ id: 1, cmd: { dx: 2, tag: 'same' } }];
		c.fire(shape.command, ['r1', batch]);
		await until(() => calls.length === 1, 'the JSON frame');
		c.command(1, batch);
		await until(() => calls.length === 2, 'the binary frame');
		expect(calls[1].ws).toBe(calls[0].ws);
		expect(calls[1].path).toBe(calls[0].path);
		expect(calls[1].args).toEqual(calls[0].args);
		expect(calls[1].args).toEqual(['r1', batch]);
	});

	it('limits a burst of 200 binary frames the way it limits 200 JSON frames', async () => {
		// Admission bounds are off so only the limiter decides.
		configureRpc({ perConnectionConcurrent: 0, perConnectionQueue: 0 });
		const budgets = new Map();
		const offered = new Map();
		await start(createMessage({
			beforeExecute(ws, path) {
				if (!path.endsWith('/__smooth/command')) return;
				offered.set(ws, (offered.get(ws) || 0) + 1);
				const left = budgets.has(ws) ? budgets.get(ws) : 10;
				budgets.set(ws, left - 1);
				if (left <= 0) throw new LiveError('RATE_LIMITED', 'Too many requests');
			}
		}));
		const reached = new Map();
		const shape = declare({ guard: (ctx) => { reached.set(ctx.ws, (reached.get(ctx.ws) || 0) + 1); } });
		async function burst(lane, room) {
			const c = await connect();
			await c.rpc(shape.sync, [room]);
			await c.bind(1, { path: shape.command, room: [room] });
			// The sync ran the guard once for this socket, so it is the newest key.
			const socket = [...reached.keys()].at(-1);
			const before = reached.get(socket);
			for (let i = 1; i <= 200; i++) {
				const batch = [{ id: i, cmd: { dx: 1 } }];
				if (lane === 'json') c.fire(shape.command, [room, batch]);
				else c.command(1, batch);
			}
			await until(() => offered.get(socket) === 200 || reached.get(socket) - before >= 200, 'the burst on the ' + lane + ' lane');
			await sleep(30);
			return { offered: offered.get(socket) || 0, ran: reached.get(socket) - before };
		}
		const json = await burst('json', 'a');
		const binary = await burst('binary', 'b');
		expect(json).toEqual({ offered: 200, ran: 10 });
		expect(binary).toEqual(json);
	});

	it('applies live.rateLimits to binary frames', async () => {
		configureRpc({ perConnectionConcurrent: 0, perConnectionQueue: 0 });
		const shape = declare();
		live.rateLimits({ overrides: { [shape.command]: { points: 3, window: 60000 } } });
		await start();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		for (let i = 1; i <= 20; i++) c.command(1, [{ id: i, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length >= 3, 'the allowed commands');
		await sleep(120);
		expect(shape.applied).toHaveLength(3);
	});

	it('reports a failure to onError and runs on the transformed platform', async () => {
		const failures = [];
		const platforms = [];
		const transform = (p) => { const t = Object.create(p); t.lane = 'transformed'; return t; };
		await start(createMessage({
			platform: transform,
			beforeExecute(_ws, _path, args) {
				if (args[0] === 'fault') throw new Error('application failed');
			},
			onError: (path, error, ctx) => { failures.push({ path, error, ctx }); }
		}));
		const shape = declare({
			guard: (ctx, room) => {
				platforms.push(ctx.platform);
				if (room === 'boom') throw new Error('guard failed');
			}
		});
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['boom'] });
		await c.bind(2, { path: shape.command, room: ['r1'] });
		await c.bind(3, { path: shape.command, room: ['fault'] });
		c.command(1, [{ id: 1, cmd: { dx: 9 } }]);
		c.command(2, [{ id: 2, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the valid command');
		expect(failures).toEqual([]);
		c.command(3, [{ id: 3, cmd: { dx: 9 } }]);
		await until(() => failures.length === 1, 'the onError report');
		expect(failures[0].path).toBe(shape.command);
		expect(failures[0].error.message).toBe('application failed');
		expect(failures[0].ctx.platform.lane).toBe('transformed');
		expect(platforms).toHaveLength(3);
		expect(platforms.every((p) => p.lane === 'transformed')).toBe(true);
		expect(shape.applied).toEqual([{ dx: 1 }]);
	});

	it('runs nothing when the platform transform throws for the frame', async () => {
		let broken = false;
		await start(createMessage({ platform: (p) => { if (broken) throw new Error('transform failed'); return p; } }));
		const shape = declare();
		const c = await connect();
		await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		broken = true;
		c.command(1, [{ id: 1, cmd: { dx: 9 } }]);
		await until(() => refusals().length === 1, 'the refusal');
		broken = false;
		c.command(1, [{ id: 2, cmd: { dx: 1 } }]);
		await until(() => shape.applied.length === 1, 'the next command');
		await sleep(60);
		expect(shape.applied).toEqual([{ dx: 1 }]);
		expect(refusals()[0].attributes.reason).toBe('platform');
	});

	it('runs every client-reachable frame kind through the hook options', async () => {
		const seen = new Set();
		const ran = [];
		await start(createMessage({
			beforeExecute(ws, path) {
				if (path.endsWith('/__smooth/sync')) return;
				seen.add(path);
				throw new LiveError('FORBIDDEN', 'refused');
			}
		}));
		__register('probe/call', live(() => { ran.push('call'); }));
		__register('probe/fire', live.volatile(() => { ran.push('fire'); }));
		__register('probe/batched', live(() => { ran.push('batched'); }));
		__register('probe/stream', live.stream('probe:stream', () => { ran.push('stream'); return []; }));
		__register('probe/bin', live.binary(() => { ran.push('bin'); }));
		__register('probe/up', live.upload(async () => { ran.push('up'); }));
		const shape = declare();
		const c = await connect();
		expect(await c.rpc(shape.sync, ['r1'])).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		c.ws.send(JSON.stringify({ rpc: 'probe/call', id: 'c1', args: [] }));
		c.fire('probe/fire');
		c.ws.send(JSON.stringify({ batch: [{ rpc: 'probe/batched', id: 'b1', args: [] }] }));
		c.ws.send(JSON.stringify({ rpc: 'probe/stream', id: 's1', stream: true, args: [] }));
		const header = new TextEncoder().encode(JSON.stringify({ rpc: 'probe/bin', id: 'n1' }));
		const binaryRpc = new Uint8Array(3 + header.length + 2);
		new DataView(binaryRpc.buffer).setUint16(1, header.length);
		binaryRpc.set(header, 3);
		c.ws.send(binaryRpc);
		const args = new TextEncoder().encode(JSON.stringify({ rpc: 'probe/up', args: [] }));
		const upload = new Uint8Array(12 + args.length);
		const view = new DataView(upload.buffer);
		view.setUint8(0, 0x01);
		view.setUint8(1, 0x03);
		view.setUint32(2, 7, false);
		view.setUint32(6, 0, false);
		view.setUint16(10, args.length, false);
		upload.set(args, 12);
		c.ws.send(upload);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		c.command(1, [{ id: 1, cmd: { dx: 1 } }]);
		const paths = ['probe/call', 'probe/fire', 'probe/batched', 'probe/stream', 'probe/bin', 'probe/up', shape.command];
		await until(() => paths.every((p) => seen.has(p)), 'beforeExecute to see every frame kind');
		await sleep(60);
		expect(ran).toEqual([]);
		expect(shape.applied).toEqual([]);
	});
});

describe('a correct client keeps its binary commands', () => {
	it.each(['default realtime', 'message', 'createMessage'])('applies binary commands after the JSON sync with the %s hook', async (kind) => {
		const transform = (p) => { const t = Object.create(p); t.lane = 'transformed'; return t; };
		const hook = kind === 'createMessage' ? createMessage({ platform: transform, onError() {} }) : message;
		await start(hook, {}, kind !== 'default realtime');
		const platforms = [];
		const shape = declare({ guard: (ctx) => { platforms.push(ctx.platform); } });
		const c = await connect();
		const reply = await c.rpc(shape.sync, ['r1']);
		await c.bind(1, { path: shape.command, room: ['r1'] });
		c.command(1, [{ id: 1, cmd: { dx: 1 } }]);
		c.command(1, [{ id: 2, cmd: { dx: 2 } }, { id: 3, cmd: { dx: 3 } }]);
		await until(() => shape.applied.length === 3, 'the commands');
		await until(() => c.json.some((m) => m.event === 'ack' && m.data?.id === 3 && m.data?.state?.x === 6), 'the acknowledgement');
		expect(reply).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		expect(refusals()).toEqual([]);
		expect(platforms).toHaveLength(3);
		// ctx.platform is a per-call view over the platform the call ran with.
		const base = platforms.map((p) => Object.getPrototypeOf(p));
		if (kind === 'createMessage') expect(platforms.every((p) => p.lane === 'transformed')).toBe(true);
		else expect(base[1]).toBe(base[0]);
	});

	it('keeps the fixed hook policy when live declarations reload on an open connection', async () => {
		await start(message, {}, false);
		const initial = declare();
		const client = await connect();
		expect(await client.rpc(initial.sync, ['r1'])).toMatchObject({ ok: true, data: { commandIngress: 1 } });

		_prepareHmr();
		const replacement = declare();
		expect(await client.rpc(replacement.sync, ['r1'])).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		await client.bind(1, { path: replacement.command, room: ['r1'] });
		client.command(1, [{ id: 1, cmd: { dx: 2 } }]);
		await until(() => replacement.applied.length === 1, 'the replacement command');
		expect(replacement.applied).toEqual([{ dx: 2 }]);
		expect(refusals()).toEqual([]);
	});

	it('keeps ordinary JSON sync and command calls available to a manual message hook', async () => {
		await start('handleRpc');
		const shape = declare();
		const c = await connect({ ingress: false });
		const reply = await c.rpc(shape.sync, ['r1']);
		expect(reply).toMatchObject({ ok: true });
		expect(reply.data).not.toHaveProperty('commandIngress');
		c.fire(shape.command, ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await until(() => shape.applied.length === 1, 'the JSON command');
		expect(shape.applied).toEqual([{ dx: 1 }]);
	});

	it('drops binary commands from an unsynced socket without creating an entity', async () => {
		await start(message, {}, false);
		const shape = declare();
		const synced = await connect();
		const unsynced = await connect();

		// Establish the topic via a synced connection.
		expect(await synced.rpc(shape.sync, ['r1'])).toMatchObject({ ok: true, data: { commandIngress: 1 } });

		// Unsynced socket binds the binary command target and sends frames without calling sync.
		await unsynced.bind(1, { path: shape.command, room: ['r1'] });
		unsynced.command(1, [{ id: 1, cmd: { dx: 77 } }]);
		await sleep(80);
		expect(shape.applied).toEqual([]);

		// Once the same socket syncs, its subsequent binary command applies normally.
		expect(await unsynced.rpc(shape.sync, ['r1'])).toMatchObject({ ok: true });
		unsynced.command(1, [{ id: 2, cmd: { dx: 5 } }]);
		await until(() => shape.applied.length === 1, 'binary command after sync');
		expect(shape.applied).toEqual([{ dx: 5 }]);
	});

	// The client with the action opcode also queues input until sync.
	// Drive the flush explicitly while the request is still blocked.
	it.runIf(typeof smoothClient.CMD_OP_ACTION === 'number')('holds commands in order while the first sync is delayed', async () => {
		let conn, channel, resume;
		try {
			await start();
			const shape = declare();
			const { connect: connectAdapter } = await import('svelte-adapter-uws/client');
			const { __rpc } = await import('../src/client.js');
			conn = connectAdapter({ url: server.wsUrl });
			const command = __rpc(shape.command);
			const sync = __rpc(shape.sync);
			const sent = [];
			channel = smoothClient.createSmoothChannel({
				mode: 'pull',
				apply: (state, cmd) => ({ x: state.x + cmd.dx }),
				initial: { x: 0 },
				transport: {
					sendCommand(batch) {
						sent.push(...batch.map(entry => entry.id));
						command.fireAndForget('r1', batch);
					},
					async sync() {
						await new Promise(resolve => { resume = resolve; });
						return sync('r1');
					}
				}
			});
			await until(() => resume, 'the first sync attempt');
			const inputs = [{ dx: 1 }, { dx: 2 }, { dx: 4 }];
			for (const cmd of inputs) channel.command(cmd);
			channel.sample();
			expect(sent).toEqual([]);
			resume();
			await until(() => channel.self, 'the first sync reply');
			channel.sample();
			await until(() => shape.applied.length >= inputs.length, 'the held commands');
			expect(sent).toEqual([1, 2, 3]);
			expect(shape.applied).toEqual(inputs);
		} finally {
			channel?.destroy();
			conn?.close();
		}
	});

	it('keeps shipped client commands flowing across reconnect with the available transport', async () => {
		const Native = globalThis.WebSocket;
		const binarySends = [];
		globalThis.WebSocket = class extends Native {
			send(data) {
				if (typeof data !== 'string') binarySends.push(new Uint8Array(data.buffer ?? data)[0]);
				super.send(data);
			}
		};
		const serverSockets = [];
		let conn, channel;
		try {
			await start(message, { open(ws) { serverSockets.push(ws); } }, false);
			const shape = declare();
			const { connect: connectAdapter } = await import('svelte-adapter-uws/client');
			const realtimeClient = await import('../src/client.js');
			const { createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client');
			conn = connectAdapter({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
			let syncs = 0;
			const commandRpc = realtimeClient.__rpc(shape.command);
			const syncRpc = realtimeClient.__rpc(shape.sync);
			channel = createSmoothChannel({
				apply: (state, cmd) => ({ x: state.x + cmd.dx }),
				initial: { x: 0 },
				transport: {
					sendCommand: (batch) => commandRpc.fireAndForget('r1', batch),
					sync: async () => { const reply = await syncRpc('r1'); syncs++; return reply; },
					ingress: { path: shape.command, room: ['r1'] }
				}
			});
			async function drive(count) {
				for (let i = 0; i < count; i++) { channel.command({ dx: 1 }); await sleep(10); }
			}
			await until(() => syncs >= 1 && channel.self, 'the first sync');
			await drive(40);
			await until(() => shape.applied.length === 40, 'the first 40 commands');
			const firstBinary = binarySends.filter((b) => b === 0x03).length;
			expect(firstBinary).toBeGreaterThan(0);
			// The server drops the socket; the client reconnects on a new one.
			serverSockets[0].end(1012, 'restart');
			await until(() => serverSockets.length === 2 && syncs >= 2, 'the reconnect and its sync');
			await drive(40);
			await until(() => shape.applied.length === 80, 'the commands after the reconnect');
			const afterReconnect = binarySends.filter((b) => b === 0x03).length;
			expect(afterReconnect).toBeGreaterThan(firstBinary);
			expect(refusals()).toEqual([]);
		} finally {
			channel?.destroy();
			conn?.close();
			globalThis.WebSocket = Native;
		}
	}, 20000);
});

const confirms = c => c.json.filter(m => m.topic === '__smoothIngress' && m.event === 'ack').map(m => m.data);

async function bindV2(c, shape, room, view, id) {
	const binding = crypto.randomUUID();
	await c.bind(id, { path: shape.command, room: [room], view, binding }, 'smooth.command:2');
	const encoder = smoothClient.createCommandBundler({
		send(bytes, version) {
			c.ws.send(buildBinaryFrame(version, id, 0, bytes));
			return true;
		}
	});
	function batch(first, last) {
		for (let n = first; n <= last; n++) encoder.push(n, { dx: n });
		expect(encoder.flush()).toBe(true);
	}
	return { binding, encoder, batch };
}

it('keeps admitted ids and confirms only the matching binding across a real admission shed', async () => {
	let release;
	// Hold a separate admitted operation without wrapping the mounted hook.
	smooth.registerIngress('sample:1', {
		decode: () => true,
		route: () => new Promise(resolve => { release = resolve; })
	});
	await start(message, {}, true, { perConnectionConcurrent: 1 });
	const shape = declare();
	const c = await connect();
	const view = crypto.randomUUID();
	const offer = { __smoothView: view, commandIngress: 2 };
	const reply = await c.rpc(shape.sync, ['a', offer]);
	if (typeof smooth.CMD_OP_ACTION !== 'number') {
		// An older experimental codec has no application action opcode.
		expect(reply.data.commandIngress).toBe(1);
		c.fire(shape.command, ['a', [{ id: 1, cmd: { dx: 1 } }], offer]);
		await until(() => shape.applied.length, 'JSON fallback');
		expect(confirms(c)).toEqual([]);
		return;
	}
	expect(reply.data.commandIngress).toBe(2);
	const a = await bindV2(c, shape, 'a', view, 1);
	const b = await bindV2(c, shape, 'a', view, 2);
	a.batch(1, 3);
	await until(() => confirms(c).length, 'first command confirmation');
	expect(confirms(c)).toEqual([{ binding: a.binding, id: 3 }]);
	a.encoder.acknowledge(3);
	await c.bind(3, {}, 'sample:1');
	c.ws.send(buildBinaryFrame(1, 3, 0, new Uint8Array([1])));
	await until(() => release, 'held message');
	try {
		a.batch(4, 6);
		await until(() => c.json.some(m => m.type === 'message-overloaded'), 'admission shed');
	} finally { release(); }
	await sleep(0);
	a.batch(7, 9);
	await until(() => confirms(c).length === 2, 'post-shed confirmation');
	b.batch(10, 10);
	await until(() => confirms(c).length === 3, 'second binding confirmation');
	expect(confirms(c)).toEqual([{ binding: a.binding, id: 3 }, { binding: a.binding, id: 9 }, { binding: b.binding, id: 10 }]);
	await until(() => shape.applied.length >= 7, 'drain');
	expect(shape.applied.map(c => c.dx)).toEqual([1, 2, 3, 7, 8, 9, 10]);
	const entity = _smoothTopics.get(shape.name + ':a').authority.get(reply.data.you);
	expect(entity.lastAckedId).toBe(10);
	a.encoder.destroy();
	b.encoder.destroy();
});

it('resets the input watermark only on remount and rejects delayed v1 and JSON commands', async () => {
	await start();
	const shape = declare();
	const c = await connect();
	const view = crypto.randomUUID();
	const first = { __smoothView: view };
	const next = { __smoothView: crypto.randomUUID() };
	const reply = await c.rpc(shape.sync, ['a', first]);
	expect(reply.data.commandIngress).toBe(1);
	await c.bind(1, { path: shape.command, room: ['a'], view });
	c.command(1, [{ id: 200, cmd: { dx: 7 } }]);
	await until(() => shape.applied.length, 'old command');
	expect((await c.rpc(shape.sync, ['a', first])).data.ack).toBe(200);
	expect((await c.rpc(shape.sync, ['a', next])).data.ack).toBe(0);
	c.command(1, [{ id: 201, cmd: { dx: 101 } }]);
	c.fire(shape.command, ['a', [{ id: 202, cmd: { dx: 102 } }], first]);
	c.fire(shape.command, ['a', [{ id: 1, cmd: { dx: 3 } }], next]);
	await until(() => shape.applied.length > 1, 'remounted command');
	expect(shape.applied).toEqual([{ dx: 7 }, { dx: 3 }]);
	expect(confirms(c)).toEqual([]);
});

it('routes generic actions and rejects stale or guarded commands without confirming them', async () => {
	await start();
	const acts = [];
	let blocked = false, denied = 0;
	const shape = declare({
		guard: async () => { if (blocked) { denied++; throw new LiveError('FORBIDDEN', 'blocked'); } },
		onAction: async (ctx, data, room) => { acts.push({ data, room, user: getIdentityKey(ctx.ws) }); }
	});
	const c = await connect();
	const view = crypto.randomUUID();
	const reply = await c.rpc(shape.sync, ['a', { __smoothView: view, commandIngress: 2 }]);
	const payload = { select: 42 };
	c.fire(shape.action, ['a', payload, { __smoothView: view }]);
	await until(() => acts.length, 'JSON action');
	expect(acts).toEqual([{ data: payload, room: 'a', user: reply.data.you }]);
	if (typeof smooth.CMD_OP_ACTION !== 'number') return;
	const a = await bindV2(c, shape, 'a', view, 1);
	a.encoder.sendAction({ data: payload });
	a.batch(200, 200);
	await until(() => acts.length === 2 && confirms(c).length === 1, 'guarded dispatch');
	expect(acts[1]).toEqual(acts[0]);
	blocked = true;
	a.encoder.sendAction({ data: 'blocked' });
	a.batch(201, 201);
	await until(() => denied === 2 && shape.applied.length, 'guard denials and old tick');
	blocked = false;
	const next = crypto.randomUUID();
	await c.rpc(shape.sync, ['a', { __smoothView: next, commandIngress: 2 }]);
	const b = await bindV2(c, shape, 'a', next, 2);
	a.encoder.sendAction({ data: 'stale' });
	a.batch(202, 202);
	b.batch(1, 1);
	await until(() => shape.applied.length > 1, 'new tick');
	expect(acts).toHaveLength(2);
	expect(shape.applied.map(c => c.dx)).toEqual([200, 1]);
	expect(confirms(c)).toEqual([{ binding: a.binding, id: 200 }, { binding: b.binding, id: 1 }]);
	a.encoder.destroy();
	b.encoder.destroy();
});

it('fences a delayed guarded sync, action and center behind the latest accepted view', async () => {
	await start();
	const holds = [], actions = [], centers = [];
	let hold = true;
	const shape = declare({
		guard: async () => { if (hold) await new Promise(resolve => holds.push(resolve)); },
		onAction: (_ctx, data) => { actions.push(data); },
		interest: {
			radius: 32, position: state => ({ x: state.x, y: 0 }),
			centerPolicy: (_ctx, point) => { centers.push(point); return true; }
		}
	});
	const c = await connect();
	const first = { __smoothView: crypto.randomUUID() };
	const next = { __smoothView: crypto.randomUUID() };
	const late = c.rpc(shape.sync, ['a', first]);
	c.fire(shape.action, ['a', 'stale', first]);
	c.fire(shape.center, ['a', { x: 2, y: 3 }, first]);
	await until(() => holds.length === 3, 'guards');
	hold = false;
	const reply = await c.rpc(shape.sync, ['a', next]);
	expect(reply.ok).toBe(true);
	c.fire(shape.command, ['a', [{ id: 1, cmd: { dx: 1 } }], next]);
	await until(() => shape.applied.length, 'new view tick');
	for (const resolve of holds) resolve();
	expect((await late).code).toBe('UNAVAILABLE');
	c.fire(shape.command, ['a', [{ id: 2, cmd: { dx: 2 } }], next]);
	c.fire(shape.action, ['a', 'current', next]);
	c.fire(shape.center, ['a', { x: 7, y: 8 }, next]);
	await until(() => shape.applied.length === 2 && actions.length && centers.length, 'new operations');
	expect(actions).toEqual(['current']);
	expect(centers).toEqual([{ x: 7, y: 8 }]);
	expect(_smoothTopics.get(shape.name + ':a').authority.get(reply.data.you).lastAckedId).toBe(2);
});

it('uses the joined center and clear handlers and never confirms a malformed final entry', async () => {
	await start();
	const shape = declare({
		interest: { radius: 32, position: state => ({ x: state.x, y: 0 }) },
		wire: { command: { pack: c => c, unpack(c) { if (c.dx === 2) throw Error('bad input'); return c; } } }
	});
	const c = await connect();
	const view = crypto.randomUUID();
	const offer = { __smoothView: view, commandIngress: 2 };
	const reply = await c.rpc(shape.sync, ['a', offer]);
	const rec = _smoothTopics.get(shape.name + ':a');
	const report = vi.spyOn(rec.interest, 'reportCenter');
	const clear = vi.spyOn(rec.interest, 'clearCenter');
	const binary = typeof smooth.CMD_OP_ACTION === 'number';
	const lane = binary ? await bindV2(c, shape, 'a', view, 1) : null;
	if (lane) {
		lane.encoder.sendCenter(2, 4);
		lane.encoder.sendCenterClear();
		lane.batch(1, 2);
	} else {
		c.fire(shape.center, ['a', { x: 2, y: 4 }, offer]);
		c.fire(shape.center, ['a', null, offer]);
		c.fire(shape.command, ['a', [{ id: 1, cmd: { dx: 1 } }, { id: 2, cmd: { dx: 2 } }], offer]);
	}
	await until(() => shape.applied.length, 'partial batch');
	expect(report).toHaveBeenCalledWith(reply.data.you, 2, 4);
	expect(clear).toHaveBeenCalledWith(reply.data.you);
	expect(shape.applied).toEqual([{ dx: 1 }]);
	expect(confirms(c)).toEqual([]);
	lane?.encoder.destroy();
});
