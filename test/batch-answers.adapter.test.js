// Every member of a batch is answered when it is ready, and a stream whose
// answer the connection has no room for is asked for again.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, handleRpc, live, LiveError, realtime } from '../src/server.js';
import { inFlightCount } from '../src/server/lifecycle.js';
import { _refuseLater } from '../src/server/refused-answers.js';
import { getRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { fillSocket, heldLine } from './helpers/held-line.js';

const poll = (fn, timeout = 5000) => expect.poll(fn, { interval: 5, timeout });
/** @type {(() => any)[]} */
let undo = [];
let server, client, connection, socket;

beforeEach(() => { vi.resetModules(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => {
	for (const fn of undo.splice(0).reverse()) await fn();
	connection?.close();
	await server?.close();
	connection = server = undefined;
	_prepareHmr();
	vi.restoreAllMocks();
});

async function start(options, url = (u) => u) {
	const rt = realtime();
	server = await createTestServer({ ...options, handler: { ...rt, open(ws, ctx) { socket = ws; return rt.open?.(ws, ctx); } } });
	const adapter = await import('svelte-adapter-uws/client');
	client = await import('../src/client.js');
	connection = adapter.connect({ url: await url(server.wsUrl), reconnectInterval: 20, maxReconnectInterval: 40 });
	await adapter.ready();
}

const fill = (platform = server.platform) => fillSocket(platform, socket);

function open(name, load) {
	__register('answers/' + name, live.public(live.stream(name, load, { merge: 'crud', key: 'id' })));
	const store = client.__stream('answers/' + name, { merge: 'crud', key: 'id' });
	undo.push(store.subscribe(() => {}));
	return store;
}

function frames() {
	const seen = [];
	let first = true;
	undo.push(connection.on('__rpc').subscribe((m) => { if (m && !first) seen.push(m); }));
	first = false;
	return seen;
}

describe('members of a batch', () => {
	it('shows ready streams while a slow one loads, on the first open and after a reconnect', async () => {
		await start();
		let gate = Promise.withResolvers();
		let round = 1;
		const stores = [0, 1, 2].map((i) => open('parallel-' + i, async () => {
			const now = round;
			if (i === 2) await gate.promise; else await sleep(i + 1);
			return [{ id: i, round: now }];
		}));
		const rounds = () => stores.map((store) => store.current?.[0]?.round);
		await poll(rounds).toEqual([1, 1, undefined]);
		gate.resolve();
		await poll(rounds).toEqual([1, 1, 1]);
		round = 2;
		gate = Promise.withResolvers();
		socket.end(1012, 'restart');
		await poll(rounds).toEqual([2, 2, 1]);
		gate.resolve();
		await poll(rounds).toEqual([2, 2, 2]);
	});

	it('loads lists that are larger than one frame together, and keeps them live after a drop', async () => {
		await start();
		const rows = Array.from({ length: 400 }, (_, id) => ({ id, label: 'x'.repeat(250) }));
		const stores = Array.from({ length: 12 }, (_, i) => open('large-' + i, () => rows));
		const loaded = () => stores.filter((s) => s.status.current === 'connected' && s.current?.length === 400).length;
		await poll(loaded).toBe(12);
		const before = socket;
		socket.end(1012, 'restart');
		await poll(() => socket !== before).toBe(true);
		await poll(loaded).toBe(12);
		for (let i = 0; i < 12; i++) server.platform.publish('large-' + i, 'created', { id: 400 + i });
		await poll(() => stores.filter((s, i) => s.current.some((row) => row.id === 400 + i)).length).toBe(12);
	});

	it.each([false, true])('settles each call on its own and the batch after the last one (sequential: %s)', async (sequential) => {
		await start();
		const gate = Promise.withResolvers();
		__register('answers/fail', live.public(live(() => { throw new LiveError('FORBIDDEN', 'declined'); })));
		__register('answers/wait', live.public(live(async () => { await gate.promise; return 'ready'; })));
		let first, last, done = false;
		const all = client.batch(() => [first = client.__rpc('answers/fail')(), last = client.__rpc('answers/wait')()], { sequential })
			.finally(() => { done = true; }).catch((err) => err);
		await expect(first).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await sleep(20);
		expect(done).toBe(false);
		gate.resolve();
		expect(await last).toBe('ready');
		expect(await all).toMatchObject({ code: 'FORBIDDEN' });
	});

	it('ends a call without an answer in TIMEOUT when another one failed before, also one the callback left out', async () => {
		await start();
		const gate = Promise.withResolvers();
		undo.push(gate.resolve);
		__register('answers/fail', live.public(live(() => { throw new LiveError('FORBIDDEN', 'declined'); })));
		__register('answers/hang', live.public(live(() => gate.promise)));
		client.configure({ timeout: 300 });
		let returned, omitted;
		const all = client.batch(() => {
			omitted = client.__rpc('answers/hang')(1);
			return [client.__rpc('answers/fail')(), returned = client.__rpc('answers/hang')(2)];
		});
		const codes = (await Promise.allSettled([all, returned, omitted])).map((r) => r.reason?.code);
		expect(codes).toEqual(['FORBIDDEN', 'TIMEOUT', 'TIMEOUT']);
	});

	it('shares a frame among small answers, whatever class their values have, and sends a large one alone', async () => {
		await start();
		class Row { constructor() { this.name = 'row'; } }
		let asked = 0;
		class Decimal { toJSON() { return '12.50'; } }
		class Doc { toJSON() { asked++; return { title: 'doc' }; } }
		const values = [42, 'text', [{ at: new Date(0), price: new Decimal() }], new Doc(), new Row(), 'x'.repeat(17000)];
		__register('answers/kinds', live.public(live((_ctx, i) => values[i])));
		const seen = frames();
		const rpc = client.__rpc('answers/kinds');
		expect(await client.batch(() => values.map((_, i) => rpc(i))))
			.toEqual([42, 'text', [{ at: '1970-01-01T00:00:00.000Z', price: '12.50' }], { title: 'doc' }, { name: 'row' }, values[5]]);
		expect(asked).toBe(1);
		expect(seen.map((m) => m.data.batch.length).sort()).toEqual([1, 1, 4]);
	});

	it('needs no turn of the event loop for answers that are ready together', async () => {
		await start();
		const gate = Promise.withResolvers();
		__register('answers/soon', live.public(live(async (_ctx, i) => { if (i < 0) await gate.promise; return i; })));
		const rpc = client.__rpc('answers/soon');
		const seen = frames();
		const env = getRuntimeEnv();
		let turns = 0;
		setRuntimeEnv({ timers: { setImmediate(fn, ...args) { turns++; return env.timers.setImmediate(fn, ...args); } } });
		undo.push(() => setRuntimeEnv(env));
		await client.batch(() => Array.from({ length: 10 }, (_, i) => rpc(i)));
		expect([turns, seen.length]).toEqual([0, 1]);
		const waiting = client.batch(() => [rpc(-1), rpc(20), rpc(21)]);
		await poll(() => seen.length).toBe(2);
		gate.resolve();
		expect(await waiting).toEqual([-1, 20, 21]);
		expect([turns, seen.length]).toEqual([1, 3]);
	});

	it('does not overtake a call that arrived before it, whenever its members end', async () => {
		await start();
		__register('answers/turns', live.public(live(async (_ctx, turns) => { for (let i = 0; i < turns; i++) await null; return turns; })));
		await client.__rpc('answers/turns')(0);
		const send = vi.spyOn(server.platform, 'send');
		const answered = () => send.mock.calls.filter((c) => c[1] === '__rpc').flatMap((c) => c[3].batch?.map((a) => a.id) ?? [c[2]]);
		const early = [];
		// The call and the last member take equally long, the other members end before.
		for (let last = 0; last < 12; last++) for (let first = 0; first <= last; first++) {
			send.mockClear();
			const frame = (data) => handleRpc(socket, new TextEncoder().encode(JSON.stringify(data)).buffer, server.platform);
			frame({ rpc: 'answers/turns', id: 'alone', args: [last] });
			frame({ batch: [{ rpc: 'answers/turns', id: 'last', args: [last] }, { rpc: 'answers/turns', id: 'first', args: [first] }] });
			await poll(() => answered().length).toBe(3);
			if (answered().indexOf('last') < answered().indexOf('alone')) early.push([first, last]);
		}
		expect(early).toEqual([]);
	});

	it('closes a shared frame far below the limit of the browser client', async () => {
		await start();
		__register('answers/medium', live.public(live((_ctx, i) => i + ' ' + '\u20ac'.repeat(15000))));
		const seen = frames();
		const rpc = client.__rpc('answers/medium');
		expect((await client.batch(() => Array.from({ length: 50 }, (_, i) => rpc(i)))).map((v) => parseInt(v))).toEqual(Array.from({ length: 50 }, (_, i) => i));
		expect(seen.length).toBeGreaterThan(2);
		for (const m of seen) expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThan(1024 * 1024);
	});
});

describe('a connection that takes no more', () => {
	const maxBackpressure = 256 * 1024;
	let held;
	const slow = async (target) => { held = await heldLine(target); undo.push(() => held.close()); return held.url; };

	it('loads 12 lists that were opened while its buffer was full', async () => {
		await start({ maxBackpressure }, slow);
		const rows = Array.from({ length: 400 }, (_, id) => ({ id, label: 'x'.repeat(250) }));
		held.hold();
		fill();
		const stores = Array.from({ length: 12 }, (_, i) => open('narrow-' + i, () => rows));
		await sleep(100);
		held.release();
		await poll(() => stores.filter((s) => s.current?.length === 400).length, 15000).toBe(12);
		server.platform.publish('narrow-3', 'created', { id: 1000 });
		await poll(() => stores[3].current.some((row) => row.id === 1000)).toBe(true);
	}, 20000);

	it('refuses a stream whose rows it has no room for, and shows it complete afterwards', async () => {
		await start({ maxBackpressure }, slow);
		const rows = [{ id: 0 }];
		let loads = 0;
		const gate = Promise.withResolvers();
		const store = open('late', async () => {
			const seen = [...rows];
			if (loads++ === 0) await gate.promise;
			return seen;
		});
		await poll(() => loads).toBe(1);
		held.hold();
		fill();
		gate.resolve();
		// An event published while the buffer is full never reaches this page.
		rows.push({ id: 1 });
		server.platform.publish('late', 'created', { id: 1 });
		await poll(() => socket.isSubscribed('late')).toBe(false);
		held.release();
		await poll(() => store.current?.map((row) => row.id)).toEqual([0, 1]);
		expect(store.error.current).toBe(null);
	});

	it('runs no loader for a stream it cannot name to the client, and loads it later', async () => {
		await start({ maxBackpressure }, slow);
		held.hold();
		fill();
		let loads = 0, left = 0;
		__register('answers/room', live.public(live.stream('unnamed', () => { loads++; return [{ id: 1 }]; }, { merge: 'crud', key: 'id', onUnsubscribe: () => { left++; } })));
		const store = client.__stream('answers/room', { merge: 'crud', key: 'id' });
		undo.push(store.subscribe(() => {}));
		await sleep(100);
		expect(socket.isSubscribed('unnamed')).toBe(false);
		expect([loads, left]).toEqual([0, 0]);
		await poll(() => inFlightCount()).toBe(0);
		held.release();
		await poll(() => store.current?.length).toBe(1);
		expect(loads).toBe(1);
		expect(store.error.current).toBe(null);
	});

	it('asks for room with one small answer a turn, however many wait', async () => {
		let room = false;
		const frames = [];
		const platform = { send(_ws, _topic, _event, data) { frames.push(data.batch.map((a) => a.id)); return room ? 1 : 2; } };
		const full = {};
		for (let id = 0; id < 200; id++) _refuseLater(full, platform, { id, ok: false, code: 'OVERLOADED' });
		await poll(() => frames.length).toBeGreaterThan(3);
		expect(new Set(frames.map(String))).toEqual(new Set(['0']));
		room = true;
		const before = frames.length;
		await poll(() => frames.length).toBe(before + 2);
		expect(frames.slice(before)).toEqual([[0], Array.from({ length: 199 }, (_, i) => i + 1)]);
		await sleep(120);
		expect(frames).toHaveLength(before + 2);
	});
});
