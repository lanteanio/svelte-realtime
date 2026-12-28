// onTick returns milliseconds: the room rests until then, unless something happens earlier.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _drainSmoothOnClose, _smoothDropForReload, _smoothRestoreForReload, _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { findExample, runExample } from './helpers/doc-example.js';

const TICK = 20, WAIT = 380;
const position = (state) => ({ x: state.x, y: state.y });
let mono, workMs, timers, ticks, health, answer, platform, ws, topic;
let sequence = 0;

beforeEach(() => {
	mono = 1000;
	workMs = 0;
	timers = new Map();
	ticks = [];
	health = [];
	answer = () => WAIT;
	setRuntimeEnv({
		clock: { monotonic: () => mono, wallEpoch: () => mono + 100000 },
		timers: {
			set(fn, delay, ...args) {
				const handle = {};
				timers.set(handle, { at: mono + delay, delay, fn: () => fn(...args) });
				return handle;
			},
			clear(handle) { timers.delete(handle); }
		}
	});
	_setSmoothRuntime(runtime);
	platform = mockPlatform();
	ws = mockWs({ id: 'player' });
	topic = 'wait' + ++sequence;
});

afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
});

function declare(options = {}) {
	const shape = live.smooth({
		topic, tickMs: TICK, initial: { x: 0, y: 0 },
		apply: (state, command) => ({ ...state, x: state.x + command.dx }),
		onTick(world, t) {
			ticks.push(t - 100000);
			health.push(world.tickHealth());
			mono += workMs;
			return answer(world, t);
		},
		...options
	});
	for (const op of ['Sync', 'Command', 'Center', 'Shoot']) {
		if (shape['__smooth' + op]) __register(topic + '/' + op.toLowerCase(), shape['__smooth' + op], topic);
	}
	return shape;
}

async function rpc(op, args = [], from = ws) {
	const id = 'wait-' + ++sequence;
	handleRpc(from, toArrayBuffer({ rpc: topic + '/' + op, id, args }), platform);
	for (let count = 0; count < 100; count++) {
		const reply = platform.sent.find((frame) => frame.event === id);
		if (reply) { expect(reply.data).toMatchObject({ ok: true }); return reply.data.data; }
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error('Smooth RPC did not settle');
}

const command = (from) => rpc('command', [[{ id: ++sequence, cmd: { dx: 1 } }]], from);
const rec = () => _smoothTopics.get(topic);

/** The one timer of the room, or null when it has none. */
function next() {
	expect(timers.size).toBeLessThanOrEqual(1);
	return timers.size ? [...timers.values()][0] : null;
}
function fire(late = 0) {
	const [handle, timer] = [...timers.entries()][0];
	timers.delete(handle);
	mono = timer.at + late;
	timer.fn();
}
/** Join, and run the ticks that follow until the room waits. */
async function waiting(options) {
	declare(options);
	await rpc('sync');
	for (let count = 0; count < 50; count++) {
		fire();
		if (next() === null || next().at - mono > TICK) break;
	}
	ticks.length = health.length = 0;
}

it('ticks again after that time and not in between', async () => {
	declare();
	await rpc('sync');
	fire();
	fire();
	fire();
	expect(ticks).toEqual([1020, 1400, 1780]);
	expect(next().at).toBe(2160);
});

it('counts the time from the end of the callback, so a deadline is never early', async () => {
	workMs = 3;
	declare();
	await rpc('sync');
	fire();
	expect(next().at).toBe(1020 + 3 + WAIT);
});

it.each([
	['true', true, TICK], ['false', false, null], ['nothing', undefined, null], ['a string', '380', null],
	['zero', 0, TICK], ['a negative number', -5, TICK], ['-Infinity', -Infinity, TICK],
	['less than a tick', TICK - 1, TICK], ['one tick', TICK, TICK], ['a little more', TICK + 1, TICK + 1],
	['NaN', NaN, null], ['Infinity', Infinity, null],
	['the longest timer', 2147483647, 2147483647], ['more than a timer takes', 2147483648, 2147483647], ['a century', 3.2e12, 2147483647]
])('after %s', async (_name, value, delay) => {
	answer = () => value;
	declare();
	await rpc('sync');
	fire();
	expect(next()?.delay ?? null).toBe(delay);
});

it('does not tick before the time is over when the timer is early', async () => {
	await waiting();
	const { at } = next();
	fire(-1);
	expect(ticks).toEqual([]);
	expect(next().at).toBe(at);
	fire();
	expect(ticks).toEqual([at]);
});

it('waits longer than one timer can', async () => {
	await waiting();
	answer = () => 5e9;
	fire();
	const { at } = next();
	ticks.length = 0;
	fire();
	fire();
	expect(ticks).toEqual([]);
	fire();
	expect(ticks).toEqual([at - 2147483647 + 5e9]);
});

describe('something happens while the room waits', () => {
	it('coalesces wakes, honors an earlier deadline and never creates a room', async () => {
		const shape = declare();
		const ctx = { tenantId: null, platform };
		await shape.wake(ctx);
		expect(rec()).toBeUndefined();
		await rpc('sync');
		fire();
		const { at } = next();
		mono = at - 5;
		await shape.wake(ctx);
		expect(next().at).toBe(at);
		fire();
		answer = () => false;
		await shape.wake(ctx);
		await shape.wake(ctx);
		expect(next().at).toBe(mono + TICK);
		fire();
		expect(ticks).toEqual([1020, at, at + TICK]);
		expect(next()).toBeNull();
		_drainSmoothOnClose(ws);
		await shape.wake(ctx);
		expect(rec()).toBeUndefined();
		expect(next()).toBeNull();
	});

	it('applies the guard and tenant scope before waking a room', async () => {
		const shape = declare({
			topic: (_ctx, key) => topic + key,
			guard: (ctx, key) => ctx.user.id === 'player' && key === '1'
		});
		const ctx = { tenantId: null, platform, user: { id: 'player' } };
		await rpc('sync', ['1']);
		fire();
		const { at } = next();
		await expect(shape.wake(ctx, '2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await shape.wake({ ...ctx, tenantId: 'other' }, '1');
		expect(next().at).toBe(at);
		await shape.wake(ctx, '1');
		expect(next().at).toBe(mono + TICK);
	});

	it.each([
		['a command', {}, () => command()],
		['a join', {}, () => rpc('sync', [], mockWs({ id: 'second' }))],
		['a shot', { interest: { radius: 100, position }, hitTest: { resolveShot: (shot) => { shot.applyTo('player', { dx: 1 }); } } }, () => rpc('shoot', [{ cmd: {} }])],
		['a camera', { interest: { radius: 100, position } }, () => rpc('center', [{ x: 5, y: 5 }])]
	])('%s starts a normal tick, and onTick is asked again', async (_name, options, act) => {
		await waiting(options);
		const rested = next().at - WAIT;
		mono += 100;
		await act();
		expect(next().at).toBe(rested + 100 + TICK);
		fire();
		expect(ticks).toEqual([rested + 100 + TICK]);
		expect(health.at(-1)).toMatchObject({ lagMs: 0, lateTicks: 0, droppedTicks: 0 });
		while (next().at - mono <= TICK) fire();
		expect(next().at).toBe(mono + WAIT);
	});

	it('keeps a deadline that comes before a normal tick would', async () => {
		await waiting();
		const { at } = next();
		mono = at - 10;
		await command();
		expect(next().at).toBe(at);
		fire();
		expect(rec().authority.get('player').state.x).toBe(1);
	});

	it.each([WAIT, false])('runs once with the remaining players after a departure (onTick returned %s)', async (delay) => {
		const seen = [];
		answer = world => { seen.push(world.catalog().map(entry => entry.key).sort()); return delay; };
		await waiting();
		const second = mockWs({ id: 'second' });
		await rpc('sync', [], second);
		fire();
		expect(seen.at(-1)).toEqual(['player', 'second']);
		seen.length = 0;
		_drainSmoothOnClose(second);
		expect(next()?.at).toBe(mono + TICK);
		fire();
		expect(seen).toEqual([['player']]);
		expect(next()?.at).toBe(delay ? mono + WAIT : undefined);
		_drainSmoothOnClose(second);
		expect(next()?.at).toBe(delay ? mono + WAIT : undefined);
	});
});

it('ticks at the normal rate while an entity moves, whatever the number says', async () => {
	declare({ onMissing: (state) => state.x > 0 && state.x < 5 ? { ...state, x: state.x + 1 } : state });
	await rpc('sync');
	await command();
	const steps = [];
	while (next().at - mono <= TICK) {
		steps.push(next().at - mono);
		fire();
	}
	expect(rec().authority.get('player').state.x).toBe(5);
	expect(steps.length).toBeGreaterThanOrEqual(5);
	expect(new Set(steps)).toEqual(new Set([TICK]));
	expect(next().at).toBe(mono + WAIT);
});

describe('the first tick after a wait', () => {
	it('is one step with no debt, like the first one of a room that was at rest', async () => {
		const wake = [];
		for (const value of [false, WAIT]) {
			topic = 'wait' + ++sequence;
			_resetSmooth();
			timers.clear();
			answer = () => value;
			await waiting();
			mono += WAIT - TICK;
			await command();
			fire();
			expect(ticks).toHaveLength(1);
			expect(rec().authority.get('player').state.x).toBe(1);
			wake.push(health.at(-1));
		}
		expect(wake[1]).toEqual(wake[0]);
		expect(wake[1]).toMatchObject({ lagMs: 0, peakLagMs: 0, lateTicks: 0, droppedTicks: 0, overrunBackoffs: 0, achievedHz: null });
	});

	it('does not measure the wait as a slow rate', async () => {
		await waiting();
		answer = () => 5000;
		fire();
		answer = () => true;
		fire();
		expect(health.at(-1)).toMatchObject({ lagMs: 0, achievedHz: null });
		for (const end = mono + 1000; next().at <= end;) fire();
		expect(health.at(-1).achievedHz).toBeCloseTo(1000 / TICK);
	});

	it('reports a timer that fires late and runs one tick', async () => {
		await waiting();
		fire(90);
		expect(ticks).toHaveLength(1);
		expect(health.at(-1)).toMatchObject({ lagMs: 90, lateTicks: 1, droppedTicks: 0 });
		expect(next().at).toBe(mono + WAIT);
	});

	it('does not add a burst from before the wait to one after it', async () => {
		answer = () => true;
		declare();
		await rpc('sync');
		workMs = 25;
		fire();
		answer = () => WAIT;
		workMs = 0;
		fire();
		expect(next().at).toBe(mono + WAIT);
		answer = () => true;
		workMs = 25;
		fire();
		workMs = 0;
		fire();
		expect(health.at(-1).overrunBackoffs).toBe(0);
	});
});

describe('no timer stays behind', () => {
	it('closes the documented match after a turn when its last player leaves', async () => {
		const example = findExample('docs/smoothed-entities.md', 'const turns = new Map()');
		const { match, turns } = await runExample(example, {}, { live }, ['turns']);
		__register(topic + '/sync', match.__smoothSync, topic);
		await rpc('sync', ['table']);
		fire();
		expect(turns.get('match:table')).toEqual({ player: 0, endsAt: mono + 100000 + 20000 });
		expect(next().at).toBe(mono + 20000);
		fire();
		expect(turns.get('match:table').player).toBe(1);
		expect(_smoothTopics.get('match:table').authority.get('player').state.turn).toBe(1);
		_drainSmoothOnClose(ws);
		expect(turns.size).toBe(0);
		expect(_smoothTopics.has('match:table')).toBe(false);
		expect(next()).toBeNull();
	});

	it('when the last visitor leaves', async () => {
		await waiting();
		expect(timers.size).toBe(1);
		_drainSmoothOnClose(ws);
		expect(timers.size).toBe(0);
		expect(rec()).toBe(undefined);
	});

	it('when onTick removes the last entity', async () => {
		await waiting();
		answer = (world) => { world.ensure('npc:guard', { x: 0, y: 0 }); return WAIT; };
		fire();
		while (next().at - mono <= TICK) fire();
		_drainSmoothOnClose(ws);
		expect(timers.size, 'a server entity keeps its room').toBe(1);
		answer = (world) => { world.remove('npc:guard'); return WAIT; };
		fire();
		expect(timers.size).toBe(0);
		expect(rec()).toBe(undefined);
	});

	it('when the rooms are stopped', async () => {
		await waiting();
		_resetSmooth();
		expect(timers.size).toBe(0);
	});

	it('when a development reload drops the room, and a room that is put back asks again', async () => {
		await waiting();
		const saved = new Map(_smoothTopics);
		_smoothDropForReload();
		expect(timers.size).toBe(0);
		_smoothRestoreForReload(saved);
		expect(next().at).toBe(mono + TICK);
		fire();
		expect(ticks).toHaveLength(1);
		while (next().at - mono <= TICK) fire();
		expect(next().at).toBe(mono + WAIT);
	});
});

it('keeps the lease tick while a cluster owner waits to run the hook again', async () => {
	const lease = { epoch: '1', leaseMs: 60000 };
	platform.smooth = {
		ownershipVersion: 1, instanceId: 'one', onMessage() {},
		async acquireOwner() { return lease; }, async renewOwner() { return lease; }, async releaseOwner() { return true; },
		relayBroadcast() {}, relayAck() {}, relayLeave() {}, relayCommand() {}, requestSync() {}, sendSyncReply() {}
	};
	declare();
	await rpc('sync');
	for (let count = 0; count < 20; count++) {
		const from = mono;
		fire();
		expect(next().at - from).toBe(2 * TICK);
	}
	expect(ticks).toEqual([1020, 1400]);
	await command();
	fire();
	expect(ticks.at(-1)).toBe(1420);
	expect(rec().authority.get('player').state.x).toBe(1);
});
