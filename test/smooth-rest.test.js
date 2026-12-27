// The last published state of an entity goes out once more when it has come to
// rest. A viewer cannot tell a stop from missing frames without it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { live, __register, handleRpc, _resetSmooth, _setSmoothRuntime } from '../src/server.js';
import { _drainSmoothOnClose, _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

const TICK = 20;
const position = (state) => ({ x: state.x, y: state.y });
let sequence = 0;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(10000);
	setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
	// One frame per change, so that a test can count records.
	_setSmoothRuntime({ ...runtime, CELL_BATCH_MAX: undefined, createEntityIdRegistry: undefined });
});

afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
	vi.useRealTimers();
});

const pass = (ms) => vi.advanceTimersByTimeAsync(ms);

/** One room, a player who moves and a viewer. `cluster` is what `platform.smooth` gets. */
async function room(options = {}, cluster) {
	const topic = 'rest' + ++sequence;
	const platform = mockContractPlatform();
	if (cluster) platform.smooth = cluster;
	const shape = live.smooth({
		topic, tickMs: TICK, initial: { x: 0, y: 0 },
		apply: (state, command) => ({ ...state, x: state.x + (command.dx ?? 0), ...command.set }),
		...options
	});
	const path = topic + '/shape/__smooth/';
	for (const op of ['Sync', 'Command', 'Center']) __register(path + op.toLowerCase(), shape['__smooth' + op], topic);
	async function rpc(ws, action, ...args) {
		const id = 'r' + ++sequence;
		handleRpc(ws, toArrayBuffer({ rpc: path + action, id, args }), platform);
		await pass(0);
		const reply = platform.sent.find((frame) => frame.event === id)?.data;
		expect(reply).toMatchObject({ ok: true });
		return reply.data;
	}
	const player = mockWs({ id: 'player' });
	const viewer = mockWs({ id: 'viewer' });
	let commands = 0;
	/** What the viewer is sent about `key`, whichever way the room delivers it. */
	function seen(key = 'player') {
		const frames = options.interest && !options.interest.cells
			? platform.sent.filter((f) => f.ws === viewer)
			: platform.published;
		return frames.filter((f) => f.event === 'update' && f.data.key === key).map((f) => f.data.data.x);
	}
	return {
		topic, platform, player, viewer, rpc, seen,
		rec: () => _smoothTopics.get(topic),
		move: (dx, set) => rpc(player, 'command', [{ id: ++commands, cmd: { dx, set } }]),
		async start() {
			await rpc(player, 'sync');
			await rpc(viewer, 'sync');
			await pass(1000);
			platform.sent.length = platform.published.length = 0;
		}
	};
}

const paths = [
	['every tick', {}, 1],
	['broadcastHz', { broadcastHz: 1000 / TICK / 3 }, 3],
	['stagger', { broadcastHz: 1000 / TICK / 3, stagger: true }, 3],
	['interest', { interest: { radius: 1000, position } }, 1],
	['interest with broadcastHz', { broadcastHz: 1000 / TICK / 3, interest: { radius: 1000, position } }, 3],
	['interest without a center', { interest: { radius: 1000, position: () => null } }, 1],
	['interest with a sleep key', { interest: { radius: 1000, position, sleepKey: (s) => s.asleep ?? null } }, 1],
	['a delivery budget', { interest: { radius: 1000, position, budget: 8 } }, 1],
	['cells', { interest: { cells: true, radius: 1000, position } }, 1],
	['cells with stagger', { broadcastHz: 1000 / TICK / 3, stagger: true, interest: { cells: true, radius: 1000, position } }, 3],
	['cells with a sleep key', { interest: { cells: true, radius: 1000, position, sleepKey: (s) => s.asleep ?? null } }, 1]
];

describe.each(paths)('%s', (_name, options, every) => {
	it('says the last place once more after a stop and is silent again', async () => {
		const { start, move, seen, rec } = await room(options);
		await start();
		for (let i = 0; i < 12; i++) {
			await move(10);
			await pass(TICK);
		}
		const moving = seen();
		expect(new Set(moving).size, 'nothing is said twice while it moves').toBe(moving.length);
		expect(moving.length).toBeGreaterThanOrEqual(12 / every - 1);
		await pass(TICK * every * 4);
		const stopped = seen();
		expect(stopped.slice(-2)).toEqual([120, 120]);
		expect(new Set(stopped).size).toBe(stopped.length - 1);
		await pass(10000);
		expect(seen()).toEqual(stopped);
		expect(rec().timer, 'the room sleeps').toBe(null);
	});

	it('repeats again after every stop, and only then', async () => {
		const { start, move, seen, rec } = await room(options);
		await start();
		for (let stop = 1; stop <= 3; stop++) {
			for (let i = 0; i < 6; i++) {
				await move(10);
				await pass(TICK);
			}
			await pass(2000);
			const places = seen();
			expect(places.slice(-2)).toEqual([stop * 60, stop * 60]);
			expect(places.length - new Set(places).size).toBe(stop);
		}
	});
});

it.each(paths.flatMap(([name, options]) => [2, 3, 5, 10].map((ticks) => [ticks, name, options])))('does not take a command every %i ticks for a stop (%s)', async (ticks, _name, options) => {
	const { start, move, seen } = await room(options);
	await start();
	for (let i = 0; i < 20; i++) {
		await move(10);
		await pass(TICK * ticks);
	}
	const moving = seen();
	expect(new Set(moving).size).toBe(moving.length);
	await pass(1000);
	expect(seen().slice(-2)).toEqual([200, 200]);
	expect(seen().length - new Set(seen()).size).toBe(1);
});

it('waits as long as the longer of the last two pauses', async () => {
	const { start, move, seen } = await room();
	await start();
	for (const ticks of [2, 1, 3, 1, 3, 1, 3, 2]) {
		await move(10);
		await pass(TICK * ticks);
	}
	expect(seen()).toHaveLength(8);
});

it('repeats a single step before a viewer reports a stall', async () => {
	const { start, move, seen } = await room();
	await start();
	await move(500);
	await pass(700);
	expect(seen()).toEqual([500, 500]);
});

it('leaves out the owner, who gets motion that the server made but needs no word of its end', async () => {
	const { start, move, platform, player } = await room({
		onMissing: (state) => state.x >= 10 && state.x < 40 ? { ...state, x: state.x + 10 } : state
	});
	await start();
	await move(10);
	await pass(TICK);
	const excluded = () => platform.published.filter((f) => f.event === 'update').map((f) => f.options?.excludeWs === player || f.excludeWs === player);
	const updates = () => platform.published.filter((f) => f.event === 'update').map((f) => f.data.data.x);
	await pass(1000);
	expect(updates()).toEqual([10, 20, 30, 40, 40]);
	if (excluded()[0]) expect(excluded()).toEqual([true, false, false, false, true]);
});

it('sends nothing for an entity that is gone before its repeat is due', async () => {
	const { start, move, platform, player } = await room();
	await start();
	for (let i = 0; i < 3; i++) {
		await move(10);
		await pass(TICK);
	}
	_drainSmoothOnClose(player);
	await pass(1000);
	expect(platform.published.map((f) => f.event)).toEqual(['update', 'update', 'update', 'remove']);
});

it('does not repeat an entity that has only joined', async () => {
	const { start, platform, rpc } = await room();
	await start();
	const late = mockWs({ id: 'late' });
	const { states } = await rpc(late, 'sync');
	expect(states.find((s) => s.key === 'player').state.x).toBe(0);
	await pass(2000);
	expect(platform.published.map((f) => f.data.key)).toEqual(['late']);
});

it('gives a page that joins after the stop the place and nothing else', async () => {
	const { start, move, platform, rpc, seen } = await room();
	await start();
	for (let i = 0; i < 6; i++) {
		await move(10);
		await pass(TICK);
	}
	await pass(1000);
	const before = seen();
	const { states } = await rpc(mockWs({ id: 'late' }), 'sync');
	expect(states.find((s) => s.key === 'player').state.x).toBe(60);
	await pass(2000);
	expect(seen()).toEqual(before);
	expect(platform.published.at(-1).data.key).toBe('late');
});

it('repeats the published place of an entity whose sleep key hides later changes', async () => {
	const { start, move, seen } = await room({
		interest: { radius: 1000, position, sleepKey: (s) => s.asleep ? 'still' : null }
	});
	await start();
	for (let i = 0; i < 6; i++) {
		await move(10, i === 5 ? { asleep: true } : undefined);
		await pass(TICK);
	}
	// The simulation goes on below what the room calls a change.
	for (let i = 0; i < 10; i++) {
		await move(0.001);
		await pass(TICK);
	}
	expect(seen().slice(-2)).toEqual([60, 60]);
	expect(seen()).toHaveLength(7);
});

describe('a near and a distant viewer', () => {
	/** An entity the distant viewer hears of every 10 ticks, in a room that never rests. */
	async function busy() {
		const r = await room({
			interest: { radius: 1000, position, lod: [{ within: 100, rate: 1 }, { within: 1000, rate: 10 }] },
			onTick(world) {
				const { x } = world.ensure('other', { x: 0, y: 5 });
				world.set('other', { x: x === 0 ? 1 : 0, y: 5 });
			}
		});
		await r.start();
		const near = mockWs({ id: 'near' });
		await r.rpc(near, 'sync');
		await r.rpc(r.viewer, 'center', { x: 600, y: 0 });
		await pass(1000);
		r.platform.sent.length = 0;
		const nearby = () => r.platform.sent.filter((f) => f.ws === near && f.event === 'update' && f.data.key === 'player').map((f) => f.data.data.x);
		return { ...r, nearby };
	}

	it('are each told once, the distant one after it has the last place', async () => {
		const { move, seen, nearby } = await busy();
		for (let i = 1; i <= 25; i++) {
			await move(1);
			await pass(TICK);
		}
		await pass(TICK * 5);
		expect(nearby()).toEqual([...Array.from({ length: 25 }, (_, i) => i + 1), 25]);
		expect(seen().slice(-2)).toEqual([25, 25]);
		expect(seen().length - new Set(seen()).size).toBe(1);
		expect(seen().length).toBeLessThan(6);
		const before = seen();
		await pass(5000);
		expect(seen()).toEqual(before);
		expect(nearby()).toHaveLength(26);
	});

	it('hear nothing twice when it moves on before the distant one was told', async () => {
		const { move, seen, nearby } = await busy();
		for (let i = 0; i < 6; i++) {
			await move(1);
			await pass(TICK);
		}
		// The near viewer has just been told, the distant one has just got the last place.
		await pass(TICK * 2);
		expect(nearby().slice(-2)).toEqual([6, 6]);
		expect(seen().at(-1)).toBe(6);
		const heard = seen().length;
		for (let i = 0; i < 6; i++) {
			await move(1);
			await pass(TICK * 3);
		}
		expect(new Set(seen().slice(heard - 1)).size).toBe(seen().length - heard + 1);
		expect(nearby().slice(-7)).toEqual([6, 7, 8, 9, 10, 11, 12]);
	});
});

it('puts the repeats of a room with a lower broadcast rate into the frames it sends anyway', async () => {
	const { start, move, platform, seen, rpc, viewer } = await room({ broadcastHz: 1000 / TICK / 4 });
	await start();
	let id = 0;
	const tick = async () => {
		await rpc(viewer, 'command', [{ id: ++id, cmd: { dx: 1 } }]);
		await pass(TICK);
	};
	const sent = new Set();
	platform.published.push = (frame) => { sent.add(Date.now()); return Array.prototype.push.call(platform.published, frame); };
	const began = Date.now();
	for (let stop = 0; stop < 5; stop++) {
		for (let i = 0; i < 6 + stop; i++) {
			await move(1);
			await tick();
		}
		for (let i = 0; i < 20; i++) await tick();
	}
	expect(seen().length - new Set(seen()).size).toBe(5);
	expect(sent.size).toBeLessThanOrEqual((Date.now() - began) / (TICK * 4) + 1);
});

it('keeps to the delivery budget and still tells everybody', async () => {
	const { start, seen, rpc, viewer, rec, platform } = await room({
		interest: { radius: 1000, position, budget: 2 },
		onTick(world) {
			for (let i = 0; i < 6; i++) {
				const key = 'npc' + i;
				const state = world.ensure(key, { x: i, y: 0 });
				if (state.x < 100) world.set(key, { x: state.x + 10, y: 0 });
			}
		}
	});
	await start();
	await pass(5000);
	expect(rec().interest.owed).toBe(false);
	// The frames of `start` are gone, so walk them once more.
	for (let i = 0; i < 6; i++) rec().authority.set('npc' + i, { x: 0, y: i });
	await rpc(viewer, 'center', { x: 0, y: 0 });
	platform.sent.length = 0;
	await pass(5000);
	for (let i = 0; i < 6; i++) {
		const places = seen('npc' + i);
		expect(places.slice(-2)).toEqual([100, 100]);
		expect(places.length - new Set(places).size).toBe(1);
	}
	expect(rec().timer).toBe(null);
});

describe('several servers', () => {
	const contract = (extra) => ({
		ownershipVersion: 1, instanceId: 'here', onMessage() {}, relayLeave() {}, relayCommand() {}, relayAck() {},
		async acquireOwner() { return { epoch: '1', leaseMs: 60000 }; },
		async renewOwner() { return { epoch: '1', leaseMs: 60000 }; },
		async releaseOwner() { return true; }, sendSyncReply() {}, requestSync() {}, relayBroadcast() {}, ...extra
	});

	it.each([
		['every tick', {}],
		['interest', { interest: { radius: 1000, position } }],
		['cells', { interest: { cells: true, radius: 1000, position } }]
	])('the owner relays the repeat once (%s)', async (name, options) => {
		const relayed = [];
		const { start, move } = await room(options, contract({ relayBroadcast(_topic, event, data) { if (event === 'update') relayed.push(data); } }));
		await start();
		relayed.length = 0;
		for (let i = 0; i < 5; i++) {
			await move(10);
			await pass(TICK);
		}
		await pass(5000);
		expect(relayed.map((d) => d.data.x)).toEqual([10, 20, 30, 40, 50, 50]);
		// Only a server that filters per viewer reads the mark.
		expect(relayed.map((d) => d.rest)).toEqual([...Array(5).fill(undefined), name === 'interest' ? true : undefined]);
	});

	describe.each([['', undefined], [' with a sleep key', (s) => s.asleep ?? null]])('a server that filters%s for its own viewers', (_label, sleepKey) => {
		async function edge(interest = {}) {
			let handlers, seq = 0;
			const cluster = contract({
				onMessage(h) { handlers = h; },
				async acquireOwner() { return null; },
				async renewOwner() { return null; },
				requestSync(topic, _key, _origin, corr) {
					queueMicrotask(() => handlers.onSyncReply(topic, corr, { ack: 0, states: [{ key: 'far', state: { x: 0, y: 0 } }] }, '1'));
				}
			});
			const r = await room({ interest: { radius: 1000, position, sleepKey, ...interest } }, cluster);
			await r.rpc(r.viewer, 'sync');
			await r.rpc(r.viewer, 'center', { x: 0, y: 0 });
			await pass(1000);
			r.platform.sent.length = 0;
			const relay = (x, rest, extra) => handlers.onBroadcast('__smooth:' + r.topic, 'update',
				{ key: 'far', data: { x, y: 0, ...extra }, ...(rest && { rest: true }) }, undefined, ++seq, 'there', '1');
			return { ...r, relay };
		}

		it('passes the repeat on once', async () => {
			const { relay, seen, rec } = await edge();
			for (let x = 10; x <= 50; x += 10) {
				relay(x, false, x === 50 ? { asleep: 1 } : undefined);
				await pass(TICK);
			}
			await pass(TICK);
			relay(50, true, { asleep: 1 });
			await pass(5);
			expect(seen('far').slice(-2), 'without another tick of delay').toEqual([50, 50]);
			await pass(5000);
			expect(seen()).toEqual([]);
			expect(seen('far')).toEqual([10, 20, 30, 40, 50, 50]);
			expect(rec().timer).toBe(null);
		});

		it('passes both on when they arrive together', async () => {
			const { relay, seen, rec } = await edge();
			relay(10);
			await pass(TICK);
			relay(20, false, { asleep: 1 });
			relay(20, true, { asleep: 1 });
			await pass(5000);
			expect(seen('far')).toEqual([10, 20, 20]);
		});

		it('takes the place from the repeat when the last frame was lost', async () => {
			const { relay, seen, rec } = await edge();
			relay(10);
			await pass(TICK);
			relay(30, true);
			await pass(5000);
			expect(seen('far').at(-1)).toBe(30);
		});
	});
});

describe('a state without a numeric x and y', () => {
	const cards = {
		initial: { cards: [], y: 0 },
		apply: (state, command) => ({ ...state, cards: [...state.cards, command.dx], x: String(command.dx) })
	};
	const placed = (state) => ({ x: state.cards.length, y: 0 });

	it.each(paths)('is sent once, and the room rests at once (%s)', async (_name, options) => {
		let ticks = 0;
		const { start, move, seen, rec } = await room({
			...options, ...cards, onTick() { ticks++; },
			...(options.interest && { interest: { ...options.interest, position: placed } })
		});
		await start();
		for (let card = 1; card <= 3; card++) {
			ticks = 0;
			await move(card);
			await pass(1200);
			expect(seen()).toHaveLength(card);
			expect(ticks).toBe(2);
			expect(rec().timer).toBe(null);
		}
	});

	it('still reaches a distant viewer who hears of it less often', async () => {
		const { start, move, rpc, seen, viewer } = await room({
			...cards, interest: { radius: 1000, position: placed, lod: [{ within: 100, rate: 1 }, { within: 1000, rate: 10 }] }
		});
		await start();
		await rpc(viewer, 'center', { x: 600, y: 0 });
		await pass(1000);
		for (let card = 1; card <= 13; card++) {
			await move(card);
			await pass(TICK);
		}
		await pass(1200);
		expect(seen().at(-1)).toBe('13');
		expect(seen().length).toBeLessThan(6);
		expect(new Set(seen()).size).toBe(seen().length);
	});

	it('does not keep a walker in the same room from being repeated', async () => {
		const { start, move, seen, rpc, viewer } = await room({
			apply: (state, command) => command.set ? { cards: [command.dx] } : { ...state, x: state.x + command.dx }
		});
		await start();
		await rpc(viewer, 'command', [{ id: 1, cmd: { dx: 1, set: true } }]);
		await move(10);
		await pass(1200);
		expect(seen()).toEqual([10, 10]);
		expect(seen('viewer')).toHaveLength(1);
	});
});

describe('between the last change and its repeat', () => {
	it.each(paths)('the room rests, whatever onTick answers (%s)', async (_name, options) => {
		for (const answer of [undefined, false, 60000]) {
			let ticks = 0;
			const { start, move, seen, rec } = await room({ ...options, onTick() { ticks++; return answer; } });
			await start();
			ticks = 0;
			await move(10);
			await pass(1200);
			expect(seen()).toEqual([10, 10]);
			expect(ticks).toBeLessThanOrEqual(4);
			expect(rec().timer === null).toBe(answer !== 60000);
		}
	});

	it('rests without onTick as well, and a command starts a tick at once', async () => {
		const { start, move, seen, rec } = await room();
		await start();
		await move(10);
		await pass(TICK * 5);
		expect(rec().tickDue - Date.now()).toBeGreaterThan(TICK * 10);
		await move(10);
		await pass(TICK);
		expect(seen()).toEqual([10, 20]);
		await pass(1200);
		expect(seen()).toEqual([10, 20, 20]);
		expect(rec().timer).toBe(null);
	});

	it('keeps a deadline of onTick that comes first', async () => {
		const ticks = [];
		let endsAt = Infinity;
		const { start, move, seen } = await room({ onTick(_world, t) { ticks.push(t); return endsAt - t; } });
		await start();
		endsAt = Date.now() + 200;
		await move(10);
		ticks.length = 0;
		await pass(190);
		expect(ticks).toHaveLength(2);
		await pass(10);
		expect(ticks.at(-1)).toBe(endsAt);
		endsAt = Infinity;
		await pass(1200);
		expect(seen()).toEqual([10, 10]);
	});

	it('repeats each of several entities at its own time', async () => {
		const { start, move, rpc, viewer, platform, rec } = await room();
		await start();
		const times = [];
		platform.published.push = (frame) => { times.push([frame.data.key, Date.now()]); return Array.prototype.push.call(platform.published, frame); };
		const began = Date.now();
		await move(10);
		await pass(TICK * 6);
		await rpc(viewer, 'command', [{ id: 1, cmd: { dx: 1 } }]);
		await pass(1500);
		expect(times.map(([key, at]) => [key, at - began])).toEqual([
			['player', TICK], ['viewer', TICK * 7], ['player', TICK + 500 + TICK], ['viewer', TICK * 7 + 500 + TICK]
		]);
		expect(rec().timer).toBe(null);
	});
});
