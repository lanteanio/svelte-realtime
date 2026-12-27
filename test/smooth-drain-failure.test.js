// A callback that throws inside the authoritative smooth tick: real sockets,
// the installed adapter authority, and the realtime tick timer held so each
// test fires ticks one at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { format } from 'node:util';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, close, __register, onError, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothTopics, _purgeSmoothUser } from '../src/server/smooth.js';
import { state as serverState } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

const TICK_MS = 41;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, timeout = 4000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
		await sleep(2);
	}
}

let server, clients, ticks, mono, handled, sequence = 0;
beforeEach(async () => {
	clients = [];
	ticks = new Map();
	handled = [];
	mono = 1_000_000;
	setRuntimeEnv({
		clock: { monotonic: () => mono },
		timers: {
			set(callback, ms, ...args) {
				if (ms !== TICK_MS) return setTimeout(callback, ms, ...args);
				const handle = { unref() {} };
				ticks.set(handle, () => callback(...args));
				return handle;
			},
			clear(handle) { if (!ticks.delete(handle)) clearTimeout(handle); }
		}
	});
	_setSmoothRuntime(smooth);
	server = await createTestServer({ handler: {
		message(ws, ctx) { if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform); },
		close
	} });
});

afterEach(async () => {
	serverState.serverErrorHandler = null;
	vi.restoreAllMocks();
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
	for (const client of clients) client.ws.close();
	await server?.close();
});

/**
 * Advance the clock one tick and fire every armed smooth tick once; a throw
 * escapes into the test. Advancing with each tick keeps every rearm exactly
 * one tickMs ahead, so the next tick is held here too.
 */
function tick() {
	const due = [...ticks];
	ticks.clear();
	mono += TICK_MS;
	for (const [, fire] of due) fire();
}

function declare(config) {
	const name = 'drain' + ++sequence;
	const shape = live.smooth({ topic: name, tickMs: TICK_MS, initial: { x: 0 }, ...config });
	__register(name + '/s/__smooth/sync', shape.__smoothSync, name);
	// Record when each command batch finished its handler, held or not.
	__register(name + '/s/__smooth/command', live.volatile(async (ctx, ...args) => {
		try { await shape.__smoothCommand(ctx, ...args); } finally { handled.push(args); }
	}), name);
	if (config.hitTest) __register(name + '/s/__smooth/shoot', shape.__smoothShoot, name);
	return {
		name,
		record: () => _smoothTopics.get(name),
		async sync() {
			const ws = new WebSocket(server.wsUrl);
			const json = [];
			ws.addEventListener('message', ({ data }) => json.push(JSON.parse(String(data))));
			const client = { ws, json, acks: () => json.filter(f => f.topic === '__smooth:' + name && f.event === 'ack').map(f => f.data) };
			clients.push(client);
			await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
			const id = 'sync' + ++sequence;
			ws.send(JSON.stringify({ rpc: name + '/s/__smooth/sync', id, args: [] }));
			const reply = await until(() => json.find(f => f.topic === '__rpc' && f.event === id), 'sync reply');
			return { client, reply };
		},
		async join() {
			const { client, reply } = await this.sync();
			expect(reply.data.ok).toBe(true);
			client.you = reply.data.data.you;
			return client;
		},
		async command(client, batch) {
			const before = handled.length;
			client.ws.send(JSON.stringify({ rpc: name + '/s/__smooth/command', args: [batch] }));
			await until(() => handled.length > before, 'command handled');
		},
		shoot(client, cmd) {
			client.ws.send(JSON.stringify({ rpc: name + '/s/__smooth/shoot', args: [{ cmd, rt: Date.now() }] }));
		},
		updates: (client, key) => client.json.filter(f => f.topic === '__smooth:' + name && f.event === 'update' && f.data.key === key).map(f => f.data.data)
	};
}

const step = (state, cmd) => ({ x: state.x + cmd.dx });
const lines = spy => spy.mock.calls.filter(call => String(call[0]).includes('REALTIME-ERR-SMOOTH-DRAIN'));

describe('a throwing smooth callback inside the authoritative tick', () => {
	it.each([
		['the default drain', {}],
		['a command budget', { maxCommandsPerTick: 2 }],
		['a reduced broadcast rate', { broadcastHz: 1000 / TICK_MS / 2 }],
		['area of interest', { interest: { radius: 1000, position: state => ({ x: state.x, y: 0 }) } }]
	])('delivers committed output once, discards the failing queue and keeps ticking with %s', async (_mode, config) => {
		const errors = [];
		onError((path, error) => errors.push({ path, error }));
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const room = declare({ apply: step, ...config });
		const first = await room.join();
		const failing = await room.join();
		const later = await room.join();
		tick(); // announce the joins
		await room.command(first, [{ id: 1, cmd: { dx: 1 } }]);
		await room.command(failing, [{ id: 1, cmd: { dx: 4 } }, { id: 2, cmd: null }, { id: 3, cmd: { dx: 5 } }]);
		await room.command(later, [{ id: 1, cmd: { dx: 3 } }]);

		expect(() => tick()).not.toThrow();
		await until(() => first.acks().length === 1, 'committed acknowledgement');
		expect(first.acks()[0]).toMatchObject({ id: 1, state: { x: 1 } });
		// Every queued command of the failing entity goes, valid ones included.
		expect(room.record().authority.get(failing.you).queue).toEqual([]);
		expect(room.record().authority.get(failing.you).state).toEqual({ x: 0 });
		expect(errors).toHaveLength(1);
		expect(errors[0].path).toBe(room.name);
		expect(errors[0].error).toBeInstanceOf(smooth.SmoothDrainError);
		expect(errors[0].error.cause).toBeInstanceOf(TypeError);

		await until(() => later.acks().length === 1, 'acknowledgement for the later entity in the same drain');
		expect(later.acks()[0]).toMatchObject({ id: 1, state: { x: 3 } });
		tick();
		await until(() => room.updates(later, first.you).some(s => s.x === 1), 'the committed update reaching an observer');
		await sleep(30);
		expect(first.acks()).toHaveLength(1);
		expect(failing.acks()).toEqual([]);
		expect(errors).toHaveLength(1);
		expect(room.updates(later, first.you).filter(s => s.x === 1)).toHaveLength(1);
		// With a handler installed nothing prints.
		expect(lines(printed)).toEqual([]);
		// Erasing the user also forgets the hold kept under its identity.
		expect(room.record().drainHolds.has(failing.you)).toBe(true);
		expect(_purgeSmoothUser(null, failing.you)).toBeGreaterThan(0);
		expect(room.record().drainHolds).toBeNull();
	});

	it('holds a repeatedly failing entity off with a growing backoff while the others keep acknowledging', async () => {
		let reports = 0;
		onError(() => { reports++; });
		const room = declare({ apply: step });
		const failing = await room.join();
		const other = await room.join();
		tick();
		let otherId = 0;
		const failAt = [];
		for (let t = 0; t < 12; t++) {
			await room.command(failing, [{ id: 100 + t, cmd: null }]);
			await room.command(other, [{ id: ++otherId, cmd: { dx: 1 } }]);
			const before = reports;
			tick();
			if (reports > before) failAt.push(t);
		}
		// One tick of hold after the first failure, then two, then four.
		expect(failAt).toEqual([0, 2, 5, 10]);
		await until(() => other.acks().some(a => a.id === otherId), 'the other entity caught up');
		expect(other.acks().at(-1).state).toEqual({ x: otherId });
		// Commands sent during a hold were discarded, not queued for later.
		expect(room.record().authority.get(failing.you).queue).toEqual([]);

		// After a quiet minute the backoff starts over and a valid command applies.
		// The other entity comes to rest, its place goes out once more and the room stops ticking.
		for (let i = 0; i < 3; i++) tick();
		expect(ticks.size).toBe(0);
		mono += 60_000;
		await room.command(failing, [{ id: 500, cmd: { dx: 7 } }]);
		tick();
		await until(() => failing.acks().length === 1, 'acknowledgement after the hold');
		expect(failing.acks()[0]).toMatchObject({ id: 500, state: { x: 7 } });

		// A fresh failure after the quiet minute starts back at streak 1.
		await room.command(failing, [{ id: 501, cmd: null }]);
		tick();
		expect(room.record().drainHolds.get(failing.you).streak).toBe(1);
	});

	it('names the failing entity even when an earlier entity ends its tick on the state it started with', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const SPAWN = Object.freeze({ x: 100 });
		let inject = null;
		const room = declare({
			apply: (state, cmd) => cmd.spawn || cmd.respawn ? SPAWN : step(state, cmd),
			onMissing: (state, last) => last && last.spawn ? { x: state.x + 1 } : state,
			onTick(world) {
				if (inject !== null) { world.applyTo(inject, { respawn: true }); inject = null; }
			}
		});
		const earlier = await room.join();
		const failing = await room.join();
		tick();
		await room.command(earlier, [{ id: 1, cmd: { spawn: true } }]);
		inject = earlier.you;
		tick(); // earlier sits on SPAWN, active; the hook queues its respawn
		await room.command(failing, [{ id: 1, cmd: null }]);
		// earlier coasts off SPAWN and its respawn puts it back on the same object,
		// so the failed drain reports nothing for it; then failing's apply throws.
		tick();
		expect(errors).toHaveLength(1);
		expect(room.record().authority.get(failing.you).queue).toEqual([]);
		expect(room.record().drainHolds.has(failing.you)).toBe(true);
		expect(room.record().drainHolds.has(earlier.you)).toBe(false);
		await room.command(earlier, [{ id: 2, cmd: { dx: 1 } }]);
		tick();
		await until(() => earlier.acks().some(a => a.id === 2), 'the earlier entity is not held');
		expect(earlier.acks().find(a => a.id === 2).state).toEqual({ x: 101 });
	});

	it('holds every entity whose command failed in the same tick', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const room = declare({ apply: step });
		const first = await room.join();
		const second = await room.join();
		tick();
		await room.command(first, [{ id: 1, cmd: null }]);
		await room.command(second, [{ id: 1, cmd: null }]);
		tick();
		expect(errors).toHaveLength(1);
		expect(errors[0].failures.map(failure => failure.key).sort()).toEqual([first.you, second.you].sort());
		for (const peer of [first, second]) {
			expect(room.record().authority.get(peer.you).queue).toEqual([]);
			expect(room.record().drainHolds.has(peer.you)).toBe(true);
		}
	});

	it('delivers owner commands committed before a failing injection, preserves sibling injections across backoff, and keeps commands and coasting unheld', async () => {
		const errors = [];
		const sent = [];
		const sentAtReport = [];
		onError((path, error) => { errors.push(error); sentAtReport.push([...sent]); });
		const sendWire = server.platform.sendWire.bind(server.platform);
		vi.spyOn(server.platform, 'sendWire').mockImplementation((ws, topic, event, data, codec) => {
			sent.push(event + ':' + data?.id);
			return sendWire(ws, topic, event, data, codec);
		});
		let injectBatch = null;
		const room = declare({
			apply: (state, cmd) => {
				if (cmd.boom) throw new RangeError('injected command rejected');
				return step(state, cmd);
			},
			// One coasting step after each command, then rest.
			onMissing: (state) => state.coasted ? state : { x: state.x + 1, coasted: true },
			onTick(world) {
				if (injectBatch !== null) {
					const { key, cmds } = injectBatch;
					injectBatch = null;
					for (const cmd of cmds) world.applyTo(key, cmd);
				}
			}
		});
		const owner = await room.join();
		const observer = await room.join();
		tick();
		injectBatch = { key: owner.you, cmds: [{ dx: 10 }, { boom: true }, { dx: 20 }] };
		await room.command(owner, [{ id: 1, cmd: { dx: 2 } }]);
		tick(); // applies id 1; the hook queues [good +10, boom, good +20] for the next drain
		await until(() => owner.acks().length === 1, 'first acknowledgement');
		expect(errors).toEqual([]);
		await room.command(owner, [{ id: 2, cmd: { dx: 3 } }]);
		tick(); // id 2 commits (x=5), then the boom injection throws
		await until(() => owner.acks().length === 2, 'acknowledgement committed before the failing injection');
		expect(owner.acks()[1]).toMatchObject({ id: 2, state: { x: 5 } });
		await until(() => room.updates(observer, owner.you).some(s => s.x === 5), 'observer update');
		expect(errors).toHaveLength(1);
		expect(errors[0].cause).toBeInstanceOf(RangeError);
		// The committed acknowledgement left before the error was reported.
		expect(sentAtReport[0]).toContain('ack:2');
		expect(room.record().authority.get(owner.you).serverQueue).toEqual([]);
		// Only the failing entry was dropped; its sibling injections wait in the stash.
		expect(room.record().drainHolds.get(owner.you).stash).toEqual([{ dx: 10 }, { dx: 20 }]);
		// Commands and coasting are NOT held: the entity coasts on the very next tick (x=6)
		// while the stashed injections wait out the 1-tick backoff.
		tick();
		expect(room.record().authority.get(owner.you).state).toEqual({ x: 6, coasted: true });
		expect(room.record().drainHolds.get(owner.you).stash).toEqual([{ dx: 10 }, { dx: 20 }]);
		// On the next tick the backoff ends, the stashed +10 and +20 flush and apply (x=36),
		// AND the client's own command applies right alongside them (x=37).
		await room.command(owner, [{ id: 3, cmd: { dx: 1 } }]);
		tick();
		await until(() => owner.acks().some(a => a.id === 3), 'command and flushed injections');
		expect(owner.acks().find(a => a.id === 3).state).toEqual({ x: 37 });
		expect(room.record().drainHolds.get(owner.you).stash).toBeNull();
		expect(errors).toHaveLength(1);
		expect(room.updates(observer, owner.you).filter(s => s.x === 5)).toHaveLength(1);
	});

	it('backs off a repeatedly failing applyTo injection and keeps ticking while stashed injections wait', async () => {
		let reports = 0;
		onError(() => { reports++; });
		let injectTarget = null;
		let injectCmd = { boom: true };
		const room = declare({
			apply: (state, cmd) => {
				if (cmd.boom) throw new Error('bad injection');
				return step(state, cmd);
			},
			onTick(world) {
				if (injectTarget !== null) world.applyTo(injectTarget, injectCmd);
			}
		});
		const target = await room.join();
		const later = await room.join();
		injectTarget = target.you;
		// Prime the first failing injection into serverQueue during the join tick so t=0 drains it.
		tick();
		let laterId = 0;
		const failAt = [];
		for (let t = 0; t < 12; t++) {
			await room.command(later, [{ id: ++laterId, cmd: { dx: 1 } }]);
			const before = reports;
			tick();
			if (reports > before) failAt.push(t);
		}
		// One tick of hold after the first failure, then two, then four.
		expect(failAt).toEqual([0, 2, 5, 10]);
		await until(() => later.acks().some(a => a.id === laterId), 'later entity keeps acknowledging');
		expect(later.acks().at(-1).state).toEqual({ x: laterId });

		// On a freshly held entity, inject a valid command through the real world
		// hook while the hold is active and stop all further commands/injections:
		// the room must keep ticking until the stashed injection flushes.
		injectTarget = null;
		const held = await room.join();
		injectTarget = held.you;
		injectCmd = { boom: true };
		tick();
		injectCmd = { dx: 42 };
		tick();
		injectTarget = null;
		const hold = room.record().drainHolds.get(held.you);
		expect(hold?.stash).toEqual([{ dx: 42 }]);
		while (hold.stash !== null) {
			expect(ticks.size).toBeGreaterThan(0);
			tick();
		}
		expect(room.record().authority.get(held.you).state).toEqual({ x: 42 });
	});

	it('keeps server injections landing on an entity whose own command failed', async () => {
		onError(() => {});
		let inject = null;
		let accepted = null;
		const room = declare({
			apply: step,
			onTick(world) {
				if (inject !== null) { accepted = world.applyTo(inject, { dx: 7 }); inject = null; }
			}
		});
		const target = await room.join();
		const observer = await room.join();
		tick();
		await room.command(target, [{ id: 1, cmd: null }]);
		inject = target.you;
		// target's command fails; the hook runs right after in the same tick,
		// while target's commands are held, and injects damage.
		tick();
		expect(room.record().drainHolds.has(target.you)).toBe(true);
		expect(accepted).toBe(true);
		tick();
		await until(() => room.updates(observer, target.you).some(s => s.x === 7), 'the injection reaching the held entity');
		expect(room.record().authority.get(target.you).state).toEqual({ x: 7 });
	});

	it('suppresses onMissing after it threw while commands still apply, even when the world hook wakes the entity', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		let coasting = null;
		const room = declare({
			apply: step,
			onMissing: (state, last) => {
				if (last.dx > 1) throw new Error('cannot coast');
				return state.x >= 12 ? state : { x: state.x + last.dx };
			},
			onTick(world) {
				// Pushes the entity every tick, which wakes onMissing each time.
				if (coasting !== null) world.set(coasting, { x: world.get(coasting).x });
			}
		});
		const entity = await room.join();
		const drifting = await room.join();
		tick();
		await room.command(entity, [{ id: 1, cmd: { dx: 9 } }]);
		await room.command(drifting, [{ id: 1, cmd: { dx: 1 } }]);
		tick(); // both commands apply
		coasting = entity.you;
		const failAt = [];
		for (let t = 0; t < 12; t++) {
			const before = errors.length;
			tick();
			if (errors.length > before) failAt.push(t);
		}
		expect(failAt).toEqual([0, 2, 5, 10]);
		await until(() => room.updates(entity, drifting.you).some(s => s.x >= 5), 'the other entity keeps coasting');
		coasting = null;
		// During the hold a command still applies.
		await room.command(entity, [{ id: 2, cmd: { dx: 1 } }]);
		tick();
		await until(() => entity.acks().some(a => a.id === 2), 'command during the coasting hold');
		expect(entity.acks().find(a => a.id === 2).state).toEqual({ x: 10 });
		// Let both entities come to rest so the room truly goes idle while coastUntil is still active.
		while (ticks.size > 0) tick();
		expect(room.record().authority.get(entity.you).state).toEqual({ x: 10 });
		// After an idle gap past the coasting hold, onMissing runs immediately on the next wake.
		mono += 30_000;
		await room.command(entity, [{ id: 3, cmd: { dx: 1 } }]);
		tick(); // applies id 3 (x=11)
		tick(); // coasts once (x=12) because the time-based hold expired across idle
		expect(room.record().authority.get(entity.you).state).toEqual({ x: 12 });
	});

	it('identifies a failing server entity on missing input before any commands', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		let spawned = false;
		const room = declare({
			apply: step,
			onMissing: (state) => {
				if (state.bad) throw new Error('npc coast failed');
				return state.x < 3 ? { x: state.x + 1 } : state;
			},
			onTick(world) {
				if (!spawned) {
					spawned = true;
					world.ensure('npc:good', { x: 0 });
					world.ensure('npc:bad', { x: 0, bad: true });
				}
			}
		});
		await room.join();
		tick(); // onTick spawns npc:good and npc:bad; apply has never run
		tick(); // npc:good coasts to x=1; npc:bad's onMissing throws
		expect(errors).toHaveLength(1);
		expect(errors[0].failures).toMatchObject([{ key: 'npc:bad', commandId: null }]);
		expect(room.record().drainHolds.has('npc:bad')).toBe(true);
		expect(room.record().drainHolds.has('npc:good')).toBe(false);
		expect(room.record().authority.get('npc:good').state).toEqual({ x: 1 });
		tick(); // npc:bad is held; npc:good keeps coasting to x=2 without a second error
		expect(errors).toHaveLength(1);
		expect(room.record().authority.get('npc:good').state).toEqual({ x: 2 });
	});

	it('leaves error.partial unmutated when onTick overwrites state or joins announce on the same tick', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		let overrideKey = null;
		const room = declare({
			apply: step,
			onTick(world) {
				if (overrideKey !== null) {
					const k = overrideKey;
					overrideKey = null;
					world.set(k, { x: 999 });
				}
			}
		});
		const owner = await room.join();
		const failing = await room.join();
		tick();
		await room.command(owner, [{ id: 1, cmd: { dx: 4 } }]);
		await room.command(failing, [{ id: 1, cmd: null }]);
		const newcomer = await room.join(); // adds newcomer to pendingJoins on this same tick
		overrideKey = owner.you;
		tick();
		expect(errors).toHaveLength(1);
		const partial = errors[0].partial;
		// error.partial reflects only the committed drain output (x=4), not world.set (x=999) or newcomer's join.
		expect(partial.acks).toHaveLength(1);
		expect(partial.acks[0]).toMatchObject({ key: owner.you, id: 1, state: { x: 4 } });
		expect(partial.updates.map(u => ({ key: u.key, state: u.state }))).toEqual([{ key: owner.you, state: { x: 4 } }]);
		expect(partial.updates.some(u => u.key === newcomer.you)).toBe(false);
		// Meanwhile the client still received the tick's final post-hook state (x=999).
		await until(() => owner.acks().length === 1, 'owner ack with world.set override');
		expect(owner.acks()[0]).toMatchObject({ id: 1, state: { x: 999 } });
	});

	it('prints the line at most once a minute per declaration when no handler is installed', async () => {
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const room = declare({ apply: step });
		const client = await room.join();
		tick();
		const fail = async (id) => {
			await room.command(client, [{ id, cmd: null }]);
			tick();
			tick();
		};
		await fail(1);
		expect(lines(printed)).toHaveLength(1);
		expect(lines(printed)[0]).toHaveLength(1);
		const [line] = lines(printed)[0];
		expect(line).toContain('"phase":"command"');
		expect(line).not.toContain(room.name);
		expect(line).not.toContain(client.you);
		expect(line).not.toContain('TypeError');
		mono += 1000; // past the hold, within the same minute
		await fail(2);
		expect(lines(printed)).toHaveLength(1);
		mono += 60_000;
		await fail(3);
		expect(lines(printed)).toHaveLength(2);
		expect(lines(printed)[1][0]).toContain('"suppressed":1');
	});

	const proxyTraps = [];
	const hostile = new Proxy({}, new Proxy({}, { get: (_target, trap) => () => { proxyTraps.push(String(trap)); throw new Error('trap ' + String(trap)); } }));
	const frozen = Object.freeze(new Error('frozen'));
	it.each([
		['undefined', undefined],
		['zero', 0],
		['empty string', ''],
		['frozen Error', frozen],
		['hostile Proxy', hostile]
	])('passes a %s cause through untouched', async (_label, cause) => {
		proxyTraps.length = 0;
		// Format the line the way console does, without printing it, to prove
		// the line never reaches into the thrown value.
		const printed = vi.spyOn(console, 'error').mockImplementation((...args) => { format(...args); });
		const raising = (state, cmd) => { if (cmd.raise) throw cause; return step(state, cmd); };
		const run = async (room) => {
			const client = await room.join();
			const other = await room.join();
			tick();
			await room.command(client, [{ id: 1, cmd: { raise: true } }]);
			await room.command(other, [{ id: 1, cmd: { dx: 1 } }]);
			expect(() => tick()).not.toThrow();
			tick();
			await until(() => other.acks().length === 1, 'the other entity');
		};
		// No handler: even the development fallback contains only metadata.
		await run(declare({ apply: raising }));
		expect(lines(printed)).toHaveLength(1);
		expect(lines(printed)[0]).toHaveLength(1);
		expect(lines(printed)[0][0]).not.toContain('frozen');
		// A handler receives the adapter error with the exact cause.
		const errors = [];
		onError((path, error) => errors.push(error));
		await run(declare({ apply: raising }));
		expect(errors).toHaveLength(1);
		expect(Object.hasOwn(errors[0], 'cause')).toBe(true);
		expect(Object.is(errors[0].cause, cause)).toBe(true);
		expect(proxyTraps).toEqual([]);
		expect(Object.isFrozen(frozen)).toBe(true);
		expect(Object.getOwnPropertyNames(frozen).sort()).toEqual(['message', 'stack']);
	});
});

describe('throwing publish-step callbacks inside the authoritative tick', () => {
	const cellUpdates = (room, client, key) =>
		client.json
			.filter(f => typeof f.topic === 'string' && f.topic.startsWith('__smoothcell:' + room.name + '#'))
			.flatMap(f => f.event === 'cell-batch'
				? f.data.entries.filter(e => !e.remove).map(data => ({ topic: f.topic, data }))
				: f.event === 'update' ? [f] : [])
			.filter(f => f.data.key === key)
			.map(f => ({ topic: f.topic, data: f.data.data }));

	it('contains a throwing cells-mode interest.position callback, falls back to the all cell, and keeps other entities publishing', async () => {
		const errors = [];
		onError((path, error) => errors.push({ path, error }));
		const room = declare({
			initial: { pos: { x: 0, y: 0 } },
			apply: (state, cmd) => ({ ...state, ...cmd }),
			interest: {
				cells: true,
				radius: 100,
				cell: 100,
				position: (state) => ({ x: state.pos.x, y: state.pos.y })
			}
		});
		const failing = await room.join();
		const healthy = await room.join();
		tick(); // announce joins

		// apply accepts client-shaped state with pos: null; position(state) then throws TypeError.
		await room.command(failing, [{ id: 1, cmd: { pos: null } }]);
		await room.command(healthy, [{ id: 1, cmd: { pos: { x: 10, y: 0 } } }]);
		expect(() => tick()).not.toThrow();

		// Both acks and healthy's cell update deliver on the same tick; failing falls back to 'all'.
		await until(() => healthy.acks().length === 1, 'healthy ack');
		expect(healthy.acks()[0]).toMatchObject({ id: 1, state: { pos: { x: 10, y: 0 } } });
		await until(() => failing.acks().length === 1, 'failing ack');
		await until(() => cellUpdates(room, failing, healthy.you).some(u => u.data.pos?.x === 10), 'healthy cell update');
		await until(() => cellUpdates(room, healthy, failing.you).some(u => u.topic === '__smoothcell:' + room.name + '#all' && u.data.pos === null), 'failing fallback to all cell');
		expect(room.record().cells.entityCell.get(failing.you)).toBe('all');
		// Reported once per entity per tick (not doubled by own-entity follow).
		expect(errors).toHaveLength(1);
		expect(errors[0].path).toBe(room.name);
		expect(errors[0].error).toBeInstanceOf(TypeError);

		// A fresh joiner still syncs cleanly even while failing holds the bad state.
		const newcomer = await room.join();
		expect(newcomer.you).toBeTruthy();

		// Without onError, prints the rate-limited registry line with (interest.position).
		serverState.serverErrorHandler = null;
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		await room.command(failing, [{ id: 2, cmd: { pos: undefined } }]);
		expect(() => tick()).not.toThrow();
		expect(lines(printed)).toHaveLength(1);
		expect(lines(printed)[0][0]).toContain('"phase":"position"');
	});

	it.each([
		['broadcast batch', {}],
		['area of interest', { interest: { radius: 1000, position: s => s.pos ? { x: s.pos.x, y: s.pos.y } : null } }],
		['cells mode', { interest: { cells: true, radius: 1000, cell: 200, position: s => s.pos ? { x: s.pos.x, y: s.pos.y } : null } }]
	])('contains a throwing wire.state.pack callback in %s, drops only that frame, and keeps other entities publishing', async (mode, extra) => {
		const errors = [];
		onError((path, error) => errors.push({ path, error }));
		const room = declare({
			initial: { pos: { x: 0, y: 0 } },
			apply: (state, cmd) => ({ ...state, ...cmd }),
			wire: {
				state: {
					pack: (state) => [state.pos.x, state.pos.y],
					unpack: (arr) => ({ pos: { x: arr[0], y: arr[1] } })
				}
			},
			...extra
		});
		const failing = await room.join();
		const healthy = await room.join();
		const observer = await room.join();
		tick(); // announce joins

		// Both entities move on the same tick so broadcast/interest hit batched publishWireBatch/sendWireBatch.
		await room.command(failing, [{ id: 1, cmd: { pos: null } }]);
		await room.command(healthy, [{ id: 1, cmd: { pos: { x: 15, y: 2 } } }]);
		expect(() => tick()).not.toThrow();

		await until(() => healthy.acks().length === 1, 'healthy ack');
		expect(healthy.acks()[0]).toMatchObject({ id: 1, state: [15, 2] });
		if (mode === 'cells mode') {
			await until(() => cellUpdates(room, observer, healthy.you).some(u => Array.isArray(u.data) && u.data[0] === 15), 'healthy cell update');
		} else {
			await until(() => room.updates(observer, healthy.you).some(u => Array.isArray(u) && u[0] === 15), 'healthy update');
		}
		await sleep(25);
		// Failing entity's un-packable ack and update frames were dropped; error was reported.
		expect(failing.acks()).toEqual([]);
		expect(errors.length).toBeGreaterThanOrEqual(1);
		expect(errors[0].path).toBe(room.name);
		expect(errors[0].error).toBeInstanceOf(TypeError);

		// Recovery: a subsequent valid command for the previously failing entity publishes normally.
		await room.command(failing, [{ id: 2, cmd: { pos: { x: 25, y: 4 } } }]);
		expect(() => tick()).not.toThrow();
		await until(() => failing.acks().some(a => a.id === 2), 'recovered ack');
		expect(failing.acks().find(a => a.id === 2).state).toEqual([25, 4]);
	});

	it('reports wire.state.pack via REALTIME-ERR-SMOOTH-DRAIN and survives a pack throw while publishing drain partial output', async () => {
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const room = declare({
			initial: { pos: { x: 0, y: 0 } },
			apply: (state, cmd) => {
				if (cmd.boom) throw new RangeError('apply boom');
				return { ...state, ...cmd };
			},
			wire: {
				state: {
					pack: (state) => [state.pos.x, state.pos.y],
					unpack: (arr) => ({ pos: { x: arr[0], y: arr[1] } })
				}
			}
		});
		const badPack = await room.join();
		const healthy = await room.join();
		const badApply = await room.join();
		tick();

		// badPack commits state whose pack throws, healthy commits normally, badApply throws in drain.
		await room.command(badPack, [{ id: 1, cmd: { pos: null } }]);
		await room.command(healthy, [{ id: 1, cmd: { pos: { x: 8, y: 1 } } }]);
		await room.command(badApply, [{ id: 1, cmd: { boom: true } }]);
		expect(() => tick()).not.toThrow();
		await until(() => healthy.acks().length === 1, 'healthy partial ack despite badPack throw');
		expect(healthy.acks()[0]).toMatchObject({ id: 1, state: [8, 1] });
		expect(lines(printed)).toHaveLength(1);
		expect(lines(printed)[0][0]).toContain('"phase":"pack"');

		// With onError installed, both the publish-step pack throw and the drain SmoothDrainError report cleanly.
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		mono += 60_000;
		await room.command(badPack, [{ id: 2, cmd: { pos: undefined } }]);
		await room.command(badApply, [{ id: 2, cmd: { boom: true } }]);
		expect(() => tick()).not.toThrow();
		expect(errors.some(e => e.err instanceof TypeError)).toBe(true);
		expect(errors.some(e => e.err instanceof smooth.SmoothDrainError && e.err.cause instanceof RangeError)).toBe(true);
	});

	it('delivers committed earlier-entity ctx.emitEvent once and never delivers an event emitted by a failing entity', async () => {
		const errors = [];
		onError((path, err) => errors.push({ path, err }));
		const room = declare({
			apply(state, cmd, ctx) {
				if (cmd.kind === 'hit') {
					ctx.emitEvent('hit', { by: 'first', dx: cmd.dx });
					return { x: state.x + cmd.dx };
				}
				if (cmd.kind === 'bad') {
					ctx.emitEvent('bad', { by: 'failing' });
					throw new RangeError('boom after emitEvent');
				}
				return step(state, cmd);
			}
		});
		const first = await room.join();
		const failing = await room.join();
		const observer = await room.join();
		tick();

		await room.command(first, [{ id: 1, cmd: { kind: 'hit', dx: 2 } }]);
		await room.command(failing, [{ id: 1, cmd: { kind: 'bad' } }]);

		expect(() => tick()).not.toThrow();
		await until(
			() => observer.json.some(f => f.topic === '__smooth:' + room.name && f.event === 'event' && f.data?.type === 'hit'),
			'committed hit event on observer'
		);
		// Tick again to confirm no duplicate delivery and no leaked event from the rolled-back failing entity.
		tick();
		// Wait for a later frame on this same socket to cover all preceding events.
		const barrier = 'barrier' + ++sequence;
		observer.ws.send(JSON.stringify({ rpc: room.name + '/s/__smooth/sync', id: barrier, args: [] }));
		await until(() => observer.json.find(f => f.topic === '__rpc' && f.event === barrier), 'observer barrier');
		const eventsOnObserver = observer.json
			.filter(f => f.topic === '__smooth:' + room.name && f.event === 'event')
			.map(f => f.data?.type);
		expect(eventsOnObserver.filter(n => n === 'hit')).toHaveLength(1);
		expect(eventsOnObserver).not.toContain('bad');
		expect(errors).toHaveLength(1);
	});
});

describe('synchronous smooth callbacks', () => {
	const base = { topic: 'sync-callbacks', initial: { x: 0 }, apply: (state, cmd) => ({ x: state.x + cmd.dx }) };
	const interest = { radius: 100, position: state => state };
	const shot = { type: 'ray', origin: () => ({ x: 0, y: 0 }), dir: () => 0, maxDist: 100 };
	const hitTest = { shot, hitbox: { shape: 'circle', radius: 10 }, onHit() {} };

	it.each([
		['initial', { initial: async () => ({ x: 0 }) }],
		['apply', { apply: async state => state }],
		['onMissing', { onMissing: async state => state }],
		['wire.state.pack', { wire: { state: { pack: async state => state, unpack: state => state } } }],
		['interest.position', { interest: { radius: 100, position: async state => state } }],
		['hitTest.position', { interest, hitTest: { ...hitTest, position: async state => state } }],
		['hitTest.shot.origin', { interest, hitTest: { ...hitTest, shot: { ...shot, origin: async () => ({ x: 0, y: 0 }) } } }],
		['hitTest.shot.dir', { interest, hitTest: { ...hitTest, shot: { ...shot, dir: async () => 0 } } }]
	])('refuses a declared async %s', (option, change) => {
		expect(() => live.smooth({ ...base, ...change })).toThrow(new RegExp(option.replaceAll('.', '\\.') + ' must be a synchronous function'));
	});

	it('refuses a promised initial state for one join while another joins', async () => {
		let starts = 0;
		const room = declare({ apply: step, initial: () => ++starts === 1 ? Promise.reject(new Error('seed failed')) : { x: 0 } });
		const { reply } = await room.sync();
		expect(reply.data.ok).toBe(false);
		const next = await room.join();
		expect(next.you).toBeTruthy();
	});

	it('refuses a literal promised initial state at declaration', () => {
		expect(() => live.smooth({ ...base, initial: Promise.reject(new Error('seed failed')) })).toThrow(/initial returned a promise/);
	});

	it('refuses sync when packing the joiner returns a promise', async () => {
		let packs = 0;
		const room = declare({
			apply: step,
			wire: { state: { pack: state => ++packs === 1 ? Promise.reject(new Error('pack failed')) : [state.x], unpack: value => ({ x: value[0] }) } }
		});
		const { reply } = await room.sync();
		expect(reply.data.ok).toBe(false);
		const next = await room.join();
		expect(next.you).toBeTruthy();
	});

	it('contains a promised apply result and acknowledges the next entity', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const room = declare({ apply: (state, cmd) => cmd.bad ? Promise.reject(new Error('apply failed')) : step(state, cmd) });
		const failing = await room.join();
		const healthy = await room.join();
		tick();
		await room.command(failing, [{ id: 1, cmd: { bad: true } }]);
		await room.command(healthy, [{ id: 1, cmd: { dx: 3 } }]);
		expect(() => tick()).not.toThrow();
		await until(() => healthy.acks().length === 1, 'healthy acknowledgement');
		expect(healthy.acks()[0]).toMatchObject({ id: 1, state: { x: 3 } });
		expect(room.record().authority.get(failing.you).state).toEqual({ x: 0 });
		expect(errors.some(error => error instanceof smooth.SmoothDrainError && error.cause.message.includes('apply returned a promise'))).toBe(true);
	});

	it('contains a promised onMissing result while another entity continues', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const room = declare({ apply: step, onMissing: state => state.x === 9 ? Promise.reject(new Error('coast failed')) : state.x < 4 ? { x: state.x + 1 } : state });
		const failing = await room.join();
		const healthy = await room.join();
		tick();
		await room.command(failing, [{ id: 1, cmd: { dx: 9 } }]);
		await room.command(healthy, [{ id: 1, cmd: { dx: 1 } }]);
		tick();
		expect(() => tick()).not.toThrow();
		expect(errors.some(error => error instanceof smooth.SmoothDrainError && error.cause.message.includes('onMissing returned a promise'))).toBe(true);
		expect(room.record().authority.get(healthy.you).state.x).toBeGreaterThan(1);
	});

	it('drops a promised packed frame while another entity acknowledges', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const room = declare({
			apply: step,
			wire: { state: { pack: state => state.x === 9 ? Promise.reject(new Error('pack failed')) : [state.x], unpack: value => ({ x: value[0] }) } }
		});
		const failing = await room.join();
		const healthy = await room.join();
		tick();
		await room.command(failing, [{ id: 1, cmd: { dx: 9 } }]);
		await room.command(healthy, [{ id: 1, cmd: { dx: 3 } }]);
		expect(() => tick()).not.toThrow();
		await until(() => healthy.acks().length === 1, 'healthy packed acknowledgement');
		expect(healthy.acks()[0]).toMatchObject({ id: 1, state: [3] });
		expect(errors.some(error => error.message?.includes('wire.state.pack returned a promise'))).toBe(true);
	});

	it('falls back to the all cell for a promised position and still publishes a peer', async () => {
		const errors = [];
		onError((path, error) => errors.push(error));
		const room = declare({
			initial: { pos: { x: 0, y: 0 } },
			apply: (state, cmd) => ({ ...state, ...cmd }),
			interest: { cells: true, radius: 100, cell: 100, position: state => state.pos === null ? Promise.reject(new Error('position failed')) : state.pos }
		});
		const failing = await room.join();
		const healthy = await room.join();
		tick();
		await room.command(failing, [{ id: 1, cmd: { pos: null } }]);
		await room.command(healthy, [{ id: 1, cmd: { pos: { x: 10, y: 0 } } }]);
		expect(() => tick()).not.toThrow();
		await until(() => healthy.acks().length === 1, 'healthy cell acknowledgement');
		expect(room.record().cells.entityCell.get(failing.you)).toBe('all');
		expect(errors.some(error => error.message?.includes('interest.position returned a promise'))).toBe(true);
	});

	it('does not record a promised custom hit position and keeps processing commands', async () => {
		const room = declare({
			initial: { x: 0, y: 0 }, apply: (state, cmd) => ({ ...state, x: state.x + cmd.dx }), interest,
			hitTest: { ...hitTest, position: () => Promise.reject(new Error('hit position failed')) }
		});
		const first = await room.join();
		const other = await room.join();
		expect(() => tick()).not.toThrow();
		expect(room.record().lagComp.sample(first.you, Date.now())).toBeNull();
		await room.command(other, [{ id: 1, cmd: { dx: 1 } }]);
		expect(() => tick()).not.toThrow();
		await until(() => other.acks().length === 1, 'other acknowledgement');
		expect(other.acks()[0]).toMatchObject({ id: 1, state: { x: 1, y: 0 } });
	});

	it('keeps the receiver of method callbacks', async () => {
		let hits = 0;
		const room = declare({
			initial() { return { x: this.tickMs, y: 0 }; },
			apply: (state, cmd) => ({ ...state, x: state.x + cmd.dx }), interest,
			hitTest: {
			shot: { type: 'ray', maxDist: 100, origin() { return { x: this.maxDist - 100, y: 0 }; }, dir() { return this.maxDist - 100; } },
			hitbox: { shape: 'circle', radius: 10 }, onHit() { hits++; }
		}
		});
		const player = await room.join();
		await room.join();
		expect(room.record().authority.get(player.you).state).toEqual({ x: TICK_MS, y: 0 });
		tick();
		room.shoot(player, { aim: 0 });
		await until(() => hits > 0, 'hit through method callbacks');
	});

	it.each(['origin', 'dir'])('drops a shot with a promised %s', async part => {
		const errors = [];
		onError((path, error) => errors.push(error));
		let invoked = 0, hits = 0, starts = 0;
		const room = declare({
			initial: () => ({ x: starts++ === 0 ? 0 : 50, y: 0 }),
			apply: (state, cmd) => ({ ...state, x: state.x + cmd.dx }),
			interest,
			hitTest: {
				shot: { ...shot, [part]: () => { invoked++; return Promise.reject(new Error('shot failed')); } },
				hitbox: { shape: 'circle', radius: 10 },
				onHit() { hits++; }
			}
		});
		const shooter = await room.join();
		const target = await room.join();
		tick();
		room.shoot(shooter, { aim: 0 });
		await until(() => invoked > 0, 'shot callback');
		expect(hits).toBe(0);
		expect(errors.some(error => error.message?.includes('hitTest.shot.' + part + ' returned a promise'))).toBe(true);
		await room.command(target, [{ id: 1, cmd: { dx: 1 } }]);
		tick();
		await until(() => target.acks().length === 1, 'target acknowledgement');
		expect(target.acks()[0]).toMatchObject({ id: 1, state: { x: 51, y: 0 } });
	});
});
