// A server that refuses a stream subscribe for the moment, because it is busy
// or could not decide it, is asked again for as long as the view is open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __holdForInit, __register, __registerStreamPolicy, _prepareHmr, configureRpc, live, LiveError, realtime } from '../src/server.js';
import { _resetLazy } from '../src/server/lazy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @type {(() => any)[]} */
let undo = [];
let server, socket, client, conn;

beforeEach(() => vi.resetModules());
afterEach(async () => {
	for (const fn of undo.splice(0).reverse()) await fn();
	conn?.close();
	await server?.close();
	conn = server = undefined;
	_prepareHmr();
});

/** @param {any} [config] @param {any} [hooks] */
async function start(config, hooks) {
	const rt = realtime(config);
	server = await createTestServer({ handler: { ...rt, ...hooks, open(ws, ctx) { socket = ws; return rt.open?.(ws, ctx); } } });
	const adapter = await import('svelte-adapter-uws/client');
	client = await import('../src/client.js');
	conn = adapter.connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 40 });
	await adapter.ready();
}

/** Register a stream of one row and open it; `load` returns the row's value or throws. */
function open(path, load, options) {
	__register(path, live.public(live.stream(path.replaceAll('/', '-'), async () => [{ id: 1, value: await load() }], { merge: 'crud', key: 'id', ...options })));
	return view(path);
}

function view(path) {
	const store = client.__stream(path, { merge: 'crud', key: 'id' });
	const errors = [];
	undo.push(store.error.subscribe((e) => { if (e) errors.push(e.code); }), store.subscribe(() => {}));
	return { store, errors, value: () => get(store)?.[0]?.value, error: () => get(store.error), status: () => get(store.status) };
}

describe('more streams than the server admits at once', () => {
	it('loads all 100 of them, on the first open and after a reconnect', async () => {
		await start();
		let generation = 0;
		const views = Array.from({ length: 100 }, (_, i) => open('many/s' + i, async () => { await sleep(20); return generation; }));
		await expect.poll(() => views.filter((v) => v.value() === 0).length, { timeout: 15000 }).toBe(100);
		generation = 1;
		socket.end(1012, 'restart');
		await expect.poll(() => views.filter((v) => v.value() === 1).length, { timeout: 15000 }).toBe(100);
		expect(views.flatMap((v) => v.errors)).toEqual([]);
	}, 40000);

	it('replays every offline write in order while the streams fill the server', async () => {
		await start();
		configureRpc({ perConnectionConcurrent: 2, perConnectionQueue: 1 });
		undo.push(() => configureRpc(null));
		client.configure({ offline: { queue: true } });
		const applied = [];
		__register('busy/write', live.public(live(async (ctx, n) => { applied.push(n); return n; })));
		let wait = 0;
		const views = [];
		for (let i = 0; i < 8; i++) {
			views.push(open('busy/s' + i, async () => { await sleep(wait); return wait; }));
			await expect.poll(() => views[i].value()).toBe(0);
		}
		client.simulateOffline();
		const write = client.__rpc('busy/write');
		const writes = [1, 2, 3, 4, 5].map((n) => write(n));
		wait = 200;
		client.resumeOnline();
		await expect(Promise.all(writes)).resolves.toEqual([1, 2, 3, 4, 5]);
		expect(applied).toEqual([1, 2, 3, 4, 5]);
		await expect.poll(() => views.filter((v) => v.value() === 200).length, { timeout: 15000 }).toBe(8);
	}, 40000);
});

describe('a server whose init takes long', () => {
	it('loads an open page and takes its offline writes once init has ended', async () => {
		await start();
		client.configure({ offline: { queue: true } });
		let generation = 0, isReady = false, finish;
		const applied = [], drops = [];
		client.configure({ offline: { queue: true, onReplayError: (call, error) => drops.push(error.code) } });
		__register('starting/write', live.public(live(async (ctx, n) => { applied.push(n); return n; })));
		const page = open('starting/list', () => generation);
		await expect.poll(page.value).toBe(0);
		client.simulateOffline();
		const write = client.__rpc('starting/write'), writes = [1, 2, 3].map((n) => write(n));
		// The server that the page finds again has been in its init for 31 seconds.
		generation = 1;
		const load = vi.fn(async () => { if (!isReady) throw new Error('No client'); });
		vi.useFakeTimers();
		__registerStreamPolicy(load, true, 'src/live/members.js');
		const running = __holdForInit(async () => { await new Promise((done) => { finish = done; }); isReady = true; })();
		undo.push(() => { finish(); _resetLazy(); });
		await vi.advanceTimersByTimeAsync(31_000);
		vi.useRealTimers();
		client.resumeOnline();
		await sleep(1500);
		expect([load.mock.calls.length, applied, page.value()]).toEqual([0, [], 0]);
		finish();
		await running;
		await expect(Promise.all(writes)).resolves.toEqual([1, 2, 3]);
		expect(applied).toEqual([1, 2, 3]);
		await expect.poll(page.value, { timeout: 10000 }).toBe(1);
		expect([load.mock.calls.length, page.errors, drops]).toEqual([1, [], []]);
	}, 30000);
});

describe('a refusal that lasts', () => {
	it.each(['OVERLOADED', 'UNAVAILABLE', 'RATE_LIMITED', 'SERVICE_UNAVAILABLE'])('stays invisible when %s is over soon', async (code) => {
		await start();
		let refusals = 2;
		const page = open('soon/' + code, () => { if (refusals-- > 0) throw new LiveError(code, 'busy'); return 'here'; });
		await expect.poll(page.value, { timeout: 5000 }).toBe('here');
		expect(page.errors).toEqual([]);
		expect(page.status()).toBe('connected');
		expect(get(client.quiescent)).toBe(true);
	}, 15000);

	it('shows the error when the next question is far away, waits as long as the server asks and then loads', async () => {
		await start();
		let refusedAt = 0, askedAt = 0;
		const page = open('late/one', () => {
			if (!refusedAt) { refusedAt = performance.now(); throw new LiveError('RATE_LIMITED', 'slow down', { retryAfter: 4500 }); }
			askedAt = performance.now();
			return 'here';
		});
		await expect.poll(() => page.error()?.code).toBe('RATE_LIMITED');
		expect(page.status()).toBe('error');
		expect(get(client.quiescent)).toBe(true);
		await expect.poll(page.value, { timeout: 8000 }).toBe('here');
		expect(askedAt - refusedAt).toBeGreaterThanOrEqual(4490);
		expect(page.error()).toBe(null);
		expect(page.status()).toBe('connected');
	}, 20000);

	it('does not slow down the first load after a healthy restart', async () => {
		await start();
		let refuse = false, generation = 0;
		const page = open('restart/one', () => { if (refuse) throw new LiveError('OVERLOADED', 'busy'); return generation; });
		await expect.poll(page.value).toBe(0);
		refuse = true;
		socket.end(1012, 'busy');
		await sleep(3000);
		refuse = false;
		generation = 1;
		const before = socket;
		socket.end(1012, 'restart');
		await expect.poll(() => socket !== before).toBe(true);
		await expect.poll(page.value, { timeout: 500 }).toBe(1);
	}, 20000);

	it('asks no more once the view is closed or the answer is final', async () => {
		await start();
		let asked = 0, code = 'OVERLOADED';
		const page = open('final/one', () => { asked++; throw new LiveError(code, 'no'); });
		await expect.poll(() => asked).toBe(1);
		code = 'FORBIDDEN';
		await expect.poll(() => page.error()?.code, { timeout: 3000 }).toBe('FORBIDDEN');
		expect(asked).toBe(2);
		code = 'OVERLOADED';
		const second = open('final/two', () => { asked++; throw new LiveError(code, 'no'); });
		await expect.poll(() => asked).toBe(3);
		undo.pop()();
		await sleep(1200);
		expect(asked).toBe(3);
		expect(second.errors).toEqual([]);
	}, 20000);
});

describe('why the server refused', () => {
	it('loads a page that was shed as soon as the pressure is gone', async () => {
		await start();
		let pressure = true, loads = 0;
		live.admission({ classes: { background: () => pressure } });
		undo.push(() => live.admission(null));
		const page = open('shed/list', () => ++loads, { classOfService: 'background' });
		await sleep(600);
		expect([page.value(), loads]).toEqual([undefined, 0]);
		pressure = false;
		await expect.poll(page.value, { timeout: 8000 }).toBe(1);
		expect(page.errors).toEqual([]);
	}, 20000);

	it('does not repeat a reached topic limit', async () => {
		await start({ upgrade: () => ({ id: 'u1', space: 'limited' }), topicMetadata: { maxTopicsPerPrincipal: 1, maxTopicsPerTenant: 2, maxTopics: 3 } });
		let asked = 0;
		const topic = (ctx, n) => { asked++; return ctx.user.space + ':' + n; };
		__register('limit/list', live.public(live.stream(topic, async () => [], { merge: 'crud', key: 'id', piiRedact: (rows) => rows })));
		const make = client.__stream('limit/list', { merge: 'crud', key: 'id' }, true);
		undo.push(make(1).subscribe(() => {}));
		await expect.poll(() => get(make(1).status)).toBe('connected');
		undo.push(make(2).subscribe(() => {}));
		await expect.poll(() => get(make(2).error)?.code).toBe('OVERLOADED');
		expect(get(make(2).error)).toMatchObject({ reason: 'topic_limit' });
		const before = asked;
		await sleep(1200);
		expect(asked).toBe(before);
	}, 20000);

	it('asks again after a subscribe hook that failed, and never after one that refused', async () => {
		let answers = [() => { throw new Error('session store away'); }, () => true, () => false];
		await start(undefined, { subscribe: (ws, topic) => (topic.startsWith('hook-') ? answers.shift()() : undefined) });
		const page = open('hook/failed', () => 'here');
		await expect.poll(page.value, { timeout: 5000 }).toBe('here');
		expect(page.errors).toEqual([]);
		const refused = open('hook/refused', () => 'here');
		await expect.poll(() => refused.error()?.code).toBe('FORBIDDEN');
		await sleep(700);
		expect(answers).toEqual([]);
		expect(refused.value()).toBe(undefined);
	}, 20000);
});

it('keeps showing live events while the reload after a source gap is refused', async () => {
	await start();
	let refusals = 0;
	const rows = { 1: 'old' };
	__register('gap/list', live.public(live.stream('gap-list', async () => {
		if (refusals-- > 0) throw new LiveError('OVERLOADED', 'busy', { retryAfter: 1500 });
		return Object.entries(rows).map(([id, value]) => ({ id: Number(id), value }));
	}, { merge: 'crud', key: 'id' })));
	const page = view('gap/list');
	await expect.poll(page.value).toBe('old');
	refusals = 1;
	rows[1] = 'missed';
	server.platform.publish('gap-list', '__realtime.gap', { source: 'test', reason: 'lost' }, { seq: false });
	await sleep(500);
	server.platform.publish('gap-list', 'created', { id: 2, value: 'live' });
	rows[2] = 'live';
	await expect.poll(() => get(page.store).map((r) => r.value), { timeout: 700 }).toEqual(['old', 'live']);
	await expect.poll(() => get(page.store).map((r) => r.value), { timeout: 5000 }).toEqual(['missed', 'live']);
	expect(page.errors).toEqual([]);
}, 20000);
