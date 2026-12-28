// A turn that ends by the clock: real server, real sockets, real timers.
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, realtime, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server, socket;

afterEach(async () => {
	socket?.close();
	_resetSmooth();
	_setSmoothRuntime(null);
	await server?.close();
});

async function until(read, what) {
	for (const end = performance.now() + 5000; performance.now() < end; await wait(2)) {
		const value = read();
		if (value) return value;
	}
	throw new Error('Timed out waiting for ' + what);
}

it('hears a live function and the next departure in a quiet room', async () => {
	const seen = [];
	let id = 0, rang = false;
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'p' + ++id }) } });
	_setSmoothRuntime(smooth);
	const quiet = live.smooth({
		topic: (_ctx, name) => 'bells:' + name, tickMs: 20,
		initial: { x: 0 }, apply: state => state,
		onTick(world) {
			seen.push([world.catalog().length, rang]);
			return false;
		}
	});
	__register('bells/sync', quiet.__smoothSync, 'bells');
	__register('bells/ring', live(async (ctx, name) => {
		rang = true;
		await quiet.wake(ctx, name);
	}), 'bells');
	socket = new WebSocket(server.wsUrl);
	const bob = new WebSocket(server.wsUrl);
	try {
		await Promise.all([once(socket, 'open'), once(bob, 'open')]);
		for (const ws of [socket, bob]) ws.send(JSON.stringify({ rpc: 'bells/sync', id: 'join', args: ['table'] }));
		await until(() => seen.at(-1)?.[0] === 2, 'both players');
		const room = _smoothTopics.get('bells:table');
		expect(room.timer).toBeNull();
		seen.length = 0;
		socket.send(JSON.stringify({ rpc: 'bells/ring', id: 'ring', args: ['table'] }));
		await until(() => seen.length, 'the bell');
		expect(room.timer).toBeNull();
		bob.close();
		await until(() => seen.length === 2, 'the departure');
		expect(seen).toEqual([[2, true], [1, true]]);
		expect(room.timer).toBeNull();
	} finally {
		bob.close();
	}
}, 15000);

it('ends each turn on time, rests in between and answers commands at once', async () => {
	const TURN = 1500;
	const ticks = [], late = [];
	let endsAt = 0;
	server = await createTestServer({ handler: realtime() });
	_setSmoothRuntime(smooth);
	const shape = live.smooth({
		topic: 'turns', tickMs: 5, initial: { x: 0, y: 0 },
		apply: (state, command) => ({ ...state, x: state.x + command.dx }),
		onTick(world, t) {
			ticks.push(t);
			if (endsAt === 0) {
				world.ensure('turn', { x: 0, y: 0 });
				endsAt = t + TURN;
			} else if (t >= endsAt) {
				late.push(t - endsAt);
				world.set('turn', { x: late.length, y: 0 });
				endsAt += TURN;
			}
			return endsAt - t;
		}
	});
	for (const op of ['Sync', 'Command']) __register('game/shape/__smooth/' + op.toLowerCase(), shape['__smooth' + op], 'game');

	socket = new WebSocket(server.wsUrl);
	const heard = [];
	let ackAt;
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		if (frame.event === 'ack') ackAt ??= performance.now();
		heard.push(frame);
	});
	await once(socket, 'open');
	socket.send(JSON.stringify({ rpc: 'game/shape/__smooth/sync', id: 'join', args: [] }));
	await until(() => heard.find((frame) => frame.event === 'join'), 'the sync');
	await until(() => late.length === 1, 'the end of the first turn');
	await wait(100);

	const rec = _smoothTopics.get('turns');
	// The room says the new turn twice, half a second apart, and rests in between.
	const quiet = ticks.length;
	expect(rec.timer.hasRef(), 'a room at rest does not hold the process').toBe(false);
	await wait(200);
	expect(ticks).toHaveLength(quiet);
	const sent = performance.now();
	socket.send(JSON.stringify({ rpc: 'game/shape/__smooth/command', id: 'go', args: [[{ id: 1, cmd: { dx: 3 } }]] }));
	// Both sockets use this event loop. The server cannot read the command
	// until the sending code yields. Count all time from then to delivery.
	let yielded;
	queueMicrotask(() => { yielded = performance.now(); });
	const ack = await until(() => heard.find((frame) => frame.event === 'ack'), 'the acknowledgement');
	const timing = `${Math.round(yielded - sent)} ms before yielding, ${Math.round(performance.now() - ackAt)} ms from receipt to observation`;
	expect(ack.data.id).toBe(1);
	expect(ack.data.state.x).toBe(3);
	expect(ackAt, timing).toBeGreaterThanOrEqual(yielded);
	expect(ackAt - yielded, timing).toBeLessThan(200);

	await until(() => late.length === 2, 'the end of the second turn');
	await until(() => heard.some((frame) => frame.event === 'update' && frame.data.key === 'turn' && frame.data.data.x === 2), 'the news of it');
	// A tick every 5 ms would be 600.
	expect(ticks.length).toBeLessThan(40);
	expect(Math.max(...late)).toBeLessThan(100);

	socket.close();
	await until(() => rec.registry.size === 0, 'the leave');
}, 20000);
