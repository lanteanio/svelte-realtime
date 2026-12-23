import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { close, live, guard, realtime, LiveError, __register, __registerCron, _clearCron, _resetIdempotencyStore, _resetRateLimits, _tickCron, setCronPlatform, unsubscribe } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _rateLimits } from '../src/server/state.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

/** @type {any} */ let env;
beforeEach(() => { env = createTestEnv(); });
afterEach(() => {
	env.cleanup();
	_clearCron();
	_resetIdempotencyStore();
	_resetRateLimits();
	_resetTenantResolver();
	setCronPlatform(null);
	vi.restoreAllMocks();
	resetRuntimeEnv();
});

const audited = fn => (ctx, ...args) => fn(ctx, ...args);
const copies = {
	'a plain function': audited,
	bind: fn => fn.bind(null),
	'Object.assign': fn => Object.assign(audited(fn), fn),
	'copied descriptors': fn => Object.defineProperties(audited(fn), Object.getOwnPropertyDescriptors(fn)),
	'an inheriting function': fn => Object.setPrototypeOf(audited(fn), fn)
};
const declarations = {
	live: fn => live(fn),
	'live.public': fn => live.public(fn),
	'live.deprecate': fn => live.deprecate(fn, { message: 'old' }),
	'live.lock': fn => live.lock('k', fn)
};
const once = (run, config = {}) => live.idempotent({ keyFrom: () => 'same', ...config }, run);
const limit = (points, run, window = 60000, name = undefined) => live.rateLimit({ points, window, name }, run);
const answer = promise => promise.catch(err => err.code);

it.each(Object.keys(declarations).flatMap(d => Object.keys(copies).map(c => [d, c])))('keeps routes apart under %s behind %s', async (declaration, copy) => {
	const wrap = fn => declarations[declaration](copies[copy](fn));
	env.register('shop', {
		order: wrap(once(() => 'order')), cancel: wrap(once(() => 'cancel')),
		like: wrap(limit(1, () => 'like')), comment: wrap(limit(1, () => 'comment'))
	});
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order')).toBe('order');
	expect(await client.call('shop/cancel')).toBe('cancel');
	expect(await client.call('shop/order')).toBe('order');
	expect(await client.call('shop/like')).toBe('like');
	expect(await client.call('shop/comment')).toBe('comment');
	expect(await answer(client.call('shop/like'))).toBe('RATE_LIMITED');
});

it('does not let another route reset a budget or read a guarded result', async () => {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { now: () => Date.now(), wallEpoch: () => Date.now() } });
	try {
		env.cleanup();
		env = createTestEnv();
		let exported = 0;
		env.register('admin', {
			_guard: guard(ctx => { if (ctx.user.role !== 'admin') throw new LiveError('FORBIDDEN', 'no'); }),
			payroll: live(audited(once(() => { exported++; return 'payroll'; })))
		});
		env.register('shop', {
			redeem: live(audited(limit(3, () => 'ok'))), search: live(audited(limit(50, () => 'found', 50))),
			invoice: live(audited(once(() => 'invoice')))
		});
		const boss = env.connect({ id: 'boss', role: 'admin' }), rita = env.connect({ id: 'rita' });
		const call = async (client, path) => { const p = answer(client.call(path)); await vi.advanceTimersByTimeAsync(0); return p; };
		expect(await call(boss, 'admin/payroll')).toBe('payroll');
		expect(await call(rita, 'admin/payroll')).toBe('FORBIDDEN');
		expect(await call(rita, 'shop/invoice')).toBe('invoice');
		expect(exported).toBe(1);
		let redeemed = 0;
		for (let round = 0; round < 5; round++) {
			for (let i = 0; i < 3; i++) if (await call(rita, 'shop/redeem') === 'ok') redeemed++;
			await vi.advanceTimersByTimeAsync(1100);
			expect(await call(rita, 'shop/search')).toBe('found');
		}
		expect(redeemed).toBe(3);
	} finally { vi.useRealTimers(); }
});

it('does not make a hidden wrapper wait for the wrapper around it', async () => {
	env.register('shop', {
		order: live.idempotent({ keyFrom: () => 'same' }, audited(once(() => 'done'))),
		like: limit(2, audited(limit(1, () => 'liked')))
	});
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/order')).toBe('done');
	expect(await client.call('shop/like')).toBe('liked');
	expect(await answer(client.call('shop/like'))).toBe('RATE_LIMITED');
});

it('names the route in the stored key and leaves the keys of registered wrappers alone', async () => {
	const keys = [];
	const store = { async acquire(key) { keys.push(key); return { acquired: true, commit: async () => {}, abort: async () => {} }; } };
	const save = once(() => 1, { store });
	env.register('shop', { save, wrapped: live(once(() => 1, { store })), hidden: live(audited(once(() => 1, { store }))), through: live(ctx => save(ctx)) });
	const client = env.connect({ id: 'alice' });
	for (const name of ['save', 'wrapped', 'hidden', 'through']) await client.call('shop/' + name);
	expect(keys).toEqual(['rpc2::shop/save:k:same', 'rpc2::shop/wrapped:k:same', 'rpc2::shop/hidden/:k:same', 'rpc2::shop/save:k:same']);
});

it('keeps routes apart when their wrappers come from another copy of the library', async () => {
	vi.resetModules();
	const { live } = await import('../src/server.js');
	const save = name => live(audited(live.idempotent({ keyFrom: () => 'same' }, () => name)));
	let runs = 0;
	const twice = live.idempotent({ keyFrom: () => 'same' }, () => ++runs);
	env.register('shop', { order: save('order'), cancel: save('cancel'), one: twice, two: twice });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) for (const name of ['order', 'cancel']) expect(await client.call('shop/' + name)).toBe(name);
	expect([await client.call('shop/one'), await client.call('shop/two'), await client.call('shop/one')]).toEqual([1, 2, 1]);
});

it('covers binary calls, uploads and batches', async () => {
	const drain = name => async ctx => { for await (const _ of ctx.stream) { /* read it all */ } return name; };
	env.register('data', {
		binA: live.binary(audited(once(() => 'binA'))), binB: live.binary(audited(once(() => 'binB'))),
		upA: live.upload(audited(once(drain('upA')))), upB: live.upload(audited(once(drain('upB')))),
		likeA: live(audited(limit(1, () => 'likeA'))), likeB: live(audited(limit(1, () => 'likeB')))
	});
	const client = env.connect({ id: 'alice' }), bytes = new Uint8Array(4);
	expect(await client.binary('data/binA', bytes)).toBe('binA');
	expect(await client.binary('data/binB', bytes)).toBe('binB');
	expect(await client.upload('data/upA', bytes)).toBe('upA');
	expect(await client.upload('data/upB', bytes)).toBe('upB');
	const reply = new Promise(resolve => { client.onMessage(m => { if (m.topic === '__rpc' && m.data?.batch) resolve(m.data.batch); }); });
	client.sendRaw(new TextEncoder().encode(JSON.stringify({ batch: ['likeA', 'likeB'].map(name => ({ rpc: 'data/' + name, id: name, args: [] })) })).buffer);
	expect((await reply).map(entry => entry.data ?? entry.code)).toEqual(['likeA', 'likeB']);
});

it.each([['tenant', 'rows'], ['shared', 'board']])('keeps %s streams apart when they load again', async (scope, topic) => {
	const loads = { a: 0, b: 0 };
	const store = new Map();
	const keep = { async acquire(key) { return store.has(key) ? { acquired: false, result: store.get(key) } : { acquired: true, commit: async v => { store.set(key, v); }, abort: async () => {} }; } };
	const loader = name => audited(live.idempotent({ keyFrom: ctx => String(ctx.rerun ?? 'first'), store: keep }, () => name + ++loads[name]));
	env.register('feed', {
		a: live.stream(topic + '-a', loader('a'), { merge: 'set', scope, invalidateOn: ['go-a'] }),
		b: live.stream(topic + '-b', loader('b'), { merge: 'set', scope, invalidateOn: ['go-b'] }),
		go: live((ctx, name) => { (scope === 'shared' ? ctx.shared : ctx).publish('go-' + name, 'x', 1); })
	});
	const client = env.connect({ id: 'alice' });
	const a = client.subscribe('feed/a'), b = client.subscribe('feed/b');
	await vi.waitFor(() => expect([a.value, b.value]).toEqual(['a1', 'b1']));
	await client.call('feed/go', 'a');
	await vi.waitFor(() => expect(a.value).toBe('a2'));
	await client.call('feed/go', 'b');
	await vi.waitFor(() => expect(b.value).toBe('b2'));
});

it('runs every cron job whose stored result has the same key', async () => {
	setCronPlatform({ publish: () => true, connections: 1, subscribers: () => 1 });
	const runs = [];
	for (const name of ['direct', 'other']) __registerCron('jobs/' + name, live.cron('* * * * *', 'jobs', once(() => { runs.push(name); })));
	for (const name of ['hidden', 'last']) __registerCron('jobs/' + name, live.cron('* * * * *', 'jobs', audited(once(() => { runs.push(name); }))));
	await _tickCron();
	await vi.waitFor(() => expect(runs.sort()).toEqual(['direct', 'hidden', 'last', 'other']));
	await _tickCron();
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(runs).toHaveLength(4);
});

it('keeps one budget for a limiter that a guard, a middleware or several handlers call, and one for each limiter in a route', async () => {
	const burst = limit(3, () => true), guarded = limit(2, () => true);
	const member = limit(1, () => 'member'), guest = limit(1, () => 'guest');
	const routes = Object.fromEntries(['a', 'b', 'c', 'd'].map(name => [name, live(ctx => burst(ctx))]));
	env.register('many', routes);
	env.register('closed', { _guard: guard(async ctx => { await guarded(ctx); }), a: live(() => 1), b: live(() => 1), c: live(() => 1) });
	env.register('pick', { one: live((ctx, who) => (who ? member(ctx) : guest(ctx))) });
	// Made again for each call, so the route is all that is left to count by.
	env.register('each', { a: live(ctx => limit(1, () => 'a')(ctx)), b: live(ctx => limit(1, () => 'b')(ctx)) });
	const client = env.connect({ id: 'alice' });
	const all = async (module, names) => { const out = []; for (const name of names) out.push(await answer(client.call(module + '/' + name))); return out; };
	expect(await all('many', ['a', 'b', 'c', 'd'])).toEqual([true, true, true, 'RATE_LIMITED']);
	expect((await all('closed', ['a', 'b', 'c'])).filter(r => r === 1)).toHaveLength(2);
	expect(await client.call('pick/one', true)).toBe('member');
	expect(await client.call('pick/one', false)).toBe('guest');
	expect(await answer(client.call('pick/one', true))).toBe('RATE_LIMITED');
	expect(await all('each', ['a', 'b', 'a'])).toEqual(['a', 'b', 'RATE_LIMITED']);
});

it('counts limiters that calls create together', async () => {
	const names = ['a', 'b', 'c', 'd'], plain = () => Object.fromEntries(names.map(name => [name, live(() => 'ok')]));
	const client = env.connect({ id: 'alice' });
	const accepted = async module => { let n = 0; for (let round = 0; round < 3; round++) for (const name of names) if (await answer(client.call(module + '/' + name)) === 'ok') n++; return n; };
	let kept;
	env.register('plan', { _guard: guard(async ctx => { await limit(ctx.user.pro ? 100 : 3, () => {})(ctx); }), ...plain() });
	expect(await accepted('plan')).toBe(3);
	env.register('kept', { _guard: guard(async ctx => { kept ??= limit(3, () => 'kept'); await kept(ctx); }), ...plain() });
	expect(await client.call('kept/a')).toBe('ok');
	env.register('unrelated', plain());
	expect(await accepted('kept')).toBe(2);
	env.register('named', { a: live(ctx => limit(2, () => 'x', 60000, 'n')(ctx)), b: live(ctx => limit(2, () => 'y', 60000, 'n')(ctx)), c: live(limit(2, () => 'z', 60000, 'n')) });
	expect([await client.call('named/a'), await client.call('named/b'), await answer(client.call('named/c'))]).toEqual(['x', 'y', 'RATE_LIMITED']);
	// A name that reads like a route does not take that route's budget.
	env.register('path', { own: limit(1, () => 'own'), other: live(audited(limit(1, () => 'other', 60000, 'path/own'))) });
	expect([await client.call('path/own'), await client.call('path/other')]).toEqual(['own', 'other']);
	for (const name of ['', 'a b', 7]) expect(() => limit(1, () => 1, 1000, name)).toThrow(/name must be/);
});

it('does not give a caller a budget for each connection', async () => {
	// What an open() hook does that makes a limiter and keeps it.
	const connect = id => env.connect({ id, limiter: live.rateLimit({ points: 1, window: 60000 }, () => 'counted') });
	env.register('conn', { hit: live(ctx => ctx.user.limiter(ctx)) });
	let accepted = 0;
	for (let i = 0; i < 300; i++) {
		const client = connect('eve');
		if (await answer(client.call('conn/hit')) === 'counted') accepted++;
		client.disconnect();
	}
	expect(accepted).toBe(101);
	expect(_rateLimits.size).toBe(101);
	expect(await connect('bob').call('conn/hit')).toBe('counted');
	expect(await answer(connect('bob').call('conn/hit'))).toBe('RATE_LIMITED');
});

it.each([
	['has no prototype', () => Object.setPrototypeOf(() => 'ok', null)],
	['has a toString() of its own', () => Object.assign(() => 'ok', { toString() { throw new Error('no text'); } })],
	['is a proxy that answers nothing', () => new Proxy(() => 'ok', { get: () => undefined })]
])('takes a handler that %s', async (_, make) => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const handler = make();
	env.register('odd', { hit: live(ctx => limit(1, handler)(ctx)), save: live(ctx => once(handler)({ user: ctx.user, tenantId: null })) });
	const client = env.connect({ id: 'alice' });
	expect([await answer(client.call('odd/hit')), await answer(client.call('odd/hit')), await answer(client.call('odd/save'))]).toEqual(['ok', 'RATE_LIMITED', 'ok']);
});

it('keeps the budgets of a helper apart by window, however many windows it is used with', async () => {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { now: () => Date.now(), wallEpoch: () => Date.now() } });
	try {
		env.cleanup();
		env = createTestEnv();
		const helper = (points, window) => live(ctx => live.rateLimit({ points, window }, () => 'ok')(ctx));
		const windows = [50, 1000, 10000, 60000, 3600000, 90000000];
		env.register('any', { ...Object.fromEntries(windows.map((window, i) => ['w' + i, helper(1000, window)])), redeem: helper(3, 86400000) });
		const client = env.connect({ id: 'alice' });
		const call = async path => { const p = answer(client.call(path)); await vi.advanceTimersByTimeAsync(0); return p; };
		for (let i = 0; i < 5; i++) expect(await call('any/w' + i)).toBe('ok');
		let redeemed = 0;
		for (let round = 0; round < 5; round++) {
			for (let i = 0; i < 3; i++) if (await call('any/redeem') === 'ok') redeemed++;
			await vi.advanceTimersByTimeAsync(1100);
			await call('any/w0');
		}
		expect(redeemed).toBe(3);
		// About as long as the day, so it counts with it.
		expect(await call('any/w5')).toBe('ok');
		expect(await call('any/redeem')).toBe('RATE_LIMITED');
	} finally { vi.useRealTimers(); }
});

it('does not renew a budget when another route loads or a shorter window counts in it', async () => {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { now: () => Date.now(), wallEpoch: () => Date.now() } });
	try {
		env.cleanup();
		env = createTestEnv();
		let open;
		const spend = (points, window) => limit(points, () => 'ok', window);
		env.register('wait', { pay: live(async ctx => { const own = limit(1, () => 'paid'); await new Promise(resolve => { open = resolve; }); return own(ctx); }), long: live(ctx => spend(2, 60000)(ctx)), short: live(ctx => spend(1, 50)(ctx)), daily: live(ctx => limit(3, () => 'daily', moving--, 'daily')(ctx)), moving: live(ctx => limit(1, () => 'moved', moving--)(ctx)) });
		let moving = 60000;
		const client = env.connect({ id: 'alice' });
		const call = async path => { const p = answer(client.call(path)); await vi.advanceTimersByTimeAsync(0); return p; };
		for (let i = 0; i < 3; i++) __register('late/r' + i, Object.assign(async () => live(() => 1), { __lazy: true }));
		const paid = [];
		for (let i = 0; i < 3; i++) {
			const p = answer(client.call('wait/pay'));
			await vi.advanceTimersByTimeAsync(0);
			expect(await call('late/r' + i)).toBe(1);
			open();
			paid.push(await p);
		}
		expect(paid.filter(r => r === 'paid')).toHaveLength(1);
		expect([await call('wait/long'), await call('wait/long')]).toEqual(['ok', 'ok']);
		for (let i = 0; i < 5; i++) {
			await vi.advanceTimersByTimeAsync(1100);
			expect(await call('wait/short')).toBe('ok');
		}
		expect(await call('wait/long')).toBe('RATE_LIMITED');
		let counted = 0;
		for (let i = 0; i < 40; i++) if (await call('wait/moving') === 'moved') counted++;
		expect(counted).toBe(1);
		let daily = 0;
		for (let i = 0; i < 40; i++) if (await call('wait/daily') === 'daily') daily++;
		expect(daily).toBe(3);
	} finally { vi.useRealTimers(); }
});

it('keeps hooks apart from routes with a similar name', async () => {
	const ran = [];
	const room = live.stream('chat-room', async ctx => { await ctx.setAlarm(Date.now() + 5); return []; }, { onUnsubscribe: once(() => { ran.push('left'); return 'left'; }), alarm: { onAlarm: once(() => { ran.push('rang'); return 'rang'; }) } });
	env.register('chat', { room });
	env.register('chat/room', { alarm: live(audited(once(() => 'route'))), unsubscribe: live(audited(once(() => 'route'))) });
	setCronPlatform(env.platform);
	const alice = env.connect({ id: 'alice' }), bob = env.connect({ id: 'bob' });
	alice.subscribe('chat/room');
	await vi.waitFor(() => expect(ran).toEqual(['rang']));
	expect(await bob.call('chat/room/alarm')).toBe('route');
	expect(await bob.call('chat/room/unsubscribe')).toBe('route');
	alice.disconnect();
	await vi.waitFor(() => expect(ran).toEqual(['rang', 'left']));
});

it('shares results under a name, whatever route or context runs the wrapper', async () => {
	let charged = 0;
	const charge = once(() => ++charged, { name: 'charge' });
	const bare = fn => ctx => fn({ user: ctx.user, tenantId: ctx.tenantId, ws: ctx.ws });
	env.register('pay', { checkout: live(audited(charge)), retry: live(ctx => charge(ctx)), rebuilt: live(bare(charge)), own: once(() => 'own', { name: 'pay/plain' }), plain: once(() => 'plain') });
	const client = env.connect({ id: 'alice' });
	for (const name of ['checkout', 'retry', 'rebuilt']) expect(await client.call('pay/' + name)).toBe(1);
	for (const name of ['plain', 'own']) expect(await client.call('pay/' + name)).toBe(name);
	for (const name of ['', 'a b', 'x'.repeat(129), 'caf\u00e9', 7]) expect(() => live.idempotent({ name }, () => 1)).toThrow(/name must be/);
});

// What a second place does with a wrapper that has already run in the first one.
const seconds = {
	'behind another function': wrapper => ({ a: live(audited(wrapper)), b: live(wrapper.bind(null)) }),
	'as a helper of another handler': wrapper => ({ a: live(ctx => wrapper(ctx)), b: live(async ctx => wrapper(ctx)) }),
	'through the export of the first route': wrapper => { const a = live(audited(wrapper)); return { a, b: live(ctx => a(ctx)) }; },
	'with a context of its own': wrapper => ({ a: live(audited(wrapper)), b: live(ctx => wrapper({ user: ctx.user, tenantId: null })) }),
	'after a context of its own': wrapper => ({ a: live(ctx => wrapper({ user: ctx.user, tenantId: null })), b: live(audited(wrapper)) }),
	'in a guard': wrapper => ({ _guard: guard(async ctx => { await wrapper(ctx); }), a: live(() => 'secret'), b: live(() => 'secret') })
};
it.each(Object.keys(seconds).flatMap(place => [[place, 'the built-in store'], [place, 'a store of its own']]))('refuses a second route that runs a wrapper %s, with %s', async (place, kind) => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const stored = new Map();
	const store = kind === 'a store of its own' ? { async acquire(key) { return stored.has(key) ? { acquired: false, result: stored.get(key) } : { acquired: true, commit: async value => { stored.set(key, value); }, abort: async () => {} }; } } : undefined;
	for (const name of [undefined, 'pay']) {
		let paid = 0;
		const config = { keyFrom: () => 'order-1', name, ...(store && { store }) };
		const module = 'm' + String(name);
		env.register(module, seconds[place](live.idempotent(config, () => { paid++; return 'secret'; })));
		expect(await env.connect({ id: 'boss' }).call(module + '/a')).toBe('secret');
		const second = await answer(env.connect({ id: 'eve' }).call(module + '/b'));
		expect(second).toBe(name ? 'secret' : place === 'in a guard' ? 'FORBIDDEN' : 'INTERNAL_ERROR');
		expect(await env.connect({ id: 'boss' }).call(module + '/a')).toBe('secret');
		expect(paid).toBe(1);
	}
	const text = warn.mock.calls.map(call => String(call[0])).join('\n');
	expect(text.match(/"reason":"several-routes"/g)).toHaveLength(1);
	if (place === 'as a helper of another handler') expect(text).toContain("'mundefined/a' and 'mundefined/b' run the same wrapper. Set its name option");
});

it('refuses a route that runs the wrapper of a cron job or an unsubscribe hook', async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	setCronPlatform({ publish: () => true, connections: 1, subscribers: () => 1 });
	const ran = [];
	const nightly = once(() => { ran.push('nightly'); }), leave = once(() => { ran.push('left'); });
	__registerCron('jobs/nightly', live.cron('* * * * *', 'jobs', audited(nightly)));
	env.register('feed', { rows: live.stream('rows', () => [], { onUnsubscribe: leave }), again: live(ctx => nightly(ctx)), close: live(ctx => leave(ctx)) });
	await _tickCron();
	const alice = env.connect({ id: 'alice' }), bob = env.connect({ id: 'bob' });
	await alice.subscribe('feed/rows').waitFor(Array.isArray);
	alice.disconnect();
	await vi.waitFor(() => expect(ran).toEqual(['nightly', 'left']));
	for (const name of ['again', 'close']) expect(await answer(bob.call('feed/' + name))).toBe('INTERNAL_ERROR');
	expect(ran).toHaveLength(2);
});

it('lets another route take over a wrapper whose first route is gone', async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const wrapper = once(ctx => ctx.user.id), routes = () => ({ save: live(audited(wrapper)) });
	env.register('old', routes());
	expect(await env.connect({ id: 'alice' }).call('old/save')).toBe('alice');
	env.cleanup();
	env = createTestEnv();
	env.register('new', routes());
	expect(await env.connect({ id: 'bob' }).call('new/save')).toBe('bob');
	env.register('other', routes());
	expect(await answer(env.connect({ id: 'bob' }).call('other/save'))).toBe('INTERNAL_ERROR');
});

it('reports a wrapper that needs a name, once each', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const reasons = () => warn.mock.calls.map(([text]) => String(text)).filter(text => text.includes('idempotency.name.missing')).map(text => /"path":(.*?),"reason":"(.*?)"/.exec(text).slice(1).join(' '));
	const strict = once(audited(() => 'strict')), loose = once(audited(() => 'loose')), both = once(() => 'both'), named = once(() => 'named', { name: 'n' });
	const stored = [1, 2].map(() => once(audited(() => 'stored'), { store: { acquire: async () => ({ acquired: true, commit() {}, abort() {} }) } }));
	const rebuilt = once(() => 'rebuilt'), charge = once(() => 1, { keyFrom: () => 'charge' }), refund = once(() => 2, { keyFrom: () => 'refund' });
	env.register('shop', {
		alone: live(audited(once(() => 'alone'))),
		pick: live((ctx, who) => (who ? strict(ctx) : loose(ctx))),
		first: live(ctx => both(ctx)), second: live(ctx => both(ctx).catch(() => {})),
		n1: live(ctx => named(ctx)), n2: live(ctx => named(ctx)),
		each: live(ctx => once(() => 'each')(ctx)),
		context: live(ctx => rebuilt({ user: ctx.user })), again: live(ctx => once(() => 'again')({ user: ctx.user })),
		apart: live(async ctx => [await charge(ctx), await refund(ctx), await stored[0](ctx), await stored[1](ctx)])
	});
	const client = env.connect({ id: 'alice' });
	const twice = async (name, ...args) => { for (let i = 0; i < 2; i++) await client.call('shop/' + name, ...args); };
	const newest = once(() => 'newest');
	env.register('last', { a: live(ctx => newest(ctx)), b: live(ctx => newest(ctx)) });
	await client.call('last/a');
	for (let i = 0; i < 2; i++) expect(await answer(client.call('last/b'))).toBe('INTERNAL_ERROR');
	expect(reasons()).toEqual(['"last/b" several-routes']);
	warn.mockClear();
	// A reload brings a new wrapper for the same route.
	for (let i = 0; i < 2; i++) {
		env.register('dev', { a: live(audited(once(() => 'dev'))) });
		await client.call('dev/a');
	}
	await twice('alone');
	env.register('dev', { b: live(() => 1) });
	for (const name of ['alone', 'n1', 'n2', 'each', 'first', 'apart']) await twice(name);
	await twice('pick', true);
	expect(reasons()).toEqual([]);
	await twice('pick', false);
	await twice('second');
	await twice('context');
	await twice('again');
	await twice('pick', true);
	await twice('pick', false);
	await twice('pick', true);
	expect(reasons()).toEqual(['"shop/pick" several-wrappers', '"shop/second" several-routes', 'null no-route', 'null no-route', '"shop/pick" several-wrappers']);
});

it('remembers stored keys for the report only in development', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const reports = async mode => {
		vi.resetModules();
		vi.stubEnv('NODE_ENV', mode);
		warn.mockClear();
		const { live } = await import('../src/server.js');
		const { CALL_BORN, CALL_PATH } = await import('../src/server/registration.js');
		const { registry } = await import('../src/server/state.js');
		const two = ['a', 'b'].map(name => live.idempotent({ keyFrom: () => 'same' }, () => name));
		const ctx = route => ({ user: { id: 'alice' }, tenantId: null, [CALL_PATH]: route, [CALL_BORN]: Infinity });
		for (const run of two) await run(ctx('p/one'));
		registry.set('p/one', () => {});
		await two[0](ctx('p/two')).catch(() => {});
		return warn.mock.calls.map(([text]) => /"reason":"(.*?)"/.exec(String(text))?.[1]).filter(Boolean);
	};
	try {
		expect(await reports('development')).toEqual(['several-wrappers', 'several-routes']);
		expect(await reports('production')).toEqual(['several-routes']);
	} finally { vi.unstubAllEnvs(); vi.resetModules(); }
});

it('keeps derived streams apart when their sources change', async () => {
	let generation = 0;
	const totals = name => live.derived(() => ['source'], audited(live.idempotent({ keyFrom: () => 'g' + generation }, () => name + generation)));
	env.register('totals', { a: totals('a'), b: totals('b'), touch: live(ctx => { generation++; ctx.publish('source', 'set', generation); }) });
	const client = env.connect({ id: 'alice' });
	const a = client.subscribe('totals/a'), b = client.subscribe('totals/b');
	await vi.waitFor(() => expect([a.value, b.value]).toEqual(['a0', 'b0']));
	await client.call('totals/touch');
	await vi.waitFor(() => expect([a.value, b.value]).toEqual(['a1', 'b1']));
});

it('runs the unsubscribe hook of each stream', async () => {
	const left = [];
	let socket;
	const feed = name => live.stream('leave-' + name, ctx => { socket = ctx.ws; return []; }, { onUnsubscribe: once(() => { left.push(name); }) });
	env.register('leave', { a: feed('a'), b: feed('b'), c: feed('c'), d: feed('d'), e: feed('e'), f: feed('f'), g: feed('g') });
	const client = env.connect({ id: 'alice' });
	const streams = ['a', 'b', 'c', 'd', 'e'].map(name => client.subscribe('leave/' + name));
	await Promise.all(streams.map(stream => stream.waitFor(Array.isArray)));
	for (const name of ['d', 'e']) unsubscribe(socket, 'leave-' + name, { platform: env.platform });
	await vi.waitFor(() => expect(left.sort()).toEqual(['d', 'e']));
	client.disconnect();
	await vi.waitFor(() => expect(left.sort()).toEqual(['a', 'b', 'c', 'd', 'e']));
	// A socket that the application subscribed itself.
	const user = { id: 'bob' };
	let asked = 0;
	realtime({ tenant: () => { if (asked++) throw new Error('asked again'); return 'acme'; } });
	close({ getUserData: () => user }, { platform: env.platform, subscriptions: new Set(['leave-f', 'leave-g']) });
	await vi.waitFor(() => expect(left.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
});

it('runs the alarm of each stream', async () => {
	const rang = [];
	const feed = name => live.stream('alarm-' + name, async ctx => { await ctx.setAlarm(Date.now() + 5); return []; }, { alarm: { onAlarm: once(() => { rang.push(name); }) } });
	env.register('alarms', { a: feed('a'), b: feed('b') });
	setCronPlatform(env.platform);
	const client = env.connect({ id: 'alice' });
	client.subscribe('alarms/a');
	client.subscribe('alarms/b');
	await vi.waitFor(() => expect(rang.sort()).toEqual(['a', 'b']));
});
