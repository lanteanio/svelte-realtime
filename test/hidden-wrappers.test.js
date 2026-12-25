import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, message, close, unsubscribe, __register, __directCall } from '../server.js';
import { connect } from './helpers/ws-client.js';

// An application function between a declaration and a wrapper, such as an audit
// decorator, hides the wrapper from registration.
const hide = {
	'a plain function': (fn) => (ctx, ...args) => fn(ctx, ...args),
	bind: (fn) => fn.bind(null),
	'Object.assign': (fn) => Object.assign((ctx, ...args) => fn(ctx, ...args), fn)
};
const audited = hide['a plain function'];

let server;
let ada;
let bob;
let seq = 0;

/** Register `routes` under a fresh module name and return a caller for them. */
function app(routes) {
	const name = 'app' + (++seq);
	for (const [key, fn] of Object.entries(routes)) __register(name + '/' + key, fn);
	return async (client, key, ...args) => {
		const answer = await client.call(name + '/' + key, args);
		return answer.ok ? answer.data : answer.code;
	};
}

/** An idempotency store that records its keys and never waits, like the Redis one. */
function recordingStore() {
	const keys = [];
	const values = new Map();
	return {
		keys,
		held: () => [...values.values()].filter((v) => v === 'held').length,
		async acquire(key) {
			keys.push(key);
			if (values.get(key) === 'held') return { pending: true };
			if (values.has(key)) return { result: values.get(key).value };
			values.set(key, 'held');
			return {
				acquired: true,
				async commit(value) { values.set(key, { value }); },
				async abort() { values.delete(key); }
			};
		}
	};
}

beforeAll(async () => {
	server = await createTestServer({
		handler: { upgrade: ({ url }) => ({ id: url.split('=')[1] }), message, close, unsubscribe }
	});
	ada = await connect(server.url, '/ws?as=ada');
	bob = await connect(server.url, '/ws?as=bob');
});
afterAll(async () => {
	await ada.close();
	await bob.close();
	await server.close();
});

for (const [name, wrap] of Object.entries(hide)) {
	describe('a wrapper behind ' + name, () => {
		it('keeps the stored results of two routes apart', async () => {
			const byRequest = { keyFrom: (ctx, input) => input.requestId };
			const answer = (kind) => async (ctx) => kind + ' for ' + ctx.user.id;
			const call = app({
				create: live(wrap(live.idempotent(byRequest, answer('create')))),
				pay: live(wrap(live.idempotent(byRequest, answer('pay'))))
			});
			expect(await call(ada, 'create', { requestId: 'r1' })).toBe('create for ada');
			expect(await call(bob, 'pay', { requestId: 'r1' })).toBe('pay for bob');
			expect(await call(ada, 'create', { requestId: 'r1' })).toBe('create for ada');
			expect(await call(ada, 'pay', { requestId: 'r1' })).toBe('pay for bob');
		});

		it('keeps the budgets of two routes apart', async () => {
			const ok = () => async () => 'ok';
			const call = app({
				redeem: live(wrap(live.rateLimit({ points: 3, window: 60000 }, ok()))),
				search: live(wrap(live.rateLimit({ points: 100, window: 10 }, ok())))
			});
			const answers = [];
			for (let round = 0; round < 4; round++) {
				for (let i = 0; i < 2; i++) answers.push(await call(ada, 'redeem'));
				await new Promise((resolve) => setTimeout(resolve, 30));
				expect(await call(ada, 'search')).toBe('ok');
			}
			expect(answers.filter((a) => a === 'ok')).toHaveLength(3);
			expect(await call(bob, 'redeem')).toBe('ok');
		});
	});
}

describe('one wrapper that several routes call', () => {
	it('runs once per key, also when the routes are called at the same time', async () => {
		let charges = 0;
		const charge = live.idempotent({ keyFrom: (ctx, order) => 'charge:' + order }, async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return ++charges;
		});
		const call = app({
			checkout: live(async (ctx, order) => 'checkout ' + await charge(ctx, order)),
			retry: live(async (ctx, order) => 'retry ' + await charge(ctx, order)),
			audit: live(async (ctx, order) => 'audit ' + await charge(ctx, order))
		});
		expect(await call(ada, 'checkout', 'o1')).toBe('checkout 1');
		expect(await call(ada, 'retry', 'o1')).toBe('retry 1');
		expect((await Promise.all([call(ada, 'retry', 'o2'), call(ada, 'checkout', 'o2'), call(bob, 'retry', 'o2')])).sort())
			.toEqual(['checkout 2', 'retry 2', 'retry 2']);
		expect(charges).toBe(2);
		// A third route joins while the other two are at it.
		expect((await Promise.all([call(ada, 'retry', 'o3'), call(bob, 'audit', 'o3'), call(ada, 'checkout', 'o3'), call(bob, 'audit', 'o3')])).sort())
			.toEqual(['audit 3', 'audit 3', 'checkout 3', 'retry 3']);
		expect(await call(ada, 'audit', 'o1')).toBe('audit 1');
		expect(charges).toBe(3);
	});

	it('keeps one budget', async () => {
		const limited = live.rateLimit({ points: 2, window: 60000 }, () => {});
		const step = async (ctx) => { await limited(ctx); return 'ok'; };
		const call = app({ a: live(async (ctx) => step(ctx)), b: live(async (ctx) => step(ctx)) });
		expect([await call(ada, 'a'), await call(ada, 'b'), await call(ada, 'a'), await call(ada, 'b')])
			.toEqual(['ok', 'ok', 'RATE_LIMITED', 'RATE_LIMITED']);
	});

	it('lets go of every slot when the call is refused or fails', async () => {
		const store = recordingStore();
		let fail = true;
		const step = live.idempotent({ store, keyFrom: () => 'k' }, async () => {
			if (fail) throw new Error('down');
			return 'done';
		});
		const call = app({ a: live(async (ctx) => step(ctx)), b: live(async (ctx) => step(ctx)) });
		expect(await call(ada, 'a')).toBe('INTERNAL_ERROR');
		expect(await call(ada, 'b')).toBe('INTERNAL_ERROR');
		expect(store.held()).toBe(0);
		fail = false;
		expect(await call(ada, 'b')).toBe('done');
		expect(await call(ada, 'a')).toBe('done');
		expect(store.held()).toBe(0);
	});
});

describe('names of stored results', () => {
	it('stay as they are for a wrapper that registration reaches', async () => {
		const store = recordingStore();
		const config = { store, keyFrom: () => 'k' };
		__register('named/direct', live.idempotent(config, async () => 1));
		__register('named/nested', live.rateLimit({ points: 9, window: 1000 }, live.idempotent(config, async () => 1)));
		__register('named/hidden', live(audited(live.idempotent(config, async () => 1))));
		for (const path of ['direct', 'nested', 'hidden']) await ada.call('named/' + path);
		expect(store.keys).toEqual(['rpc:named/direct:k', 'rpc:named/nested:k', 'rpc:~named/hidden:k']);
	});

	it('stay plain for work without a route, and a client key cannot name another slot', async () => {
		const store = recordingStore();
		const step = live.idempotent({ store, keyFrom: (ctx, key) => key }, async (ctx) => 'for ' + (ctx.user?.id ?? 'cron'));
		__register('named/secret', live.idempotent({ store, keyFrom: () => 'k' }, async () => 'secret'));
		__register('named/step', live(async (ctx, key) => step(ctx, key)));
		expect(await step({ user: null }, 'day-1')).toBe('for cron');
		expect((await ada.call('named/step', ['day-1'])).data).toBe('for cron');
		expect((await ada.call('named/secret')).data).toBe('secret');
		expect((await ada.call('named/step', ['rpc:named/secret:k'])).data).toBe('for ada');
		expect(store.keys.slice(0, 3)).toEqual(['day-1', 'day-1', 'rpc:named/secret:k']);
		expect(store.keys.at(-1)).toBe('rpc:~named/step:rpc:named/secret:k');
	});

	it('let a hidden wrapper run inside a registered one', async () => {
		const config = { keyFrom: () => 'k' };
		const call = app({ save: live.idempotent(config, audited(live.idempotent(config, async () => 'saved'))) });
		expect(await call(ada, 'save')).toBe('saved');
		expect(await call(ada, 'save')).toBe('saved');
	});
});

describe('a wrapper made anew for each call', () => {
	it('counts and remembers across calls', async () => {
		let runs = 0;
		const call = app({
			limited: live((ctx) => live.rateLimit({ points: ctx.user.id === 'ada' ? 2 : 1, window: 60000 }, async () => 'ok')(ctx)),
			once: live((ctx) => live.idempotent({ keyFrom: () => 'k' }, async () => ++runs)(ctx))
		});
		expect([await call(ada, 'limited'), await call(ada, 'limited'), await call(ada, 'limited')]).toEqual(['ok', 'ok', 'RATE_LIMITED']);
		expect([await call(bob, 'limited'), await call(bob, 'limited')]).toEqual(['ok', 'RATE_LIMITED']);
		expect([await call(ada, 'once'), await call(ada, 'once')]).toEqual([1, 1]);
	});
});

describe('other ways to reach a hidden wrapper', () => {
	it('a stream and .load() use the route too', async () => {
		const store = recordingStore();
		const rows = (name) => live.stream(name, audited(live.idempotent({ store, keyFrom: () => 'k' }, async () => [name])), { merge: 'latest' });
		__register('lists/a', rows('la'));
		__register('lists/b', rows('lb'));
		expect((await ada.subscribe('lists/a')).data).toEqual(['la']);
		expect(await __directCall('lists/b', [], server.platform, { user: { id: 'ada' } })).toEqual(['lb']);
		expect(store.keys).toEqual(['rpc:~lists/a:k', 'rpc:~lists/b:k']);
	});
});
