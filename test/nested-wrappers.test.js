import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { live, _resetIdempotencyStore, _resetRateLimits } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _rateLimits } from '../src/server/state.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

/** @type {any} */ let env;
let now = 1_000_000;
beforeEach(() => { setRuntimeEnv({ clock: { now: () => now, wallEpoch: () => now } }); env = createTestEnv(); });
afterEach(() => { env.cleanup(); _resetIdempotencyStore(); _resetRateLimits(); resetRuntimeEnv(); });

function ownStore() {
	const kept = new Map(), asked = [];
	return {
		kept, asked,
		acquire: async key => {
			asked.push(key);
			if (kept.has(key)) return kept.get(key) === undefined ? { acquired: false, pending: true } : { acquired: false, result: kept.get(key) };
			kept.set(key, undefined);
			return { acquired: true, commit: async value => { kept.set(key, value); }, abort: async () => { kept.delete(key); } };
		}
	};
}
const audited = fn => (ctx, ...args) => fn(ctx, ...args);
const marked = fn => Object.assign(audited(fn), fn);
const answer = promise => promise.then(value => value, err => err.code);
const kinds = {
	rpc: { declare: fn => live(fn), inner: run => async () => run(), ask: (client, path) => client.call(path) },
	binary: { declare: fn => live.binary(fn), inner: run => async () => run(), ask: (client, path) => client.binary(path, new Uint8Array([1])) },
	upload: { declare: fn => fn, inner: run => live.upload(async () => run()), ask: (client, path) => client.upload(path, new Uint8Array([1])) },
	stream: {
		declare: fn => live.stream(ctx => 't/' + ctx.user.id, fn, { merge: 'set' }), inner: run => async () => run(),
		ask: async (client, path) => {
			const stream = client.subscribe(path);
			for (let i = 0; i < 100 && stream.value === undefined && !stream.error; i++) await new Promise(resolve => setTimeout(resolve, 1));
			if (stream.error) throw stream.error;
			return stream.value;
		}
	}
};
const forms = {
	'directly': (outer, inner, fn) => outer(inner(fn)),
	'with another wrapper between': (outer, inner, fn) => outer(live.lock('k', inner(fn))),
	'with an export between': (outer, inner, fn) => outer(live(inner(fn))),
	'with a proxy between': (outer, inner, fn) => outer(new Proxy(inner(fn), {})),
	'behind a copy with the marks': (outer, inner, fn) => marked(outer(inner(fn)))
};
const each = Object.keys(kinds).flatMap(kind => Object.keys(forms).map(form => [kind, form]))
	.filter(([kind, form]) => kind !== 'upload' || form !== 'behind a copy with the marks');

it.each(each)('counts a burst limit inside a long one apart: %s, %s', async (kind, form) => {
	const { declare, inner, ask } = kinds[kind];
	let runs = 0;
	const long = fn => live.rateLimit({ points: 4, window: 60_000 }, fn), burst = fn => live.rateLimit({ points: 1, window: 1_000 }, fn);
	env.register('chat', { send: declare(forms[form](long, burst, inner(() => ++runs))) });
	const client = env.connect({ id: 'alice' });
	expect(await answer(ask(client, 'chat/send'))).toBe(1);
	expect(await answer(ask(client, 'chat/send'))).toBe('RATE_LIMITED');
	now += 2_000;
	expect(await answer(ask(client, 'chat/send'))).toBe(2);
	now += 2_000;
	expect(await answer(ask(client, 'chat/send'))).toBe(3);
	now += 2_000;
	expect(await answer(ask(client, 'chat/send'))).toBe('RATE_LIMITED');
	expect(runs).toBe(3);
});

it.each(each.flatMap(row => ['in-process', 'own'].map(store => [...row, store])))('answers two idempotent wrappers with an equal key: %s, %s, %s store', async (kind, form, store) => {
	const { declare, inner, ask } = kinds[kind];
	const custom = store === 'own' ? ownStore() : undefined;
	let runs = 0;
	const once = fn => live.idempotent({ keyFrom: () => 'k', ...(custom && { store: custom }) }, fn);
	env.register('shop', { order: declare(forms[form](once, once, inner(() => ++runs))) });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) expect(await ask(client, 'shop/order')).toBe(1);
	expect(runs).toBe(1);
	if (custom) expect(custom.kept.size).toBe(2);
});

it('answers two idempotent wrappers with an equal key behind an application function', async () => {
	const store = ownStore();
	const once = fn => live.idempotent({ keyFrom: () => 'k', store }, fn);
	let runs = 0;
	env.register('shop', { order: live(audited(once(once(async () => ++runs)))) });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) expect(await client.call('shop/order')).toBe(1);
	expect(store.asked).toEqual(['rpc2::shop/order/:k:k', 'rpc2::shop/order///2:k:k', 'rpc2::shop/order/:k:k']);
});

it.each([['three', 'plain'], ['three', 'own'], ['two with one name', 'plain'], ['two stores', 'own']])('answers %s wrappers around each other, %s store', async (form, kind) => {
	const custom = kind === 'own' ? { store: ownStore() } : {};
	const once = (fn, config) => live.idempotent({ keyFrom: () => 'k', ...custom, ...config }, fn);
	let runs = 0;
	const run = async () => ++runs, second = ownStore();
	env.register('shop', { order: form === 'three' ? once(once(once(run))) : form === 'two stores' ? once(once(run, { store: second })) : once(once(run, { name: 'n' }), { name: 'n' }) });
	const client = env.connect({ id: 'alice' });
	for (let i = 0; i < 2; i++) expect(await client.call('shop/order')).toBe(1);
	// Another store has no slot to wait for, so its key stays plain.
	if (form === 'two stores') expect(second.asked).toEqual(custom.store.asked.slice(0, 1));
});

it.each(['a helper with the same name', 'the wrapper itself', 'the inner wrapper'].flatMap(who => [[who, 'k'], [who, 'inner']]))('shares the result with work that the handler starts and does not wait for: %s, inner key %s', async (who, key) => {
	let runs = 0;
	/** @type {Promise<any>[]} */ const background = [];
	const once = (fn, key = 'k') => live.idempotent({ keyFrom: () => key, name: 'n' }, fn);
	const helper = once(async () => 'helper ' + ++runs);
	const inner = once(async ctx => {
		const again = who === 'the wrapper itself' ? order : who === 'the inner wrapper' ? inner : helper;
		// One while the wrappers run, one long after.
		background.push(again(ctx), new Promise(resolve => setTimeout(resolve, 20)).then(() => again(ctx)));
		return 'order ' + ++runs;
	}, key);
	const order = once(inner);
	env.register('shop', { order });
	expect(await env.connect({ id: 'alice' }).call('shop/order')).toBe('order 1');
	expect(await Promise.all(background)).toEqual(['order 1', 'order 1']);
	expect(runs).toBe(1);
});

it('shares the result with another wrapper of the same handler that the handler starts', async () => {
	let runs = 0, background;
	const run = async ctx => { background ??= sibling(ctx); return ++runs; };
	const sibling = live.idempotent({ keyFrom: () => 'k', name: 'pay' }, run);
	env.register('shop', { order: live.idempotent({ keyFrom: () => 'k', name: 'pay' }, live.idempotent({ keyFrom: () => 'inner' }, run)) });
	expect(await env.connect({ id: 'alice' }).call('shop/order')).toBe(1);
	expect([await background, runs]).toEqual([1, 1]);
});

it('drops what an earlier round held when a job starts itself again from inside', async () => {
	const seen = [], rounds = 6;
	let last, release;
	const running = new Promise(resolve => { last = resolve; }), checked = new Promise(resolve => { release = resolve; });
	const round = ctx => {
		const store = ownStore(), once = fn => live.idempotent({ keyFrom: () => 'k', store, name: 'n' }, fn);
		seen.push(new WeakRef(store));
		return once(once(async () => {
			if (seen.length < rounds) return void setTimeout(() => round(ctx), 0);
			last();
			await checked;
		}))(ctx);
	};
	env.register('jobs', { start: live(ctx => { void round(ctx); }) });
	await env.connect({ id: 'alice' }).call('jobs/start');
	await running;
	setFlagsFromString('--expose_gc');
	const gc = runInNewContext('gc');
	await vi.waitFor(() => { gc(); expect(seen.slice(0, 2).map(ref => ref.deref())).toEqual([undefined, undefined]); });
	expect(seen.at(-1).deref()).toBeDefined();
	release();
});

it('keeps every stored key of a route that worked before', async () => {
	const store = ownStore();
	const once = (fn, key = 'k', config) => live.idempotent({ keyFrom: () => key, store, ...config }, fn);
	const shared = once(async () => 'shared');
	const wrapping = once(async () => 'wrapped'), counted = once(async () => 'counted');
	const limit = fn => live.rateLimit({ points: 9, window: 60_000 }, fn);
	env.register('shop', {
		one: once(async () => 1), two: once(once(async () => 2, 'inner')), named: once(once(async () => 3), 'k', { name: 'own' }),
		shared, around: once(shared, 'other'), after: live.lock('k', shared), behind: live(audited(wrapping)),
		proxied: new Proxy(once(once(async () => 4, 'inner')), {}), proxies: live.lock('k', new Proxy(shared, {})),
		limited: limit(limit(counted)), limitedToo: limit(limit(counted)),
		described: Object.defineProperties(audited(once(async () => 5)), Object.getOwnPropertyDescriptors(once(async () => 5))),
		inherited: live.lock('k', Object.setPrototypeOf(audited(once(async () => 6)), once(async () => 6))),
		last: live.lock('k', shared)
	});
	const client = env.connect({ id: 'alice' });
	for (const name of ['one', 'two', 'named', 'shared', 'around', 'after', 'behind', 'proxied', 'proxies', 'limited', 'limitedToo', 'described', 'inherited']) await client.call('shop/' + name);
	once(wrapping, 'late');
	await client.call('shop/behind');
	expect(store.asked).toEqual([
		'one:k:k', 'two:k:k', 'two:k:inner', 'own//', 'named:k:k', 'shared:k:k', 'around:k:other', 'around:k:k', 'after:k:k',
		'behind/:k:k', 'proxied:k:k', 'proxied:k:inner', 'shared:k:k', 'limited:k:k', 'limitedToo:k:k', 'described/:k:k', 'inherited/:k:k', 'behind/:k:k'
	].map(key => (key === 'own//' ? 'rpc2::own//:k:k' : 'rpc2::shop/' + key)));
});

it('numbers the budgets of a route from the outside in and keeps the first name', async () => {
	const limit = (points, fn, name) => live.rateLimit({ points, window: 1000, name }, fn), run = async () => 'ok';
	const shared = limit(5, run);
	env.register('shop', {
		limited: limit(5, run), burst: limit(6, limit(5, run)), plan: limit(6, limit(5, run), 'plan'), shared, around: limit(6, shared),
		proxied: limit(6, new Proxy(limit(5, run), {})), outer: new Proxy(limit(6, limit(5, run)), {}), copied: marked(limit(6, limit(5, run)))
	});
	const client = env.connect({ id: 'alice' });
	for (const name of ['limited', 'burst', 'plan', 'shared', 'around', 'proxied', 'outer']) expect(await client.call('shop/' + name)).toBe('ok');
	expect([..._rateLimits.keys()].map(key => key.split('\0')[0])).toEqual([
		'shop/limited', 'shop/burst', 'shop/burst//2', 'plan//', 'shop/plan', 'shop/shared', 'shop/around', 'shop/around//2',
		'shop/proxied', 'shop/proxied//2', 'shop/outer', 'shop/outer//2'
	]);
	expect(await client.call('shop/copied')).toBe('ok');
});

it('keeps one budget for a limit inside a named one and a handler that calls it', async () => {
	const inner = live.rateLimit({ points: 1, window: 60_000 }, async () => 'ok');
	env.register('shop', { plan: live.rateLimit({ points: 6, window: 60_000, name: 'plan' }, inner), relay: live(ctx => inner(ctx)) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/plan')).toBe('ok');
	expect(await answer(client.call('shop/relay'))).toBe('RATE_LIMITED');
});

it('counts limits apart that another copy of the library made', async () => {
	vi.resetModules();
	const { live: other } = await import('../src/server.js');
	const rule = points => ({ points, window: 60_000 });
	env.register('shop', { send: other.rateLimit(rule(9), other.rateLimit(rule(1), async () => 'ok')) });
	const client = env.connect({ id: 'alice' });
	expect(await client.call('shop/send')).toBe('ok');
	// The error class of the other copy is a stranger to this one.
	expect(await answer(client.call('shop/send'))).toBe('INTERNAL_ERROR');
});
