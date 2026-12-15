import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createDistributedLock, LockAcquireTimeoutError, LockLostError } from 'svelte-adapter-uws-extensions/redis/lock';
import { mockRedisClient } from 'svelte-adapter-uws-extensions/testing';
import { live, LiveError, setOperationalEventSink } from '../src/server.js';
import { _resetTenantResolver, _setTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';

let env;
afterEach(() => {
	env?.cleanup();
	_resetTenantResolver();
});

it('provides a separate signal for each in-process holder and leaves a bypass untouched', async () => {
	const read = ctx => ctx.lockSignal;
	const local = live.lock('row', read);
	const first = await local({});
	expect(first).toBeInstanceOf(AbortSignal);
	expect(first.aborted).toBe(false);
	expect(await local({})).not.toBe(first);
	expect(await live.lock(() => null, read)({})).toBeUndefined();
	const legacy = { withLock: async (_key, fn) => fn() };
	expect(await live.lock({ key: 'row', lock: legacy }, read)({})).toBeInstanceOf(AbortSignal);
});

it.each([{}, { maxExecutionMs: 30000 }])('combines lease loss and nested lock cancellation with %j', async options => {
	const lease = new AbortController();
	const lock = { withLock: async (_key, fn) => fn(lease.signal) };
	const call = new AbortController();
	const outer = new AbortController();
	const ctx = { lockSignal: outer.signal, abortSignal: call.signal };
	const loss = new LockLostError('row');
	const run = live.lock({ key: 'row', lock, ...options }, live.lock('inner', async held => {
		expect(held.lockSignal.aborted).toBe(false);
		lease.abort(loss);
		expect(held.lockSignal.reason).toBe(loss);
		expect(held.abortSignal).toBe(call.signal);
		return 'settled';
	}));
	await expect(run(ctx)).resolves.toBe('settled');
	expect(outer.signal.aborted).toBe(false);
	expect(call.signal.aborted).toBe(false);
	const nested = live.lock('outer', live.lock('inner', inner => inner.lockSignal));
	const signal = await nested(ctx);
	outer.abort(loss);
	expect(signal.reason).toBe(loss);
});

it.each([{}, { maxExecutionMs: 30000 }])('keeps the context shared with the caller while a lock is held with %j', async options => {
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
		expect('lockSignal' in held).toBe(true);
		return held.who;
	});
	expect(await run(ctx)).toBe('n');
	expect(ctx.result).toBe('saved');
	expect(collector).toEqual([['row', 'updated'], ['row', 'saved']]);
	expect(deliver).not.toHaveBeenCalled();
	expect('lockSignal' in ctx).toBe(false);
	const frozen = Object.freeze({ user: ctx.user });
	expect(await live.lock({ key: 'row', ...options }, held => ({ user: held.user, signal: held.lockSignal }))(frozen))
		.toEqual({ user: ctx.user, signal: expect.any(AbortSignal) });
});

it('preserves private fields, Object.freeze/seal, and structuredClone on direct live.lock contexts', async () => {
	class PrivateBox {
		#v;
		constructor(v) { this.#v = v; }
		read() { return this.#v; }
	}
	const box = new PrivateBox(42);
	const readLocked = live.lock('priv', ctx => {
		expect(ctx).toBe(box);
		expect(ctx.lockSignal).toBeInstanceOf(AbortSignal);
		return ctx.read();
	});
	expect(await readLocked(box)).toBe(42);

	const toFreeze = { x: 1 };
	expect(await live.lock('freeze-in-handler', ctx => {
		Object.freeze(ctx);
		return [Object.isFrozen(ctx), ctx.x, ctx.lockSignal instanceof AbortSignal];
	})(toFreeze)).toEqual([true, 1, true]);
	expect(toFreeze.lockSignal).toBeUndefined();

	const toSeal = { x: 2 };
	expect(await live.lock('seal-in-handler', ctx => {
		Object.seal(ctx);
		return [Object.isSealed(ctx), ctx.x, ctx.lockSignal instanceof AbortSignal];
	})(toSeal)).toEqual([true, 2, true]);

	const plain = { x: 3 };
	expect(await live.lock('clone-in-handler', ctx => structuredClone(ctx))(plain)).toEqual({ x: 3 });

	// Child object inheriting from a locked ctx must not recurse infinitely on lockSignal.
	const parent = { x: 4 };
	expect(await live.lock('child-proto', ctx => {
		const child = Object.create(ctx);
		return child.lockSignal instanceof AbortSignal;
	})(parent)).toBe(true);

	// Sealing a ctx with a writable own lockSignal preserves post-lock writes.
	const outerA = new AbortController();
	const outerB = new AbortController();
	const sealedOwn = { lockSignal: outerA.signal };
	await live.lock('seal-own', ctx => { Object.seal(ctx); })(sealedOwn);
	expect(sealedOwn.lockSignal).toBe(outerA.signal);
	sealedOwn.lockSignal = outerB.signal;
	expect(sealedOwn.lockSignal).toBe(outerB.signal);

	// Deleting or redefining lockSignal inside a handler does not break nested locks
	// or clobber a handler-defined lockSignal on exit.
	const innerLock = live.lock('nested-after-delete', ctx => ctx.lockSignal instanceof AbortSignal);
	const mutated = {};
	expect(await live.lock('delete-then-nest', async ctx => {
		delete ctx.lockSignal;
		const nestedOk = await innerLock(ctx);
		Object.defineProperty(ctx, 'lockSignal', { value: 'custom', configurable: true, enumerable: true, writable: true });
		return nestedOk;
	})(mutated)).toBe(true);
	expect(mutated.lockSignal).toBe('custom');

	// Concurrent locks on a non-configurable writable lockSignal stay isolated and never leak.
	const leases = { a: new AbortController(), b: new AbortController() };
	const lock = { withLock: async (key, fn) => fn(leases[key].signal) };
	const both = Promise.withResolvers();
	const seen = {};
	const take = key => live.lock({ key, lock }, async ctx => {
		seen[key] = ctx.lockSignal;
		if (seen.a && seen.b) both.resolve();
		await both.promise;
		if (key === 'a') leases.a.abort(new LockLostError('a'));
		await Promise.resolve();
		return ctx.lockSignal.aborted;
	});
	const sealedNc = Object.seal({ lockSignal: undefined });
	expect(await Promise.all([take('a')(sealedNc), take('b')(sealedNc)])).toEqual([true, false]);
	expect(sealedNc.lockSignal).toBeUndefined();
});

it('gives locks held side by side on one context their own signals', async () => {
	const leases = { a: new AbortController(), b: new AbortController() };
	const lock = { withLock: async (key, fn) => fn(leases[key].signal) };
	const both = Promise.withResolvers();
	const signals = {};
	const take = key => live.lock({ key, lock }, async ctx => {
		signals[key] = ctx.lockSignal;
		if (signals.a && signals.b) both.resolve();
		await both.promise;
		if (key === 'a') leases.a.abort(new LockLostError('a'));
		await Promise.resolve();
		return ctx.lockSignal.aborted;
	});
	const ctx = {};
	const results = await Promise.all([take('a')(ctx), take('b')(ctx)]);
	expect(results).toEqual([true, false]);
	expect([signals.a.aborted, signals.b.aborted]).toEqual([true, false]);
	expect('lockSignal' in ctx).toBe(false);
});

it.each([{}, { maxExecutionMs: 30000 }])('retracts the publishes of a failed batch inside a locked call with %j', async options => {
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

it('preserves prototype and non-enumerable properties on a frozen context', async () => {
	class CustomCtx {
		constructor() {
			this.visible = 1;
			Object.defineProperty(this, 'hidden', { value: 2, enumerable: false, configurable: true });
		}
		helper() { return this.visible + this.hidden; }
	}
	const frozen = Object.freeze(new CustomCtx());
	const run = live.lock('frozen-key', async (ctx) => ({
		isInstance: ctx instanceof CustomCtx,
		hasHidden: 'hidden' in ctx,
		sum: ctx.helper(),
		hasSignal: ctx.lockSignal instanceof AbortSignal
	}));
	expect(await run(frozen)).toEqual({ isInstance: true, hasHidden: true, sum: 3, hasSignal: true });
});

it.each([{}, { maxExecutionMs: 5000 }])('supports frozen contexts that already carry lockSignal and batch (%j)', async (options) => {
	const outer = new AbortController();
	const frozen = Object.freeze({
		tag: 'ok',
		lockSignal: outer.signal,
		batch(fn) { return typeof fn === 'function' ? fn(this) : fn; }
	});
	const inner = live.lock({ key: 'frozen-inner', ...options }, async (ctx) => {
		const spread = { ...ctx };
		const desc = Object.getOwnPropertyDescriptor(ctx, 'lockSignal');
		const batched = ctx.batch((bctx) => ({
			tag: bctx.tag,
			sameSignal: bctx.lockSignal === ctx.lockSignal,
			aborted: bctx.lockSignal.aborted
		}));
		return {
			spreadTag: spread.tag,
			descConfigurable: desc?.configurable,
			hasSignal: ctx.lockSignal instanceof AbortSignal,
			batched
		};
	});
	const outerLock = live.lock({ key: 'frozen-outer', ...options }, (ctx) => inner(ctx));
	const res = await outerLock(frozen);
	expect(res).toEqual({
		spreadTag: 'ok',
		descConfigurable: true,
		hasSignal: true,
		batched: { tag: 'ok', sameSignal: true, aborted: false }
	});
});

it('handles non-configurable writable lockSignal and reflects dynamic mutations on mirrored extensible contexts', async () => {
	const ctx1 = { base: 1 };
	Object.defineProperty(ctx1, 'lockSignal', { value: undefined, writable: true, enumerable: true, configurable: false });
	const res1 = await live.lock('nc-writable', (held) => ({ ...held }))(ctx1);
	expect(res1.base).toBe(1);
	expect(res1.lockSignal).toBeInstanceOf(AbortSignal);

	const ctx2 = { a: 1 };
	Object.defineProperty(ctx2, 'batch', { value: fn => fn(ctx2), writable: false, enumerable: true, configurable: false });
	const res2 = await live.lock('nc-batch-extensible', (held) => {
		held.added = 2;
		const desc = Object.getOwnPropertyDescriptor(held, 'added');
		const spread = { ...held };
		delete held.added;
		const afterDelete = 'added' in held;
		const definedConfig = Reflect.defineProperty(held, 'dyn', { value: 7, configurable: true, enumerable: true, writable: true });
		const setReadOnly = Reflect.set(held, 'batch', () => {});
		return {
			spread,
			descValue: desc?.value,
			afterDelete,
			definedConfig,
			dynOnHeld: held.dyn,
			dynOnCtx: ctx2.dyn,
			afterSpreadKeys: Object.keys({ ...held }),
			setReadOnly
		};
	})(ctx2);
	expect(res2.spread.a).toBe(1);
	expect(res2.spread.added).toBe(2);
	expect(res2.descValue).toBe(2);
	expect(res2.afterDelete).toBe(false);
	expect('added' in ctx2).toBe(false);
	expect(res2.definedConfig).toBe(true);
	expect(res2.dynOnHeld).toBe(7);
	expect(res2.dynOnCtx).toBe(7);
	expect(res2.afterSpreadKeys).toContain('dyn');
	expect(res2.setReadOnly).toBe(false);

	const frozen = Object.freeze({ tag: 'frozen' });
	const res3 = await live.lock('frozen-define', (held) => {
		const defNonConfig = Reflect.defineProperty(held, 'x', { value: 1 });
		const defConfig = Reflect.defineProperty(held, 'y', { value: 2, configurable: true });
		const setRes = Reflect.set(held, 'tag', 'mutated');
		return { defNonConfig, defConfig, setRes, spread: { ...held } };
	})(frozen);
	expect(res3.defNonConfig).toBe(false);
	expect(res3.defConfig).toBe(false);
	expect(res3.setRes).toBe(false);
	expect(res3.spread.tag).toBe('frozen');
});
