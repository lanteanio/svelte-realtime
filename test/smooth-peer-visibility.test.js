// Peer visibility for live.smooth() against a REAL adapter: a uWS server
// (createTestServer) carries realtime's RPC handler, and three real WebSocket
// clients exercise the live publishWire fan-out end to end. A commanded entity's
// update must reach every OTHER subscriber - a binary frame to a capability peer,
// a JSON envelope to a plain peer - while the author is excluded from its own
// echo (noEcho) and receives only its acknowledgement.
//
// The in-process smooth suite drives a recording mock platform, so realtime's
// tick never walks a real per-subscriber binary fan-out there. This is the guard
// that the fan-out actually reaches peers - the regression the binary fan-out
// work builds on.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadUws } from './helpers/uws.js';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import {
	createSmoothAuthority,
	createSmoothWireCodec,
	CELL_TOPIC_PREFIX,
	SMOOTH_TOPIC_PREFIX,
	SMOOTH_CAPABILITY
} from 'svelte-adapter-uws/plugins/smooth';

const uWS = await loadUws();
const describeUWS = uWS ? describe : describe.skip;
const { createTestServer } = uWS ? await import('svelte-adapter-uws/testing') : {};
const smoothUrl = new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth'));
const { parseBinaryFrame } = await import(new URL('../../runtime/wire.js', smoothUrl));
const { decodeSmooth, SmoothDecodeDict } = await import(new URL('./codec.js', smoothUrl));

// The real authority + binary codec from the installed adapter, in the shape
// _setSmoothRuntime expects (so live.smooth() runs against the genuine wire).
const realRuntime = { createSmoothAuthority, createSmoothWireCodec, SMOOTH_TOPIC_PREFIX };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(pred, timeout = 3000, step = 15) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const v = pred();
		if (v) return v;
		if (Date.now() > deadline) throw new Error('until() timed out');
		await sleep(step);
	}
}

let moduleSeq = 0;
function declareShape(extra = {}) {
	const name = 'pv' + ++moduleSeq;
	const shape = live.smooth({
		topic: (ctx, roomId) => 'arena:' + roomId,
		topicArgs: 1,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		...extra
	});
	__register(name + '/shape/__smooth/sync', shape.__smoothSync, name);
	__register(name + '/shape/__smooth/command', shape.__smoothCommand, name);
	return name;
}

/**
 * A real WebSocket client (Node's global WHATWG WebSocket) that records every
 * inbound frame, advertises capabilities, and sends realtime RPCs.
 */
async function connectClient(url, caps) {
	const ws = new WebSocket(url);
	ws.binaryType = 'arraybuffer';
	const frames = { json: [], binary: [], decoded: [] };
	const dictionary = new SmoothDecodeDict();
	ws.addEventListener('message', (e) => {
		if (typeof e.data === 'string') {
			try { frames.json.push(JSON.parse(e.data)); } catch { /* ignore non-JSON */ }
		} else {
			const bytes = new Uint8Array(e.data);
			frames.binary.push(bytes);
			const frame = parseBinaryFrame(bytes);
			const decoded = frame && decodeSmooth(frame.payload, dictionary, frame.schemaVersion);
			if (decoded?.event === 'update') frames.decoded.push(decoded.data);
			else if (decoded?.event === 'update-batch') frames.decoded.push(...decoded.data.updates);
		}
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	if (caps) ws.send(JSON.stringify({ type: 'hello', caps }));
	await sleep(50); // capability advertisement settles before any subscribe
	let rpcSeq = 0;
	return {
		ws,
		frames,
		rpc(path, args) {
			const id = 'r' + ++rpcSeq;
			ws.send(JSON.stringify({ rpc: path, id, args }));
			return id;
		},
		reply(id) {
			return frames.json.find((m) => m.topic === '__rpc' && m.event === id);
		},
		updates(topic) {
			return frames.json.filter((m) => m.topic === topic && m.event === 'update');
		},
		acks(topic) {
			return frames.json.filter((m) => m.topic === topic && m.event === 'ack');
		}
	};
}

describeUWS('live.smooth peer visibility against a real adapter', () => {
	let server;
	let clients;

	beforeEach(async () => {
		clients = [];
		_setSmoothRuntime(realRuntime);
		server = await createTestServer({
			handler: {
				// Mirror production: the adapter's message hook drives realtime's RPC
				// dispatcher. RPC frames ({"rpc":...}) are not the test server's
				// pre-parsed {"type":...} control frames, so they arrive with msg
				// undefined - forward those raw bytes to handleRpc. The built-in
				// {type:'hello'} capability handshake is consumed by the test server.
				message(ws, ctx) {
					if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
				}
			}
		});
	});

	afterEach(async () => {
		for (const c of clients) { try { c.ws.close(); } catch { /* already closed */ } }
		clients = [];
		await server?.close();
		server = null;
		_resetSmooth();
		_setSmoothRuntime(null);
	});

	it('delivers a commanded update to every other subscriber and excludes the author', async () => {
		const name = declareShape({ tickMs: 25 });
		const wireTopic = SMOOTH_TOPIC_PREFIX + 'arena:r1';

		const author = await connectClient(server.wsUrl); // JSON-only author
		const binPeer = await connectClient(server.wsUrl, [SMOOTH_CAPABILITY]); // binary peer
		const jsonPeer = await connectClient(server.wsUrl); // plain peer
		clients.push(author, binPeer, jsonPeer);

		// All three sync: subscribe to the wire topic and bind their entity.
		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const bSync = binPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const jSync = jsonPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && binPeer.reply(bSync) && jsonPeer.reply(jSync));

		const youA = author.reply(aSync).data.data.you;
		expect(youA).toBeTruthy();

		// The author commands its entity one tick of movement.
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 5, dy: 0 } }]]);

		// The plain peer receives the author's update on the wire topic, as JSON.
		// Match the commanded value so an earlier idle announcement cannot
		// satisfy either the JSON or the decoded binary assertion.
		await until(() => jsonPeer.updates(wireTopic).some(m => m.data.key === youA && m.data.data.x === 5));
		const upd = jsonPeer.updates(wireTopic).find(m => m.data.key === youA && m.data.data.x === 5);
		expect(upd.data.key).toBe(youA);
		expect(upd.data.data.x).toBe(5);

		// The capability peer receives the binary fan-out for the same publish: a
		// real 0x03 topic frame, proving the binary egress (the publishWire codec
		// path) reached the capable subscriber.
		await until(() => binPeer.frames.decoded.some(update => update.key === youA && update.data.x === 5));
		expect(binPeer.frames.binary[0][0]).toBe(0x03);

		// The author is excluded from its own echo: it gets its acknowledgement but
		// no update of its own entity (peer join announcements are separate).
		// The shape declares no onMissing, so the
		// entity emits exactly one commanded update and no server-motion echo.
		await until(() => author.acks(wireTopic).length >= 1);
		expect(author.updates(wireTopic).filter(m => m.data.key === youA)).toHaveLength(0);
	});

	it('cancels a pending stop when the same entity loses its position', async () => {
		const nearby = { radius: 500, position: s => ({ x: s.x ?? 1, y: s.y ?? 0 }) };
		const sleepKey = s => s.n;
		const modes = {
			broadcast: undefined, removed: undefined, interest: nearby, sleeping: { ...nearby, sleepKey },
			cells: { ...nearby, cells: true }, sleepingCells: { ...nearby, cells: true, sleepKey }
		};
		const states = [{ x: 0, y: 0, n: 0 }, { x: 1, y: 0, n: 1 }, { cards: [2], n: 2 }, { x: 3, y: 0, n: 3 }];
		const player = await connectClient(server.wsUrl);
		const viewer = await connectClient(server.wsUrl);
		clients.push(player, viewer);
		await Promise.all(Object.entries(modes).map(async ([room, interest]) => {
			// A second mover can change and leave in the tick that cancels the stop.
			const onTick = room === 'removed' ? world => {
				const entities = world.catalog();
				if (entities.some(e => e.state.n === 2)) {
					world.set('other', { x: 12, y: 0 });
					world.remove('other');
				} else if (entities.some(e => e.state.n === 1)) {
					world.ensure('other', { x: 11, y: 0 });
				}
			} : undefined;
			const name = declareShape({ tickMs: 20, initial: states[0], interest, onTick, apply: (_state, cmd) => states[cmd] });
			const path = name + '/shape/__smooth/';
			const a = player.rpc(path + 'sync', [room]);
			const b = viewer.rpc(path + 'sync', [room]);
			await until(() => player.reply(a) && viewer.reply(b));
			const topic = (interest?.cells ? CELL_TOPIC_PREFIX : SMOOTH_TOPIC_PREFIX) + 'arena:' + room;
			const updates = (peer, key) => peer.frames.json
				.filter(f => f.event === 'update' && f.topic.split('#')[0] === topic && f.data.key === key && f.data.data.n)
				.map(f => f.data.data);
			const seen = () => updates(viewer, player.reply(a).data.data.you);
			// The other entity still needs its stop on the same tick.
			viewer.rpc(path + 'command', [room, [{ id: 1, cmd: 1 }]]);
			for (const id of [1, 2, 3]) {
				player.rpc(path + 'command', [room, [{ id, cmd: id }]]);
				await until(() => seen().at(-1)?.n === id);
				// Stay still past the old position's deadline before moving again.
				if (id === 2) await sleep(850);
			}
			await until(() => seen().at(-2)?.n === 3);
			expect.soft(seen(), room).toEqual([states[1], states[2], states[3], states[3]]);
			expect.soft(updates(player, viewer.reply(b).data.data.you), room).toEqual([states[1], states[1]]);
		}));
	}, 15000);

	it('keeps an old stop out of a newer snapshot between staggered broadcasts', async () => {
		const name = declareShape({
			tickMs: 20, broadcastHz: 1, stagger: true, onTick: () => true,
			initial: { x: 0, y: 0, n: 0 }, apply: (_state, command) => command,
			interest: { cells: true, radius: 500, position: s => ({ x: s.x, y: s.y ?? 0 }), sleepKey: s => s.n }
		});
		const path = name + '/shape/__smooth/';
		const [a, b, late] = await Promise.all([1, 2, 3].map(() => connectClient(server.wsUrl)));
		clients.push(a, b, late);
		const sync = async peer => {
			const id = peer.rpc(path + 'sync', [name]);
			return (await until(() => peer.reply(id))).data.data;
		};
		const command = (peer, id, cmd) => peer.rpc(path + 'command', [name, [{ id, cmd }]]);
		const updates = (peer, key) => peer.frames.json
			.filter(f => f.event === 'update' && f.data.key === key && f.data.data.n)
			.map(f => f.data.data);
		const first = { x: 1, y: 0, n: 1 };
		const next = { x: 1, cards: [2], n: 2 };
		const [{ you: aKey }, { you: bKey }] = await Promise.all([sync(a), sync(b)]);
		command(a, 1, first);
		command(b, 1, first);
		await until(() => updates(b, aKey).length && updates(a, bKey).length);
		command(a, 2, next);
		// The second player keeps the same sleep key. Its published stop is still due.
		command(b, 2, { ...first, x: 1.001 });
		await until(() => a.acks(SMOOTH_TOPIC_PREFIX + 'arena:' + name).some(f => f.data.id === 2));
		const { states } = await sync(late);
		expect(states.find(s => s.key === aKey)?.state).toEqual(next);
		await until(() => updates(late, aKey).at(-1)?.n === 2 && updates(b, aKey).at(-1)?.n === 2 && updates(a, bKey).length >= 2);
		expect(updates(late, aKey)).toEqual([next]);
		expect(updates(b, aKey)).toEqual([first, next]);
		expect(updates(a, bKey)).toEqual([first, first]);
	}, 15000);

	it('delivers an in-range update per subscriber with interest on, and excludes the author', async () => {
		// Interest on routes delivery through the per-subscriber relevancy walk
		// (sendWire / send) instead of the shared broadcast - a distinct binary
		// egress. All three entities seed at {0,0}, well inside radius 100, so the
		// author's moved entity is relevant to both peers.
		const name = declareShape({
			tickMs: 25,
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const wireTopic = SMOOTH_TOPIC_PREFIX + 'arena:r1';

		const author = await connectClient(server.wsUrl); // JSON-only author
		const binPeer = await connectClient(server.wsUrl, [SMOOTH_CAPABILITY]); // binary peer
		const jsonPeer = await connectClient(server.wsUrl); // plain peer
		clients.push(author, binPeer, jsonPeer);

		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const bSync = binPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const jSync = jsonPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && binPeer.reply(bSync) && jsonPeer.reply(jSync));
		const youA = author.reply(aSync).data.data.you;
		expect(youA).toBeTruthy();

		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 5, dy: 0 } }]]);

		// The plain peer is delivered the author's moved entity (per-subscriber).
		await until(() => jsonPeer.updates(wireTopic).some((m) => m.data.key === youA && m.data.data.x === 5));
		const upd = jsonPeer.updates(wireTopic).find((m) => m.data.key === youA && m.data.data.x === 5);
		expect(upd.data.data.x).toBe(5);

		// The capability peer is delivered it as a binary frame (the sendWire path).
		await until(() => binPeer.frames.decoded.some(update => update.key === youA && update.data.x === 5));
		expect(binPeer.frames.binary[0][0]).toBe(0x03);

		// The author's own entity is suppressed for the author (noEcho own-key
		// suppression in the relevancy walk). It may receive its peers' first-sight
		// catch-up frames, but never an update for its OWN key.
		await until(() => author.acks(wireTopic).length >= 1);
		expect(author.updates(wireTopic).filter((m) => m.data.key === youA).length).toBe(0);
	});
});
