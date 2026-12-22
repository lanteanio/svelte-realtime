import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createLock } from 'svelte-adapter-uws/plugins/lock';
import { createDistributedLock, LockAcquireTimeoutError, LockLostError } from 'svelte-adapter-uws-extensions/redis/lock';
import { mockRedisClient } from 'svelte-adapter-uws-extensions/testing';
import { live, LiveError, setCronPlatform, setOperationalEventSink } from '../src/server.js';
import { _resetTenantResolver, _setTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';

let env;
afterEach(() => {
	env?.cleanup();
	_resetTenantResolver();
});

/** A lock that grants every key at once and loses a lease on demand. */
function leases(...keys) {
	const held = Object.fromEntries(keys.map(key => [key, new AbortController()]));
	return {
		lock: { withLock: async (key, fn) => fn(held[key].signal) },
		lose: key => held[key].abort(new LockLostError(key))
	};
}
const deadlines = [{}, { maxExecutionMs: 30000 }];

it('provides a separate signal for each in-process holder and leaves a bypass untouched', async () => {
	const read = ctx => ctx.lockSignal;
	const local = live.lock('row', read);
	const first = await local({});
	expect(first).toBeInstanceOf(AbortSignal);
	expect(first.aborted).toBe(false);
	expect(await local({})).not.toBe(first);
	const bypass = live.lock(() => null, read);
	expect(await bypass({})).toBeUndefined();
	expect(await live.lock('row', bypass)({})).toBeInstanceOf(AbortSignal);
	// A custom lock may pass nothing, or a value of its own that is not a signal.
	for (const lease of [undefined, 'token', { aborted: true }]) {
		const custom = { withLock: async (_key, fn) => fn(lease) };
		const signal = await live.lock({ key: 'row', lock: custom }, read)({});
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(signal.aborted).toBe(false);
	}
});

it('builds no signal for a handler that does not read it', async () => {
	const { lock } = leases('outer', 'inner');
	const any = vi.spyOn(AbortSignal, 'any');
	try {
		const inner = read => live.lock({ key: 'inner', lock }, ctx => read && ctx.lockSignal.aborted);
		await live.lock({ key: 'outer', lock }, inner(false))({});
		expect(any).not.toHaveBeenCalled();
		expect(await live.lock({ key: 'outer', lock }, inner(true))({})).toBe(false);
		expect(any).toHaveBeenCalledOnce();
	} finally {
		any.mockRestore();
	}
});

it.each(deadlines)('covers the outer locks with the signal of a nested one with %j', async options => {
	const first = leases('outer', 'inner'), second = leases('outer', 'inner');
	const seen = [];
	const nest = ({ lock, lose }, lost) => live.lock({ key: 'outer', lock, ...options }, async held => {
		// The copy is a different object. The code still runs under the outer lock.
		await live.lock({ key: 'inner', lock, ...options }, inner => {
			const signal = inner.lockSignal;
			seen.push(signal.aborted);
			lose(lost);
			seen.push(signal.reason?.key, inner.lockSignal === signal);
		})({ ...held });
		seen.push(held.lockSignal.aborted, held.abortSignal.aborted);
		return 'settled';
	});
	env = createTestEnv();
	env.register('rows', { outer: nest(first, 'outer'), inner: nest(second, 'inner') });
	const client = env.connect({ id: 'm' });
	expect(await client.call('rows/outer')).toBe('settled');
	expect(seen.splice(0)).toEqual([false, 'outer', true, true, false]);
	expect(await client.call('rows/inner')).toBe('settled');
	expect(seen).toEqual([false, 'inner', true, false, false]);
});

it('does not start a call with a deadline once its outer lock is lost', async () => {
	const { lock, lose } = leases('outer');
	const handler = vi.fn();
	const inner = live.lock({ key: 'inner', maxExecutionMs: 30000 }, handler);
	const run = live.lock({ key: 'outer', lock }, ctx => { lose('outer'); return inner(ctx); });
	await expect(run({})).rejects.toMatchObject({ code: 'LOCK_LOST', key: 'outer' });
	expect(handler).not.toHaveBeenCalled();
});

it.each(deadlines)('keeps the context shared with the caller while a lock is held with %j', async options => {
	const deliver = vi.fn();
	const collector = [];
	const ctx = {
		user: { id: 'm' }, publish: deliver,
		batch(fn) {
			// The shape of the collector: it replaces publish on its own context.
			this.publish = (...args) => collector.push(args);
			try { return fn(this); } finally { this.publish = deliver; }
		},
		get who() { return this.user.id; }
	};
	const run = live.lock({ key: 'row', ...options }, held => {
		held.result = 'saved';
		held.user = { id: 'n' };
		held.batch(inner => {
			expect(inner.lockSignal).toBe(held.lockSignal);
			held.publish('row', 'updated');
			inner.publish('row', 'saved');
		});
		expect(held.lockSignal).toBeInstanceOf(AbortSignal);
		return held.who;
	});
	expect(await run(ctx)).toBe('n');
	expect(ctx.result).toBe('saved');
	expect(collector).toEqual([['row', 'updated'], ['row', 'saved']]);
	expect(deliver).not.toHaveBeenCalled();
	expect(ctx.lockSignal).toBeUndefined();
});

it.each(deadlines)('hands frozen and sealed objects to the handler unchanged with %j', async options => {
	class Box {
		#value = 42;
		result = null;
		read() { return this.#value; }
	}
	const frozen = Object.freeze(new Box()), sealed = Object.seal(new Box());
	const notes = new WeakMap([[frozen, 'frozen'], [sealed, 'sealed']]);
	const run = live.lock({ key: 'row', ...options }, held => {
		if (held !== frozen) held.result = 'saved';
		return [held.read(), notes.get(held), held.lockSignal];
	});
	expect(await run(frozen)).toEqual([42, 'frozen', undefined]);
	expect(await run(sealed)).toEqual([42, 'sealed', undefined]);
	expect(sealed.result).toBe('saved');
	const open = new Box();
	expect(await live.lock({ key: 'row', ...options }, held => [held === open, held.read(), Object.isFrozen(Object.freeze(held)), held.lockSignal])(open))
		.toEqual([true, 42, true, expect.any(AbortSignal)]);
	expect(open.lockSignal).toBeUndefined();
});

it.each(deadlines)('leaves an object that already has a lockSignal as it is with %j', async options => {
	const own = new AbortController().signal;
	for (const ctx of [
		{ lockSignal: own },
		Object.freeze({ lockSignal: own }),
		Object.defineProperty({}, 'lockSignal', { value: own }),
		Object.defineProperty({}, 'lockSignal', { get: () => own, configurable: true }),
		Object.create({ lockSignal: own })
	]) {
		const before = Object.getOwnPropertyDescriptors(ctx);
		expect(await live.lock({ key: 'row', ...options }, held => [held === ctx, held.lockSignal])(ctx)).toEqual([true, own]);
		expect(Object.getOwnPropertyDescriptors(ctx)).toEqual(before);
	}
});

it('adds nothing visible to a plain context', async () => {
	const plain = { x: 3 };
	const seen = await live.lock('row', held => [held === plain, structuredClone(held), { ...held }, Object.keys(held), JSON.stringify(held)])(plain);
	expect(seen).toStrictEqual([true, { x: 3 }, { x: 3 }, ['x'], '{"x":3}']);
	const child = await live.lock('row', held => Object.create(held).lockSignal)(plain);
	expect(child).toBeInstanceOf(AbortSignal);
	// An object whose traps refuse every question is still only passed on.
	const refuse = () => { throw new Error('refused'); };
	for (const handler of [{ has: refuse }, { defineProperty: refuse }]) {
		const proxy = new Proxy({}, handler);
		expect(await live.lock('row', held => held === proxy)(proxy)).toBe(true);
	}
	// An effect passes the event name where other handlers get their context.
	expect(await live.lock('row', event => event)('created')).toBe('created');
});

it('lets an application assign ctx.lockSignal like any other property', async () => {
	env = createTestEnv();
	const seen = [];
	const assign = live.lock('row', ctx => {
		ctx.lockSignal = 'mine';
		seen.push(ctx.lockSignal, Object.getOwnPropertyDescriptor(ctx, 'lockSignal'));
		delete ctx.lockSignal;
		seen.push(ctx.lockSignal instanceof AbortSignal);
	});
	env.register('rows', { assign });
	await env.connect({ id: 'm' }).call('rows/assign');
	const own = { value: 'mine', writable: true, enumerable: true, configurable: true };
	expect(seen.splice(0)).toEqual(['mine', own, true]);
	const plain = {};
	await live.lock('outer', ctx => { ctx.lockSignal = 'mine'; })(plain);
	expect(Object.getOwnPropertyDescriptor(plain, 'lockSignal')).toEqual(own);
	await live.lock('outer', ctx => assign(Object.create(ctx)))({});
	expect(seen).toEqual(['mine', own, true]);
});

it('gives locks held side by side on one context their own signals', async () => {
	const { lock, lose } = leases('a', 'b');
	const both = Promise.withResolvers();
	const signals = {};
	const take = key => live.lock({ key, lock }, async ctx => {
		signals[key] = ctx.lockSignal;
		if (signals.a && signals.b) both.resolve();
		await both.promise;
		if (key === 'a') lose('a');
		await Promise.resolve();
		return ctx.lockSignal.aborted;
	});
	const ctx = {};
	const results = await Promise.all([take('a')(ctx), take('b')(ctx)]);
	expect(results).toEqual([true, false]);
	expect([signals.a.aborted, signals.b.aborted]).toEqual([true, false]);
	expect(ctx.lockSignal).toBeUndefined();
});

it.each([
	['built-in', {}],
	['adapter', {}],
	['adapter', { maxExecutionMs: 30000 }]
])('keeps a call queued in the %s lock out of the locks of the holder before it with %j', async (kind, options) => {
	const { lock, lose } = leases('first', 'second');
	const gate = Promise.withResolvers();
	const queued = live.lock({ key: 'queue', ...(kind === 'adapter' && { lock: createLock() }), ...options }, async (ctx, key) => {
		if (key === 'first') await gate.promise;
		return ctx.lockSignal;
	});
	const ctx = {};
	const run = key => live.lock({ key, lock }, queued)(ctx, key);
	const calls = [run('first'), run('second')];
	gate.resolve();
	const [first, second] = await Promise.all(calls);
	lose('first');
	expect(first.reason?.key).toBe('first');
	expect(second.aborted).toBe(false);
	lose('second');
	expect(second.reason?.key).toBe('second');
});

it.each([false, true])('shows work a handler left running the signal of its own lock (throws=%j)', async fail => {
	const { lock, lose } = leases('outer', 'inner', 'other');
	const ctx = {};
	const settled = Promise.withResolvers(), released = Promise.withResolvers();
	const left = [];
	const inner = live.lock({ key: 'inner', lock }, async held => {
		left.push(settled.promise.then(() => held.lockSignal), released.promise.then(() => held.lockSignal));
		if (fail) throw new Error('failed');
	});
	await live.lock({ key: 'outer', lock }, async held => {
		const result = await inner(held).catch(error => error.message);
		expect(result).toBe(fail ? 'failed' : undefined);
		settled.resolve();
		const signal = await left[0];
		expect(signal).not.toBe(held.lockSignal);
		expect(signal.aborted).toBe(false);
		lose('outer');
		expect(signal.reason?.key).toBe('outer');
	})(ctx);
	await live.lock({ key: 'other', lock }, async held => {
		released.resolve();
		expect(await left[1]).toBe(await left[0]);
		expect(held.lockSignal.aborted).toBe(false);
	})(ctx);
});

it.skipIf(parseInt(process.versions.node) < 24)('stops a loop that polls the signal after the deadline has ended the handler', async () => {
	let polling;
	const run = live.lock({ key: 'poll', maxExecutionMs: 20 }, async ctx => {
		polling = (async () => {
			for (let polls = 0; polls < 200; polls++) {
				if (ctx.lockSignal?.aborted) return ctx.lockSignal.reason.code;
				await new Promise(resolve => setTimeout(resolve, 5));
			}
		})();
		const lost = new Promise((_, reject) => ctx.lockSignal.addEventListener('abort', () => reject(ctx.lockSignal.reason)));
		await Promise.all([polling, lost]);
	});
	await expect(run({})).rejects.toMatchObject({ code: 'LOCK_EXECUTION_TIMEOUT' });
	expect(await polling).toBe('LOCK_EXECUTION_TIMEOUT');
});

it('tells a nested call that is still running about an outer lock lost before both reads', async () => {
	const { lock, lose } = leases('outer');
	const over = Promise.withResolvers();
	let left;
	const inner = live.lock('inner', async ctx => { await over.promise; return ctx.lockSignal.reason?.key; });
	await live.lock({ key: 'outer', lock }, ctx => { left = inner(ctx); lose('outer'); })({});
	over.resolve();
	expect(await left).toBe('outer');
});

it('keeps the loss of an outer lock for first reads after the lock in between has ended too', async () => {
	const { lock, lose } = leases('outer', 'middle', 'inner');
	const over = Promise.withResolvers(), ended = Promise.withResolvers();
	const lost = ctx => ended.promise.then(() => ctx.lockSignal.reason?.key);
	const inner = live.lock({ key: 'inner', lock }, lost);
	let between, reads;
	const middle = live.lock({ key: 'middle', lock }, async ctx => {
		reads = Promise.all([inner(ctx), lost(ctx)]);
		await over.promise;
	});
	await live.lock({ key: 'outer', lock }, ctx => { between = middle(ctx); lose('outer'); })({});
	over.resolve();
	await between;
	ended.resolve();
	expect(await reads).toEqual(['outer', 'outer']);
});

it.each(deadlines)('keeps the lost lock of a publisher out of the work it triggers with %j', async options => {
	const { lock, lose } = leases('order');
	const ran = [];
	const own = (key, value) => live.lock({ key, ...options }, async ctx => {
		// An effect gets the event name here. The others get a context.
		if (typeof ctx === 'object') ctx.lockSignal.throwIfAborted();
		ran.push(key);
		return value;
	});
	env = createTestEnv();
	setCronPlatform(env.platform);
	env.register('shop', {
		mail: live.effect(['orders'], own('mail')),
		list: live.stream('list', own('list', []), { invalidateOn: 'orders' }),
		total: live.derived(() => ['orders'], own('total', 1), { topic: () => 'total' }),
		order: live.stream('order', live.lock({ key: 'order', lock }, async ctx => {
			lose('order');
			ctx.publish('orders', 'created', { id: 1 });
			await ctx.setAlarm(Date.now());
			await vi.waitFor(() => expect(ran.toSorted()).toEqual(['alarm', 'list', 'mail', 'total']));
			// The handler itself still runs under its lock.
			expect(ctx.lockSignal.reason?.key).toBe('order');
			return [];
		}), { alarm: { onAlarm: own('alarm') } })
	});
	const client = env.connect({ id: 'm' });
	const list = client.subscribe('shop/list'), total = client.subscribe('shop/total');
	await vi.waitFor(() => expect([list.value, total.value]).toEqual([[], 1]));
	ran.length = 0;
	const order = client.subscribe('shop/order');
	await vi.waitFor(() => expect(order.value).toEqual([]), { timeout: 3000 });
});

it('starts new work without the lost lock of a handler that has ended', async () => {
	const { lock, lose } = leases('order');
	const busy = Promise.withResolvers(), ended = Promise.withResolvers(), idle = Promise.withResolvers();
	const own = key => live.lock({ key, maxExecutionMs: 30000 }, ctx => ctx.lockSignal.aborted);
	const work = [], seen = [];
	env = createTestEnv();
	env.register('shop', {
		total: live.derived(() => ['orders'], ctx => { seen.push(ctx.lockSignal); return 1; }, { topic: () => 'total' }),
		order: live.lock({ key: 'order', lock }, ctx => {
			work.push(own('busy')(ctx), ended.promise.then(() => { ctx.publish('orders', 'created', {}); return own('later')(ctx); }));
			idle.promise.then(() => ctx.publish('orders', 'created', {}));
			lose('order');
		})
	});
	const client = env.connect({ id: 'm' }), total = client.subscribe('shop/total');
	await vi.waitFor(() => expect(total.value).toBe(1));
	const holder = live.lock('busy', () => busy.promise)({});
	await client.call('shop/order');
	ended.resolve();
	busy.resolve();
	expect(await Promise.all(work)).toEqual([false, false]);
	await vi.waitFor(() => expect(seen).toEqual([undefined, undefined]));
	await holder;
	// Now without any held lock.
	idle.resolve();
	await vi.waitFor(() => expect(seen).toEqual([undefined, undefined, undefined]));
});

it.skipIf(parseInt(process.versions.node) >= 24)('stops tracking async work while no lock is held', async () => {
	const scope = globalThis[Symbol.for('svelte-realtime.lock-scope')];
	const disable = vi.spyOn(scope, 'disable');
	try {
		const gate = Promise.withResolvers();
		const held = live.lock('held', () => gate.promise)({});
		await live.lock('other', () => {})({});
		await new Promise(setImmediate);
		expect(disable).not.toHaveBeenCalled();
		gate.resolve();
		await held;
		await new Promise(setImmediate);
		expect(disable).toHaveBeenCalledOnce();
		expect(await live.lock('again', ctx => ctx.lockSignal)({})).toBeInstanceOf(AbortSignal);
	} finally {
		disable.mockRestore();
	}
});

it('answers for the code that reads it, so a callback needs the signal its handler read', async () => {
	const { lock, lose } = leases('row');
	const events = new EventEmitter();
	const seen = [];
	const ready = Promise.withResolvers();
	env = createTestEnv();
	env.register('rows', { save: live.lock({ key: 'row', lock }, async ctx => {
		const signal = ctx.lockSignal;
		const lost = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
		events.on('tick', () => seen.push([signal.aborted, signal === ctx.lockSignal, ctx.lockSignal?.aborted]));
		ready.resolve();
		await lost;
		return signal.reason?.code;
	}) });
	const saved = env.connect({ id: 'm' }).call('rows/save');
	await ready.promise;
	events.emit('tick');
	await live.lock('other', () => events.emit('tick'))({});
	lose('row');
	events.emit('tick');
	expect(seen).toEqual([[false, false, undefined], [false, false, false], [true, false, undefined]]);
	expect(await saved).toBe('LOCK_LOST');
});

it.each(deadlines)('reads the signal on a frozen call context with %j', async options => {
	const { lock, lose } = leases('row');
	const save = live.lock({ key: 'row', lock, ...options }, held => {
		const { lockSignal } = held;
		lose('row');
		return [Object.isFrozen(held), Object.hasOwn(held, 'lockSignal'), lockSignal.reason?.code, held.abortSignal.aborted];
	});
	env = createTestEnv();
	env.register('rows', { save: live(async ctx => [...await save(Object.freeze(ctx)), ctx.lockSignal === undefined]) });
	expect(await env.connect({ id: 'm' }).call('rows/save')).toEqual([true, false, 'LOCK_LOST', false, true]);
});

it('shares held locks between two copies of the module', async () => {
	vi.resetModules();
	const { live: other } = await import('../src/server.js');
	expect(other).not.toBe(live);
	const { lock, lose } = leases('outer', 'row');
	const plain = {};
	const signal = await live.lock({ key: 'outer', lock }, other.lock('inner', held => held.lockSignal))(plain);
	lose('outer');
	expect(signal.reason?.key).toBe('outer');
	expect(plain.lockSignal).toBeUndefined();
	// The call context comes from one copy and the lock from the other.
	env = createTestEnv();
	env.register('rows', { save: other.lock({ key: 'row', lock }, ctx => {
		const { lockSignal } = ctx;
		lose('row');
		return [Object.hasOwn(ctx, 'lockSignal'), lockSignal.reason?.key];
	}) });
	expect(await env.connect({ id: 'm' }).call('rows/save')).toEqual([false, 'row']);
});

it.each(deadlines)('retracts the publishes of a failed batch inside a locked call with %j', async options => {
	env = createTestEnv();
	const after = [];
	live.middleware(async (ctx, next) => {
		try { return await next(); }
		finally { if (ctx.audit !== undefined) after.push([ctx.audit, ctx.lockSignal]); }
	});
	env.register('rows', {
		save: live.lock({ key: 'row', ...options }, async (ctx, fail) => {
			ctx.audit = fail ? 'failed' : 'saved';
			await ctx.batch(async () => {
				ctx.publish('rows', 'created', { id: 1 });
				await Promise.resolve();
				if (fail) throw new LiveError('CONFLICT', 'no');
			});
			return 'ok';
		}),
		list: live.stream('rows', async () => [], { merge: 'crud' })
	});
	const client = env.connect({ id: 'm' });
	const rows = client.subscribe('rows/list');
	await vi.waitFor(() => expect(rows.value).toEqual([]));
	await expect(client.call('rows/save', true)).rejects.toMatchObject({ code: 'CONFLICT' });
	expect(rows.events.filter(event => event.event === 'created')).toHaveLength(0);
	expect(await client.call('rows/save', false)).toBe('ok');
	await vi.waitFor(() => expect(rows.events.filter(event => event.event === 'created')).toHaveLength(1));
	expect(after).toEqual([['failed', undefined], ['saved', undefined]]);
});

it.skipIf(!process.env.REDIS_URL)('reports an expired Redis lease while the first handler is still running', async () => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const keyPrefix = 'live-lock-' + randomUUID() + ':';
	const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
	const lock = createDistributedLock(redis, { defaultTtlMs: 3000, heartbeatMs: 150 });
	const events = [];
	const ready = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const run = live.lock({ key: 'row', lock }, async (ctx, id) => {
		if (id === 'first') {
			ready.resolve(ctx.lockSignal);
			ctx.lockSignal?.addEventListener('abort', () => events.push('lost'), { once: true });
			await finish.promise;
		}
		events.push(id);
		return id;
	});
	env = createTestEnv();
	env.register('lease', { run });
	const pending = env.connect({ id: 'm' }).call('lease/run', 'first').catch(error => error);
	try {
		const signal = await ready.promise;
		expect(signal).toBeInstanceOf(AbortSignal);
		// Expire only this test's lease before its next heartbeat.
		expect(await redis.redis.pexpire(redis.key('lock:row'), 1)).toBe(1);
		await vi.waitFor(() => expect(signal.reason).toBeInstanceOf(LockLostError), { timeout: 5000 });
		await expect(env.connect({ id: 'n' }).call('lease/run', 'second')).resolves.toBe('second');
		expect(events).toEqual(['lost', 'second']);
		finish.resolve();
		expect(await pending).toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(events).toEqual(['lost', 'second', 'first']);
	} finally {
		finish.resolve();
		await pending;
		await redis.quit();
	}
}, 15000);

it.skipIf(!process.env.REDIS_URL).each([{}, { maxExecutionMs: 60000 }])('signals a holder cut off from Redis before a waiting call takes over with %j', async options => {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const keyPrefix = 'live-lock-' + randomUUID() + ':';
	const connect = () => createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
	const clients = [connect(), connect()];
	const events = [];
	const ready = Promise.withResolvers();
	const handler = async (ctx, id) => {
		events.push(id);
		if (id === 'second') return;
		ready.resolve();
		await new Promise(resolve => ctx.lockSignal.addEventListener('abort', resolve, { once: true }));
		events.push(ctx.lockSignal.reason.code);
	};
	env = createTestEnv();
	env.register('lease', Object.fromEntries(clients.map((redis, i) => ['worker' + i, live.lock({
		key: 'row', lock: createDistributedLock(redis, { defaultTtlMs: 1000, maxWaitMs: 10000 }), ...options
	}, handler)])));
	const first = env.connect({ id: 'm' }).call('lease/worker0', 'first').catch(error => error);
	try {
		await ready.promise;
		const second = env.connect({ id: 'n' }).call('lease/worker1', 'second');
		clients[0].redis.disconnect();
		await second;
		expect(events).toEqual(['first', 'LOCK_LOST', 'second']);
		expect(await first).toMatchObject({ code: 'INTERNAL_ERROR' });
	} finally {
		await first;
		await Promise.allSettled(clients.map(client => client.quit()));
	}
}, 20000);

it.each([
	{ maxWaitMs: 15 },
	{ maxWaitMs: 0, maxExecutionMs: 1 },
	{}
])('maps distributed acquisition timeouts on the wire with %j', async (options) => {
	const redis = mockRedisClient();
	const lock = createDistributedLock(redis, { maxWaitMs: 8, retryDelayMs: 2 });
	const handler = vi.fn();
	const events = [];
	const restore = setOperationalEventSink(event => events.push(event.event));
	try {
		// Hold the lease through the wait without a heartbeat or a Lua release.
		const key = redis.key('lock:private-tenant\0private-resource');
		await redis.redis.set(key, 'holder', 'PX', 60000);
		env = createTestEnv();
		_setTenantResolver(user => user.tenant);
		env.register('locks', { run: live.lock({ key: 'private-resource', lock, ...options }, handler) });
		const peer = env.connect({ id: 'alice', tenant: 'private-tenant' });
		const replies = [];
		peer.onMessage(frame => { if (frame.topic === '__rpc') replies.push(frame.data); });
		const error = await peer.call('locks/run').catch(err => err);
		expect(error.code).toBe('LOCK_TIMEOUT');
		if (options.maxWaitMs === undefined) {
			expect(error.message).toMatch(/^lock: timed out after \d+ms waiting for the lock$/);
			expect(error.params).toBeUndefined();
		} else {
			expect(error.message).toBe('lock: timed out after ' + options.maxWaitMs + 'ms waiting for the lock');
			expect(error.params).toEqual({ maxWaitMs: options.maxWaitMs });
		}
		expect(replies).toHaveLength(1);
		expect(JSON.stringify(replies)).not.toContain('private-');
		expect(handler).not.toHaveBeenCalled();
		expect(await redis.redis.get(key)).toBe('holder');
		expect(events).not.toContain('rpc.execution.non-live-error');
	} finally {
		restore();
		await redis.quit();
	}
});

it('keeps elapsed time separate from the configured wait and hides the distributed key', async () => {
	const timeout = new LockAcquireTimeoutError('private-resource', 51.8);
	const lock = { withLock: async () => { throw timeout; } };
	const run = live.lock({ key: 'private-resource', lock, maxWaitMs: 40 }, () => {});
	const error = await run({}).catch(err => err);
	expect(error).toBeInstanceOf(LiveError);
	expect(error).toMatchObject({
		code: 'LOCK_TIMEOUT', key: 'private-resource', maxWaitMs: 40,
		message: 'lock: timed out after 40ms waiting for the lock'
	});
	expect(error.params).toEqual({ maxWaitMs: 40 });
	const uncapped = live.lock({ key: 'private-resource', lock }, () => {});
	const elapsed = await uncapped({}).catch(err => err);
	expect(elapsed.message).toBe('lock: timed out after 52ms waiting for the lock');
	expect(elapsed).not.toHaveProperty('maxWaitMs');
	expect(elapsed.params).toBeUndefined();
});

it.each([{}, { maxExecutionMs: 1000 }])('preserves unrelated lock and handler errors with %j', async (options) => {
	const key = 'private-resource';
	for (const failure of [new Error('backend unavailable'), new LockLostError(key), new LiveError('LOCK_ACQUIRE_TIMEOUT', 'application error')]) {
		const lock = { withLock: async () => { throw failure; } };
		await expect(live.lock({ key, lock, ...options }, () => {})({})).rejects.toBe(failure);
	}
	const lock = { withLock: async (_key, fn) => fn() };
	const nested = new LockAcquireTimeoutError('inner', 23);
	await expect(live.lock({ key, lock, ...options }, async () => { throw nested; })({})).rejects.toBe(nested);
});
