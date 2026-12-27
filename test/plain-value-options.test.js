// Options whose function has to answer at once: the key of a rate limit, the
// leader check, the transform of a stream, a reducer. A promise in their place
// read as one key for everybody, as an eternal yes or as an empty row, and a
// lookup that rejected ended the process.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { live, realtime, configureCron, configureAlarm, pushHooks, __registerCron, __registerAggregate, setCronPlatform, _clearCron, _tickCron, _resetRateLimits } from '../src/server.js';
import { _computeAggregateState } from '../src/server/reactive.js';
import { _setTenantResolver, _resetTenantResolver, _resolveTenant } from '../src/server/tenant.js';
import { _assertPlainOption, _isPromised, _plainValue } from '../src/server/plain-value.js';
import { _cohortAdd, _normalizeAggregatePrivacy } from '../src/server/differential-privacy.js';
import { _shouldShed } from '../src/server/admission.js';
import { state } from '../src/server/state.js';
import { createTestEnv } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

let unhandled;
const onUnhandledRejection = (reason) => { unhandled.push(reason); };
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
	unhandled = [];
	process.on('unhandledRejection', onUnhandledRejection);
});

afterEach(async () => {
	await settle();
	process.off('unhandledRejection', onUnhandledRejection);
	expect(unhandled).toEqual([]);
});

describe('an async function where the option is declared', () => {
	it.each([
		['the key of live.rateLimit', () => live.rateLimit({ points: 1, window: 1000, key: async (ctx) => ctx.user.id }, async () => 1), /live\.rateLimit: key must be a synchronous function/],
		['the leader of configureCron', () => configureCron({ leader: async () => true }), /configureCron: leader must be a synchronous function/],
		['the leader of realtime', () => realtime({ leader: async () => true }), /leader must be a synchronous function/],
		['the leader of configureAlarm', () => configureAlarm({ leader: async () => true }), /configureAlarm: leader must be a synchronous function/],
		['privacy.contributor of live.aggregate', () => _normalizeAggregatePrivacy({ contributor: async (d) => d.user }, 'totals'), /live\.aggregate 'totals': privacy\.contributor must be a synchronous function/],
		['a rule of live.admission', () => live.admission({ classes: { background: async () => false } }), /live\.admission: the rule of class 'background' must be a synchronous function/],
		['the key of live.lock', () => live.lock(async () => 'k', async () => 1), /live\.lock: key must be/],
		['the key in the config of live.lock', () => live.lock({ key: async () => 'k' }, async () => 1), /live\.lock: key must be/],
		['keyFrom of live.idempotent', () => live.idempotent({ keyFrom: async () => 'k' }, async () => 1), /live\.idempotent: keyFrom must be/],
		['transform of live.stream', () => live.stream('rows', () => [], { transform: async (row) => row }), /live\.stream: transform must be/],
		['coalesceBy of live.stream', () => live.stream('rows', () => [], { coalesceBy: async (row) => row.id }), /live\.stream: coalesceBy must be/],
		['presence of live.room', () => live.room({ topic: (ctx, id) => 'r:' + id, init: () => [], presence: async (ctx) => ctx.user }), /live\.room: presence must be/],
		['presence of live.multiplayer', () => live.multiplayer({ topic: (ctx, id) => 'r:' + id, init: () => [], presence: async (ctx) => ctx.user }), /live\.room: presence must be/],
		['meta of live.room', () => live.room({ topic: (ctx, id) => 'r:' + id, init: () => [], meta: async (id) => ({ id }) }), /live\.room: meta must be/],
		['cohort of live.metrics', () => live.metrics({}, { cohort: async () => 'fast' }), /live\.metrics: cohort must be/],
		['identify of live.configurePush', () => live.configurePush({ identify: async () => 'u' }), /live\.configurePush: identify must be/],
		['sessionIdentify of live.configurePush', () => live.configurePush({ sessionIdentify: async () => 's' }), /live\.configurePush: sessionIdentify must be/],
		['tenant of realtime', () => realtime({ tenant: async () => 't' }), /realtime: tenant must be/],
		...['init', 'reduce', 'combine', 'compute'].map((part) => [
			part + ' of a live.aggregate reducer', () => live.aggregate('orders', { total: { [part]: async () => 1 } }, { topic: 'totals' }), new RegExp("live\\.aggregate: " + part + " of 'total' must be")
		])
	])('is refused: %s', (_, declare, message) => {
		expect(declare).toThrow(TypeError);
		expect(declare).toThrow(message);
	});

	it('names the way out and leaves a plain function alone', () => {
		expect(() => _assertPlainOption(async () => 1, 'an option', 'Do this instead.')).toThrow(/returns a promise\. Do this instead\.$/);
		expect(() => _assertPlainOption(async function* () { yield 1; }, 'an option', 'Do this instead.')).toThrow(/returns an async iterator\. Do this instead\.$/);
		expect(() => _assertPlainOption(() => 1, 'an option', '')).not.toThrow();
		expect(() => _assertPlainOption(function named() { return 1; }, 'an option', '')).not.toThrow();
		expect(() => _assertPlainOption(undefined, 'an option', '')).not.toThrow();
	});
});

describe('_isPromised', () => {
	it('tells a promise from a value and handles its rejection', async () => {
		for (const value of ['a', 0, false, null, undefined, {}, [], () => {}, { then: 1 }]) expect(_isPromised(value)).toBe(false);
		expect(_isPromised(Promise.resolve(1))).toBe(true);
		expect(_isPromised({ then() {} })).toBe(true);
		expect(_isPromised(Promise.reject(new Error('lookup failed')))).toBe(true);
	});

	it('_plainValue hands a value on and throws for a promise', () => {
		const row = { id: 1 };
		for (const value of [row, 'a', 0, false, null, undefined]) expect(_plainValue(value, 'an option')).toBe(value);
		expect(() => _plainValue(Promise.reject(new Error('lookup failed')), 'an option')).toThrow(/an option returned a promise/);
	});
});

describe('the key of live.rateLimit', () => {
	let env;
	beforeEach(() => { env = createTestEnv(); });
	afterEach(() => { env.cleanup(); _resetRateLimits(); });

	function declare(key) {
		const handler = vi.fn(async () => 'done');
		env.register('x', { limited: live.rateLimit({ points: 2, window: 60_000, key }, live(handler)) });
		return handler;
	}

	it.each([
		['a promise', (ctx) => Promise.resolve(ctx.user.id)],
		['a promise that rejects', () => Promise.reject(new Error('lookup failed'))],
		['a plain object', (ctx) => ctx.user],
		['an array with a plain object', (ctx) => ['org', ctx.user]],
		['a function that was not called', () => () => 'alice']
	])('fails the call instead of sharing one limit: %s', async (_, key) => {
		const handler = declare(key);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await expect(env.connect({ id: 'alice' }).call('x/limited')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
			await expect(env.connect({ id: 'bob' }).call('x/limited')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
			expect(handler).not.toHaveBeenCalled();
		} finally { vi.restoreAllMocks(); }
	});

	it.each([
		['a string', (ctx) => ctx.user.id],
		['an array', (ctx) => ['org', ctx.user.id]],
		['an id object with a text of its own', (ctx) => ({ toString: () => ctx.user.id })]
	])('gives every caller a limit of their own: %s', async (_, key) => {
		declare(key);
		const alice = env.connect({ id: 'alice' });
		expect(await alice.call('x/limited')).toBe('done');
		expect(await alice.call('x/limited')).toBe('done');
		await expect(alice.call('x/limited')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(await env.connect({ id: 'bob' }).call('x/limited')).toBe('done');
	});

	it('warns once in development when the key is undefined, and goes on sharing one limit', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			declare((ctx) => ctx.user.userId);
			const alice = env.connect({ id: 'alice' });
			expect(await alice.call('x/limited')).toBe('done');
			expect(await alice.call('x/limited')).toBe('done');
			await expect(env.connect({ id: 'bob' }).call('x/limited')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
			expect(warn.mock.calls.filter(([text]) => String(text).includes('live.rateLimit: key returned undefined'))).toHaveLength(1);
		} finally { warn.mockRestore(); }
	});
});

describe('a leader function that returns a promise', () => {
	afterEach(() => { configureCron({ leader: null }); _clearCron(); });

	it.each([
		['that resolves to true', () => Promise.resolve(true)],
		['that resolves to false', () => Promise.resolve(false)],
		['that rejects', () => Promise.reject(new Error('redis is away'))]
	])('runs no job on this worker: %s', async (_, leader) => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			let runs = 0;
			configureCron({ leader });
			__registerCron('jobs/tick', live.cron('* * * * * *', 'tick', async () => { runs++; }));
			setCronPlatform(mockPlatform());
			await _tickCron();
			await settle();
			expect(runs).toBe(0);
		} finally { errors.mockRestore(); }
	});

	it('still runs the job for a leader that answers true at once', async () => {
		let runs = 0;
		configureCron({ leader: () => true });
		__registerCron('jobs/tick', live.cron('* * * * * *', 'tick', async () => { runs++; }));
		setCronPlatform(mockPlatform());
		await _tickCron();
		await settle();
		// Twice when a second begins meanwhile.
		expect(runs).toBeGreaterThan(0);
	});
});

describe('the contributor of a thresholded aggregate', () => {
	const count = (ids, k = 3) => { const cohort = new Set(); for (const id of ids) _cohortAdd(cohort, id, k); return cohort.size; };

	it('counts one person once, whatever carries the id', () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(count(['a', 'a', 'a'])).toBe(1);
			expect(count([{ toString: () => 'a' }, { toString: () => 'a' }, { toString: () => 'a' }])).toBe(1);
			expect(count([new Uint8Array([1, 2]), new Uint8Array([1, 2]), new Uint8Array([1, 2])])).toBe(1);
			expect(count([['org', 'a'], ['org', 'a'], ['org', 'a']])).toBe(1);
			// Nothing that can be counted: the gate stays closed.
			expect(count([{ id: 'a' }, { id: 'a' }, { id: 'a' }])).toBe(0);
			expect(count([['org', { id: 'a' }], ['org', { id: 'b' }], []])).toBe(0);
			expect(count([Promise.resolve('a'), Promise.resolve('a'), Promise.reject(new Error('lookup failed'))])).toBe(0);
		} finally { vi.restoreAllMocks(); }
	});

	it('counts different persons apart', () => {
		expect(count(['a', 'b', 'c'])).toBe(3);
		expect(count([1, 2, 3])).toBe(3);
		expect(count([{ toString: () => 'a' }, { toString: () => 'b' }, { toString: () => 'c' }])).toBe(3);
		expect(count([new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])])).toBe(3);
		expect(count([['org', 'a'], ['org', 'b'], ['other', 'a']])).toBe(3);
	});
});

describe('an admission rule that returns a promise', () => {
	afterEach(() => { live.admission(null); });

	it('fails the check instead of shedding every call', () => {
		const platform = { pressure: { reason: 'NONE', active: false } };
		live.admission({ classes: { background: () => Promise.resolve(false), failing: () => Promise.reject(new Error('lookup failed')), plain: () => false, busy: () => true } });
		expect(() => _shouldShed(platform, 'background')).toThrow(/the rule of class 'background' returned a promise/);
		expect(() => _shouldShed(platform, 'failing')).toThrow(/returned a promise/);
		expect(_shouldShed(platform, 'plain')).toBe(false);
		expect(_shouldShed(platform, 'busy')).toBe(true);
	});
});

describe('a function that returns a promise all the same', () => {
	const failing = () => Promise.reject(new Error('lookup failed'));
	const nothing = () => {};
	let env;
	beforeEach(() => {
		env = createTestEnv();
		vi.spyOn(console, 'warn').mockImplementation(nothing);
		vi.spyOn(console, 'error').mockImplementation(nothing);
	});
	afterEach(() => { env.cleanup(); _resetTenantResolver(); live.configurePush(null); vi.restoreAllMocks(); });

	it.each([
		['the key of live.lock', (handler) => live.lock(failing, live(handler))],
		['keyFrom of live.idempotent', (handler) => live.idempotent({ keyFrom: failing }, live(handler))]
	])('fails the call: %s', async (_, wrap) => {
		const handler = vi.fn(async () => 'done');
		env.register('x', { fn: wrap(handler) });
		await expect(env.connect({ id: 'alice' }).call('x/fn')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(handler).not.toHaveBeenCalled();
	});

	it.each([
		['one row', { id: 1 }],
		['a list of rows', [{ id: 1 }, { id: 2 }]]
	])('publishes nothing instead of an empty row and tells onError: %s', async (_, data) => {
		const errors = [];
		env.register('x', {
			rows: live.stream('rows', () => [], { transform: failing, onError: (error) => { errors.push(error); } }),
			strict: live.stream('strict', () => [], { transform: failing }),
			publish: live(async (ctx, topic) => { ctx.publish(topic, 'updated', data); }),
			batch: live(async (ctx, topic) => { ctx.publishBatched([{ topic, event: 'updated', data }]); })
		});
		const alice = env.connect({ id: 'alice' });
		const seen = vi.spyOn(env.platform, 'publish');
		for (const surface of ['publish', 'batch']) {
			errors.length = 0;
			await alice.call('x/' + surface, 'rows');
			expect(errors.map((error) => error.message)).toEqual(['Stream transforms must be synchronous']);
			await expect(alice.call('x/' + surface, 'strict')).rejects.toMatchObject({ code: 'VALIDATION' });
		}
		expect(seen).not.toHaveBeenCalled();
	});

	it('does not answer a subscription with empty rows', async () => {
		env.register('x', { rows: live.stream('rows', () => [{ id: 1 }], { transform: failing }) });
		const stream = env.connect({ id: 'alice' }).subscribe('x/rows');
		await settle();
		expect(stream.error).toMatchObject({ code: 'VALIDATION' });
		expect(stream.value).toBeUndefined();
	});

	it('does not send the rows of a list under one key', async () => {
		const errors = [];
		env.register('x', {
			rows: live.stream('rows', () => [], { coalesceBy: failing, onError: (error) => { errors.push(error); } }),
			publish: live(async (ctx) => { ctx.publish('rows', 'updated', { id: 1 }); }),
			batch: live(async (ctx) => { ctx.publishBatched([{ topic: 'rows', event: 'updated', data: { id: 1 } }]); })
		});
		const alice = env.connect({ id: 'alice' });
		alice.subscribe('x/rows');
		await settle();
		await alice.call('x/publish');
		await alice.call('x/batch');
		expect(errors.map((error) => error.message)).toEqual(Array(2).fill(expect.stringContaining('live.stream: coalesceBy returned a promise')));
	});

	it('keeps the total of an aggregate when a reducer fails to answer', async () => {
		let late = false;
		const totals = live.aggregate('orders', { total: { init: () => 0, reduce: (sum, _event, data) => (late ? failing() : sum + data.amount) } }, { topic: 'totals' });
		__registerAggregate('x/totals', totals);
		env.register('x', { order: live(async (ctx, amount) => { ctx.publish('orders', 'created', { amount }); }) });
		const alice = env.connect({ id: 'alice' });
		await alice.call('x/order', 5);
		late = true;
		await alice.call('x/order', 7);
		late = false;
		await alice.call('x/order', 1);
		await settle();
		expect(await totals({ user: null })).toEqual({ total: 6 });
	});

	it.each(['compute', 'combine', 'init'])('fails instead of publishing {}: %s of a reducer', (part) => {
		const reducers = { total: { [part]: failing } };
		if (part === 'compute') expect(() => _computeAggregateState({}, reducers)).toThrow(/live\.aggregate: compute returned a promise/);
		else expect(() => __registerAggregate('x/bad', live.aggregate('orders', reducers, {
			topic: 'bad', ...(part === 'combine' ? { windows: { day: { type: 'sliding', durationMs: 1000, slideMs: 500 } }, privacy: { k: 2, contributor: (d) => d.user } } : {})
		}))).toThrow(new RegExp('live\\.aggregate: ' + part + ' returned a promise'));
	});

	it('lets a room open with empty metadata and nobody join without a presence entry', async () => {
		env.register('x', {
			lobby: live.room({ topic: (_ctx, id) => 'lobby:' + id, init: async () => [], meta: failing }),
			board: live.room({ topic: (_ctx, id) => 'board:' + id, init: async () => [], presence: failing })
		});
		const alice = env.connect({ id: 'alice' });
		alice.subscribe('x/lobby/__data', 'one');
		alice.subscribe('x/board/__data', 'one');
		const rooms = alice.subscribe('x/lobby/__rooms');
		const presence = alice.subscribe('x/board/__presence', 'one');
		await settle();
		expect(rooms.value).toEqual([expect.objectContaining({ args: ['one'], meta: {} })]);
		expect(presence.value ?? []).toEqual([]);
	});

	it('names no tenant and no push route', () => {
		_setTenantResolver(failing);
		expect(() => _resolveTenant({ id: 'alice' })).toThrow(/realtime: tenant returned a promise/);
		_resetTenantResolver();
		live.configurePush({ identify: failing });
		expect(() => pushHooks.open(mockWs({ id: 'alice' }), { platform: mockPlatform() })).toThrow(/identify returned a promise/);
		live.configurePush({ identify: null, sessionIdentify: failing });
		expect(() => pushHooks.open(mockWs({ id: 'alice' }), { platform: mockPlatform() })).toThrow(/sessionIdentify returned a promise/);
	});

	it('refuses a topic factory', async () => {
		env.register('x', { rows: live.stream((ctx) => failing(ctx), () => []) });
		const stream = env.connect({ id: 'alice' }).subscribe('x/rows');
		await settle();
		expect(stream.error).toMatchObject({ code: 'INVALID_REQUEST' });
	});

	it('labels the metrics of a connection "unknown"', async () => {
		const counted = [];
		const series = { inc: (labels) => { counted.push(labels); }, observe() {}, set() {} };
		live.metrics({ counter: () => series, histogram: () => series, gauge: () => series }, { cohort: failing });
		try {
			env.register('x', { fn: live(async () => 'done') });
			expect(await env.connect({ id: 'alice' }).call('x/fn')).toBe('done');
			expect(new Set(counted.filter((labels) => labels && 'cohort' in labels).map((labels) => labels.cohort))).toEqual(new Set(['unknown']));
		} finally { state.metricsInstruments = null; }
	});
});
