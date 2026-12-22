import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { live, LiveError, _resetIdempotencyStore } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';

/** @type {any} */ let env;
beforeEach(() => { env = createTestEnv(); });
afterEach(() => { env.cleanup(); _resetIdempotencyStore(); });

const byId = { keyFrom: (_ctx, id) => id };
const schema = { safeParse: data => ({ success: true, data }) };

function ownStore() {
	const kept = new Map();
	return {
		kept,
		acquire: async key => (kept.has(key) ? { acquired: false, result: kept.get(key) } : {
			acquired: true,
			commit: async value => { kept.set(key, value); },
			abort: async () => {}
		})
	};
}

function guarded() {
	const breaker = { open: true, guard() { if (breaker.open) throw Object.assign(new Error('open'), { name: 'CircuitBrokenError' }); return () => {}; }, get isHealthy() { return !breaker.open; } };
	return breaker;
}
function legacy() {
	const breaker = { open: true, isOpen: () => breaker.open };
	return breaker;
}

const between = {
	'directly': fn => fn,
	'under live.validated': fn => live.validated(schema, fn),
	'under live.rateLimit': fn => live.rateLimit({ points: 100, window: 60000 }, fn),
	'under live.lock': fn => live.lock('k', fn),
	'under live': fn => live(fn)
};

it.each([['guard()', guarded], ['isOpen()', legacy], ['guard(), around live.validated', guarded]].flatMap(([api, make]) => Object.keys(between).flatMap(place =>
	['in-process', 'own'].map(store => [api, place, store, make]))))('runs the handler for a retry after a fallback: %s, %s, %s store', async (api, place, store, make) => {
	const breaker = make(), custom = store === 'own' ? ownStore() : undefined;
	let runs = 0;
	const handler = async (_ctx, id) => { runs++; return { id }; };
	const order = live.breaker({ breaker, fallback: () => ({ queued: true }) }, api.endsWith('validated') ? live.validated(schema, handler) : handler);
	env.register('shop', { order: live.idempotent({ ...byId, ...(custom && { store: custom }) }, between[place](order)) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order', 'k')).toEqual({ queued: true });
	expect(await Promise.all([1, 2, 3].map(() => client.call('shop/order', 'k')))).toEqual(Array(3).fill({ queued: true }));
	expect(custom?.kept.size ?? 0).toBe(0);
	expect(runs).toBe(0);
	breaker.open = false;
	for (let i = 0; i < 2; i++) expect(await client.call('shop/order', 'k')).toEqual({ id: 'k' });
	expect(runs).toBe(1);
	breaker.open = true;
	expect(await client.call('shop/order', 'k')).toEqual({ id: 'k' });
});

it('answers duplicates that wait for a fallback and stores none', async () => {
	const breaker = guarded();
	let release, asked = 0;
	const gate = new Promise(resolve => { release = resolve; });
	env.register('shop', { order: live.idempotent(byId, live.breaker({ breaker, fallback: async () => { asked++; await gate; return 'later'; } }, async () => 'done')) });
	const client = env.connect({ id: 'alice' });
	const calls = [1, 2, 3].map(() => client.call('shop/order', 'k'));
	await vi.waitFor(() => expect(asked).toBe(1));
	release();
	expect(await Promise.all(calls)).toEqual(['later', 'later', 'later']);
	expect(asked).toBe(1);
	breaker.open = false;
	expect(await client.call('shop/order', 'k')).toBe('done');
});

it('keeps the rows of a stream that waited for the fallback of another load', async () => {
	const breaker = guarded();
	breaker.open = false;
	let release, asked = 0, waiting = 0, key = 'first';
	const gate = new Promise(resolve => { release = resolve; });
	const loader = live.idempotent({ keyFrom: () => { waiting++; return key; }, name: 'rows' }, live.breaker({ breaker, fallback: async () => { asked++; await gate; return ['later']; } }, async () => ['row']));
	env.register('shop', Object.fromEntries(['a', 'b'].map(name => [name, live.stream(name, loader, { merge: 'set', staleAfterMs: 200 })])));
	const client = env.connect({ id: 'alice' });
	const streams = ['a', 'b'].map(name => client.subscribe('shop/' + name));
	await vi.waitFor(() => expect(streams.map(stream => stream.value)).toEqual([['row'], ['row']]));
	breaker.open = true;
	key = 'second';
	waiting = 0;
	await vi.waitFor(() => expect(waiting).toBe(2));
	release();
	await new Promise(resolve => setTimeout(resolve, 50));
	expect(asked).toBe(1);
	expect(streams.map(stream => stream.value)).toEqual([['row'], ['row']]);
});

it('stores the result of a handler that got a fallback from its own idempotent function', async () => {
	const breaker = guarded();
	breaker.open = false;
	const written = [];
	const save = live.idempotent(byId, live.rateLimit({ points: 100, window: 60000 }, live.breaker({ breaker, fallback: 'later' }, async (ctx, id) => {
		written.push(id);
		if (id !== 'root') return id;
		breaker.open = true;
		return { id, child: await save(ctx, 'child') };
	})));
	env.register('tree', { save });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('tree/save', 'root')).toEqual({ id: 'root', child: 'later' });
	breaker.open = false;
	expect(await client.call('tree/save', 'root')).toEqual({ id: 'root', child: 'later' });
	expect(written).toEqual(['root']);
});

const around = {
	'a plain function': (fn, work) => async (ctx, ...args) => { work(); return fn(ctx, ...args); },
	'a proxy': (fn, work) => new Proxy(fn, { apply(target, self, args) { work(); return Reflect.apply(target, self, args); } }),
	'a copy with the marks': (fn, work) => Object.assign(async (ctx, ...args) => { work(); return fn(ctx, ...args); }, fn, { __wrappedFn: fn })
};
it.each(Object.keys(around).flatMap(form => ['the breaker', 'another breaker'].map(inside => [form, inside])))('stores the answer of %s that an application puts around the breaker, inside %s', async (form, inside) => {
	const breaker = guarded();
	let effects = 0;
	const own = around[form](live.breaker({ breaker, fallback: 'later' }, async () => 'done'), () => { effects++; });
	env.register('shop', { order: live.idempotent(byId, inside === 'the breaker' ? own : live.breaker({ breaker: { isOpen: () => false }, fallback: 'outer' }, own)) });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) expect(await client.call('shop/order', 'k')).toBe('later');
	expect(effects).toBe(1);
});

it('stores the answer of an application function between two breakers when the inner one falls back', async () => {
	const breaker = guarded();
	let effects = 0;
	const inner = live.rateLimit({ points: 99, window: 60000 }, live.breaker({ breaker, fallback: 'later' }, async () => 'done'));
	const own = around['a copy with the marks'](inner, () => { effects++; });
	env.register('shop', { order: live.idempotent(byId, live.validated(schema, live.breaker({ breaker: { isOpen: () => false }, fallback: 'outer' }, own))) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order', 'k')).toBe('later');
	breaker.open = false;
	expect(await client.call('shop/order', 'k')).toBe('later');
	expect(effects).toBe(1);
});

it.each(['once', 'twice'])('keeps the error of a handler that opens the breaker, idempotent %s', async times => {
	const breaker = guarded();
	breaker.open = false;
	breaker.failure = () => { breaker.open = true; };
	const fail = async () => { throw new LiveError('SERVICE_UNAVAILABLE', 'database'); };
	const once = live.idempotent({ keyFrom: () => 'inner' }, live.breaker({ breaker, fallback: 'later' }, fail));
	env.register('shop', { order: times === 'twice' ? live.idempotent(byId, once) : once });
	const client = env.connect({ id: 'alice' });
	await expect(client.call('shop/order', 'k')).rejects.toThrow('database');
	expect(await client.call('shop/order', 'k')).toBe('later');
});

it('stores a result that contains the fallback of a breaker the handler calls', async () => {
	const breaker = guarded();
	const extras = live.breaker({ breaker, fallback: [] }, async () => ['x']);
	let runs = 0;
	env.register('shop', { order: live.idempotent(byId, live.breaker({ breaker: { isOpen: () => false }, fallback: null }, async ctx => ({ run: ++runs, extras: await extras(ctx) }))) });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) expect(await client.call('shop/order', 'k')).toEqual({ run: 1, extras: [] });
});

it('lets a stream see the fallback behind an idempotent loader', async () => {
	const breaker = guarded();
	let version = 1;
	const guardedRows = () => live.breaker({ breaker, fallback: ['waiting'] }, async () => ['row' + version]);
	const loader = live.idempotent({ keyFrom: () => 'rows' + version }, guardedRows());
	env.register('shop', { rows: live.stream('rows', loader, { merge: 'set', staleAfterMs: 20 }), exported: live.stream('exported', live(guardedRows()), { merge: 'set', staleAfterMs: 20 }) });
	const client = env.connect({ id: 'alice' });
	breaker.open = false;
	const streams = ['rows', 'exported'].map(name => client.subscribe('shop/' + name));
	await vi.waitFor(() => expect(streams.map(stream => stream.value)).toEqual([['row1'], ['row1']]));
	// Rows on the screen stay while the breaker is open.
	breaker.open = true;
	version = 2;
	await new Promise(resolve => setTimeout(resolve, 100));
	expect(streams.map(stream => stream.value)).toEqual([['row1'], ['row1']]);
	breaker.open = false;
	await vi.waitFor(() => expect(streams.map(stream => stream.value)).toEqual([['row2'], ['row2']]), { timeout: 3000 });
});

it('gives a stream the fallback of a load that fails and opens the breaker, and reports its error', async () => {
	const breaker = guarded();
	breaker.open = false;
	breaker.failure = () => { breaker.open = true; };
	const failure = new Error('database');
	const onError = vi.fn();
	const loader = live.idempotent({ keyFrom: () => 'rows' }, live.breaker({ breaker, fallback: ['waiting'] }, async () => { throw failure; }));
	env.register('shop', { rows: live.stream('rows', loader, { merge: 'set', onError }) });
	const stream = env.connect({ id: 'alice' }).subscribe('shop/rows');
	await vi.waitFor(() => expect(stream.value).toEqual(['waiting']));
	expect(onError).toHaveBeenCalledWith(failure, expect.anything(), expect.anything());
});

it('does not take a fallback inside the answer of a stream for the answer', async () => {
	const breaker = guarded();
	let version = 0;
	const extras = live.idempotent({ keyFrom: () => 'extras' }, live.breaker({ breaker, fallback: 'none' }, async () => 'some'));
	const loader = live.breaker({ breaker: { isOpen: () => false }, fallback: [] }, async ctx => [++version, await extras(ctx)]);
	env.register('shop', { rows: live.stream('rows', loader, { merge: 'set', staleAfterMs: 20 }) });
	const stream = env.connect({ id: 'alice' }).subscribe('shop/rows');
	await vi.waitFor(() => expect(stream.value?.[0]).toBeGreaterThan(2));
	expect(stream.value[1]).toBe('none');
});

it.each(['the idempotent function', 'the breaker', 'a fallback that throws'].flatMap(form => ['directly', 'under live.validated'].map(place => [form, place])))('stores the result of a handler that called %s again during an outage, breaker %s', async (form, place) => {
	const breaker = guarded();
	breaker.open = false;
	const written = [];
	const fallback = form === 'a fallback that throws' ? () => { throw new Error('no fallback'); } : 'later';
	const inner = live.breaker({ breaker, fallback }, async (ctx, id) => {
		written.push(id);
		if (id !== 'root') return id;
		await again(ctx, 'a');
		breaker.open = true;
		return { id, b: await again(ctx, 'b').catch(() => 'failed') };
	});
	const outer = live.idempotent(byId, between[place](inner)), again = form === 'the breaker' ? inner : outer;
	env.register('tree', { copy: outer });
	const client = env.connect({ id: 'alice' });
	const first = await client.call('tree/copy', 'root');
	expect(first.id).toBe('root');
	breaker.open = false;
	expect(await client.call('tree/copy', 'root')).toEqual(first);
	expect(written).toEqual(['root', 'a']);
});

it.each(['next to each other', 'with another idempotent function in between'])('stores nothing when the inner of two breakers answers, %s', async place => {
	const inner = guarded(), outer = { isOpen: () => false };
	const placed = fn => (place === 'next to each other' ? fn : live.idempotent({ keyFrom: () => 'inner' }, fn));
	env.register('shop', { order: live.idempotent(byId, live.breaker({ breaker: outer, fallback: 'outer' }, placed(live.breaker({ breaker: inner, fallback: 'inner' }, async () => 'done')))) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order', 'k')).toBe('inner');
	inner.open = false;
	expect(await client.call('shop/order', 'k')).toBe('done');
});

it('does not store the fallback of another function that the handler calls first', async () => {
	const breaker = guarded();
	const stock = live.idempotent({ keyFrom: () => 'stock' }, live.validated(schema, live.breaker({ breaker, fallback: 'unknown' }, async () => 'enough')));
	env.register('shop', { order: live.idempotent(byId, live.breaker({ breaker: { isOpen: () => false }, fallback: 'later' }, ctx => stock(ctx))) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order', 'k1')).toBe('unknown');
	breaker.open = false;
	expect(await client.call('shop/order', 'k2')).toBe('enough');
});

it('publishes the rows of a loader that asked its own breaker again', async () => {
	const breaker = guarded();
	let version = 0;
	const rows = live(live.breaker({ breaker, fallback: 'none' }, async (ctx, part) => {
		if (part) return 'part';
		version++;
		await null;
		breaker.open = true;
		const answer = [version, await rows(ctx, true)];
		breaker.open = false;
		return answer;
	}));
	breaker.open = false;
	env.register('shop', { rows: live.stream('rows', live.idempotent({ keyFrom: () => 'rows' + version }, rows), { merge: 'set', staleAfterMs: 20 }) });
	const stream = env.connect({ id: 'alice' }).subscribe('shop/rows');
	await vi.waitFor(() => expect(stream.value?.[0]).toBeGreaterThan(2));
	expect(stream.value[1]).toBe('none');
});

it.each(['the handler', 'fallback()', 'guard()'])('keeps the rows of a derived stream when %s publishes', async (place) => {
	let publish = () => {};
	const orders = guarded(), rows = guarded();
	const check = orders.guard;
	orders.guard = () => { if (place === 'guard()') publish(); return check(); };
	orders.open = place === 'fallback()';
	rows.open = false;
	let value = 1;
	const order = live.breaker({ breaker: orders, fallback: () => { publish(); return 'later'; } }, async () => {
		if (place === 'the handler') publish();
		return 'done';
	});
	env.register('shop', {
		order: live.idempotent(byId, order),
		rows: live.derived(['orders'], live.breaker({ breaker: rows, fallback: 'none' }, async () => 'rows ' + value), { merge: 'set', debounce: 0 })
	});
	const client = env.connect({ id: 'alice' });
	const stream = client.subscribe('shop/rows');
	await vi.waitFor(() => expect(stream.value).toBe('rows 1'));
	let published = 0;
	publish = () => { published++; env.platform.publish('orders', 'set', 1); };
	rows.open = true;
	value = 2;
	await client.call('shop/order', 'k');
	await new Promise(done => setTimeout(done, 50));
	expect(published).toBe(1);
	expect(stream.value).toBe('rows 1');
	rows.open = false;
	await vi.waitFor(() => expect(stream.value).toBe('rows 2'), { timeout: 4500 });
});
