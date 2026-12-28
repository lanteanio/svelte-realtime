// Where do other people see an entity that was let go in full motion? Real
// server, real sockets, the shipped channel, commands every 16 ms.
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
// Transform both module graphs during collection. Each server and its
// client still load fresh instances after the module reset.
import '../src/server.js';
import '../src/client.js';
import '../src/client/smooth-cell-keys.js';
import 'svelte-adapter-uws/plugins/smooth/client';

const TICK = 50;
const SPEED = 0.6; // px per ms
const position = (state) => ({ x: state.x, y: state.y });
const apply = (state, command) => ({ ...state, x: state.x + command.dx });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanup = [];

// Adapters up to 0.6.0-next.99 go to the right place as well, but take every
// silence for missing frames.
const { createSmoother } = await import(new URL('./interpolate.js', import.meta.resolve('svelte-adapter-uws/plugins/smooth/client')).href);
const knowsRest = (() => {
	const smoother = createSmoother({ delayMs: 0, extrapolateMs: 250, snapGapMs: 500 });
	for (const [t, x] of [[0, 0], [50, 10], [100, 20], [150, 20]]) smoother.ingest({ event: 'update', data: { key: 'a', data: { x, y: 0 } }, t }, t);
	const out = { x: 0, y: 0, fresh: -1 };
	smoother.sampleInto('a', smoother.beginFrame(1000), out);
	return out.fresh === 0;
})();

afterEach(async () => {
	for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function until(read, what) {
	for (const end = performance.now() + 5000; performance.now() < end; await wait(5)) {
		const value = read();
		if (value) return value;
	}
	throw new Error('Timed out waiting for ' + what);
}

const coasting = {
	onMissing: (state) => state.v > 0 ? { ...state, x: state.x + state.v, v: state.v - 5 } : state,
	apply: (state, command) => ({ ...state, x: state.x + command.dx, v: 20 })
};
// Distance still to travel from each acknowledged velocity. At 15 the first
// 20 px are already in the position, leaving only 15 + 10 + 5.
const remaining = new Map([[20, 50], [15, 30], [10, 15], [5, 5], [0, 0]]);
const rooms = {
	plain: {},
	slow: { broadcastHz: 10 },
	stagger: { broadcastHz: 10, stagger: true },
	interest: { interest: { radius: 5000, position } },
	sleepy: { interest: { radius: 5000, position, sleepKey: () => null } },
	cells: { interest: { cells: true, radius: 5000, position } },
	coasting,
	paced: { ...coasting, ackHz: 5 }
};

/** A server with modules of its own. `cluster` links it to the others. */
async function serve(cluster) {
	vi.resetModules();
	const { live, realtime, __register, _setSmoothRuntime, _resetSmooth } = await import('../src/server.js');
	const server = await createTestServer({ handler: realtime() });
	cleanup.push(async () => { _resetSmooth(); await server.close(); });
	_setSmoothRuntime(smooth);
	if (cluster) server.platform.smooth = cluster;
	for (const [name, options] of Object.entries(rooms)) {
		const shape = live.smooth({ topic: (_ctx, room) => 'rest:' + room, topicArgs: 1, tickMs: TICK, initial: { x: 0, y: 0, v: 0 }, apply, ...options });
		for (const op of ['Sync', 'Command']) __register(name + '/shape/__smooth/' + op.toLowerCase(), shape['__smooth' + op], name);
	}
	return server;
}

/** Two servers. The first one owns every room, and what they tell each other travels as JSON. */
async function pair(hold) {
	const link = {};
	const lease = { epoch: '1', leaseMs: 60000 };
	const cluster = (here, there) => {
		const tell = (method, ...args) => {
			const copy = JSON.stringify(args);
			const deliver = () => setImmediate(() => link[there]?.[method](...JSON.parse(copy).map((v) => v ?? undefined)));
			if (hold && method === 'onBroadcast' && args[1] === 'update' && args[2].data.x === STOP) {
				// Forward the movement but keep its unchanged repeat in transit.
				if (hold.has(args[0])) {
					hold.set(args[0], deliver);
					return;
				}
				hold.set(args[0], null);
			}
			deliver();
		};
		return {
			ownershipVersion: 1, instanceId: here, onMessage(handlers) { link[here] = handlers; },
			async acquireOwner() { return here === 'one' ? lease : null; },
			async renewOwner() { return here === 'one' ? lease : null; },
			async releaseOwner() { return true; },
			requestSync: (...args) => tell('onSync', ...args),
			sendSyncReply: (topic, corr, _origin, payload, epoch) => tell('onSyncReply', topic, corr, payload, epoch),
			relayBroadcast: (topic, event, data, exclude, seq, epoch) => tell('onBroadcast', topic, event, data, exclude, seq, here, epoch),
			relayCommand: (...args) => tell('onCommand', ...args),
			relayAck: (topic, identity, _origin, payload, epoch) => tell('onAck', topic, identity, payload, epoch),
			relayLeave: (...args) => tell('onLeave', ...args)
		};
	};
	return [await serve(cluster('one', 'two')), await serve(cluster('two', 'one'))];
}

const STEP = SPEED * TICK;
const STOP = 12 * STEP;

it.each(['one server', 'two servers', 'two servers with the stop held back'])('stands where the server has it (%s)', async (servers) => {
	const hold = servers.endsWith('held back') ? new Map() : null;
	const [server, near = server] = servers === 'one server' ? [await serve()] : await pair(hold);
	const { connect, on } = await import('svelte-adapter-uws/client');
	const { createSmoothChannel, SMOOTH_FRESHNESS } = await import('svelte-adapter-uws/plugins/smooth/client');
	const { cellKeys } = await import('../src/client/smooth-cell-keys.js');
	const { __rpc, __events } = await import('../src/client.js');
	const connection = connect({ url: near.wsUrl });
	cleanup.push(() => connection.close());

	// The person who drags, on a connection of their own.
	const hand = new WebSocket(server.wsUrl);
	cleanup.push(() => hand.close());
	const heard = [];
	hand.addEventListener('message', ({ data }) => { if (typeof data === 'string') heard.push(JSON.parse(data)); });
	// A delayed poll can miss an open socket after its deadline.
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('Timed out waiting for the drag socket')), 5000);
		hand.onopen = () => { clearTimeout(timer); resolve(); };
		hand.onerror = () => { clearTimeout(timer); reject(new Error('Could not open the drag socket')); };
	}).finally(() => { hand.onopen = hand.onerror = null; });
	const views = [];
	// A paused event loop can paint before it delivers the next socket read.
	// Measure that independently of position, including either timer order.
	let beat = performance.now();
	let pause = -Infinity;
	let gapMs = 0;
	const heartbeat = setInterval(() => {
		const now = performance.now();
		if (now - beat >= TICK) {
			pause = now;
			gapMs = now - beat;
		}
		beat = now;
	}, 16);
	cleanup.push(() => clearInterval(heartbeat));
	for (const name of hold ? ['plain'] : Object.keys(rooms)) for (const mode of ['push', 'pull']) {
		const room = name + '-' + mode;
		hand.send(JSON.stringify({ rpc: name + '/shape/__smooth/sync', id: room, args: [room] }));
		const key = (await until(() => heard.find((f) => f.topic === '__rpc' && f.event === room), 'the sync of ' + room)).data.data.you;
		const sync = __rpc(name + '/shape/__smooth/sync');
		const view = { name, room, key, seen: [], stalls: [] };
		const ids = cellKeys(__events, () => view.channel?.resync());
		view.channel = createSmoothChannel({
			mode, apply, initial: { x: 0, y: 0, v: 0 }, resolveEntityKey: ids.resolveEntityKey,
			transport: { sendCommand() {}, sync: async () => { const basis = await sync(room); ids.sync(basis); return basis; } }
		});
		cleanup.push(() => view.channel.destroy());
		view.channel.onStall((stalled) => view.stalls.push(stalled));
		const see = (x, freshness) => {
			const now = performance.now();
			const delay = Math.max(now - beat, now - pause < TICK ? gapMs : 0);
			view.seen.push({ x, freshness, now, delay });
		};
		if (mode === 'push') view.channel.onFrame((_local, remote) => {
			const state = remote.get(key);
			if (state) see(state.x, state[SMOOTH_FRESHNESS]);
		});
		else {
			const frames = setInterval(() => view.channel.sample((who, x, _y, _state, freshness) => { if (who === key) see(x, freshness); }), 16);
			cleanup.push(() => clearInterval(frames));
		}
		views.push(view);
	}
	await until(() => views.every((view) => view.seen.length), 'the first frames');
	// Observe the same decoded updates as each channel. Scheduling a relay
	// callback still leaves both the relay and a socket read ahead of us.
	if (hold) for (const view of views) {
		let first, second;
		cleanup.push(on('__smooth:rest:' + view.room).subscribe((frame) => {
			if (frame?.event !== 'update' || frame.data.key !== view.key) return;
			const stamp = frame.t ?? performance.now();
			const x = frame.data.data.x;
			if (x === STOP - 2 * STEP) first ??= stamp;
			if (x === STOP - STEP) second ??= stamp;
			if (x !== STOP) return;
			if (view.stopAt === undefined) {
				view.stopAt = view.seen.length;
				// A sudden acceleration can look like a jump to the smoother.
				view.regular = [second - first, stamp - second].every((ms) => ms >= TICK / 2 && ms <= 2 * TICK);
			} else view.releaseAt ??= view.seen.length;
		}));
	}

	let id = 0;
	const send = ({ name, room }, dx) => hand.send(JSON.stringify({ rpc: name + '/shape/__smooth/command', args: [room, [{ id, cmd: { dx } }]] }));
	const ackFor = (room) => heard.findLast((f) => f.topic === '__smooth:rest:' + room && f.event === 'ack' && f.data.id === id);
	const began = performance.now();
	for (let last = began; hold ? id * STEP < STOP : performance.now() - began < 1000;) {
		if (!hold) await wait(16);
		const now = performance.now();
		const dx = hold ? STEP : (now - last) * SPEED;
		last = now;
		id++;
		for (const view of views) if (view.name !== 'paced') send(view, dx);
		// In the delayed case finish on a whole tick with a known distance.
		if (hold) await until(() => views.every(({ room }) => ackFor(room)), 'both movement acknowledgements');
	}
	// On one server the two joins consume at most two ticks. One command
	// wakes the room, so the fourth tick already includes coasting.
	for (const view of views) if (view.name === 'paced') send(view, STEP);
	for (const view of views) {
		const ack = await until(() => ackFor(view.room), 'the last acknowledgement');
		const { x, v } = ack.data.state;
		view.place = x;
		if (rooms[view.name].onMissing) {
			expect(remaining.has(v), view.room).toBe(true);
			view.place += remaining.get(v);
			if (process.env.REST_REPORT) console.log(view.room, 'ack', x, 'velocity', v, 'stop', view.place);
			if (view.name === 'paced') {
				if (servers === 'one server') expect(v, view.room).toBeLessThan(20);
				expect(view.place, view.room).toBe(STEP + 50);
			}
		}
	}
	if (hold) {
		await until(() => views.every((view) => view.stopAt !== undefined), 'both viewers to receive the last movement');
		for (const { room, place, seen, stopAt, regular } of views) {
			expect(place, room).toBe(STOP);
			await until(() => hold.get('__smooth:rest:' + room), 'the repeated stop for ' + room);
			// A pause can skip every paint between crossing 40 px and
			// exhausting the projection. The next sample is already stale.
			const projected = ({ freshness, x }) => freshness === 'coasting' && x > STOP + 40;
			await until(() => seen.slice(stopAt).some((frame) => projected(frame) || frame.freshness === 'stale'), 'extrapolation for ' + room);
			// Even a 30 px step spread over two ticks projects 75 px. Require
			// the crossing if both the movement and the paints were timely.
			const samples = seen.slice(stopAt);
			if (regular && samples.every(({ delay }) => delay < TICK)) {
				expect(samples.some(projected), room + ' coasting beyond 40 px').toBe(true);
			}
		}
		for (const view of views) {
			expect(view.releaseAt, view.room).toBeUndefined();
			hold.get('__smooth:rest:' + view.room)();
		}
		await until(() => views.every((view) => view.releaseAt !== undefined), 'both viewers to receive the stop repeat');
	}
	await wait(800);
	const settled = views.map((view) => view.seen.length);
	await wait(1200);

	for (const [i, { room, place, seen, stalls, stopAt, releaseAt }] of views.entries()) {
		expect(seen.every(({ x }) => Number.isFinite(x)), room).toBe(true);
		const past = Math.max(...seen.map((frame) => frame.x)) - place;
		if (process.env.REST_REPORT) console.log(room.padEnd(16), 'went past by', past.toFixed(1), 'px');
		expect(seen.at(-1).x, room).toBeCloseTo(place, 3);
		expect(seen[Math.min(settled[i], seen.length) - 1].x, room + ' after 800 ms').toBeCloseTo(place, 3);
		// The 250 ms projection starts at the last movement, anywhere
		// before a pause. A shorter pause can still end in a stale paint.
		// Once the repeat arrives allow 150 ms plus one tick to return,
		// only while the error keeps shrinking.
		let returningUntil = -Infinity;
		for (const [j, { x, freshness, now, delay }] of seen.entries()) {
			const delayed = hold && j >= stopAt ? j < releaseAt : delay >= TICK;
			if (x - place < 40) {
				returningUntil = -Infinity;
			} else if (delayed && (freshness === 'coasting' || freshness === 'stale')) {
				returningUntil = now + 150 + TICK;
			} else if (now <= returningUntil) {
				expect(x, room + ' returning from a late frame').toBeLessThanOrEqual(seen[j - 1].x);
			} else {
				expect(x - place, room).toBeLessThan(40);
			}
		}
		if (!knowsRest) continue;
		expect(seen.at(-1).freshness, room).toBe('live');
		expect(stalls, room).toEqual([]);
	}
}, 30000);
