import { setImmediate as tick } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	__registerAggregate,
	__registerDerived,
	__registerEffect,
	_activateDerived,
	_prepareHmr,
	live,
	onError,
	setOperationalEventSink
} from '../src/server.js';

const count = () => ({ n: { init: () => 0, reduce: (n) => n + 1 } });
let server, platform;

beforeEach(async () => {
	_prepareHmr();
	server = await createTestServer({ handler: {} });
	platform = server.platform;
});
afterEach(async () => {
	onError(null);
	setOperationalEventSink(null);
	_prepareHmr();
	await server?.close();
});

describe('reactive delivery', () => {
	it('gives an effect every source event when it also watches an aggregate of that source', async () => {
		const seen = [];
		__registerAggregate('m/stats', live.aggregate('orders', count(), { topic: 'order-stats' }));
		__registerEffect('m/mail', live.effect(['orders', 'order-stats'], (event, data) => { seen.push([event, data.id ?? data.n]); }));
		_activateDerived(platform);
		platform.publish('orders', 'created', { id: 'a' });
		platform.publish('orders', 'created', { id: 'b' });
		await tick();
		expect(seen).toEqual([['created', 'a'], ['set', 1], ['created', 'b'], ['set', 2]]);
	});

	it('gives an effect every source event while a derived stream of that source is computing', async () => {
		const seen = [];
		const query = Promise.withResolvers();
		__registerDerived('order-summary', live.derived(['orders'], () => query.promise));
		__registerEffect('m/mail', live.effect(['orders', 'users', 'order-summary'], (event) => { seen.push(event); }));
		_activateDerived(platform);
		platform.publish('orders', 'created', {});
		platform.publish('users', 'signup', {});
		platform.publish('orders', 'created', {});
		await tick();
		try {
			expect(seen).toEqual(['created', 'signup', 'created']);
		} finally {
			query.resolve('sum');
		}
		await tick();
		expect(seen).toEqual(['created', 'signup', 'created', 'set']);
	});

	it('keeps a derived stream current while one of its sources recomputes slower than events arrive', async () => {
		let runs = 0;
		let query;
		__registerDerived('slow', live.derived(['src'], () => (query = Promise.withResolvers()).promise));
		__registerDerived('dash', live.derived(['src', 'slow'], () => ++runs));
		_activateDerived(platform);
		for (let i = 0; i < 100; i++) {
			platform.publish('src', 'x', {});
			if (i % 3 === 2) query.resolve(1);
			await tick();
		}
		query.resolve(1);
		expect(runs).toBe(100);
	});

	it('does not hold a derived stream back for a debounced or hanging source', async () => {
		let runs = 0;
		__registerDerived('late', live.derived(['src'], () => 1, { debounce: 60000 }));
		__registerDerived('hung', live.derived(['src'], () => new Promise(() => {}), { timeoutMs: Infinity }));
		__registerDerived('dash', live.derived(['src', 'late', 'hung'], () => ++runs));
		_activateDerived(platform);
		platform.publish('src', 'x', {});
		await tick();
		expect(runs).toBe(1);
	});

	it('runs derived streams and effects of an event whose aggregate throws', async () => {
		let derived = 0, effects = 0;
		__registerAggregate('m/bad', live.aggregate('src', { n: { init: () => 0, reduce: () => { throw new Error('reducer'); } } }, { topic: 'bad' }));
		__registerDerived('sum', live.derived(['src'], () => ++derived));
		__registerEffect('m/fx', live.effect(['src'], () => { effects++; }));
		_activateDerived(platform);
		expect(() => platform.publish('src', 'x', {})).toThrow('reducer');
		await tick();
		expect([derived, effects]).toEqual([1, 1]);
	});

	it('counts synchronous hops across two servers in the same process', async () => {
		const other = await createTestServer({ handler: {} });
		const events = [];
		let runs = 0;
		try {
			setOperationalEventSink(({ event }) => events.push(event));
			__registerAggregate('m/count', live.aggregate('orders', {
				n: {
					init: () => 0,
					reduce(n, event, value) {
						const next = value % 2 ? platform : other.platform;
						if (++runs < 25) next.publish('orders', event, value + 1);
						return n + 1;
					}
				}
			}, { topic: 'total' }));
			_activateDerived(other.platform);
			_activateDerived(platform);
			platform.publish('orders', 'created', 0);
			expect(runs).toBe(9);
			expect(events).toContain('reactive.chain.stopped');
		} finally {
			await other.close();
		}
	});

	it('keeps reentrant publishes from different servers in separate queues', async () => {
		const other = await createTestServer({ handler: {} });
		try {
			let runs = 0;
			__registerDerived('dash', live.derived(['orders', 'inventory'], () => ++runs));
			__registerAggregate('m/count', live.aggregate('orders', {
				n: { init: () => 0, reduce(n) { other.platform.publish('inventory', 'update', {}); return n + 1; } }
			}, { topic: 'total' }));
			_activateDerived(other.platform);
			_activateDerived(platform);
			platform.publish('orders', 'created', {});
			await tick();
			expect(runs).toBe(2);
		} finally {
			await other.close();
		}
	});

	it('keeps already published batch entries and sibling aggregates when a reducer throws', async () => {
		const seen = [];
		__registerAggregate('m/first', live.aggregate('orders', count(), { topic: 'first' }));
		__registerAggregate('m/bad', live.aggregate('orders', { n: { init: () => 0, reduce() { throw Error('reducer'); } } }, { topic: 'bad' }));
		__registerAggregate('m/last', live.aggregate('orders', count(), { topic: 'last' }));
		for (const source of ['first', 'last', 'other']) {
			__registerEffect('m/' + source + 'Effect', live.effect([source], () => seen.push(source)));
		}
		_activateDerived(platform);
		expect(() => platform.batch([
			{ topic: 'orders', event: 'created', data: 1 },
			{ topic: 'other', event: 'updated', data: 2 }
		])).toThrow('reducer');
		await tick();
		expect(seen).toEqual(['first', 'last', 'other']);
	});

	it('settles an effect only once when a returned promise overrides then', async () => {
		const seen = [];
		const hold = Promise.withResolvers();
		__registerEffect('m/mail', live.effect(['orders'], (_event, data) => {
			seen.push(data);
			if (data > 0) return hold.promise;
			const result = Promise.resolve();
			result.then = ok => { ok(); ok(); };
			return result;
		}, { maxConcurrent: 1, timeoutMs: Infinity }));
		_activateDerived(platform);
		for (let i = 0; i < 3; i++) platform.publish('orders', 'created', i);
		await tick();
		try {
			expect(seen).toEqual([0, 1]);
		} finally {
			hold.resolve();
		}
		await tick();
		expect(seen).toEqual([0, 1, 2]);
	});

	it('reads a thenable once and holds its slot until it settles', async () => {
		const seen = [];
		const hold = Promise.withResolvers();
		let reads = 0;
		__registerEffect('m/mail', live.effect(['orders'], (_event, data) => {
			seen.push(data);
			if (data > 0) return;
			return { get then() { return ++reads === 1 ? hold.promise.then.bind(hold.promise) : undefined; } };
		}, { maxConcurrent: 1, timeoutMs: Infinity }));
		_activateDerived(platform);
		platform.publish('orders', 'created', 0);
		platform.publish('orders', 'created', 1);
		await tick();
		try {
			expect(reads).toBe(1);
			expect(seen).toEqual([0]);
		} finally {
			hold.resolve();
		}
		await tick();
		expect(seen).toEqual([0, 1]);
	});

	it('runs queued effects after a promise with a throwing then', async () => {
		const seen = [], errors = [];
		onError((path, error) => errors.push([path, error.message]));
		setOperationalEventSink(() => {});
		__registerEffect('m/mail', live.effect(['orders'], (_event, data) => {
			seen.push(data);
			if (data > 0) return;
			const result = Promise.resolve();
			result.then = () => { throw Error('cannot observe'); };
			return result;
		}, { maxConcurrent: 1, timeoutMs: Infinity }));
		_activateDerived(platform);
		for (let i = 0; i < 3; i++) platform.publish('orders', 'created', i);
		await tick();
		expect(errors).toEqual([['effect', 'cannot observe']]);
		expect(seen).toEqual([0, 1, 2]);
	});

	it('keeps the overflow warning active while timed-out handlers still block a full queue', async () => {
		const events = [];
		const hold = Promise.withResolvers();
		setOperationalEventSink(({ event }) => {
			if (event.startsWith('reactive.effect.')) events.push(event);
		});
		__registerEffect('m/mail', live.effect(['orders'], () => hold.promise,
			{ maxConcurrent: 1, maxQueued: 3, timeoutMs: 100 }));
		_activateDerived(platform);
		for (let i = 0; i < 5; i++) platform.publish('orders', 'created', i);
		try {
			await expect.poll(() => events.filter(event => event === 'reactive.effect.timeout').length, { timeout: 5000 }).toBe(2);
			platform.publish('orders', 'created', 5);
			platform.publish('orders', 'created', 6);
			await tick();
			expect(events).toEqual(['reactive.effect.overflow', 'reactive.effect.timeout', 'reactive.effect.timeout']);
		} finally {
			hold.resolve();
			await tick();
		}
		expect(events.at(-1)).toBe('reactive.effect.overflow.ended');
	});

	it('reports a chain that passes the hop limit once', async () => {
		const events = [];
		setOperationalEventSink((e) => { if (e.event === 'reactive.chain.stopped') events.push(e); });
		let runs = 0;
		__registerEffect('m/loop', live.effect(['loop'], async (_event, _data, p) => {
			if (++runs > 20) return;
			await Promise.resolve();
			p.publish('loop', 'x', {});
		}));
		_activateDerived(platform);
		platform.publish('loop', 'x', {});
		await tick();
		expect(events).toHaveLength(1);
		platform.publish('loop', 'x', {});
		await tick();
		expect(runs).toBe(18);
		expect(events).toMatchObject([{
			attributes: { topic: 'loop', maxHops: 9 },
			message: expect.stringContaining('REALTIME-ERR-REACTIVE-CHAIN-STOPPED')
		}]);
	});

	it('starts a new chain for a timer created inside an effect', async () => {
		let runs = 0;
		__registerEffect('m/pump', live.effect(['pump'], async (_event, _data, p) => {
			if (++runs < 20) setTimeout(() => p.publish('pump', 'x', {}), 1);
			await null;
		}));
		_activateDerived(platform);
		platform.publish('pump', 'x', {});
		await expect.poll(() => runs, { timeout: 5000 }).toBe(20);
	});

	it('starts a new chain for a timer created inside a derived stream', async () => {
		let runs = 0;
		__registerDerived('echo', live.derived(['ping'], async () => {
			if (++runs < 20) setTimeout(() => platform.publish('ping', 'x', {}), 1);
			await null;
			return runs;
		}));
		_activateDerived(platform);
		platform.publish('ping', 'x', {});
		await expect.poll(() => runs, { timeout: 2000 }).toBe(20);
	});

	it.each(['effect', 'derived'])('gives a debounced %s the hops of the independent publish it was merged with', async (kind) => {
		const done = [];
		// The eighth stage publishes to a handler that has one hop left.
		for (let i = 0; i < 8; i++) {
			__registerEffect('m/stage' + i, live.effect(['stage' + i], (_event, _data, p) => p.publish(i < 7 ? 'stage' + (i + 1) : 'changed', 'x', {})));
		}
		if (kind === 'effect') __registerEffect('m/digest', live.effect(['changed'], (_event, _data, p) => p.publish('digest', 'x', {}), { debounce: 50 }));
		else __registerDerived('digest', live.derived(['changed'], () => 1, { debounce: 50 }));
		__registerEffect('m/done', live.effect(['digest'], (event) => { done.push(event); }));
		_activateDerived(platform);
		platform.publish('changed', 'x', {});
		platform.publish('stage0', 'x', {});
		await expect.poll(() => done.length, { timeout: 2000 }).toBe(1);
	});
});
