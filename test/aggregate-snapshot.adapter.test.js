import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live, realtime, onError, setOperationalEventSink, __register, __registerAggregate,
	__registerEffect, _resetAggregates, _prepareHmr, _restoreHmr, configureForget, combineSum
} from '../src/server.js';

let server, socket, restore;
let serial = 0;
const fields = { count: { init: () => 0, reduce: (n, event, data) => n + data.value } };

afterEach(async () => {
	vi.useRealTimers();
	restore?.();
	onError(null);
	_resetAggregates();
	socket?.close();
	await server?.close();
});

async function setup(options, clock = true) {
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const topic = 'total' + id;
	const source = 'orders' + id;
	const path = 'sales/total' + id;
	const output = [], errors = [], reports = [];
	const targets = options.windows ? Object.keys(options.windows).map(key => topic + ':' + key) : [topic];
	for (const target of targets) {
		__registerEffect(path + '/observe/' + target, live.effect([target], (event, data) => { output.push(data.count); }));
	}
	onError((kind, error) => errors.push([kind, error.message]));
	restore = setOperationalEventSink(record => {
		if (record.event.startsWith('reactive.aggregate.snapshot')) reports.push(record);
	});
	if (clock) vi.useFakeTimers({ now: Date.UTC(2026, 8, 1, 0, 0, 0), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	const register = opts => {
		const fn = live.aggregate(source, fields, { topic, ...opts });
		__registerAggregate(path, fn);
		__register(path, fn);
		return fn;
	};
	const load = register(options);
	const send = (value = 1) => server.platform.publish(source, 'created', typeof value === 'object' ? value : { value });
	return { load, path, topic, send, register, output, errors, reports };
}

it('answers the first reader with the snapshot plus changes and sends one updated total', async () => {
	const initial = Promise.withResolvers();
	const env = await setup({ snapshot: () => initial.promise }, false);
	const frames = [];
	socket = new WebSocket(server.wsUrl);
	socket.onmessage = ({ data }) => frames.push(JSON.parse(data));
	await once(socket, 'open');
	socket.send(JSON.stringify({ rpc: env.path, id: 'load', args: [], stream: true, attach: true }));
	await expect.poll(() => frames.some(frame => frame.data?.attach)).toBe(true);
	env.send(1);
	env.send(3);
	expect(env.output).toEqual([]);
	initial.resolve({ count: 100 });
	await expect.poll(() => frames.find(frame => frame.event === 'load' && frame.data.ok)?.data.data).toEqual({ count: 104 });
	expect(env.output).toEqual([104]);
	expect(frames.filter(frame => frame.topic === env.topic).map(frame => frame.data.count)).toEqual([104]);
});

it('retries from a fresh read, keeps only concurrent changes and reports a series of failures once', async () => {
	let attempt = 0;
	const ready = Promise.withResolvers();
	const env = await setup({ snapshot: async () => {
		if (++attempt < 3) throw new Error('read failed');
		return ready.promise;
	}, debounce: 40 });
	env.send();
	expect(await env.load()).toEqual({ count: 1 });
	await vi.advanceTimersByTimeAsync(1000);
	expect(attempt).toBe(2);
	env.send();
	await vi.advanceTimersByTimeAsync(2000);
	expect(attempt).toBe(3);
	env.send(7);
	expect(env.errors).toEqual([['aggregate', 'read failed']]);
	expect(env.reports).toHaveLength(1);
	ready.resolve({ count: 102 });
	await vi.advanceTimersByTimeAsync(39);
	expect(env.output).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(env.output).toEqual([109]);
	expect(await env.load()).toEqual({ count: 109 });
});

it('answers pages after a failure, releases output at ten seconds and cancels retries on replacement', async () => {
	let attempts = 0;
	const env = await setup({ snapshot() { attempts++; throw new Error('missing'); } });
	env.send(5);
	expect(await env.load()).toEqual({ count: 5 });
	await vi.advanceTimersByTimeAsync(9999);
	expect(env.output).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(env.output).toEqual([5]);
	env.send(3);
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([5, 8]);
	expect(attempts).toBe(4);
	const replacement = env.register({ snapshot: async () => null });
	expect(await replacement()).toEqual({ count: 0 });
	await vi.advanceTimersByTimeAsync(120000);
	expect(attempts).toBe(4);
	expect(env.reports).toHaveLength(1);
});

it('releases a stalled load at sixty seconds and accepts its eventual answer', async () => {
	const initial = Promise.withResolvers();
	let calls = 0;
	const env = await setup({ snapshot: () => { calls++; return initial.promise; } });
	const first = env.load().catch(error => error);
	env.send();
	await vi.advanceTimersByTimeAsync(60000);
	expect(env.errors).toHaveLength(1);
	expect(env.output).toEqual([1]);
	expect(await first).toEqual({ count: 1 });
	env.send();
	await vi.advanceTimersByTimeAsync(120000);
	expect(calls).toBe(1);
	initial.resolve({ count: 30 });
	await vi.advanceTimersByTimeAsync(0);
	expect(await env.load()).toEqual({ count: 32 });
	expect(env.output).toEqual([1, 2, 32]);
});

it('discards an unfinished period and leaves an independent lifetime window running', async () => {
	const initial = Promise.withResolvers();
	const env = await setup({
		windows: { minute: { type: 'tumbling', period: 'minute' }, all: { type: 'lifetime' } },
		snapshots: { minute: () => initial.promise }
	});
	const minute = env.load.__windowStreams.minute;
	const first = minute().catch(error => error);
	env.send();
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([1]);
	expect(await env.load.__windowStreams.all()).toEqual({ count: 1 });
	await vi.advanceTimersByTimeAsync(60000);
	expect(await first).toEqual({ count: 0 });
	env.send(2);
	initial.resolve({ count: 100 });
	await vi.advanceTimersByTimeAsync(1);
	expect(await minute()).toEqual({ count: 2 });
	expect(env.output).toEqual([1, 2, 3]);
});

it('keeps only the latest ten thousand events and reports the discarded count', async () => {
	const initial = Promise.withResolvers();
	const env = await setup({ snapshot: () => initial.promise });
	env.send(10);
	env.send(20);
	for (let i = 0; i < 10000; i++) env.send();
	initial.resolve({});
	expect(await env.load()).toEqual({ count: 10000 });
	expect(env.output).toEqual([10000]);
	expect(env.reports.at(-1)?.attributes.dropped).toBe(2);
});

it('keeps published values and gates the first load before a debounced broadcast', async () => {
	const read = Promise.withResolvers();
	const env = await setup({
		snapshot: () => read.promise, debounce: 200,
		privacy: { k: 2, strategy: 'suppress', contributor: data => data.id }
	});
	const data = { value: 1, id: 'alice' };
	env.send(data);
	data.value = 2;
	data.id = 'bob';
	env.send(data);
	data.value = 9;
	read.resolve({ count: 100 });
	expect(await env.load()).toEqual({ count: 103 });
	expect(env.output).toEqual([]);
	await vi.advanceTimersByTimeAsync(200);
	expect(env.output).toEqual([103]);
});

it('never commits part of an unreadable snapshot and cancels retries at shutdown', async () => {
	let attempts = 0;
	const env = await setup({ snapshot: async () => {
		attempts++;
		return { count: 100, get extra() { throw new Error('incomplete'); } };
	} });
	env.send(3);
	expect(await env.load()).toEqual({ count: 3 });
	expect(env.errors).toEqual([['aggregate', 'incomplete']]);
	await server.close();
	server = null;
	await vi.advanceTimersByTimeAsync(120000);
	expect(attempts).toBe(1);
});

it('keeps the normal closing update when a failed window has resumed publishing', async () => {
	const env = await setup({
		windows: { interval: { type: 'tumbling', durationMs: 12000 } },
		snapshots: { interval: async () => { throw new Error('unavailable'); } },
		debounce: 500
	});
	env.send();
	await vi.advanceTimersByTimeAsync(11999);
	env.send(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(env.output).toEqual([1, 3]);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 0 });
});

it('holds broadcasts, but serves the current gated count during recovery', async () => {
	const env = await setup({
		snapshot: async () => { throw new Error('unavailable'); },
		privacy: { k: 2, strategy: 'suppress', contributor: data => data.id }
	});
	env.send({ id: 'alice', value: 1 });
	env.send({ id: 'bob', value: 2 });
	expect(await env.load()).toEqual({ count: 3 });
	env.send({ id: 'carol', value: 4 });
	await vi.advanceTimersByTimeAsync(9999);
	expect(await env.load()).toEqual({ count: 7 });
	expect(env.output).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(env.output).toEqual([7]);
});

it('starts each window at its own call even when the first loader publishes', async () => {
	const env = await setup({ windows: { first: { type: 'lifetime' } } });
	const read = Promise.withResolvers();
	const totals = [];
	__registerEffect(env.path + '/second', live.effect([env.topic + ':second'], (event, data) => { totals.push(data.count); }));
	const fn = env.register({
		windows: { first: { type: 'lifetime' }, second: { type: 'lifetime' }, valueOf: { type: 'lifetime' } },
		snapshots: {
			first() { env.send(3); return read.promise; },
			second: async () => ({ count: 103 })
		}
	});
	env.send(2);
	read.resolve({ count: 100 });
	const { first, second, valueOf } = fn.__windowStreams;
	expect(await Promise.all([first(), second(), valueOf()])).toEqual([{ count: 105 }, { count: 105 }, { count: 5 }]);
	expect(totals).toEqual([105]);
	expect(env.errors).toEqual([]);
});

it('skips a closing broadcast when a tumbling boundary crosses during an active retry after fallback became visible', async () => {
	let attempt = 0;
	const stalledRetry = Promise.withResolvers();
	const env = await setup({
		windows: { interval: { type: 'tumbling', durationMs: 12000 } },
		snapshots: {
			interval: async () => {
				attempt++;
				if (attempt <= 3) throw new Error('unavailable');
				return stalledRetry.promise;
			}
		}
	});
	env.send(1);
	await vi.advanceTimersByTimeAsync(10000);
	expect(attempt).toBe(4);
	expect(env.output).toEqual([1]);
	await vi.advanceTimersByTimeAsync(1000);
	env.send(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([1, 3]);
	await vi.advanceTimersByTimeAsync(1000);
	expect(env.output).toEqual([1, 3]);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 0 });
	stalledRetry.resolve({ count: 100 });
	await vi.advanceTimersByTimeAsync(10);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 0 });
	expect(env.output).toEqual([1, 3]);
});

it('skips a closing broadcast when a tumbling boundary crosses after the sixty-second timeout with the read still pending', async () => {
	const stalled = Promise.withResolvers();
	const env = await setup({
		windows: { interval: { type: 'tumbling', durationMs: 70000, anchor: Date.UTC(2026, 8, 1, 0, 0, 0) } },
		snapshots: { interval: () => stalled.promise }
	});
	env.send(1);
	await vi.advanceTimersByTimeAsync(60000);
	expect(env.output).toEqual([1]);
	env.send(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([1, 3]);
	await vi.advanceTimersByTimeAsync(10000);
	expect(env.output).toEqual([1, 3]);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 0 });
	stalled.resolve({ count: 200 });
	await vi.advanceTimersByTimeAsync(10);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 0 });
	expect(env.output).toEqual([1, 3]);
});

// A decimal library keeps its digits in internals that only its prototype can read.
class Money {
	constructor(cents) { this.d = [Math.floor(cents / 100), cents % 100]; }
	valueOf() { return this.d[0] + this.d[1] / 100; }
}

it('folds the payload as it was published, with the objects the reducer would have received', async () => {
	server = await createTestServer({ handler: realtime() });
	const read = Promise.withResolvers();
	const seen = [];
	const fn = live.aggregate('sales', {
		sum: { init: () => 0, reduce: (sum, event, data) => { seen.push(data); return sum + Number(data.total); } }
	}, { topic: 'revenue', snapshot: () => read.promise });
	__registerAggregate('sales/revenue', fn);

	const file = Buffer.from([0, 5]);
	const row = { total: new Money(1050), tags: ['new'], address: { city: 'Bonn' }, file };
	row.delivery = row.address;
	const hidden = Object.defineProperty({ total: 3, secret: 1 }, 'toJSON', { value: () => ({ total: 3 }) });
	const list = Object.assign([1], { total: 4 });
	const bare = Object.assign(Object.create(null), { total: 0 });
	for (const data of [row, hidden, list, bare]) server.platform.publish('sales', 'created', data);
	row.tags.push('changed');
	row.address.city = 'Berlin';
	row.total = new Money(99999);

	read.resolve({ sum: 1000 });
	expect(await fn()).toEqual({ sum: 1017.5 });
	expect(seen[0]).toMatchObject({ tags: ['new'], address: { city: 'Bonn' } });
	expect(seen[0].delivery).toBe(seen[0].address);
	expect(seen[0].file).toBe(file);
	expect(seen[1]).toBe(hidden);
	expect(seen[2]).toBe(list);
	expect(seen[3]).not.toBe(bare);
	expect(Object.getPrototypeOf(seen[3])).toBe(null);
});

/** A page with an open total, and a call that keeps the server draining until `finish`. */
async function stopWhileCalling(options, clock = false) {
	const hooks = realtime();
	const env = await setup(options, clock);
	const running = Promise.withResolvers(), finish = Promise.withResolvers();
	__register(env.path + '/work', live(async () => { running.resolve(); await finish.promise; }));
	const totals = [];
	socket = new WebSocket(server.wsUrl);
	const attached = Promise.withResolvers();
	socket.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.data?.attach) attached.resolve();
		if (frame.topic === env.topic) totals.push(frame.data.count);
	};
	await once(socket, 'open');
	socket.send(JSON.stringify({ rpc: env.path, id: 'load', args: [], stream: true, attach: true }));
	socket.send(JSON.stringify({ rpc: env.path + '/work', id: 'work', args: [] }));
	await Promise.all([attached.promise, running.promise]);
	const stopped = hooks.shutdown({ platform: server.platform });
	return { ...env, totals, stop: () => { finish.resolve(); return stopped; } };
}

it.each(['slow', 'failing'])('stays quiet until it ends when the server stops during a %s load', async kind => {
	const read = Promise.withResolvers();
	const env = await stopWhileCalling({ snapshot: () => read.promise });
	env.send();
	if (kind === 'failing') read.reject(new Error('connection closed'));
	await sleep(20);
	env.send();
	env.send();
	await sleep(50);
	expect(env.totals).toEqual([]);
	expect(env.errors).toEqual([]);
	if (kind === 'slow') {
		read.resolve({ count: 100 });
		expect(await env.load()).toEqual({ count: 103 });
		env.send();
		await sleep(50);
		expect(await env.load()).toEqual({ count: 104 });
		expect(env.totals).toEqual([]);
	}
	await env.stop();
});

it('stays quiet when the ten seconds after a failure end while the server stops', async () => {
	const env = await stopWhileCalling({ snapshot: async () => { throw new Error('unavailable'); } }, true);
	env.send();
	await vi.advanceTimersByTimeAsync(20000);
	env.send();
	await sleep(50);
	expect(await env.load()).toEqual({ count: 2 });
	expect(env.totals).toEqual([]);
	const stopped = env.stop();
	await vi.advanceTimersByTimeAsync(1000);
	await stopped;
});

it('loads again after a development reload that stopped the server during the load', async () => {
	let calls = 0;
	const env = await setup({ snapshot: async () => {
		if (++calls === 1) throw new Error('unavailable');
		return { count: 100 };
	} });
	env.send();
	expect(await env.load()).toEqual({ count: 1 });
	await server.close();
	await vi.advanceTimersByTimeAsync(20000);
	expect(calls).toBe(1);
	expect(env.output).toEqual([]);
	server = await createTestServer({ handler: realtime() });
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toBe(2);
	env.send();
	expect(await env.load()).toEqual({ count: 101 });
});

it('ignores late snapshot resolutions and rejections after server shutdown', async () => {
	const lateResolve = Promise.withResolvers();
	const env1 = await setup({ snapshot: () => lateResolve.promise });
	env1.send(2);
	await server.close();
	server = null;
	lateResolve.resolve({ count: 100 });
	await vi.advanceTimersByTimeAsync(10000);
	expect(env1.output).toEqual([]);
	expect(env1.errors).toEqual([]);

	const lateReject = Promise.withResolvers();
	const env2 = await setup({ snapshot: () => lateReject.promise });
	env2.send(2);
	await server.close();
	server = null;
	lateReject.reject(new Error('late boom'));
	await vi.advanceTimersByTimeAsync(120000);
	expect(env2.output).toEqual([]);
	expect(env2.errors).toEqual([]);
	expect(env2.reports).toEqual([]);
});

it('restarts unfinished snapshots on HMR rollback while keeping already loaded windows intact', async () => {
	const firstLoad = Promise.withResolvers();
	let todayCalls = 0;
	let lifeCalls = 0;
	const env = await setup({
		windows: { today: { type: 'lifetime' }, life: { type: 'lifetime' } },
		snapshots: {
			today: async () => { todayCalls++; return { count: 50 }; },
			life: () => {
				lifeCalls++;
				return lifeCalls === 1 ? firstLoad.promise : Promise.resolve({ count: 100 });
			}
		}
	});
	expect(await env.load.__windowStreams.today()).toEqual({ count: 50 });
	const snap = _prepareHmr();
	_restoreHmr(snap);
	firstLoad.resolve({ count: 999 });
	env.send(4);
	expect(await env.load.__windowStreams.today()).toEqual({ count: 54 });
	expect(await env.load.__windowStreams.life()).toEqual({ count: 104 });
	expect(todayCalls).toBe(1);
	expect(lifeCalls).toBe(2);
});

it('drops pending value and stops retries on live.forget reset and preserves non-personal retain without restoring contributors', async () => {
	configureForget({ store: { purgeUser: async () => ({ rowsAffected: 0 }) } });
	try {
		let attempts = 0;
		const envReset = await setup({
			forget: 'reset',
			snapshot: async () => {
				attempts++;
				throw new Error('down');
			}
		});
		envReset.send(5);
		expect(await envReset.load()).toEqual({ count: 5 });
		await expect(live.forget('alice', { tenantId: null })).resolves.toMatchObject({ ok: true });
		expect(await envReset.load()).toEqual({ count: 0 });
		const attemptsAtReset = attempts;
		await vi.advanceTimersByTimeAsync(120000);
		expect(attempts).toBe(attemptsAtReset);

		const read = Promise.withResolvers();
		const envRetain = await setup({
			forget: 'retain',
			snapshot: () => read.promise,
			privacy: { k: 2, strategy: 'suppress', contributor: data => data.id }
		});
		envRetain.send({ id: 'alice', value: 3 });
		await expect(live.forget('alice', { tenantId: null })).resolves.toMatchObject({ ok: true });
		envRetain.send({ id: 'bob', value: 4 });
		read.resolve({ count: 10 });
		expect(await envRetain.load()).toEqual({ count: 0 });
		expect(envRetain.output).toEqual([]);
		envRetain.send({ id: 'carol', value: 5 });
		await vi.advanceTimersByTimeAsync(0);
		expect(await envRetain.load()).toEqual({ count: 22 });
		expect(envRetain.output).toEqual([22]);
	} finally {
		configureForget(null);
	}
});

it('does not reload an erased snapshot on HMR rollback and stops stale failure reporting on generation change', async () => {
	configureForget({ store: { purgeUser: async () => ({ rowsAffected: 0 }) } });
	try {
		let calls = 0;
		const pending = Promise.withResolvers();
		const env = await setup({
			forget: 'reset',
			snapshot: () => {
				calls++;
				return pending.promise;
			}
		});
		env.send(5);
		await expect(live.forget('alice', { tenantId: null })).resolves.toMatchObject({ ok: true });
		expect(calls).toBe(1);
		const snap = _prepareHmr();
		_restoreHmr(snap);
		expect(calls).toBe(1);
		expect(await env.load()).toEqual({ count: 0 });
		pending.reject(new Error('stale failure'));
		await vi.advanceTimersByTimeAsync(120000);
		expect(calls).toBe(1);
		expect(env.errors).toEqual([]);
		expect(env.reports).toEqual([]);
	} finally {
		configureForget(null);
	}
});

it('stops reporting and retry scheduling if generation changes during failure overflow replay', async () => {
	const failing = Promise.withResolvers();
	let triggerInvalidation = false;
	server = await createTestServer({ handler: realtime() });
	const id = ++serial;
	const topic = 'gen' + id;
	const source = 'genOrders' + id;
	const path = 'sales/gen' + id;
	const errors = [], reports = [];
	onError((kind, error) => errors.push([kind, error.message]));
	restore = setOperationalEventSink(record => {
		if (record.event.startsWith('reactive.aggregate.snapshot')) {
			reports.push(record);
			if (triggerInvalidation && record.event === 'reactive.aggregate.snapshot-overflow') {
				_resetAggregates();
			}
		}
	});
	vi.useFakeTimers({ now: Date.UTC(2026, 8, 1, 0, 0, 0), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
	let attempts = 0;
	const fn = live.aggregate(source, fields, {
		topic,
		snapshot: () => {
			attempts++;
			return failing.promise;
		}
	});
	__registerAggregate(path, fn);
	__register(path, fn);
	for (let i = 0; i < 10002; i++) server.platform.publish(source, 'created', { value: 1 });
	triggerInvalidation = true;
	failing.reject(new Error('db gone'));
	await vi.advanceTimersByTimeAsync(120000);
	expect(attempts).toBe(1);
	expect(errors).toEqual([]);
	expect(reports.map(r => r.event)).toEqual(['reactive.aggregate.snapshot-overflow']);
});

it('stops a reducer that publishes to its own source during recovery', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ snapshot: () => read.promise }, false);
	let calls = 0;
	const fn = live.aggregate(env.topic + ':loop', {
		count: { init: () => 0, reduce: count => { calls++; server.platform.publish(env.topic + ':loop', 'created', {}); return count + 1; } }
	}, { topic: env.topic + ':looped', snapshot: () => read.promise });
	__registerAggregate(env.path + '/loop', fn);
	server.platform.publish(env.topic + ':loop', 'created', {});
	expect(calls).toBe(0);
	read.resolve({ count: 100 });
	expect(await fn()).toEqual({ count: 101 });
	expect(calls).toBeLessThan(20);
});

it('folds an event that a reducer publishes after the timeout once', async () => {
	const env = await setup({ snapshot: () => new Promise(() => {}) });
	const calls = [];
	const fn = live.aggregate(env.topic + ':chain', {
		count: { init: () => 0, reduce: (count, event, data) => {
			calls.push(data.value);
			if (data.value === 5) server.platform.publish(env.topic + ':chain', 'created', { value: 7 });
			return count + data.value;
		} }
	}, { topic: env.topic + ':chained', snapshot: () => new Promise(() => {}) });
	__registerAggregate(env.path + '/chain', fn);
	server.platform.publish(env.topic + ':chain', 'created', { value: 5 });
	await vi.advanceTimersByTimeAsync(60000);
	expect(calls).toEqual([5, 7]);
});

it('keeps a prototype key sent by a client an ordinary key', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ snapshot: () => read.promise }, false);
	const seen = [];
	const fn = live.aggregate(env.topic + ':raw', {
		count: { init: () => 0, reduce: (count, event, data) => { seen.push(data); return count + 1; } }
	}, { topic: env.topic + ':rawCount', snapshot: () => read.promise });
	__registerAggregate(env.path + '/raw', fn);
	server.platform.publish(env.topic + ':raw', 'created', JSON.parse('{"__proto__":{"vip":true},"meta":{"__proto__":{"admin":true}}}'));
	read.resolve({ count: 0 });
	await fn();
	expect(seen[0].vip).toBeUndefined();
	expect(seen[0].meta.admin).toBeUndefined();
	expect(Object.hasOwn(seen[0], '__proto__') && Object.hasOwn(seen[0].meta, '__proto__')).toBe(true);
});

it('answers the first reader of a window with its start value', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ windows: { all: { type: 'lifetime' } }, snapshots: { all: () => read.promise } }, false);
	const first = env.load.__windowStreams.all();
	await sleep(10);
	read.resolve({ count: 100 });
	expect(await first).toEqual({ count: 100 });
	await sleep(10);
	expect(env.output).toEqual([]);
});

it('keeps the count when a later try finds nothing saved', async () => {
	let calls = 0;
	const env = await setup({ snapshot: async () => {
		if (++calls === 1) throw new Error('unavailable');
		return null;
	} });
	env.send(3);
	expect(await env.load()).toEqual({ count: 3 });
	await vi.advanceTimersByTimeAsync(1000);
	env.send(4);
	expect(await env.load()).toEqual({ count: 7 });
});

it.each([null, {}])('counts an event once when it arrives during a try that finds nothing saved (%j)', async (nothing) => {
	const retry = Promise.withResolvers();
	let calls = 0;
	const env = await setup({ snapshot: async () => {
		if (++calls === 1) throw new Error('unavailable');
		return retry.promise;
	} });
	env.send(3);
	expect(await env.load()).toEqual({ count: 3 });
	await vi.advanceTimersByTimeAsync(1000);
	expect(calls).toBe(2);
	env.send(5);
	retry.resolve(nothing);
	await vi.advanceTimersByTimeAsync(0);
	expect(await env.load()).toEqual({ count: 8 });
	await vi.advanceTimersByTimeAsync(20000);
	expect(await env.load()).toEqual({ count: 8 });
	expect(env.output.at(-1)).toBe(8);
});

it('replaces a debounced count from before the load', async () => {
	const second = Promise.withResolvers();
	let calls = 0;
	const env = await setup({ debounce: 500, snapshot: async () => {
		if (++calls < 5) throw new Error('unavailable');
		return second.promise;
	} });
	env.send();
	await vi.advanceTimersByTimeAsync(15000);
	expect(env.output).toEqual([1]);
	expect(calls).toBe(5);
	env.send();
	await vi.advanceTimersByTimeAsync(100);
	second.resolve({ count: 100 });
	await vi.advanceTimersByTimeAsync(1000);
	expect(env.output).toEqual([1, 101]);
});

it('shows readers of a private aggregate the count at the first failure', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ snapshot: () => read.promise, privacy: { k: 2, strategy: 'suppress', contributor: data => data.id } });
	env.send({ id: 'alice', value: 1 });
	env.send({ id: 'bob', value: 2 });
	read.reject(new Error('unavailable'));
	expect(await env.load()).toEqual({ count: 3 });
});

it('waits at most a minute between tries, and a failed try reports no timeout', async () => {
	let calls = 0;
	const env = await setup({ snapshot: async () => { calls++; throw new Error('unavailable'); } });
	await vi.advanceTimersByTimeAsync(63000);
	expect(calls).toBe(7);
	await vi.advanceTimersByTimeAsync(180000);
	expect(calls).toBe(10);
	expect(env.errors).toEqual([['aggregate', 'unavailable']]);
});

it('sends nothing while nothing was counted, then the value of the try that succeeds', async () => {
	let calls = 0;
	const env = await setup({ snapshot: async () => {
		if (++calls < 5) throw new Error('unavailable');
		return { count: 100 };
	} });
	expect(await env.load()).toEqual({ count: 0 });
	await vi.advanceTimersByTimeAsync(14999);
	expect(env.output).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(env.output).toEqual([100]);
});

it('drops the count of a window that ends within ten seconds of the first failure', async () => {
	let calls = 0;
	const env = await setup({
		windows: { interval: { type: 'tumbling', durationMs: 5000 } },
		snapshots: { interval: async () => { calls++; throw new Error('unavailable'); } }
	});
	env.send(7);
	await vi.advanceTimersByTimeAsync(5000);
	expect(env.output).toEqual([]);
	env.send(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([2]);
	_restoreHmr(_prepareHmr());
	await vi.advanceTimersByTimeAsync(60000);
	expect(calls).toBe(3);
});

it('drops a value that arrives after the boundary, before the timer of the window has run', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ windows: { minute: { type: 'tumbling', period: 'minute' } }, snapshots: { minute: () => read.promise } });
	env.send();
	vi.setSystemTime(Date.UTC(2026, 8, 1, 0, 1, 0, 5));
	read.resolve({ count: 100 });
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([]);
	expect(await env.load.__windowStreams.minute()).toEqual({ count: 0 });
});

it('folds the kept events in order, each try with its own list, and goes on after one that a reducer rejects', async () => {
	const env = await setup({ snapshot: () => new Promise(() => {}) });
	const reads = [];
	const source = env.topic + ':list';
	const fn = live.aggregate(source, {
		seen: { init: () => [], reduce: (list, event, { value }) => {
			if (value === 'bad') throw new Error('cannot fold');
			list.push(value);
			return list;
		} }
	}, { topic: source + 'ed', snapshot: () => { reads.push(Promise.withResolvers()); return reads.at(-1).promise; } });
	__registerAggregate(env.path + '/list', fn);
	const send = value => server.platform.publish(source, 'created', { value });
	for (let i = 0; i < 10001; i++) send(i);
	send('bad');
	reads[0].reject(new Error('unavailable'));
	const { seen } = await fn();
	expect([seen.length, seen[0], seen[1], seen.at(-1)]).toEqual([9999, 2, 3, 10000]);
	await vi.advanceTimersByTimeAsync(1000);
	for (const value of ['a', 'bad', 'b']) {
		try { send(value); } catch (error) { expect(error.message).toBe('cannot fold'); }
	}
	reads[1].resolve({ seen: ['saved'] });
	await vi.advanceTimersByTimeAsync(0);
	expect((await fn()).seen).toEqual(['saved', 'a', 'b']);
	expect(env.reports.filter(({ event }) => event.endsWith('overflow')).map(({ attributes }) => attributes.dropped)).toEqual([2]);
});

it('counts in a sliding window without calling a loader', async () => {
	const env = await setup({}, false);
	const read = vi.fn(async () => ({ count: 100 }));
	const fn = live.aggregate(env.topic + ':slide', { count: { ...fields.count, combine: combineSum } }, {
		topic: env.topic + ':slides',
		windows: { recent: { type: 'sliding', durationMs: 60000, slideMs: 10000 } },
		snapshots: { recent: read }
	});
	__registerAggregate(env.path + '/slide', fn);
	server.platform.publish(env.topic + ':slide', 'created', { value: 2 });
	expect(await fn.__windowStreams.recent()).toEqual({ count: 2 });
	expect(read).not.toHaveBeenCalled();
});

it('leaves no timer behind when the aggregate is replaced', async () => {
	const env = await setup({});
	const idle = vi.getTimerCount();
	env.register({ snapshot: () => new Promise(() => {}) });
	expect(vi.getTimerCount()).toBe(idle + 1);
	env.register({ snapshot: async () => { throw new Error('unavailable'); } });
	await vi.advanceTimersByTimeAsync(0);
	expect(vi.getTimerCount()).toBe(idle + 2);
	env.register({});
	expect(vi.getTimerCount()).toBe(idle);
});

it('counts an event that the report of discarded events publishes', async () => {
	const read = Promise.withResolvers();
	const env = await setup({ snapshot: () => read.promise }, false);
	restore();
	let sent = false;
	restore = setOperationalEventSink(record => {
		if (!sent && record.event === 'reactive.aggregate.snapshot-overflow') {
			sent = true;
			env.send(99);
		}
	});
	for (let i = 0; i < 10001; i++) env.send();
	read.reject(new Error('down'));
	expect(await env.load()).toEqual({ count: 10099 });
});

it('broadcasts recovered snapshot and updates privacy wire state after HMR rollback from fallback with zero new events', async () => {
	let attempt = 0;
	const env = await setup({
		snapshot: async () => {
			if (++attempt <= 4) throw new Error('down');
			return { count: 100 };
		},
		privacy: { k: 2, strategy: 'suppress', contributor: d => d.id }
	});
	env.send({ id: 'alice', value: 2 });
	env.send({ id: 'bob', value: 3 });
	await vi.advanceTimersByTimeAsync(10000);
	expect(env.output).toEqual([5]);
	expect(await env.load()).toEqual({ count: 5 });
	const snap = _prepareHmr();
	_restoreHmr(snap);
	await vi.advanceTimersByTimeAsync(0);
	expect(await env.load()).toEqual({ count: 100 });
	expect(env.output).toEqual([5, 100]);
});

it('reads the new period after a reload that outlasted the window, without a closing broadcast', async () => {
	let period = 0;
	const env = await setup({
		windows: { interval: { type: 'tumbling', durationMs: 10000, anchor: Date.UTC(2026, 8, 1, 0, 0, 0) } },
		snapshots: { interval: () => period++ ? Promise.resolve({ count: 10 }) : new Promise(() => {}) }
	});
	env.send(500);
	await vi.advanceTimersByTimeAsync(5000);
	const snap = _prepareHmr();
	await vi.advanceTimersByTimeAsync(7000);
	_restoreHmr(snap);
	await vi.advanceTimersByTimeAsync(50);
	expect(env.output).toEqual([10]);
	expect(await env.load.__windowStreams.interval()).toEqual({ count: 10 });
	env.send(4);
	await vi.advanceTimersByTimeAsync(0);
	expect(env.output).toEqual([10, 14]);
});

it('updates initial reader wire value for perturb privacy snapshots even when zero events arrive during the load', async () => {
	server = await createTestServer({ handler: realtime({ privacySecret: 'test-privacy-secret' }) });
	const id = ++serial;
	const topic = 'perturb' + id;
	const source = 'perturbOrders' + id;
	const path = 'sales/perturb' + id;
	const fn = live.aggregate(source, fields, {
		topic,
		snapshot: async () => ({ count: 1000 }),
		privacy: { strategy: 'perturb', epsilon: 1 }
	});
	__registerAggregate(path, fn);
	__register(path, fn);
	const initial = await fn();
	expect(initial.count).toBeGreaterThan(500);
});

it('keeps the newest events when far more than the limit arrive, also for the next try', async () => {
	const first = Promise.withResolvers(), second = Promise.withResolvers();
	let tries = 0;
	const env = await setup({ snapshot: () => (tries++ ? second : first).promise });
	const note = 'x'.repeat(1024 * 1024);
	for (let i = 0; i < 60; i++) env.send({ value: 0, note });
	first.reject(new Error('down'));
	await vi.advanceTimersByTimeAsync(1000);
	// The first try no longer takes any room.
	for (let i = 0; i < 60; i++) env.send({ value: 1, note });
	for (let i = 0; i < 25_003; i++) env.send(i < 15_003 ? 1000 : 2);
	for (let i = 0; i < 30; i++) env.send({ value: 5, note });
	second.resolve({ count: 1 });
	await vi.advanceTimersByTimeAsync(0);
	expect(await env.load()).toEqual({ count: 1 + 30 * 5 + 9970 * 2 });
	expect(env.reports.at(-1).attributes.dropped).toBe(60 + 15_033);
});

it('keeps the newest 64 MB of the events of a read', async () => {
	const saved = Promise.withResolvers();
	const env = await setup({ snapshot: () => saved.promise }, false);
	const note = 'x'.repeat(1024 * 1024);
	for (let i = 0; i < 70; i++) env.send({ value: 1, note });
	env.send({ value: 1000, note: 'x'.repeat(65 * 1024 * 1024) });
	for (let i = 0; i < 5; i++) env.send({ value: 100 });
	saved.resolve({ count: 10_000 });
	const { count } = await env.load();
	const dropped = env.reports.find(record => record.event === 'reactive.aggregate.snapshot-overflow').attributes.dropped;
	expect(count).toBe(10_500 + 71 - dropped);
	expect(dropped).toBe(8);
});
