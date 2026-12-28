// Spatial cell-topic interest (interest.cells) for live.smooth() against a REAL
// adapter. In cells mode area-of-interest is SUBSCRIPTION to grid-cell topics, not
// a per-subscriber server-side cull: each changed entity is published to its
// cell's topic via the stateless shared codec (native cohort fan-out), and the
// server subscribes each socket to the cell block covering its view. This proves
// end to end that (1) a co-located peer receives a moved entity on the right cell
// topic (JSON envelope and the binary cohort frame), and (2) a peer whose view is
// elsewhere is NOT subscribed to that cell and receives nothing.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadUws } from './helpers/uws.js';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { enforceClusterPublishPolicy } from './helpers/cluster-publish-policy.js';
// Namespace import: the cell-codec exports are new in the adapter, so a stale
// installed adapter (predating the cell codec) must not fail this module's load -
// a namespace access yields undefined and the suite skips (the publish-order
// dependency: adapter ships the cell codec first, then this feature works).
import * as smoothPlugin from 'svelte-adapter-uws/plugins/smooth';
const { createSmoothAuthority, createSmoothWireCodec, SMOOTH_TOPIC_PREFIX } = smoothPlugin;
const createCellWireCodec = smoothPlugin.createCellWireCodec;
const CELL_TOPIC_PREFIX = smoothPlugin.CELL_TOPIC_PREFIX;
const CELL_CAPABILITY = smoothPlugin.CELL_CAPABILITY;
const cellsSupported = typeof createCellWireCodec === 'function';

const uWS = await loadUws();
// Requires a real uWS server AND an adapter that exports the cell codec.
const describeUWS = (uWS && cellsSupported) ? describe : describe.skip;
const { createTestServer } = uWS ? await import('svelte-adapter-uws/testing') : {};

// The real authority + both codecs from the installed adapter, in the shape
// _setSmoothRuntime expects (so cells mode runs against the genuine wire).
const realRuntime = {
	...smoothPlugin,
	createSmoothAuthority,
	createSmoothWireCodec,
	createCellWireCodec,
	SMOOTH_TOPIC_PREFIX,
	CELL_TOPIC_PREFIX
};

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
function declareCells(extra = {}) {
	const name = 'cl' + ++moduleSeq;
	const shape = live.smooth({
		topic: (ctx, roomId) => 'arena:' + roomId,
		topicArgs: 1,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }), observer: extra.observer },
		...extra
	});
	__register(name + '/shape/__smooth/sync', shape.__smoothSync, name);
	__register(name + '/shape/__smooth/command', shape.__smoothCommand, name);
	__register(name + '/shape/__smooth/center', shape.__smoothCenter, name);
	__register(name + '/shape/__smooth/shoot', shape.__smoothShoot, name);
	return name;
}

async function connectClient(url, caps) {
	const ws = new WebSocket(url);
	ws.binaryType = 'arraybuffer';
	const frames = { json: [], binary: [] };
	ws.addEventListener('message', (e) => {
		if (typeof e.data === 'string') {
			try { frames.json.push(JSON.parse(e.data)); } catch { /* ignore */ }
		} else {
			frames.binary.push(new Uint8Array(e.data));
		}
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	if (caps) ws.send(JSON.stringify({ type: 'hello', caps }));
	await sleep(50);
	let rpcSeq = 0;
	return {
		ws,
		frames,
		rpc(path, args) {
			const id = 'r' + ++rpcSeq;
			ws.send(JSON.stringify({ rpc: path, id, args }));
			return id;
		},
		reply(id) { return frames.json.find((m) => m.topic === '__rpc' && m.event === id); },
		cellUpdates(cellTopic, key) {
			return frames.json.filter(m => m.topic === cellTopic)
				.flatMap(m => m.event === 'cell-batch'
					? m.data.entries.filter(e => !e.remove).map(data => ({ topic: m.topic, data }))
					: m.event === 'update' ? [m] : [])
				.filter(m => !key || m.data.key === key);
		},
		events(topic, type) {
			return frames.json.filter((m) => m.event === 'event' && (!topic || m.topic === topic) && (!type || m.data?.type === type));
		},
		acks() {
			return frames.json.filter((m) => m.event === 'ack');
		}
	};
}

describeUWS('live.smooth cell-topic interest against a real adapter', () => {
	let server;
	let clients;

	beforeEach(async () => {
		clients = [];
		_setSmoothRuntime(realRuntime);
		server = await createTestServer({
			handler: {
				message(ws, ctx) {
					if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
				}
			}
		});
		enforceClusterPublishPolicy(server.platform);
	});

	afterEach(async () => {
		for (const c of clients) { try { c.ws.close(); } catch { /* already closed */ } }
		clients = [];
		await server?.close();
		server = null;
		_resetSmooth();
		_setSmoothRuntime(null);
	});

	it('delivers a moved entity to a co-located peer on its cell topic (JSON envelope + binary cohort frame)', async () => {
		const name = declareCells();
		// The author moves to {5,0}; floor(5/256)=0, floor(0/256)=0 -> cell "0,0".
		const cellTopic = CELL_TOPIC_PREFIX + 'arena:r1#0,0';

		const author = await connectClient(server.wsUrl);                  // JSON author
		const jsonPeer = await connectClient(server.wsUrl);                // JSON peer, co-located at {0,0}
		const binPeer = await connectClient(server.wsUrl, [CELL_CAPABILITY]); // binary peer, co-located
		clients.push(author, jsonPeer, binPeer);

		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const jSync = jsonPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const bSync = binPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && jsonPeer.reply(jSync) && binPeer.reply(bSync));

		// The sync reply advertises cells mode so the client wires its cell sink.
		expect(author.reply(aSync).data.data.cells).toBe(1);
		const youA = author.reply(aSync).data.data.you;
		expect(youA).toBeTruthy();

		// Server-side cell subscriptions are async (they run the subscribe auth gate),
		// and a real deployment publishes every tick, so drive the author with a short
		// command stream: the co-located peers receive its updates on cell "0,0" once
		// their subscription is live (an entity subscribed at T gets every later tick).
		let cid = 0;
		await until(() => {
			author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: ++cid, cmd: { dx: 1, dy: 0 } }]]);
			return jsonPeer.cellUpdates(cellTopic, youA).some(frame => frame.data.data.x > 0);
		}, 3000, 40);
		expect(jsonPeer.cellUpdates(cellTopic, youA).some(frame => frame.data.data.x > 0)).toBe(true);

		// The capability peer receives the same publishes as native binary cohort
		// frames (0x03) - the shared fan-out, not a per-subscriber walk.
		await until(() => binPeer.frames.binary.length >= 1);
		expect(binPeer.frames.binary[0][0]).toBe(0x03);
	});

	it.runIf(typeof smoothPlugin.createEntityIdRegistry === 'function')('publishes ordered cell changes with one room id per entity through join, movement and resync', async () => {
		const url = new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth'));
		const { parseBinaryFrame } = await import(new URL('../../runtime/wire.js', url).href);
		let next;
		const name = declareCells({ tickMs: 20, onTick(world) {
			const fn = next;
			next = undefined;
			fn?.(world);
			return true;
		} });
		const sync = async c => {
			const id = c.rpc(name + '/shape/__smooth/sync', ['r1']);
			return (await until(() => c.reply(id))).data.data;
		};
		const a = await connectClient(server.wsUrl, [CELL_CAPABILITY]);
		const b = await connectClient(server.wsUrl, [CELL_CAPABILITY]);
		const json = await connectClient(server.wsUrl);
		clients.push(a, b, json);
		await Promise.all(clients.map(sync));
		next = w => {
			w.ensure('one', { x: 1, y: 1 });
			w.ensure('two', { x: 2, y: 2 });
		};
		const assignments = c => new Map(c.frames.json.filter(f => f.event === 'entity-keys').flatMap(f => f.data.keys));
		const packets = c => c.frames.binary.map(bytes => parseBinaryFrame(bytes)).filter(Boolean);
		const frames = c => {
			const ids = assignments(c);
			return packets(c).map(f => smoothPlugin.decodeCell(f.payload, f.schemaVersion, {
				refEpochMs: Date.now(), resolveEntityKey: id => ids.get(id)
			})).filter(f => f?.event === 'cell-batch');
		};
		const spawn = c => frames(c).find(f => f.data.entries.some(e => e.key === 'one'));
		await until(() => spawn(a) && spawn(b));
		const entries = spawn(a).data.entries.filter(e => ['one', 'two'].includes(e.key));
		expect(entries.map(e => e.key)).toEqual(['one', 'two']);
		expect(entries[0].entityId).toBeTypeOf('number');
		expect(entries[0].entityId).not.toBe(entries[1].entityId);
		expect(spawn(a)).toEqual(spawn(b));
		expect(Math.abs(spawn(a).t - Date.now())).toBeLessThan(32768);
		const late = await connectClient(server.wsUrl);
		clients.push(late);
		for (const c of [late, a]) {
			const basis = await sync(c);
			for (const entry of entries) expect(basis.states.find(s => s.key === entry.key)?.entityId).toBe(entry.entityId);
		}
		next = w => {
			w.remove('one');
			w.set('two', { x: 3, y: 1 });
		};
		const changes = await until(() => frames(a).find(f => f.data.entries.some(e => e.key === 'one' && e.event === 'remove')));
		expect(changes.data.entries.map(e => [e.event, e.key])).toEqual([['remove', 'one'], ['update', 'two']]);
		await until(() => late.cellUpdates('__smoothcell:arena:r1#0,0', 'two').some(f => f.data.data.x === 3));
		next = w => {
			w.set('two', { x: 280, y: 1 });
			w.ensure('three', { x: 4, y: 1 });
		};
		await until(() => frames(b).some(f => f.data.entries.some(e => e.key === 'two' && e.event === 'remove')));
		expect([...assignments(b).keys()].find(id => assignments(b).get(id) === 'three')).toBeGreaterThan(entries[1].entityId);
	});

	it('replicates player movement to a live observer camera without replicating the observer', async () => {
		const players = new Set();
		const name = declareCells({ observer: key => !players.has(key) });
		const player = await connectClient(server.wsUrl);
		const camera = await connectClient(server.wsUrl);
		clients.push(player, camera);
		const sync = async client => {
			const req = client.rpc(name + '/shape/__smooth/sync', ['r1']);
			return (await until(() => client.reply(req))).data.data;
		};
		const first = await sync(player);
		expect(first.states).toEqual([]);
		players.add(first.you);
		expect((await sync(player)).states.map(e => e.key)).toEqual([first.you]);
		const cameraJoin = await sync(camera);
		expect(cameraJoin.states.map(e => e.key)).toEqual([first.you]);
		camera.rpc(name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
		camera.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 8 } }]]);
		let seq = 0;
		const cellTopic = CELL_TOPIC_PREFIX + 'arena:r1#0,0';
		await until(() => {
			player.rpc(name + '/shape/__smooth/command', ['r1', [{ id: ++seq, cmd: { dx: 1 } }]]);
			return camera.cellUpdates(cellTopic, first.you).some(frame => frame.data.data.x > 0);
		}, 3000, 40);
		expect((await sync(player)).states.map(e => e.key)).toEqual([first.you]);
		expect(player.cellUpdates(cellTopic, cameraJoin.you)).toEqual([]);
	});

	it('sends a stationary sleeper on the newly joined cell to JSON and binary viewers', async () => {
		const url = new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth'));
		const { parseBinaryFrame } = await import(new URL('../../runtime/wire.js', url).href);
		const name = declareCells({
			initial: { x: 5, y: 5 }, apply: (_, cmd) => cmd,
			interest: { cells: true, radius: 2, cell: 10, position: state => state, sleepKey: state => state.revision },
			wire: { state: { pack: s => [s.x, s.y], unpack: ([x, y]) => ({ x, y }) } }
		});
		const path = name + '/shape/__smooth/';
		const rpc = async (client, action, ...args) => {
			const id = client.rpc(path + action, ['r1', ...args]);
			const reply = (await until(() => client.reply(id))).data;
			expect(reply.ok).toBe(true);
			return reply.data;
		};
		const author = await connectClient(server.wsUrl);
		clients.push(author);
		const { you } = await rpc(author, 'sync');
		const topic = CELL_TOPIC_PREFIX + 'arena:r1#50,0';
		// Watch the destination before moving. The cell broadcasts the move
		// and a later stop, independently of any viewer's first-sight update.
		await rpc(author, 'center', { x: 505, y: 5 });
		await rpc(author, 'command', [{ id: 1, cmd: { x: 505, y: 5, revision: 1 } }]);
		await until(() => author.acks().some(m => m.data.id === 1));
		await until(() => author.cellUpdates(topic, you).length >= 2);
		const motion = author.cellUpdates(topic, you);
		expect(motion.map(m => m.data.data)).toEqual([[505, 5], [505, 5]]);
		expect(motion[1].data.t).toBeGreaterThan(motion[0].data.t);

		const json = await connectClient(server.wsUrl);
		const binary = await connectClient(server.wsUrl, [CELL_CAPABILITY]);
		const viewers = [json, binary];
		clients.push(...viewers);
		const expectPositions = expected => {
			expect(json.cellUpdates(topic, you).map(m => m.data.data)).toEqual(expected);
			expect(binary.cellUpdates(topic, you)).toEqual([]);
			const ids = new Map(binary.frames.json.filter(f => f.event === 'entity-keys').flatMap(f => f.data.keys));
			const decoded = binary.frames.binary.map(bytes => parseBinaryFrame(bytes)).filter(Boolean)
				.map(frame => smoothPlugin.decodeCell(frame.payload, frame.schemaVersion, {
					refEpochMs: Date.now(), resolveEntityKey: id => ids.get(id)
				}))
				.flatMap(frame => frame?.event === 'cell-batch' ? frame.data.entries : frame?.event === 'update' ? [frame.data] : [])
				.filter(entry => entry.event !== 'remove' && entry.key === you);
			expect(decoded.map(entry => entry.data)).toEqual(expected);
		};
		for (const client of viewers) {
			const reply = await rpc(client, 'sync');
			expect(reply.states.map(s => s.key)).not.toContain(you);
		}
		expectPositions([]);
		for (const client of viewers) await rpc(client, 'center', { x: 505, y: 5 });
		expectPositions([[505, 5]]);
		for (const client of viewers) await rpc(client, 'center', { x: 506, y: 5 });
		expectPositions([[505, 5]]);
		for (const client of viewers) {
			await rpc(client, 'center', { x: 515, y: 5 });
			const fresh = await rpc(client, 'sync');
			expect(fresh.states.map(s => s.key)).not.toContain(you);
		}
		expectPositions([[505, 5]]);
		for (const client of viewers) await rpc(client, 'center', { x: 505, y: 5 });
		expectPositions([[505, 5], [505, 5]]);
	});

	it('delivers tiered movement over the negotiated per-viewer channel', async () => {
		const name = declareCells({ interest: { cells: true, perViewer: true, radius: 100, cell: 256, position: s => s, lod: [{ within: 40, rate: 1 }, { within: 100, rate: 2 }], hotspot: { nearest: 1, rate: 2 } } });
		const player = await connectClient(server.wsUrl);
		const camera = await connectClient(server.wsUrl);
		clients.push(player, camera);
		const p = player.rpc(name + '/shape/__smooth/sync', ['r1']);
		const c = camera.rpc(name + '/shape/__smooth/sync', ['r1']);
		const first = (await until(() => player.reply(p))).data.data;
		expect((await until(() => camera.reply(c))).data.data.cells).toBeUndefined();
		let seq = 0;
		await until(() => {
			player.rpc(name + '/shape/__smooth/command', ['r1', [{ id: ++seq, cmd: { dx: 1 } }]]);
			return camera.frames.json.some(f => f.topic === SMOOTH_TOPIC_PREFIX + 'arena:r1' && f.event === 'update' &&
				f.data.key === first.you && f.data.data.x > 0);
		}, 3000, 40);
		expect(camera.cellUpdates(CELL_TOPIC_PREFIX + 'arena:r1#0,0', first.you)).toEqual([]);
	});

	it('does not deliver a near-cell update to a peer whose reported view is far away', async () => {
		const name = declareCells();
		const cellTopic = CELL_TOPIC_PREFIX + 'arena:r1#0,0';

		const author = await connectClient(server.wsUrl);
		const farPeer = await connectClient(server.wsUrl);
		clients.push(author, farPeer);

		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const fSync = farPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && farPeer.reply(fSync));
		const youA = author.reply(aSync).data.data.you;
		await sleep(100); // cell subscriptions settle

		// The far peer reports a view centered at {10000, 10000} (cell ~"39,39"),
		// which unsubscribes it from cell "0,0" (well outside the hysteresis keep
		// block around the far center).
		farPeer.rpc(name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		await sleep(100); // the center report re-subscribes the socket's cell block
		// Initial announcements arrived while this peer still viewed the near cell.
		farPeer.frames.json.length = 0;
		farPeer.frames.binary.length = 0;

		// Positive control: the author is on its own cell "0,0" and DOES receive the
		// update there - so the pipeline works and the far peer's zero below is real.
		let cid = 0;
		await until(() => {
			author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: ++cid, cmd: { dx: 1, dy: 0 } }]]);
			return author.cellUpdates(cellTopic, youA).some(frame => frame.data.data.x > 0);
		}, 3000, 40);
		await sleep(80); // let any (erroneous) far-peer delivery arrive before asserting zero
		// The far peer, no longer subscribed to "0,0", received no update there.
		expect(farPeer.cellUpdates(cellTopic, youA).length).toBe(0);
		expect(farPeer.frames.binary.length).toBe(0);
	});

	it('scopes the join snapshot to the joiner cell block (roster fanout is not O(all entities))', async () => {
		const name = declareCells();

		// A first entity moves far away into a distant cell block.
		const mover = await connectClient(server.wsUrl);
		clients.push(mover);
		const mSync = mover.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => mover.reply(mSync));
		const youMover = mover.reply(mSync).data.data.you;
		await sleep(80);
		for (let i = 0; i < 20; i++) mover.rpc(name + '/shape/__smooth/command', ['r1', [{ id: i + 1, cmd: { dx: 400, dy: 400 } }]]);
		await sleep(200); // the mover is now thousands of units away (a far cell)

		// A new joiner at the origin: its scoped join snapshot covers only its own
		// cell block, so the far mover is NOT in the roster it receives.
		const joiner = await connectClient(server.wsUrl);
		clients.push(joiner);
		const jSync = joiner.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => joiner.reply(jSync));
		const states = joiner.reply(jSync).data.data.states || [];
		expect(states.map((s) => s.key)).not.toContain(youMover);
	});

	it('routes ctx.emitEvent to spatial cells, respects global/pos/entity/toAuthor, and excludes distant peers', async () => {
		const name = declareCells({
			apply(state, cmd, ctx) {
				const next = (cmd.dx || cmd.dy) ? { x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) } : state;
				if (cmd.fire) ctx.emitEvent('shot', { n: cmd.fire }, cmd.opts);
				return next;
			}
		});
		const nearCell = CELL_TOPIC_PREFIX + 'arena:r1#0,0';
		const farCell = CELL_TOPIC_PREFIX + 'arena:r1#39,39';
		const allCell = CELL_TOPIC_PREFIX + 'arena:r1#all';
		const baseTopic = SMOOTH_TOPIC_PREFIX + 'arena:r1';

		const author = await connectClient(server.wsUrl);
		const nearPeer = await connectClient(server.wsUrl);
		const farPeer = await connectClient(server.wsUrl);
		clients.push(author, nearPeer, farPeer);

		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const nSync = nearPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const fSync = farPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && nearPeer.reply(nSync) && farPeer.reply(fSync));
		const youFar = farPeer.reply(fSync).data.data.you;
		await sleep(100);

		// Move farPeer's entity and view to (10000, 10000) -> cell 39,39.
		farPeer.rpc(name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		farPeer.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 10000, dy: 10000 } }]]);
		await until(() => farPeer.cellUpdates(farCell, youFar).some((f) => f.data.data.x === 10000));
		await sleep(80);
		author.frames.json.length = 0;
		nearPeer.frames.json.length = 0;
		farPeer.frames.json.length = 0;

		// 1. Default entity-cell emit from a stationary command (state unchanged):
		//    arrives on cell 0,0 for nearPeer, excluded for author (noEcho), absent on farPeer.
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { fire: 1 } }]]);
		await until(() => nearPeer.events(nearCell, 'shot').some((f) => f.data.data.n === 1));
		await sleep(80);
		expect(author.events(undefined, 'shot').filter((f) => f.data.data.n === 1)).toHaveLength(0);
		expect(farPeer.events(undefined, 'shot').filter((f) => f.data.data.n === 1)).toHaveLength(0);
		expect(nearPeer.events(baseTopic, 'shot')).toHaveLength(0);

		// 2. Explicit pos at (10000, 10000) with toAuthor: true:
		//    arrives on farCell for farPeer, arrives directly on baseTopic for author (outside 39,39),
		//    and is absent on nearPeer.
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: { fire: 2, opts: { pos: { x: 10000, y: 10000 }, toAuthor: true } } }]]);
		await until(() => farPeer.events(farCell, 'shot').some((f) => f.data.data.n === 2) && author.events(baseTopic, 'shot').some((f) => f.data.data.n === 2));
		await sleep(80);
		expect(nearPeer.events(undefined, 'shot').filter((f) => f.data.data.n === 2)).toHaveLength(0);
		expect(author.events(undefined, 'shot').filter((f) => f.data.data.n === 2)).toHaveLength(1);

		// 3. Explicit entity targeting farPeer's entity: routes to farCell (39,39).
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 3, cmd: { fire: 3, opts: { entity: youFar } } }]]);
		await until(() => farPeer.events(farCell, 'shot').some((f) => f.data.data.n === 3));
		await sleep(80);
		expect(nearPeer.events(undefined, 'shot').filter((f) => f.data.data.n === 3)).toHaveLength(0);

		// 4. Explicit pos: null routes to the always-visible 'all' cell, reaching both near and far peers.
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 4, cmd: { fire: 4, opts: { pos: null } } }]]);
		await until(() => nearPeer.events(allCell, 'shot').some((f) => f.data.data.n === 4) && farPeer.events(allCell, 'shot').some((f) => f.data.data.n === 4));

		// 5. Explicit global: true routes to room-wide base topic, reaching author, nearPeer and farPeer.
		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 5, cmd: { fire: 5, opts: { global: true } } }]]);
		await until(() =>
			author.events(baseTopic, 'shot').some((f) => f.data.data.n === 5) &&
			nearPeer.events(baseTopic, 'shot').some((f) => f.data.data.n === 5) &&
			farPeer.events(baseTopic, 'shot').some((f) => f.data.data.n === 5)
		);
	});

	it('routes hitTest resolveShot emitEvent to spatial cells unless global is set', async () => {
		const name = declareCells({
			hitTest: {
				resolveShot(ctx, cmd) {
					ctx.emitEvent('impact', { tag: cmd.tag }, cmd.opts);
				}
			}
		});
		const nearCell = CELL_TOPIC_PREFIX + 'arena:r1#0,0';
		const farCell = CELL_TOPIC_PREFIX + 'arena:r1#39,39';
		const baseTopic = SMOOTH_TOPIC_PREFIX + 'arena:r1';

		const shooter = await connectClient(server.wsUrl);
		const nearPeer = await connectClient(server.wsUrl);
		const farPeer = await connectClient(server.wsUrl);
		clients.push(shooter, nearPeer, farPeer);

		const sSync = shooter.rpc(name + '/shape/__smooth/sync', ['r1']);
		const nSync = nearPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const fSync = farPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => shooter.reply(sSync) && nearPeer.reply(nSync) && farPeer.reply(fSync));
		await sleep(100);

		farPeer.rpc(name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		await sleep(100);
		farPeer.frames.json.length = 0;

		// Default shot event routes to shooter's cell (0,0), excluding farPeer.
		shooter.rpc(name + '/shape/__smooth/shoot', ['r1', { cmd: { tag: 'local' } }]);
		await until(() => nearPeer.events(nearCell, 'impact').some((f) => f.data.data.tag === 'local'));
		await sleep(80);
		expect(farPeer.events(undefined, 'impact').filter((f) => f.data.data.tag === 'local')).toHaveLength(0);

		// Explicit pos routes to farCell (39,39).
		shooter.rpc(name + '/shape/__smooth/shoot', ['r1', { cmd: { tag: 'far-pos', opts: { pos: { x: 10000, y: 10000 } } } }]);
		await until(() => farPeer.events(farCell, 'impact').some((f) => f.data.data.tag === 'far-pos'));
		await sleep(80);
		expect(nearPeer.events(undefined, 'impact').filter((f) => f.data.data.tag === 'far-pos')).toHaveLength(0);

		// Global shot event routes to base topic, reaching everyone.
		shooter.rpc(name + '/shape/__smooth/shoot', ['r1', { cmd: { tag: 'room', opts: { global: true } } }]);
		await until(() =>
			nearPeer.events(baseTopic, 'impact').some((f) => f.data.data.tag === 'room') &&
			farPeer.events(baseTopic, 'impact').some((f) => f.data.data.tag === 'room')
		);
	});

	it('packs wire.state once per changed entity per tick across cell updates and owner acks', async () => {
		let packCalls = 0;
		const name = declareCells({
			tickMs: 30,
			wire: {
				state: {
					pack: (s) => { packCalls++; return [s.x, s.y]; },
					unpack: (a) => ({ x: a[0], y: a[1] })
				}
			}
		});
		const cellTopic = CELL_TOPIC_PREFIX + 'arena:r1#0,0';

		const author = await connectClient(server.wsUrl);
		const peer = await connectClient(server.wsUrl);
		clients.push(author, peer);

		const aSync = author.rpc(name + '/shape/__smooth/sync', ['r1']);
		const pSync = peer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => author.reply(aSync) && peer.reply(pSync));
		const youA = author.reply(aSync).data.data.you;
		// Wait for initial join-announcement tick and cell subscriptions to settle.
		await sleep(120);
		author.frames.json.length = 0;
		peer.frames.json.length = 0;
		packCalls = 0;

		author.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 7, dy: 3 } }]]);
		await until(() =>
			author.acks().some((f) => f.data.id === 1) &&
			peer.cellUpdates(cellTopic, youA).some((f) => Array.isArray(f.data.data) && f.data.data[0] === 7)
		);
		await sleep(60);

		expect(packCalls).toBe(1);
		expect(author.acks().find((f) => f.data.id === 1).data.state).toEqual([7, 3]);
		expect(peer.cellUpdates(cellTopic, youA).find((f) => Array.isArray(f.data.data) && f.data.data[0] === 7).data.data).toEqual([7, 3]);
	});

	it('routes same-tick move+emit under broadcastHz and same-tick world.remove to the entity cell without leaking or double-delivering', async () => {
		const name = declareCells({
			tickMs: 25,
			broadcastHz: 10, // broadcastEvery = 4
			apply(state, cmd, ctx) {
				const next = { x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) };
				if (cmd.tag) ctx.emitEvent('fx', { tag: cmd.tag }, cmd.opts);
				return next;
			},
			onTick(world) {
				for (const { key, state } of world.catalog()) {
					if (state.y >= 1000) world.remove(key);
				}
			}
		});
		const cell10 = CELL_TOPIC_PREFIX + 'arena:r1#1,0';
		const allCell = CELL_TOPIC_PREFIX + 'arena:r1#all';

		const mover = await connectClient(server.wsUrl);
		const peer10 = await connectClient(server.wsUrl);
		const farPeer = await connectClient(server.wsUrl);
		clients.push(mover, peer10, farPeer);

		const mSync = mover.rpc(name + '/shape/__smooth/sync', ['r1']);
		const pSync = peer10.rpc(name + '/shape/__smooth/sync', ['r1']);
		const fSync = farPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => mover.reply(mSync) && peer10.reply(pSync) && farPeer.reply(fSync));
		await sleep(120);

		peer10.rpc(name + '/shape/__smooth/center', ['r1', { x: 300, y: 10 }]);
		farPeer.rpc(name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		await sleep(120);
		mover.frames.json.length = 0;
		peer10.frames.json.length = 0;
		farPeer.frames.json.length = 0;

		// Move from (0,0) to (300,0) (cell 1,0) and emit on a skipped broadcast tick -> must route to cell 1,0.
		mover.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 300, dy: 0, tag: 'moved' } }]]);
		await until(() => peer10.events(cell10, 'fx').some((f) => f.data.data.tag === 'moved'));
		await sleep(80);
		expect(farPeer.events(undefined, 'fx').filter((f) => f.data.data.tag === 'moved')).toHaveLength(0);
		expect(farPeer.events(allCell, 'fx')).toHaveLength(0);

		// Move back to cell 0,0 via world.remove trigger (y=1000 -> cell 1,3) with toAuthor: true.
		// Event must route to last cell (1,3), not 'all', so farPeer does not see it and mover is not double-delivered.
		peer10.rpc(name + '/shape/__smooth/center', ['r1', { x: 300, y: 1000 }]);
		await sleep(100);
		mover.frames.json.length = 0;
		peer10.frames.json.length = 0;
		farPeer.frames.json.length = 0;
		mover.rpc(name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: { dx: 0, dy: 1000, tag: 'death', opts: { toAuthor: true } } }]]);
		await until(() => peer10.events(CELL_TOPIC_PREFIX + 'arena:r1#1,3', 'fx').some((f) => f.data.data.tag === 'death'));
		await sleep(100);
		expect(farPeer.events(undefined, 'fx').filter((f) => f.data.data.tag === 'death')).toHaveLength(0);
		expect(mover.events(undefined, 'fx').filter((f) => f.data.data.tag === 'death').length).toBeLessThanOrEqual(1);
	});

	it('handles server-entity emitEvent with toAuthor: true without throwing on sentinel ws', async () => {
		let positioned = false;
		let npcSpawned = false;
		const name = declareCells({
			tickMs: 25,
			apply(state, cmd, ctx) {
				if (cmd.burst) ctx.emitEvent('npc_burst', { by: ctx.key }, { toAuthor: true });
				return state;
			},
			onTick(world) {
				if (!positioned) return true;
				if (!npcSpawned) {
					npcSpawned = true;
					world.ensure('npc:turret', { x: 10, y: 10 });
					world.applyTo('npc:turret', { burst: true });
					return true;
				}
				return false;
			}
		});
		const nearCell = CELL_TOPIC_PREFIX + 'arena:r1#0,0';
		const nearPeer = await connectClient(server.wsUrl);
		const farPeer = await connectClient(server.wsUrl);
		clients.push(nearPeer, farPeer);

		const nSync = nearPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		const fSync = farPeer.rpc(name + '/shape/__smooth/sync', ['r1']);
		await until(() => nearPeer.reply(nSync) && farPeer.reply(fSync));
		expect(nearPeer.reply(nSync).data.ok).toBe(true);
		expect(farPeer.reply(fSync).data.ok).toBe(true);
		const report = () => farPeer.rpc(name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		const center = report();
		expect((await until(() => farPeer.reply(center))).data.ok).toBe(true);
		positioned = true;
		await until(() => nearPeer.events(nearCell, 'npc_burst').some((f) => f.data.data.by === 'npc:turret'));
		// A later reply on the far socket follows any copy sent by this tick.
		const barrier = report();
		expect((await until(() => farPeer.reply(barrier))).data.ok).toBe(true);
		expect(farPeer.events(undefined, 'npc_burst')).toHaveLength(0);
	});
});

describe('cell wire codec numericIds option gating', () => {
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
	});

	it('passes numericIds: true only to createCellWireCodec when createEntityIdRegistry is present', async () => {
		const seenSmoothOpts = [];
		const seenCellOpts = [];
		const makeRuntime = (withRegistry) => ({
			createSmoothAuthority,
			createSmoothWireCodec: (opts) => { seenSmoothOpts.push(opts); return { encode: () => null }; },
			createCellWireCodec: (opts) => { seenCellOpts.push(opts); return { encode: () => null }; },
			...(withRegistry ? { createEntityIdRegistry: () => ({ getOrAssign: () => 1, assign: () => 1, get: () => 1, release: () => {}, entries: () => [] }) } : {}),
			SMOOTH_TOPIC_PREFIX: '__smooth:',
			CELL_TOPIC_PREFIX: '__smoothcell:'
		});

		const platform = {
			publish: () => true,
			publishBinary: () => true,
			subscribe: () => {},
			unsubscribe: () => {}
		};
		const ws = { send: () => {}, getUserData: () => ({ user: { id: 'u1' } }) };
		const ctx = { user: { id: 'u1' }, ws, platform };

		// With createEntityIdRegistry and no encodeBinary -> { numericIds: true } on cell codec only.
		_setSmoothRuntime(makeRuntime(true));
		const room1 = live.smooth({
			topic: (_c, id) => 'numid-a:' + id,
			apply: (s) => s,
			initial: () => ({ x: 0, y: 0 }),
			interest: { cells: true, radius: 500, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await room1.__smoothSync(ctx, '1');
		expect(seenSmoothOpts.at(-1)).toBeUndefined();
		expect(seenCellOpts.at(-1)).toEqual({ numericIds: true });

		// With createEntityIdRegistry and encodeBinary -> preserves encodeBinary + adds numericIds: true on cell codec only.
		const room2 = live.smooth({
			topic: (_c, id) => 'numid-b:' + id,
			apply: (s) => s,
			initial: () => ({ x: 0, y: 0 }),
			encodeBinary: () => new Uint8Array([1]),
			interest: { cells: true, radius: 500, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await room2.__smoothSync(ctx, '1');
		expect(seenSmoothOpts.at(-1)).toMatchObject({ encodeBinary: expect.any(Function) });
		expect(seenSmoothOpts.at(-1).numericIds).toBeUndefined();
		expect(seenCellOpts.at(-1)).toMatchObject({ encodeBinary: expect.any(Function), numericIds: true });

		// Without createEntityIdRegistry -> omits numericIds on both codecs.
		_resetSmooth();
		_setSmoothRuntime(makeRuntime(false));
		const room3 = live.smooth({
			topic: (_c, id) => 'numid-c:' + id,
			apply: (s) => s,
			initial: () => ({ x: 0, y: 0 }),
			interest: { cells: true, radius: 500, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await room3.__smoothSync(ctx, '1');
		expect(seenSmoothOpts.at(-1)).toBeUndefined();
		expect(seenCellOpts.at(-1)).toBeUndefined();
	});
});
