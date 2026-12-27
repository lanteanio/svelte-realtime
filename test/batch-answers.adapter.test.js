// Every member of a batch is answered when it is ready, and a stream whose
// answer the connection has no room for is asked for again.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, handleRpc, live, LiveError, realtime } from '../src/server.js';
import { inFlightCount } from '../src/server/lifecycle.js';
import { _keepAnswer, _refuseLater } from '../src/server/refused-answers.js';
import { _closedWs } from '../src/server/state.js';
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

	it('asks for room with one empty frame a turn, however many wait', async () => {
		let room = false;
		const frames = [];
		const platform = { send(_ws, _topic, _event, data) { frames.push(data.batch.map((a) => a.id)); return room ? 1 : 2; } };
		const full = {};
		for (let id = 0; id < 200; id++) _refuseLater(full, platform, { id, ok: false, code: 'OVERLOADED' });
		await poll(() => frames.length).toBeGreaterThan(3);
		expect(new Set(frames.map(String))).toEqual(new Set(['']));
		room = true;
		const before = frames.length;
		await poll(() => frames.length).toBe(before + 2);
		expect(frames.slice(before)).toEqual([[], Array.from({ length: 200 }, (_, i) => i)]);
		await sleep(120);
		expect(frames).toHaveLength(before + 2);
	});
});

describe('calls that ran while the connection takes no more', () => {
	const KB = 1024;
	const slow = async (target) => { const held = line = await heldLine(target); undo.push(() => held.close()); return held.url; };
	let line, ran;

	/** A call that returns `kb` KB, after `wait` when it is given. */
	const big = async (options, extra) => {
		await start(options, slow);
		ran = [];
		__register('kept/big', live.public(live(async (_ctx, i, kb, wait) => { if (wait) await sleep(wait); ran.push(i); return { i, text: 'x'.repeat(kb * KB) }; })));
		extra?.();
		return client.__rpc('kept/big');
	};
	const outcome = async (calls) => (await Promise.allSettled(calls)).map((r) => r.status === 'fulfilled' ? r.value.i ?? r.value : r.reason.code);
	const until = (n) => poll(() => ran.length).toBe(n);
	const range = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);

	it('answers every call of two batches with the default settings', async () => {
		const call = await big();
		line.hold();
		// What the kernel takes for the line does not count.
		const pad = 'x'.repeat(16 * KB);
		for (let k = 0; k < 6; k++) { while (server.platform.bufferedAmount(socket) === 0) server.platform.send(socket, 'pad', 'x', pad); await sleep(20); }
		const calls = [];
		for (const from of [0, 10]) client.batch(() => range(10, from).map((i) => { const p = call(i, 95); calls.push(p); return p; })).catch(() => {});
		const done = outcome(calls);
		await until(20);
		await sleep(80);
		line.release();
		expect(await done).toEqual(range(20));
		expect(ran).toHaveLength(20);
	});

	it('answers calls that end one by one, single calls and binary calls, in the order they ended', async () => {
		const call = await big({ maxBackpressure: 256 * KB }, () => {
			__register('kept/binary', live.public(live.binary((_ctx, data) => { ran.push('binary'); return 'binary ' + data.byteLength; })));
		});
		const binary = client.__binaryRpc('kept/binary');
		line.hold();
		fill();
		const order = [];
		const note = (p) => p.then((v) => { order.push(v.i ?? v); return v; });
		const calls = [];
		client.batch(() => [30, 5, 60, 15].map((wait, i) => { const p = note(call(i, 40, wait)); calls.push(p); return p; })).catch(() => {});
		await until(4);
		calls.push(note(call(4, 300)));
		await until(5);
		calls.push(note(binary(new Uint8Array(7))));
		await until(6);
		calls.push(note(call(5, 0)));
		await until(7);
		expect(order).toEqual([]);
		line.release();
		await Promise.all(calls);
		expect(order).toEqual([1, 3, 0, 2, 4, 'binary 7', 5]);
		expect(inFlightCount()).toBe(0);
	});

	it('sends what a call returned at that time, and errors whole', async () => {
		const shared = { i: 'first' };
		const issues = [{ path: ['name'], message: 'Too short' }];
		const call = await big({ maxBackpressure: 256 * KB }, () => {
			__register('kept/shared', live.public(live(() => shared)));
			__register('kept/refuses', live.public(live(() => { throw Object.assign(new LiveError('VALIDATION', 'Not valid'), { issues }); })));
			__register('kept/broken', live.public(live(() => ({ n: 1n }))));
		});
		await call(0, 0);
		line.hold();
		fill();
		const calls = client.batch(() => ['kept/shared', 'kept/refuses', 'kept/broken'].map((path) => client.__rpc(path)())).catch(() => {});
		const settled = [client.__rpc('kept/shared')(), client.__rpc('kept/refuses')(), client.__rpc('kept/broken')()];
		const results = Promise.allSettled(settled);
		await sleep(80);
		shared.i = 'later';
		line.release();
		const [value, refused, broken] = await results;
		expect(value.value).toEqual({ i: 'first' });
		expect(refused.reason).toMatchObject({ code: 'VALIDATION', message: 'Not valid', issues });
		expect(broken.reason.code).toBe('INTERNAL_ERROR');
		await calls;
	});

	it('tells the caller at once when there is no room to keep an answer', async () => {
		const call = await big({ maxBackpressure: 256 * KB });
		client.configure({ timeout: 20000 });
		line.hold();
		fill();
		const calls = range(8).map((i) => call(i, 900));
		await until(8);
		await sleep(50);
		const started = performance.now();
		line.release();
		const results = await Promise.allSettled(calls);
		expect(performance.now() - started).toBeLessThan(5000);
		expect(results.map((r) => r.status === 'fulfilled' ? r.value.i : r.reason.code)).toEqual([0, 1, 2, 3, 'TIMEOUT', 'TIMEOUT', 'TIMEOUT', 'TIMEOUT']);
		expect(results[7].reason.message).toBe('The call ran, but the connection had no room for its answer');
		expect(inFlightCount()).toBe(0);
	});

	it('refuses streams between kept answers, and shows them complete afterwards', async () => {
		const call = await big({ maxBackpressure: 256 * KB });
		const rows = [{ id: 0 }];
		line.hold();
		fill();
		const calls = [call(0, 100)];
		await until(1);
		const store = open('between', () => [...rows]);
		calls.push(call(1, 100));
		await until(2);
		rows.push({ id: 1 });
		server.platform.publish('between', 'created', { id: 1 });
		line.release();
		expect(await outcome(calls)).toEqual([0, 1]);
		await poll(() => store.current?.map((row) => row.id)).toEqual([0, 1]);
	});

	it('refuses the state of a shared object at once instead of keeping it', async () => {
		await big({ maxBackpressure: 256 * KB }, () => {
			__register('kept/page/__doc/sync', live.public(live(() => ({ state: 1 }))));
			__register('kept/room/__smooth/sync', live.public(live(() => ({ state: 1 }))));
			__register('kept/full/__doc/sync', live.public(live(() => { throw Object.assign(new LiveError('DOCUMENT_TOO_LARGE', 'Too large'), { params: { limit: 5 } }); })));
		});
		line.hold();
		fill();
		const calls = outcome([client.__rpc('kept/page/__doc/sync')(), client.__rpc('kept/room/__smooth/sync')()]);
		const refused = expect(client.__rpc('kept/full/__doc/sync')()).rejects.toMatchObject({ code: 'DOCUMENT_TOO_LARGE', params: { limit: 5 } });
		await sleep(80);
		expect(inFlightCount()).toBe(0);
		line.release();
		expect(await calls).toEqual(['OVERLOADED', 'OVERLOADED']);
		await refused;
	});

	it('lets a shutdown wait for kept answers, and drops them with the connection', async () => {
		const call = await big({ maxBackpressure: 256 * KB });
		line.hold();
		fill();
		const lost = outcome([call(0, 100), call(1, 100)]);
		await until(2);
		await sleep(20);
		expect(inFlightCount()).toBe(1);
		line.close();
		expect(await lost).toEqual(['DISCONNECTED', 'DISCONNECTED']);
		await poll(() => inFlightCount()).toBe(0);
	});

	/** A connection without a server, that takes frames while `room` is true. */
	const fake = () => {
		const seen = [];
		const platform = { room: false, send(_ws, _topic, _event, data) { if (!platform.room) return 2; seen.push(...data.batch); return 1; } };
		const ws = {};
		return { ws, platform, seen, keep: (id, size) => _keepAnswer(ws, platform, JSON.stringify({ id, ok: true, data: 'x'.repeat(size) }), { id, ok: false, code: 'TIMEOUT' }) };
	};

	it('forgets an answer after 30 seconds and keeps only the notice', async () => {
		const env = getRuntimeEnv();
		let ahead = 0;
		setRuntimeEnv({ clock: { ...env.clock, monotonic: () => env.clock.monotonic() + ahead } });
		undo.push(() => setRuntimeEnv(env));
		const page = fake();
		expect([page.keep('old', 1000), inFlightCount()]).toEqual([true, 1]);
		ahead = 31000;
		await sleep(120);
		page.keep('new', 10);
		page.platform.room = true;
		await poll(() => page.seen.length).toBe(2);
		expect(page.seen).toEqual([{ id: 'old', ok: false, code: 'TIMEOUT' }, { id: 'new', ok: true, data: 'x'.repeat(10) }]);
		expect(inFlightCount()).toBe(0);
	});

	it('sends the notice of a forgotten answer before the answers that came after it', async () => {
		const env = getRuntimeEnv();
		let now = 0;
		setRuntimeEnv({ clock: { ...env.clock, monotonic: () => now } });
		undo.push(() => setRuntimeEnv(env));
		const page = fake();
		for (const id of ['first', 'second', 'third']) { page.keep(id, 10); now += 1000; }
		// Each is forgotten in a turn of its own, the third is still kept.
		for (now of [30_500, 31_500]) await sleep(120);
		page.platform.room = true;
		await poll(() => page.seen.length).toBe(3);
		const forgotten = { ok: false, code: 'TIMEOUT' };
		expect(page.seen).toEqual([{ id: 'first', ...forgotten }, { id: 'second', ...forgotten }, { id: 'third', ok: true, data: 'x'.repeat(10) }]);
		expect(inFlightCount()).toBe(0);
	});

	it('bounds what all connections keep together, and gives the room back', async () => {
		const MB = 1024 * KB;
		const pages = Array.from({ length: 20 }, fake);
		expect(pages.map((page) => page.keep('a', 4 * MB - KB)).filter(Boolean)).toHaveLength(16);
		for (const page of pages.slice(0, 16)) _closedWs.add(page.ws);
		await poll(() => inFlightCount()).toBe(0);
		for (const page of pages) page.platform.room = true;
		await poll(() => pages[19].seen.length).toBe(1);
		expect(pages.slice(16).map((page) => page.seen)).toEqual(Array(4).fill([{ id: 'a', ok: false, code: 'TIMEOUT' }]));
		expect(pages[0].seen).toEqual([]);
		const late = Array.from({ length: 17 }, fake);
		expect(late.map((page) => page.keep('b', 4 * MB - KB)).filter(Boolean)).toHaveLength(16);
		for (const page of late) _closedWs.add(page.ws);
		await poll(() => inFlightCount()).toBe(0);
	});
});
