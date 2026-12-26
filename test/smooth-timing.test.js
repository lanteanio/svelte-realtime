import { afterEach, beforeEach, expect, it } from 'vitest';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { state } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

let mono, wallOffset, timers, stamps, workMs, hitchMs, keepAlive, platform, ws, path;
let healthSnapshots, declared, timerInstalls, timerClears;
let sequence = 0;
beforeEach(() => {
	mono = 0;
	wallOffset = 100000;
	timers = new Map();
	stamps = [];
	timerInstalls = [];
	timerClears = 0;
	healthSnapshots = null;
	declared = false;
	workMs = 0;
	hitchMs = 0;
	keepAlive = true;
	setRuntimeEnv({
		clock: { monotonic: () => mono, wallEpoch: () => mono + wallOffset },
		timers: {
			set(fn, delay, ...args) {
				const handle = {};
				timerInstalls.push(fn);
				timers.set(handle, { at: mono + delay, fn: () => fn(...args) });
				return handle;
			},
			clear(handle) { timerClears++; timers.delete(handle); }
		}
	});
	_setSmoothRuntime(runtime);
	platform = mockPlatform();
	ws = mockWs({ id: 'player' });
	path = 'timing' + ++sequence;
});
function declare(tickMs, options = {}) {
	const shape = live.smooth({
		topic: path, tickMs, initial: { x: 0, y: 0 },
		apply: (state, command) => ({ ...state, x: state.x + command.dx }),
		onTick(world, t) {
			stamps.push(t);
			if (healthSnapshots !== null) healthSnapshots.push(world.tickHealth());
			mono += workMs + hitchMs;
			hitchMs = 0;
			return keepAlive;
		},
		...options
	});
	__register(path + '/sync', shape.__smoothSync, path);
	__register(path + '/command', shape.__smoothCommand, path);
	if (options.hitTest) __register(path + '/shoot', shape.__smoothShoot, path);
	declared = true;
}
afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	state.metricsInstruments = null;
	resetRuntimeEnv();
});

async function rpc(action, args = []) {
	if (!declared) declare(20);
	const id = 'clock-' + ++sequence;
	handleRpc(ws, new TextEncoder().encode(JSON.stringify({ rpc: path + '/' + action, id, args })).buffer, platform);
	for (let count = 0; count < 100; count++) {
		const reply = platform.sent.find(message => message.event === id);
		if (reply) { expect(reply.data.ok).toBe(true); return reply.data.data; }
		await new Promise(resolve => setImmediate(resolve));
	}
	throw new Error('Smooth RPC did not settle');
}

function next() {
	expect(timers.size).toBe(1);
	return [...timers.entries()][0];
}
function fire(late = 0) {
	const [handle, timer] = next();
	timers.delete(handle);
	mono = timer.at + late;
	timer.fn();
}

function installMetrics() {
	const registry = createMetrics();
	live.metrics({
		counter: ({ name, help, labelNames }) => registry.counter(name, help, labelNames),
		histogram: ({ name, help, labelNames, buckets }) => registry.histogram(name, help, { labelNames, buckets }),
		gauge: ({ name, help, labelNames }) => registry.gauge(name, help, labelNames)
	});
	return registry;
}

it('reports capped tick debt and observes the achieved rate recovering after a stall', async () => {
	const metrics = installMetrics();
	healthSnapshots = [];
	await rpc('sync');
	fire(5000);
	while (next()[1].at <= 5020) fire();
	expect(healthSnapshots.at(-1)).toMatchObject({
		lagMs: 0, peakLagMs: 5000, lateTicks: 101, droppedTicks: 149, overrunBackoffs: 0
	});
	expect(healthSnapshots.at(-1).achievedHz).toBeCloseTo(1000 / 5020);
	expect(healthSnapshots[0]).toMatchObject({ lagMs: 5000, droppedTicks: 0 });
	while (next()[1].at <= 7020) fire();
	expect(healthSnapshots.at(-1)).toMatchObject({ achievedHz: 50, droppedTicks: 149 });
	const exposition = await metrics.serialize();
	expect(exposition).toContain('svelte_realtime_smooth_tick_dropped_debt_ticks_sum 149');
	expect(exposition).toContain('svelte_realtime_smooth_ticks_late_total 101');
	const smoothSeries = exposition.split('\n').filter(line => line.startsWith('svelte_realtime_smooth_'));
	expect(smoothSeries.every(line => !line.includes(path))).toBe(true);
});

it('reports backoff as a separate event and does not count idle time as tick debt', async () => {
	const metrics = installMetrics();
	healthSnapshots = [];
	await rpc('sync');
	workMs = 25;
	fire();
	fire();
	workMs = 0;
	keepAlive = false;
	fire();
	expect(healthSnapshots.at(-1)).toMatchObject({ lagMs: 0, peakLagMs: 80, droppedTicks: 5, overrunBackoffs: 1 });
	mono += 10000;
	keepAlive = true;
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	fire();
	expect(healthSnapshots.at(-1)).toMatchObject({
		lagMs: 0, peakLagMs: 80, droppedTicks: 5, overrunBackoffs: 1, achievedHz: null
	});
	const exposition = await metrics.serialize();
	expect(exposition).toContain('svelte_realtime_smooth_tick_dropped_debt_ticks_sum 5');
	expect(exposition).toContain('svelte_realtime_smooth_tick_overrun_backoffs_total 1');
});

it('keeps discarded tick counts finite even for very short periods', async () => {
	const metrics = installMetrics();
	healthSnapshots = [];
	declare(1e-320);
	await rpc('sync');
	fire(1000);
	expect(healthSnapshots.at(-1).droppedTicks).toBe(Number.MAX_SAFE_INTEGER);
	expect(await metrics.serialize()).toContain(`svelte_realtime_smooth_tick_dropped_debt_ticks_sum ${Number.MAX_SAFE_INTEGER}`);
});

it('subtracts callback work from the next delay and keeps long-running cadence', async () => {
	await rpc('sync');
	workMs = 6;
	for (let i = 0; i < 180; i++) fire();
	expect(stamps).toHaveLength(180);
	expect(stamps.at(-1) - stamps[0]).toBe(179 * 20);
	expect(next()[1].at).toBe(181 * 20);
});

it('catches up late timers using actual wall stamps and ignores wall-clock jumps', async () => {
	await rpc('sync');
	fire(45);
	expect(stamps).toEqual([100065, 100065, 100065]);
	expect(next()[1].at).toBe(80);
	wallOffset -= 60000;
	fire();
	expect(stamps.at(-1)).toBe(40080);
	expect(next()[1].at).toBe(100);
	wallOffset += 120000;
	fire();
	expect(stamps.at(-1)).toBe(160100);
	expect(next()[1].at).toBe(120);
});


it('rounds each fractional delay against the original deadline grid', async () => {
	declare(16.25);
	await rpc('sync');
	expect(next()[1].at).toBe(16);
	fire();
	expect(next()[1].at).toBe(33);
	fire();
	expect(next()[1].at).toBe(49);
	fire();
	expect(next()[1].at).toBe(65);
});

it('sends each on-time acknowledgement immediately at the default rate', async () => {
	declare(20, { onTick: undefined, maxCommandsPerTick: 1, broadcastHz: 10 });
	await rpc('sync');
	await rpc('command', [[1, 2, 3].map(id => ({ id, cmd: { dx: 1 } }))]);
	for (let id = 1; id <= 3; id++) {
		fire();
		const acks = platform.sent.filter(m => m.event === 'ack');
		expect(acks).toHaveLength(id);
		expect(acks.at(-1).data).toMatchObject({ id, state: { x: id }, t: 100000 + 20 * id });
	}
});

it('keeps only the final input per catch-up callback when the authority reuses its drain arrays', async () => {
	declare(20, { onTick: undefined, maxCommandsPerTick: 1 });
	await rpc('sync');
	await rpc('command', [Array.from({ length: 10 }, (_, i) => ({ id: i + 1, cmd: { dx: 1 } }))]);
	fire(180);
	const acks = () => platform.sent.filter(m => m.event === 'ack').map(m => [m.data.id, m.data.state.x]);
	expect(acks()).toEqual([[8, 8]]);
	fire();
	expect(acks()).toEqual([[8, 8], [10, 10]]);
});

it.each([1, 2])('shares the last packed cell update with the owner after a slow pack (count=%i)', async count => {
	const packed = [];
	declare(20, {
		onTick: undefined, maxCommandsPerTick: 1,
		interest: { cells: true, radius: 2, cell: 10, position: state => state },
		wire: { state: {
			pack(state) {
				if (state.x === 1 && !packed.length) mono += 60;
				if (state.x) packed.push(state.x);
				return [state.x, state.y];
			},
			unpack: ([x, y]) => ({ x, y })
		} }
	});
	await rpc('sync');
	const peer = ws;
	ws = mockWs({ id: 'author' });
	await rpc('sync');
	const cell = '__smoothcell:' + path + '#0,0';
	expect(peer.isSubscribed(cell)).toBe(true);
	await rpc('command', [Array.from({ length: count }, (_, n) => ({ id: n + 1, cmd: { dx: 1 } }))]);
	fire();
	const updates = platform.published.filter(m => m.topic === cell)
		.flatMap(m => m.event === 'cell-batch' ? m.data.entries : m.event === 'update' ? [m.data] : [])
		.filter(entry => entry.key === 'author');
	const acks = platform.sent.filter(m => m.event === 'ack' && m.ws === ws);
	expect(updates.map(entry => entry.data)).toEqual(count === 1 ? [[1, 0]] : [[1, 0], [2, 0]]);
	expect(acks.map(m => [m.data.id, m.data.state])).toEqual([[count, [count, 0]]]);
	expect(packed).toEqual(count === 1 ? [1] : [1, 2]);
});

it.each([undefined, 10])('reuses a quiet owner update packed on a later broadcast (ackHz=%s)', async ackHz => {
	const packed = [];
	declare(20, {
		broadcastHz: 25, ackHz, maxCommandsPerTick: 1,
		wire: { state: {
			pack({ x }) { packed.push(x); return [x]; },
			unpack: ([x]) => ({ x, y: 0 })
		} }
	});
	await rpc('sync');
	await rpc('command', [[{ id: 1, cmd: { dx: 10 } }]]);
	const player = ws;
	ws = mockWs({ id: 'peer' });
	await rpc('sync');
	await rpc('command', [[1, 2, 3, 4, 5].map(id => ({ id, cmd: { dx: 1 } }))]);
	packed.length = 0;
	if (ackHz) for (let i = 0; i < 5; i++) fire();
	else fire(80);
	expect(platform.published.filter(m => m.event === 'update').map(m => m.data.data)).toEqual([[10], [2], [4]]);
	const acks = platform.sent.filter(m => m.event === 'ack');
	expect(acks.filter(m => m.ws === player).map(m => m.data.state)).toEqual([[10]]);
	expect(acks.filter(m => m.ws === ws).map(m => m.data.state)).toEqual([[5]]);
	expect(packed).toEqual([10, 2, 4, 5]);
});

it('discards a packed update when a newer input commits between broadcasts', async () => {
	declare(20, {
		broadcastHz: 25, ackHz: 10, maxCommandsPerTick: 1,
		wire: { state: { pack: ({ x }) => [x], unpack: ([x]) => ({ x, y: 0 }) } }
	});
	await rpc('sync');
	await rpc('command', [[1, 2, 3, 4, 5].map(id => ({ id, cmd: { dx: 1 } }))]);
	for (let i = 0; i < 5; i++) fire();
	expect(platform.published.filter(m => m.event === 'update').map(m => m.data.data)).toEqual([[2], [4]]);
	expect(platform.sent.filter(m => m.event === 'ack').map(m => m.data.state)).toEqual([[5]]);
});

it('drops pending inputs on a new view on the same socket', async () => {
	declare(20, { ackHz: 5 });
	const first = { __smoothView: '11111111-1111-1111-1111-111111111111' };
	const second = { __smoothView: '22222222-2222-2222-2222-222222222222' };
	await rpc('sync', [first]);
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }], first]);
	fire();
	await rpc('sync', [second]);
	fire();
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
	await rpc('command', [[{ id: 1, cmd: { dx: 2 } }], second]);
	fire(); fire();
	expect(platform.sent.filter(m => m.event === 'ack').map(m => m.data.state.x)).toEqual([3]);
});

it('flushes a pending acknowledgement on a later world correction without a new input', async () => {
	let tick = 0;
	declare(20, { ackHz: 1, onTick(world) {
		if (++tick === 2) world.set('player', { x: 10, y: 1 });
		return true;
	} });
	await rpc('sync');
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	fire();
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
	fire();
	expect(platform.sent.filter(m => m.event === 'ack').map(m => m.data)).toEqual([
		{ id: 1, state: { x: 10, y: 1 }, t: 100040 }
	]);
});

it('flushes the pending author acknowledgement before a hitTest event between ticks', async () => {
	declare(20, {
		ackHz: 5,
		interest: { cells: true, radius: 2, cell: 10, position: state => state },
		hitTest: { resolveShot(ctx) { ctx.emitEvent('colour', {}, { global: true, key: 'effect' }); } }
	});
	const ackIds = () => platform.sent.filter(m => m.event === 'ack').map(m => m.data.id);
	const observed = [];
	const publish = platform.publish;
	platform.publish = (topic, event, data, options) => {
		if (event === 'event') observed.push([data.type, ackIds()]);
		return publish(topic, event, data, options);
	};
	await rpc('sync');
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	fire();
	expect(ackIds()).toEqual([]);
	await rpc('shoot', [{ cmd: {} }]);
	expect(observed).toEqual([['colour', [1]]]);
	fire();
	expect(ackIds()).toEqual([1]);
});

function coordinator() {
	const seen = [];
	let handlers;
	platform.smooth = {
		instanceId: 'owner', ownershipVersion: 1,
		onMessage(h) { handlers = h; },
		async acquireOwner() { return { epoch: '1', leaseMs: 10000 }; },
		async renewOwner() { return { epoch: '1', leaseMs: 10000 }; },
		releaseOwner() {},
		relayAck(...args) { seen.push(['ack', ...args]); },
		relayBroadcast(_topic, kind) { if (kind === 'event') seen.push(['event']); }
	};
	return { seen, send(batch, key = 'remote') { handlers.onCommand(runtime.SMOOTH_TOPIC_PREFIX + path, key, 'edge', batch); } };
}

it('stamps a quiet remote player at flush so it cannot rewind the shared edge clock', async () => {
	const remote = coordinator();
	declare(20, { ackHz: 1 });
	await rpc('sync');
	for (let id = 1; id <= 50; id++) {
		remote.send([{ id, cmd: { dx: 1 } }], 'busy');
		if (id === 1) remote.send([{ id, cmd: { dx: 1 } }], 'quiet');
		fire();
	}
	expect(remote.seen.map(([, , key, edge, payload]) => [key, edge, payload])).toEqual([
		['busy', 'edge', { id: 50, state: { x: 50, y: 0 }, t: 101000 }],
		['quiet', 'edge', { id: 1, state: { x: 1, y: 0 }, t: 101000 }]
	]);
});

it('flushes the remote author before relaying a discrete event, preserving its view', async () => {
	const remote = coordinator();
	declare(20, {
		ackHz: 1, maxCommandsPerTick: 1,
		apply(state, cmd, ctx) {
			if (cmd.fire) ctx.emitEvent('shot', {});
			return { x: state.x + 1, y: 0 };
		}
	});
	await rpc('sync');
	const view = '11111111-1111-1111-1111-111111111111';
	remote.send([{ id: 1, cmd: {}, __smoothView: view }, { id: 2, cmd: { fire: true } }]);
	fire();
	expect(remote.seen).toEqual([]);
	fire();
	expect(remote.seen).toEqual([
		['ack', runtime.SMOOTH_TOPIC_PREFIX + path, 'remote', 'edge',
			{ id: 2, state: { x: 2, y: 0 }, t: 100040, __smoothView: view }, '1'],
		['event']
	]);
});

it.each([undefined, 5])('routes a custom keyless surrogate acknowledgement to its edge (ackHz %s)', async ackHz => {
	const remote = coordinator();
	_setSmoothRuntime({ ...runtime, createSmoothAuthority(options) {
		const authority = runtime.createSmoothAuthority(options);
		const drain = authority.drain.bind(authority);
		authority.drain = () => {
			const result = drain();
			return { ...result, acks: result.acks.map(({ id, state, ws }) => ({ id, state, ws })) };
		};
		return authority;
	} });
	declare(20, { ackHz });
	await rpc('sync');
	remote.send([{ id: 1, cmd: { dx: 2 } }]);
	fire();
	expect(remote.seen).toEqual([
		['ack', runtime.SMOOTH_TOPIC_PREFIX + path, 'remote', 'edge', { id: 1, state: { x: 2, y: 0 }, t: 100020 }, '1']
	]);
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
});

it('coalesces a catch-up burst to one final acknowledgement and one timer', async () => {
	declare(20, { maxCommandsPerTick: 1 });
	await rpc('sync');
	await rpc('command', [Array.from({ length: 5 }, (_, i) => ({ id: i + 1, cmd: { dx: 1 } }))]);
	const before = timerInstalls.length;
	const beforeClears = timerClears;
	fire(80);
	expect(stamps).toHaveLength(5);
	expect(_smoothTopics.get(path).authority.get('player').state.x).toBe(5);
	expect(platform.sent.filter(m => m.event === 'ack').map(m => [m.data.id, m.data.state.x])).toEqual([[5, 5]]);
	expect(timerInstalls.length - before).toBe(1);
	expect(timerClears).toBe(beforeClears);
	expect(new Set(timerInstalls)).toHaveLength(1);
});

it('paces continuous acknowledgements separately, flushes corrections and sends the last idle ack', async () => {
	let corrected = false;
	declare(20, {
		ackHz: 10, maxCommandsPerTick: 1, broadcastHz: 12.5,
		apply(state, cmd, ctx) {
			if (cmd.discrete) ctx.emitEvent('action', {});
			return { x: state.x + 1, y: 0 };
		},
		onTick(world) {
			if (corrected) { corrected = false; world.set('player', { x: 50, y: 0 }); }
		}
	});
	await rpc('sync');
	await rpc('command', [Array.from({ length: 7 }, (_, i) => ({ id: i + 1, cmd: { discrete: i === 1 } }))]);
	const ackIds = () => platform.sent.filter(m => m.event === 'ack').map(m => m.data.id);
	fire();
	expect(ackIds()).toEqual([]);
	fire();
	expect(ackIds()).toEqual([2]); // discrete event
	corrected = true;
	fire();
	expect(ackIds()).toEqual([2, 3]);
	expect(platform.sent.filter(m => m.event === 'ack').at(-1).data.state.x).toBe(50);
	fire();
	expect(ackIds()).toEqual([2, 3]);
	fire();
	expect(ackIds()).toEqual([2, 3, 5]); // cadence deadline
	fire(); fire();
	expect(ackIds()).toEqual([2, 3, 5]);
	fire(); // idle after the last command
	expect(ackIds()).toEqual([2, 3, 5, 7]);
	fire(); // the last place once more
	expect(ackIds()).toEqual([2, 3, 5, 7]);
	expect(timers.size).toBe(0);
});

it('drops an old socket deferred acknowledgement when the identity is rebound', async () => {
	declare(20, { ackHz: 5 });
	await rpc('sync');
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	fire();
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
	ws = mockWs({ id: 'player' });
	await rpc('sync');
	fire();
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
});

it('discards deferred acknowledgements when the room loses its owner lease', async () => {
	declare(20, { ackHz: 5 });
	await rpc('sync');
	const rec = _smoothTopics.get(path);
	let fenced = false;
	platform.smooth = { releaseOwner() {} };
	platform.clockFence = { fenced: () => fenced };
	rec.owned = true;
	rec.ownerEpoch = '1';
	rec.ownerDeadline = 10000;
	rec.registry.set('player', ws);
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	fire();
	expect(rec.pendingAcks.size).toBe(1);
	fenced = true;
	fire();
	expect(rec.pendingAcks.size).toBe(0);
	expect(platform.sent.some(m => m.event === 'ack')).toBe(false);
});

it.each([0, 0.2, -1, NaN, Infinity, '20'])('rejects invalid acknowledgement rates (%s)', ackHz => {
	expect(() => declare(20, { ackHz })).toThrow('ackHz');
});

it('runs every owed tick after a stall, eight per callback', async () => {
	await rpc('sync');
	fire(1000);
	expect(stamps).toHaveLength(8);
	expect(new Set(stamps)).toEqual(new Set([101020]));
	// The rest of the debt is due now, not a period later.
	expect(next()[1].at).toBe(1020);
	let callbacks = 1;
	while (next()[1].at <= 1020) {
		const before = stamps.length;
		fire();
		expect(stamps.length - before).toBeLessThanOrEqual(8);
		callbacks++;
	}
	// Deadlines 20, 40, ..., 1020.
	expect(stamps).toHaveLength(51);
	expect(callbacks).toBe(7);
	expect(next()[1].at).toBe(1040);
});

it('drops only the debt beyond two seconds after a longer stall', async () => {
	await rpc('sync');
	fire(5000);
	while (next()[1].at <= 5020) fire();
	// The first deadline (20), then the two seconds owed up to 5020.
	expect(stamps).toHaveLength(1 + 2000 / 20 + 1);
	expect(next()[1].at).toBe(5040);
});

it('keeps sixty-Hz rooms on wall time when timers fire late under load', async () => {
	declare(1000 / 60);
	await rpc('sync');
	const start = next()[1].at;
	// Most callbacks run 5 ms late; every tenth is held up for 300 ms, far
	// more than eight ticks.
	for (let i = 0; mono < start + 10000 || next()[1].at <= mono; i++) fire(i % 10 === 9 ? 300 : 5);
	const owed = Math.floor((mono - start) / (1000 / 60) + 1e-9) + 1;
	expect(owed).toBeGreaterThanOrEqual(600);
	expect(stamps.length).toBe(owed);
});

it('does not accrue simulation debt while a room is idle', async () => {
	await rpc('sync');
	keepAlive = false;
	fire();
	expect(timers.size).toBe(0);
	mono = 10000;
	keepAlive = true;
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	expect(next()[1].at).toBe(10020);
	fire();
	expect(stamps).toHaveLength(2);
	expect(platform.sent.filter(message => message.event === 'ack').at(-1).data.t).toBe(110020);
});

it('stops catch-up when the clock fence removes cluster ownership', async () => {
	await rpc('sync');
	const record = _smoothTopics.get(path);
	let releases = 0;
	platform.smooth = { releaseOwner: () => { releases++; } };
	platform.clockFence = { fenced: () => stamps.length === 1 };
	record.owned = true;
	record.ownerEpoch = '1';
	record.ownerDeadline = 10000;
	record.registry.set('player', ws);
	fire(100);
	expect(stamps).toHaveLength(1);
	expect(releases).toBe(1);
	expect(record.owned).toBe(false);
	expect(timers.size).toBe(0);
});

it('keeps fractional sixty-Hz deadlines within one timer millisecond', async () => {
	declare(1000 / 60);
	await rpc('sync');
	workMs = 6;
	for (let i = 0; i < 600; i++) fire();
	expect(Math.abs(stamps.at(-1) - stamps[0] - 599 * 1000 / 60)).toBeLessThan(1.1);
});

it('drops the debt and waits a full period when each tick costs more than a period', async () => {
	await rpc('sync');
	workMs = 25;
	fire();
	expect(stamps).toHaveLength(8);
	// One burst that ends owing more than it started may be a hitch.
	expect(next()[1].at).toBeLessThanOrEqual(mono);
	fire();
	expect(stamps).toHaveLength(16);
	// The second in a row cannot catch up: ticks cost more than a period.
	expect(next()[1].at).toBe(mono + 20);
	for (let i = 0; i < 100; i++) {
		const before = stamps.length;
		fire();
		expect(stamps.length - before).toBe(8);
		expect(next()[1].at).toBe(mono + 20);
	}
});

it('bounds catch-up in ticks as well as time for a short tickMs', async () => {
	declare(1);
	await rpc('sync');
	const start = next()[1].at;
	fire(2000);
	while (next()[1].at <= mono) fire();
	// The first deadline, then the last 120 owed ticks and the one due now.
	expect(stamps).toHaveLength(1 + 120 + 1);
	expect(next()[1].at).toBe(start + 2000 + 1);
});

it('keeps the debt after one slow tick and pays it off', async () => {
	await rpc('sync');
	for (let i = 0; i < 5; i++) fire();
	workMs = 6;
	hitchMs = 300;
	fire();
	// The 300 ms tick left the burst owing more than it started, once.
	expect(stamps).toHaveLength(5 + 8);
	expect(next()[1].at).toBeLessThanOrEqual(mono);
	const start = stamps[0] - 100000 - 20;
	while (next()[1].at <= mono) fire();
	// Every deadline up to now ran: 20, 40, ..., the one due next is a period away.
	const due = next()[1].at;
	expect(stamps).toHaveLength((due - 20 - start) / 20);
	expect(due).toBeGreaterThan(mono);
	expect(due - mono).toBeLessThanOrEqual(20);
	// A 150 ms tick leaves debt that the next callback pays off in a few
	// ticks. Catching up clears the hitch, so a second one keeps its debt too.
	for (let round = 0; round < 2; round++) {
		for (let i = 0; i < 5; i++) fire();
		hitchMs = 150;
		fire();
		expect(next()[1].at).toBeLessThanOrEqual(mono);
		const before = stamps.length;
		fire();
		expect(stamps.length - before).toBeLessThan(8);
		expect(next()[1].at).toBeGreaterThan(mono);
	}
});

it('forgets a lost burst once the room goes idle and wakes again', async () => {
	await rpc('sync');
	workMs = 25;
	fire();
	// One burst lost ground; the rest of its debt is due now.
	expect(next()[1].at).toBeLessThanOrEqual(mono);
	workMs = 0;
	keepAlive = false;
	fire();
	expect(timers.size).toBe(0);
	mono += 1000;
	keepAlive = true;
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	workMs = 6;
	hitchMs = 300;
	fire();
	// A single hitch on the first tick after the wake keeps its debt.
	expect(next()[1].at).toBeLessThanOrEqual(mono);
});

it('counts only whole discarded ticks and does not round a partial-tick debt overshoot up', async () => {
	const metrics = installMetrics();
	healthSnapshots = [];
	await rpc('sync');
	// tickMs = 20, maxDebt = 2000. After first tick at mono = 20 + 2025 = 2045,
	// tickDue = 40, debt = 2005 (5 ms over maxDebt -> 0 whole ticks dropped).
	fire(2025);
	while (next()[1].at <= mono) fire();
	expect(healthSnapshots.at(-1).droppedTicks).toBe(0);

	// Now overshoot by 2045 ms (debt = 2025 -> 25 ms over maxDebt = 1 whole tick + 5 ms, NOT 2).
	fire(2045);
	while (next()[1].at <= mono) fire();
	expect(healthSnapshots.at(-1).droppedTicks).toBe(1);
	expect(await metrics.serialize()).toContain('svelte_realtime_smooth_tick_dropped_debt_ticks_sum 1');
});
