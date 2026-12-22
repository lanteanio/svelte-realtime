import { setImmediate as tick } from 'node:timers/promises';
import { get } from 'svelte/store';
import { connect } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __stream } from '../src/client.js';
import {
	__directCall, __register, __registerAggregate, __registerEffect,
	_activateDerived, _prepareHmr, _resetInvalidationWatch, _resetLifecycle,
	live, onError, publish, realtime, setBus, setOperationalEventSink
} from '../src/server.js';
import { _getCtxHelpers } from '../src/server/ctx.js';

const count = () => ({ n: { init: () => 0, reduce: (n) => n + 1 } });
const broken = () => ({ n: { init: () => 0, reduce() { throw new Error('reducer'); } } });
const stoppedChains = [];
let server, platform, errors, events;

beforeEach(async () => {
	_prepareHmr();
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	platform = server.platform;
	errors = [];
	events = [];
	onError((kind, error, source) => errors.push([kind, error.message, source.path]));
	setOperationalEventSink((record) => {
		events.push(record.event);
		if (record.event === 'reactive.chain.stopped') stoppedChains.push(record.attributes.topic);
	});
});
afterEach(async () => {
	onError(null);
	setOperationalEventSink(null);
	await server.close();
	_prepareHmr();
	_resetInvalidationWatch();
});

describe('calls that publish in the same tick', () => {
	// Everything that waits here wakes in the same tick, as behind a shared query batch.
	let waiting;
	const query = () => new Promise((resolve) => { waiting.push(resolve); });
	const settle = async () => { for (let i = 0; i < 3; i++) await tick(); };
	beforeEach(() => { waiting = []; });

	it.each(['loop', 'request'])('do not share a hop count when the %s publishes first', async (first) => {
		let loops = 0, mails = 0;
		__register('m/audit', live.public(live(async (ctx) => { await query(); ctx.publish('audit', 'x', {}); })));
		__register('m/order', live.public(live(async (ctx) => { await query(); ctx.publish('orders', 'created', {}); })));
		__registerEffect('m/loop', live.effect(['audit'], (_event, _data, p) => { loops++; return __directCall('m/audit', [], p); }));
		__registerEffect('m/mail', live.effect(['orders'], () => { mails++; }));
		_activateDerived(platform);
		platform.publish('audit', 'x', {});
		for (let i = 0; i < 12; i++) {
			await settle();
			const request = __directCall('m/order', [], platform);
			await settle();
			const wake = waiting.splice(0);
			if (first === 'request') wake.reverse();
			for (const resolve of wake) resolve();
			await request;
		}
		await settle();
		expect(mails).toBe(12);
		expect(loops).toBe(9);
	});

	it('keep the order of their events', async () => {
		const seen = [];
		__register('m/say', live.public(live(async (ctx, text) => { await query(); ctx.publish('log', 'said', text); })));
		__registerEffect('m/first', live.effect(['go'], (_event, _data, p) => __directCall('m/say', ['inside'], p)));
		__registerEffect('m/log', live.effect(['log'], (_event, data) => { seen.push(data); }));
		_activateDerived(platform);
		const calls = [__directCall('m/say', ['before'], platform)];
		await settle();
		platform.publish('go', 'x', {});
		await settle();
		calls.push(__directCall('m/say', ['after'], platform));
		await settle();
		for (const resolve of waiting.splice(0)) resolve();
		await Promise.all(calls);
		await settle();
		expect(seen).toEqual(['before', 'inside', 'after']);
	});
});

describe('a reducer that throws', () => {
	it('never fails a publish and is reported once per event and aggregate', async () => {
		__registerAggregate('m/good', live.aggregate('orders', count(), { topic: 'good' }));
		__registerAggregate('m/bad', live.aggregate('orders', broken(), { topic: 'bad' }));
		__registerAggregate('m/last', live.aggregate('orders', count(), { topic: 'last' }));
		const seen = [], totals = [];
		__registerEffect('m/fx', live.effect(['orders'], (_event, data) => { seen.push(data); }));
		__registerEffect('m/last-fx', live.effect(['last'], (_event, data) => { totals.push(data.n); }));
		__register('m/send', live.public(live((ctx) => ctx.batch([
			{ topic: 'orders', event: 'x', data: 6 }, { topic: 'orders', event: 'x', data: 7 }
		]))));
		_activateDerived(platform);
		platform.publish('orders', 'x', 1);
		platform.batch([{ topic: 'orders', event: 'x', data: 2 }, { topic: 'orders', event: 'x', data: 3 }]);
		platform.publishBatched([{ topic: 'orders', event: 'x', data: 4 }]);
		publish('orders', 'x', 5);
		await tick();
		await __directCall('m/send', [], platform);
		await tick();
		expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(totals.at(-1)).toBe(7);
		expect(errors).toEqual(Array(7).fill(['aggregate', 'reducer', 'm/bad']));
		expect(events.filter((event) => event === 'reactive.watcher.failed')).toHaveLength(7);
	});

	it('still reloads the streams that a batch invalidates', async () => {
		let rows = 0;
		__registerAggregate('m/bad', live.aggregate('orders', broken(), { topic: 'bad' }));
		__register('m/rows', live.public(live.stream('rows', async () => rows, { merge: 'set', invalidateOn: 'orders' })));
		__register('m/add', live.public(live((ctx) => {
			rows += 2;
			ctx.batch([{ topic: 'orders', event: 'x', data: 1 }, { topic: 'orders', event: 'x', data: 2 }]);
			return 'saved';
		})));
		const connection = connect({ url: server.wsUrl });
		const stream = __stream('m/rows', { merge: 'set' });
		const stop = stream.subscribe(() => {});
		try {
			await expect.poll(() => get(stream)).toBe(0);
			expect(await __directCall('m/add', [], platform)).toBe('saved');
			await expect.poll(() => get(stream)).toBe(2);
			expect(errors).toHaveLength(2);
		} finally {
			stop();
			connection.close();
		}
	});

	it.each([
		['a plain aggregate', undefined, 'sum'],
		['a tumbling window', { day: { type: 'tumbling', durationMs: 86_400_000 } }, 'sum:day'],
		['a sliding window', { hour: { type: 'sliding', durationMs: 3_600_000, slideMs: 600_000 } }, 'sum:hour']
	])('counts the event in every field or in none: %s', async (_name, windows, output) => {
		const seen = [];
		__registerAggregate('m/sum', live.aggregate('orders', {
			count: { init: () => 0, reduce: (n) => n + 1, combine: (...parts) => parts.reduce((a, b) => a + b) },
			total: { init: () => 0, reduce: (n, _event, data) => n + data.amount.value, combine: (...parts) => parts.reduce((a, b) => a + b) },
			last: { init: () => null, reduce: (_previous, _event, data) => data.amount.value, combine: (...parts) => parts.findLast((part) => part !== null) ?? null }
		}, { topic: 'sum', ...(windows && { windows }) }));
		__registerEffect('m/fx', live.effect([output], (_event, data) => { seen.push(data); }));
		_activateDerived(platform);
		platform.publish('orders', 'x', { amount: { value: 5 } });
		platform.publish('orders', 'x', {});
		platform.publish('orders', 'x', { amount: { value: 7 } });
		await tick();
		expect(errors).toHaveLength(1);
		expect(seen).toMatchObject([{ count: 1, total: 5, last: 5 }, { count: 2, total: 12, last: 7 }]);
	});

	it('does not keep the event from the other windows of the aggregate', async () => {
		const seen = [];
		const holders = new WeakMap();
		let created = 0;
		__registerAggregate('m/windows', live.aggregate('orders', {
			n: {
				init: () => { const box = { n: 0 }; holders.set(box, created++); return box; },
				reduce(box) {
					if (holders.get(box) === 0) throw new Error('first window');
					return { n: box.n + 1 };
				}
			}
		}, { topic: 'w', windows: { a: { type: 'lifetime' }, b: { type: 'lifetime' }, c: { type: 'lifetime' } } }));
		__registerEffect('m/fx', live.effect(['w:a', 'w:b', 'w:c'], (_event, data) => { seen.push(data.n.n); }));
		_activateDerived(platform);
		platform.publish('orders', 'x', {});
		await tick();
		expect(seen).toEqual([1, 1]);
		expect(errors).toEqual([['aggregate', 'first window', 'm/windows']]);
	});
});

describe('an aggregate that fails outside its reducer', () => {
	const unsendable = () => ({ n: { init: () => 0, reduce: () => 1n } });

	it.each([
		['at once', {}],
		['after its debounce', { debounce: 5 }],
		['in a window, at once', { windows: { all: { type: 'lifetime' } } }],
		['in a window, after its debounce', { windows: { all: { type: 'lifetime', debounce: 5 } } }]
	])('reports an output that cannot be sent: %s', async (_name, options) => {
		__registerAggregate('m/big', live.aggregate('orders', unsendable(), { topic: 'big', ...options }));
		_activateDerived(platform);
		platform.publish('orders', 'x', {});
		await expect.poll(() => errors.length).toBe(1);
		expect(errors[0]).toMatchObject(['aggregate', expect.any(String), 'm/big']);
	});

	it('reports a window that cannot start over', async () => {
		let starts = 0;
		__registerAggregate('m/minute', live.aggregate('orders', {
			n: { init() { if (starts++ > 0) throw new Error('init'); return 0; }, reduce: (n) => n + 1 }
		}, { topic: 'minute', windows: { short: { type: 'tumbling', durationMs: 1000 } } }));
		_activateDerived(platform);
		await expect.poll(() => errors.length, { timeout: 3000 }).toBe(1);
		expect(errors[0]).toEqual(['aggregate', 'init', 'm/minute']);
	});

	it('reports each event that its reducer refuses after the start value has loaded', async () => {
		const saved = Promise.withResolvers();
		const total = live.aggregate('orders', { n: { init: () => 0, reduce(n, _event, data) {
			if (data < 0) throw new Error('reducer');
			return n + data;
		} } }, { topic: 'loaded', snapshot: () => saved.promise });
		__registerAggregate('m/loaded', total);
		_activateDerived(platform);
		for (const data of [1, -1, 2]) platform.publish('orders', 'x', data);
		saved.resolve({ n: 10 });
		expect(await total()).toEqual({ n: 13 });
		expect(errors).toEqual([['aggregate', 'reducer', 'm/loaded']]);
	});
});

it.each([false, true])('sends an event whose data a bus cannot give to the watchers, reported once (modules still load: %s)', async (loading) => {
	await server.close();
	_resetLifecycle();
	const sent = [];
	server = await createTestServer({ handler: realtime({ bus: {
		activate() {}, deactivate() {},
		wrap: (local) => ({ publish(...args) { const result = local.publish(...args); sent.push(args[0]); return result; } }),
		resolvePublishData() { throw new Error('projection'); }
	} }) });
	__registerEffect('m/fx', live.effect(['orders'], () => {}));
	if (loading) __registerEffect('m/later', Object.assign(() => new Promise(() => {}), { __lazy: true }));
	_activateDerived(server.platform);
	server.platform.publish('orders', 'x', {});
	setBus(null);
	expect(sent).toEqual(['orders']);
	expect(events.filter((event) => event === 'reactive.watcher.failed')).toHaveLength(1);
});

it('gives a waiting publish of a request its own hop count when a chain at the limit sends it', async () => {
	const ctx = _getCtxHelpers(platform);
	let orders = 0;
	__registerEffect('m/orders', live.effect(['orders'], () => { orders++; }));
	for (let i = 0; i < 9; i++) __registerAggregate('m/step' + i, live.aggregate('step' + i, { n: { init: () => 0, reduce(n) {
		if (i < 8) platform.publish('step' + (i + 1), 'x', {});
		// The batch sends what waits, from within the ninth round.
		else ctx.batch([{ topic: 'elsewhere', event: 'x', data: {} }]);
		return n + 1;
	} } }, { topic: 'sum' + i }));
	_activateDerived(platform);
	ctx.publish('orders', 'x', {});
	platform.publish('step0', 'x', {});
	await tick();
	expect(orders).toBe(1);
});

it('cuts a loop of synchronous effects that publish through a handler context', async () => {
	let runs = 0;
	const { publish: send } = _getCtxHelpers(platform);
	__registerEffect('m/loop', live.effect(['sync-loop'], () => { if (++runs < 100) send('sync-loop', 'x', {}); }));
	_activateDerived(platform);
	send('sync-loop', 'x', {});
	for (let i = 0; i < 3; i++) await tick();
	expect(runs).toBe(9);
});

it('reports cut chains for at most 1,000 topics', async () => {
	const publishAgain = (topic) => ({ n: { init: () => 0, reduce(n) { platform.publish(topic, 'x', {}); return n + 1; } } });
	for (let i = 0; i < 1005; i++) {
		__registerAggregate('m/a' + i, live.aggregate('chain' + i, publishAgain('chain' + i), { topic: 'out' + i }));
	}
	_activateDerived(platform);
	for (let i = 0; i < 1005; i++) platform.publish('chain' + i, 'x', {});
	for (let i = 0; i < 1005; i++) platform.publish('chain' + i, 'x', {});
	expect(stoppedChains).toHaveLength(1000);
	expect(new Set(stoppedChains).size).toBe(1000);
});
