import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { live, guard, LiveError, pipe, __directCall, _clearCron, _tickCron, _resetRateLimits, setCronPlatform } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { _generateRegistry } from '../src/vite/codegen-registry.js';

afterEach(() => {
	_clearCron();
	setCronPlatform(null);
});

it('preserves wrapper metadata and a scoped loader consumes admission once', async () => {
	const env = createTestEnv();
	try {
		const allow = vi.fn(() => true);
		const loader = live(live.scoped(allow, async () => []));
		const current = live.deprecate(live.volatile(() => 42), { use: 'latest' });
		const copy = live(current);
		expect(copy.__deprecated).toEqual({ use: 'latest' });
		expect(copy.__volatileRpc).toBe(true);
		expect(copy()).toBe(42);
		env.register('feed', { rows: live.stream('rows', loader) });
		const rows = env.connect({ id: 'user' }).subscribe('feed/rows');
		await rows.waitFor(Array.isArray);
		expect(allow).toHaveBeenCalledOnce();
	} finally { env.cleanup(); }
});

it('keeps the binary size limit and transport local to each export', async () => {
	const env = createTestEnv();
	try {
		const size = (ctx, bytes) => bytes.byteLength;
		const small = live.binary(size, { maxSize: 10 });
		const large = live.binary(size, { maxSize: 99999 });
		const plain = live(size);
		env.register('data', { small, large, plain });
		const client = env.connect({ id: 'user' });
		const bytes = new Uint8Array(100);
		await expect(client.binary('data/small', bytes)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
		await expect(client.binary('data/large', bytes)).resolves.toBe(100);
		expect(plain.__isBinary).toBeUndefined();
		expect(size.__isBinary).toBeUndefined();
	} finally { env.cleanup(); }
});

it.each([
	['direct', handler => handler],
	['scoped', handler => live.scoped(() => true, handler)]
])('gives each %s export its own idempotency key and rate limit scope', async (kind, wrap) => {
	const env = createTestEnv();
	try {
		let runs = 0;
		const operation = live.idempotent({ keyFrom: () => 'same' }, () => ++runs);
		const limited = wrap(live.rateLimit({ points: 2, window: 60000 }, operation));
		env.register(kind, { first: live(limited), second: live(limited), third: live(operation) });
		const client = env.connect({ id: 'member' });
		expect(await client.call(kind + '/first')).toBe(1);
		expect(await client.call(kind + '/second')).toBe(2);
		expect(await client.call(kind + '/third')).toBe(3);
		expect(await client.call(kind + '/first')).toBe(1);
		await expect(client.call(kind + '/first')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(await client.call(kind + '/second')).toBe(2);
	} finally { env.cleanup(); }
});

it('keeps the original call path while an outer wrapper awaits through a reload', async () => {
	const env = createTestEnv();
	const ready = Promise.withResolvers();
	const release = Promise.withResolvers();
	try {
		const operation = live.idempotent({ keyFrom: () => 'same' }, ctx => !!ctx.user.wait);
		const shared = live.scoped(async ctx => {
			if (ctx.user.wait) { ready.resolve(); await release.promise; }
			return true;
		}, operation);
		env.register('reload', { first: live(shared), second: live(shared) });
		const pending = env.connect({ id: 'm', wait: true }).call('reload/first');
		await ready.promise;
		env.register('reload', { first: live(() => 'new') });
		release.resolve();
		await expect(pending).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		await expect(env.connect({ id: 'm' }).call('reload/second')).resolves.toBe(false);
	} finally { release.resolve(); env.cleanup(); }
});

it('serves a stream, a derived stream and a room passed through live() unchanged', async () => {
	const env = createTestEnv();
	try {
		const loader = async () => [1];
		const rows = live.stream('rows', loader);
		const totals = live.derived(id => ['source:' + id], async (ctx, id) => id);
		const board = live.room({ topic: (ctx, id) => 'board:' + id, init: loader });
		expect(live(rows)).toBe(rows);
		expect(live(totals)).toBe(totals);
		expect(live(board)).toBe(board);
		env.register('page', { rows, totals, board });
		const client = env.connect({ id: 'user' });
		await expect(client.subscribe('page/rows').waitFor(Array.isArray)).resolves.toEqual([1]);
		await expect(client.subscribe('page/totals', 'a').waitFor(value => value === 'a')).resolves.toBe('a');
		await expect(client.subscribe('page/board/__data', '1').waitFor(Array.isArray)).resolves.toEqual([1]);
	} finally { env.cleanup(); }
});

it('shares application properties between the handler and its export', async () => {
	const env = createTestEnv();
	try {
		const save = async () => ++save.calls;
		save.calls = 0;
		const exported = live(save);
		const spy = vi.fn(() => 'spied');
		const spied = live(spy);
		env.register('props', { exported, spied });
		const client = env.connect({ id: 'user' });
		await client.call('props/exported');
		expect(exported.calls).toBe(1);
		exported.calls = 10;
		await expect(client.call('props/exported')).resolves.toBe(11);
		await client.call('props/spied');
		expect(spied).toHaveBeenCalledOnce();
		expect(spied.mock.calls).toHaveLength(1);
		spied.mockReturnValue('changed');
		await expect(client.call('props/spied')).resolves.toBe('changed');
	} finally { env.cleanup(); }
});

it('shares writable application symbol properties across live, live.binary and live.upload', async () => {
	const env = createTestEnv();
	try {
		const sym = Symbol('calls');
		function plain() { return ++plain[sym]; }
		plain[sym] = 0;
		const bin = async (_ctx, bytes) => { bin[sym] += bytes.byteLength; return bin[sym]; };
		bin[sym] = 0;
		const up = async (ctx) => {
			for await (const chunk of ctx.stream) up[sym] += chunk.byteLength;
			return up[sym];
		};
		up[sym] = 0;

		const outPlain = live(plain);
		const outBin = live.binary(bin);
		const outUp = live.upload(up);
		env.register('symprops', { outPlain, outBin, outUp });

		const client = env.connect({ id: 'user' });
		await expect(client.call('symprops/outPlain')).resolves.toBe(1);
		expect(outPlain[sym]).toBe(1);
		outPlain[sym] = 5;
		await expect(client.call('symprops/outPlain')).resolves.toBe(6);
		expect(plain[sym]).toBe(6);

		await expect(client.binary('symprops/outBin', new Uint8Array(4))).resolves.toBe(4);
		expect(outBin[sym]).toBe(4);

		await expect(client.upload('symprops/outUp', new Uint8Array(3))).resolves.toBe(3);
		expect(outUp[sym]).toBe(3);
	} finally { env.cleanup(); }
});

it('registers a handler declared in place under its own name', async () => {
	const env = createTestEnv();
	try {
		const save = async () => 'saved';
		const read = async (ctx, bytes) => bytes.byteLength;
		live(save);
		live.binary(read, { maxSize: 4 });
		env.register('inplace', { save, read });
		const client = env.connect({ id: 'user' });
		await expect(client.call('inplace/save')).resolves.toBe('saved');
		await expect(client.binary('inplace/read', new Uint8Array(3))).resolves.toBe(3);
		await expect(client.binary('inplace/read', new Uint8Array(5))).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
		const helper = async () => 'private';
		env.register('paired', { helper, run: live(helper) });
		await expect(client.call('paired/run')).resolves.toBe('private');
		await expect(client.call('paired/helper')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		const wrappedHelper = async () => 'hidden';
		const schema = { safeParse: data => ({ success: true, data }) };
		env.register('wrapped', {
			helper: wrappedHelper,
			validated: live.validated(schema, live(wrappedHelper)),
			limited: live.rateLimit({ points: 5, window: 60000 }, live(wrappedHelper))
		});
		await expect(client.call('wrapped/validated', {})).resolves.toBe('hidden');
		await expect(client.call('wrapped/limited')).resolves.toBe('hidden');
		await expect(client.call('wrapped/helper')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	} finally { env.cleanup(); }
});

it('keeps effect, cron and RPC markers isolated when declarations wrap each other', async () => {
	const env = createTestEnv();
	try {
		const seen = [];
		const base = async (...args) => { seen.push(args.length); return 'ok'; };
		const rpc = live(base);
		const watchFromRpc = live.effect(['events'], rpc);
		const rpcFromEffect = live(watchFromRpc);
		const cronFromEffect = live.cron('* * * * *', 'cron-out', watchFromRpc);
		const rpcFromCron = live(cronFromEffect);

		expect(watchFromRpc.__isEffect).toBe(true);
		expect(watchFromRpc.__isLive).toBeUndefined();
		expect(watchFromRpc.__isBinary).toBeUndefined();
		expect(watchFromRpc.__isUpload).toBeUndefined();

		expect(rpcFromEffect.__isLive).toBe(true);
		expect(rpcFromEffect.__isEffect).toBeUndefined();
		expect(rpcFromEffect.__effectSources).toBeUndefined();
		expect(rpcFromEffect.__effectScope).toBeUndefined();
		expect(rpcFromEffect.__effectDebounce).toBeUndefined();
		expect(rpcFromEffect.__effectLimits).toBeUndefined();

		expect(cronFromEffect.__isCron).toBe(true);
		expect(cronFromEffect.__isLive).toBeUndefined();
		expect(cronFromEffect.__isEffect).toBeUndefined();
		expect(cronFromEffect.__effectSources).toBeUndefined();

		expect(rpcFromCron.__isLive).toBe(true);
		expect(rpcFromCron.__isCron).toBeUndefined();
		expect(rpcFromCron.__cronSchedule).toBeUndefined();
		expect(rpcFromCron.__cronScope).toBeUndefined();
		expect(rpcFromCron.__cronTopic).toBeUndefined();
		expect(rpcFromCron.__cronParsed).toBeUndefined();

		env.register('kinds', { watchFromRpc, rpcFromEffect, cronFromEffect, rpcFromCron });
		const client = env.connect({ id: 'user' });
		await expect(client.call('kinds/watchFromRpc')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(client.call('kinds/cronFromEffect')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(client.call('kinds/rpcFromEffect')).resolves.toBe('ok');
		await expect(client.call('kinds/rpcFromCron')).resolves.toBe('ok');
		env.platform.publish('events', 'created', {});
		await vi.waitFor(() => expect(seen.length).toBe(3));
	} finally { env.cleanup(); }
});

it('keeps the sources of two effects and an RPC that share one handler', async () => {
	const env = createTestEnv();
	try {
		const seen = [];
		const log = async event => { seen.push(event); return 'called'; };
		const orders = live.effect(['orders'], log);
		const users = live.effect(['users'], log);
		env.register('audit', { orders, users, run: live(log) });
		env.platform.publish('orders', 'created', 1);
		env.platform.publish('users', 'updated', 2);
		await vi.waitFor(() => expect(seen).toEqual(['created', 'updated']));
		await expect(env.connect({ id: 'user' }).call('audit/run')).resolves.toBe('called');
	} finally { env.cleanup(); }
});

it('sends a durable store the same key for a handler with one export and separate keys when shared', async () => {
	const env = createTestEnv();
	try {
		const keys = [];
		const store = { acquire: async key => { keys.push(key); return { acquired: true, commit: async () => {}, abort: async () => {} }; } };
		const order = () => live.idempotent({ keyFrom: () => 'k', store }, async () => 'ok');
		const schema = { safeParse: data => ({ success: true, data }) };
		const direct = order();
		const shared = live.idempotent({ keyFrom: () => 'shared', store }, async () => 'ok');
		env.register('orders', {
			direct,
			declared: live(order(), { timeout: 1000 }),
			validated: live.validated(schema, order()),
			limited: live.rateLimit({ points: 5, window: 60000 }, live.deprecate(order())),
			nested: live(ctx => direct(ctx)),
			sh1: shared,
			sh2: shared
		});
		const client = env.connect({ id: 'user' });
		for (const name of ['direct', 'declared', 'validated', 'limited', 'nested', 'sh1', 'sh2']) await client.call('orders/' + name);
		expect(keys).toEqual([
			'rpc2::orders/direct:k:k', 'rpc2::orders/declared:k:k', 'rpc2::orders/validated:k:k', 'rpc2::orders/limited:k:k', 'rpc2::orders/direct:k:k',
			'rpc2::orders/sh1:k:shared', 'rpc2::orders/sh2:k:shared'
		]);
	} finally { env.cleanup(); }
});

async function checkJobs(env, setPlatform, tick) {
	const publish = vi.fn();
	setPlatform({ publish, authorizeWireSubscribe: () => 'strict' });
	await tick();
	await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('feed', 'set', 'deleted', expect.anything()));
	const client = env.connect({ id: 'user' });
	await expect(client.call('feed/cleanup')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	await expect(client.call('feed/runCleanupNow')).resolves.toBe('deleted');
}

it('registers a cron and an RPC separately in the test environment', async () => {
	const env = createTestEnv();
	try {
		const clean = () => 'deleted';
		const cleanup = live.cron('* * * * *', 'feed', clean);
		const runCleanupNow = live(clean);
		expect(cleanup).not.toBe(runCleanupNow);
		expect(runCleanupNow.__isCron).toBeUndefined();
		expect(cleanup.__isLive).toBeUndefined();
		env.register('feed', { cleanup, runCleanupNow });
		await checkJobs(env, setCronPlatform, _tickCron);
	} finally { env.cleanup(); }
});

it('runs a shared cron and RPC through the generated registry', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'realtime-jobs-'));
	try {
		const server = new URL('../src/server.js', import.meta.url).href;
		const testing = new URL('../src/testing.js', import.meta.url).href;
		const file = join(dir, 'feed.js');
		writeFileSync(file, `
			import { live } from '${server}';
			const clean = () => 'deleted';
			export const runCleanupNow = live(clean);
			export const cleanup = live.cron('* * * * *', 'feed', clean);
			if (runCleanupNow.__isCron || cleanup.__isLive) throw new Error('conflicting handler kinds');
		`);
		// Native ESM needs file URLs for Vite's absolute Windows paths.
		const registry = _generateRegistry(dir, 'src/live')
			.replaceAll('svelte-realtime/server', server)
			.replaceAll(file.replaceAll('\\', '/'), pathToFileURL(file).href);
		const entry = registry + `\nexport * from '${server}';\nexport { createTestEnv } from '${testing}';`;
		const runtime = await import('data:text/javascript;base64,' + Buffer.from(entry).toString('base64'));
		const env = runtime.createTestEnv();
		try {
			await checkJobs(env, runtime.setCronPlatform, runtime._tickCron);
		} finally {
			env.cleanup();
			runtime._clearCron();
			runtime.setCronPlatform(null);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

const wrappers = [
	['live', fn => live(fn)],
	['live.binary', fn => live.binary(fn)],
	['live.upload', fn => live.upload(fn)],
	['live.public', fn => live.public(fn)],
	['live.deprecate', fn => live.deprecate(fn, {})],
	['live.cron', fn => live.cron('* * * * *', 'feed', fn)],
	['live() twice', fn => live(live(fn))]
];

it.each(wrappers)('shares properties added after %s in both directions', (_name, wrap) => {
	const mark = Symbol('added');
	function handler() { handler.calls = (handler.calls || 0) + 1; return handler.ttl; }
	const out = wrap(handler);
	expect(out.calls).toBeUndefined();
	out();
	out();
	expect(out.calls).toBe(2);
	out.ttl = 30;
	out[mark] = 'set';
	expect(handler.ttl).toBe(30);
	expect(handler[mark]).toBe('set');
	expect('ttl' in out).toBe(true);
	expect(Object.keys(out)).toContain('ttl');
	expect({ ...out }).toMatchObject({ ttl: 30, [mark]: 'set' });
	expect(out()).toBe(30);
	handler[mark] = 'changed';
	expect(out[mark]).toBe('changed');
});

it.each(wrappers)('keeps the handler tag through %s', (_name, wrap) => {
	expect(Object.prototype.toString.call(wrap(async () => 1))).toBe('[object AsyncFunction]');
	expect(Object.prototype.toString.call(wrap(() => 1))).toBe('[object Function]');
	expect(wrap(() => 1)).toBeInstanceOf(Function);
	expect(Object.getPrototypeOf(wrap(async () => 1)).constructor.name).toBe('AsyncFunction');
	expect(wrap(() => 1).__proto__).toBe(Function.prototype);
});

it.each(wrappers)('runs the accessors of a handler on the handler through %s', (_name, wrap) => {
	const handler = () => 1;
	const self = { get() { return this; }, configurable: true };
	Object.defineProperty(handler, 'before', self);
	const out = wrap(handler);
	Object.defineProperty(handler, 'after', self);
	expect(out.before).toBe(handler);
	expect(out.after).toBe(handler);
});

it('calls the handler without the export function in between', async () => {
	const env = createTestEnv();
	const callers = {};
	/** @param {string} kind */
	const save = kind => ({ async save() { callers[kind] = new Error().stack.split('\n').filter(line => /\bsave\b/.test(line)).length; } }).save;
	try {
		const direct = live(save('direct'));
		await direct();
		expect(callers.direct).toBeGreaterThan(1);
		env.register('straight', { plain: live(save('plain')), again: live(live(save('again'))), binary: live.binary(save('binary')), upload: live.upload(save('upload')), direct });
		env.register('checked', { _guard: guard(() => {}), checked: live(save('checked')) });
		const client = env.connect({ id: 'user' });
		await client.call('straight/plain');
		await client.call('straight/again');
		await client.binary('straight/binary', new Uint8Array(4));
		await client.upload('straight/upload', new Uint8Array(4));
		await client.call('checked/checked');
		await __directCall('straight/direct', [], env.platform);
		expect(callers).toEqual({ plain: 1, again: 1, binary: 1, upload: 1, checked: 1, direct: 1 });
	} finally { env.cleanup(); }
});

it('keeps the properties that dispatch reads out of the shared lookup', async () => {
	const env = createTestEnv();
	const view = Object.getPrototypeOf(live(async () => 1));
	const lookup = Object.getPrototypeOf(view);
	/** @type {string[]} */
	const slow = [];
	try {
		const limit = { points: 100, window: 60000 };
		const size = async (_ctx, data) => data?.byteLength;
		env.register('hot', {
			plain: live(size),
			again: live(live(size)),
			open: live.public(size),
			old: live.deprecate(size, {}),
			limited: live(live.rateLimit(limit, size)),
			once: live(live.idempotent({ keyFrom: () => null }, size)),
			binary: live.binary(size),
			upload: live.upload(size)
		});
		const client = env.connect({ id: 'user' });
		live.rateLimits({ default: limit });
		Object.setPrototypeOf(view, new Proxy(lookup, {
			get(target, key, receiver) {
				if (key === 'then' || (typeof key === 'string' && key.startsWith('__'))) slow.push(key);
				return Reflect.get(target, key, receiver);
			}
		}));
		expect(live(size).__probe).toBeUndefined();
		expect(slow.splice(0)).toContain('__probe');
		for (const name of ['plain', 'again', 'open', 'old', 'limited', 'once']) await client.call('hot/' + name);
		await client.binary('hot/binary', new Uint8Array(4));
		await client.upload('hot/upload', new Uint8Array(4));
		expect(slow, 'add these to the properties _exportPrototype() answers itself').toEqual([]);
	} finally {
		Object.setPrototypeOf(view, lookup);
		_resetRateLimits();
		env.cleanup();
	}
});

it('keeps a declaration unchanged when its handler is declared again', async () => {
	const env = createTestEnv();
	try {
		const save = async (_ctx, value) => value;
		const answered = live(save);
		const again = live(answered);
		live.volatile(save);
		live.volatile(answered);
		live.binary(save, { maxSize: 1 });
		live.cron('* * * * *', 'feed', answered);
		expect(again.__volatileRpc).toBeUndefined();
		expect(Object.getPrototypeOf(again)).toBe(Object.getPrototypeOf(answered));
		expect(again.__isCron).toBeUndefined();
		env.register('notes', { again });
		await expect(env.connect({ id: 'user' }).call('notes/again', 5)).resolves.toBe(5);
	} finally { env.cleanup(); }
});

const deny = () => { throw new LiveError('FORBIDDEN', 'refused'); };
const around = [
	['a proxy', out => new Proxy(out, { apply: deny })],
	['a copy of its descriptors', out => Object.defineProperties((...args) => deny(...args), Object.getOwnPropertyDescriptors(out))],
	['a function that inherits from it', out => Object.setPrototypeOf(Object.assign((...args) => deny(...args), out), out)],
	['a mock', out => { const module = { out }; vi.spyOn(module, 'out').mockImplementation(deny); return module.out; }]
];

const limit = { points: 100, window: 60000 };
const inside = [
	['an export', fn => fn],
	['a rate limit', fn => live.rateLimit(limit, fn)],
	['an exported rate limit', fn => live(live.rateLimit(limit, fn))],
	['an idempotent call', fn => live.idempotent({ keyFrom: () => null }, fn)]
];

it.each(around.flatMap(([a, wrap]) => inside.map(([b, core]) => [a, b, wrap, core])))('runs %s that an application puts around %s', async (_around, _inside, wrap, core) => {
	const env = createTestEnv();
	try {
		let ran = 0;
		const raw = async () => { ran++; return 'secret'; };
		const plain = wrap(live(core(raw)));
		const again = wrap(core(live(raw)));
		env.register('safe', {
			plain,
			binary: wrap(live.binary(core(raw))),
			binaryAgain: live.binary(again),
			upload: wrap(live.upload(core(raw))),
			uploadAgain: live.upload(again),
			liveAgain: live(again),
			declared: live(plain),
			deprecated: live.deprecate(plain, {})
		});
		const client = env.connect({ id: 'user' });
		for (const name of ['plain', 'declared', 'deprecated', 'liveAgain']) {
			await expect(client.call('safe/' + name), name).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		for (const name of ['binary', 'binaryAgain']) {
			await expect(client.binary('safe/' + name, new Uint8Array(4)), name).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		for (const name of ['upload', 'uploadAgain']) {
			await expect(client.upload('safe/' + name, new Uint8Array(4)), name).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		expect(ran).toBe(0);
	} finally { env.cleanup(); }
});

const passing = [
	['a proxy', fn => new Proxy(fn, {})],
	['a copy of its descriptors', fn => Object.defineProperties((...args) => fn(...args), Object.getOwnPropertyDescriptors(fn))],
	['two proxies', fn => new Proxy(new Proxy(fn, {}), {})]
];
const again = [
	['live', fn => live(fn)],
	['live() twice', fn => live(live(fn))],
	['live.deprecate', fn => live.deprecate(fn, {})]
];

it.each(passing.flatMap(([a, wrap]) => again.map(([b, declare]) => [a, b, wrap, declare])))('keeps two routes apart behind %s declared with %s', async (around, again, wrap, declare) => {
	const env = createTestEnv();
	try {
		const once = { points: 1, window: 60000 };
		const keyed = value => live.idempotent({ keyFrom: () => 'same' }, async () => value);
		const shared = wrap(live.rateLimit(once, async () => 'shared'));
		const sharedExport = wrap(live(live.rateLimit(once, async () => 'shared export')));
		env.register('shop', {
			balance: declare(wrap(keyed('balance'))),
			rename: declare(wrap(keyed('renamed'))),
			exported: declare(wrap(live(keyed('exported')))),
			nested: declare(wrap(live.rateLimit(once, keyed('nested')))),
			left: declare(wrap(live.rateLimit(once, async () => 'left'))),
			right: declare(wrap(live.rateLimit(once, async () => 'right'))),
			one: declare(shared),
			two: declare(shared),
			three: declare(sharedExport),
			four: declare(sharedExport)
		});
		const client = env.connect({ id: around + again });
		const names = ['balance', 'rename', 'exported', 'nested', 'left', 'right', 'one', 'two', 'three', 'four'];
		const results = [];
		for (const name of names) results.push(await client.call('shop/' + name));
		expect(results).toEqual(['balance', 'renamed', 'exported', 'nested', 'left', 'right', 'shared', 'shared', 'shared export', 'shared export']);
		await expect(client.call('shop/left')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	} finally { env.cleanup(); }
});

const guarded = [
	['hides symbols', fn => new Proxy(fn, { get: (target, key, receiver) => typeof key === 'symbol' ? undefined : Reflect.get(target, key, receiver) })],
	['answers a stub for symbols', fn => new Proxy(fn, { get: (target, key, receiver) => typeof key === 'symbol' ? () => {} : Reflect.get(target, key, receiver) })],
	['wraps what it returns', function wrap(value) {
		return typeof value !== 'function' && (typeof value !== 'object' || value === null) ? value : new Proxy(value, { get: (target, key) => wrap(Reflect.get(target, key)) });
	}]
];

it.each(guarded.flatMap(([a, wrap]) => [['nothing', fn => fn], ...again].map(([b, declare]) => [a, b, wrap, declare])))('accepts a proxy that %s and is declared with %s', async (around, again, wrap, declare) => {
	const env = createTestEnv();
	try {
		const once = { points: 1, window: 60000 };
		const keyed = value => live.idempotent({ keyFrom: () => 'same' }, async () => value);
		env.register('odd', {
			plain: declare(wrap(live(async () => 'plain'))),
			bare: declare(wrap(keyed('bare'))),
			exported: declare(wrap(live(keyed('exported')))),
			left: declare(wrap(live.rateLimit(once, async () => 'left'))),
			right: declare(wrap(live(live.rateLimit(once, async () => 'right'))))
		});
		const client = env.connect({ id: around + again });
		const results = [];
		for (const name of ['plain', 'bare', 'exported', 'left', 'right']) results.push(await client.call('odd/' + name));
		expect(results).toEqual(['plain', 'bare', 'exported', 'left', 'right']);
		await expect(client.call('odd/left')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	} finally { env.cleanup(); }
});

// A membrane answers with one proxy per object, so an export's entry names the proxy itself as its owner.
const membrane = (fn, apply) => {
	const seen = new Map();
	const wrap = value => {
		if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
		if (!seen.has(value)) seen.set(value, new Proxy(value, { get: (target, key) => wrap(Reflect.get(target, key)), ...(value === fn && { apply }) }));
		return seen.get(value);
	};
	return wrap(fn);
};

it.each([
	['live()', fn => live(fn)],
	['live.rateLimit()', fn => live.rateLimit({ points: 9, window: 60000 }, fn)],
	['live(live.rateLimit())', fn => live(live.rateLimit({ points: 9, window: 60000 }, fn))],
	['live.idempotent()', fn => live.idempotent({ keyFrom: () => 'same' }, fn)]
].flatMap(([a, inner]) => [['nothing', fn => fn], ...again].map(([b, declare]) => [a, b, inner, declare])))('runs a membrane around %s that is declared with %s', async (around, again, inner, declare) => {
	const env = createTestEnv();
	try {
		const deny = () => { throw new LiveError('FORBIDDEN', 'no'); };
		env.register('odd', { save: declare(membrane(inner(async () => 'saved'), deny)), open: declare(membrane(inner(async () => 'open'))) });
		const client = env.connect({ id: around + again });
		await expect(client.call('odd/save')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(await client.call('odd/open')).toBe('open');
	} finally { env.cleanup(); }
});

const loose = { points: 100, window: 60000 };
const copied = [
	['a rate limit', fn => live.rateLimit({ points: 1, window: 60000 }, fn)],
	['an idempotent call', fn => live.idempotent({ keyFrom: () => null }, fn)],
	['an export', fn => live(fn)]
].flatMap(([a, outer]) => [
	['an export', fn => live(fn)],
	['a rate limit', fn => live.rateLimit(loose, fn)],
	['an exported idempotent call', fn => live(live.idempotent({ keyFrom: () => null }, fn))]
].flatMap(([b, inner]) => [['nothing', fn => fn], ...again].map(([c, declare]) => [a, b, c, outer, inner, declare])));

it.each(copied)('keeps %s that shows everything of %s and is declared with %s', async (a, b, c, outer, inner, declare) => {
	const env = createTestEnv();
	try {
		const saved = inner(async () => 'saved');
		// An application's helper that hands on what it wraps.
		const show = made => Object.defineProperties(made, Object.fromEntries(Reflect.ownKeys(saved)
			.filter(key => !['length', 'name', 'prototype'].includes(key))
			.map(key => [key, Object.getOwnPropertyDescriptor(saved, key)])));
		const relinked = outer(async () => { throw new LiveError('FORBIDDEN', 'no'); });
		relinked.__wrappedFn = inner(async () => 'saved');
		env.register('copy', { open: declare(show(outer(saved))), closed: declare(show(outer(async () => { throw new LiveError('FORBIDDEN', 'no'); }))), relinked: declare(relinked) });
		const client = env.connect({ id: a + b + c });
		expect(await client.call('copy/open')).toBe('saved');
		if (a === 'a rate limit') await expect(client.call('copy/open')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		for (const name of ['closed', 'relinked']) await expect(client.call('copy/' + name), name).rejects.toMatchObject({ code: 'FORBIDDEN' });
	} finally { env.cleanup(); }
});

it.each(again)('keeps the link an application set on a wrapper through %s', async (_name, declare) => {
	const env = createTestEnv();
	try {
		const linked = value => {
			const keyed = live.idempotent({ keyFrom: () => 'same' }, async () => value);
			const made = live.rateLimit(loose, (...args) => keyed(...args));
			made.__wrappedFn = keyed;
			return declare(made);
		};
		env.register('link', { one: linked('one'), two: linked('two') });
		const client = env.connect({ id: 'user' });
		expect(await client.call('link/one')).toBe('one');
		expect(await client.call('link/two')).toBe('two');
	} finally { env.cleanup(); }
});

it('gives an exported rate limit a budget for each route that declares it again', async () => {
	const env = createTestEnv();
	try {
		const limited = live(live.rateLimit({ points: 1, window: 60000 }, async () => 'ok'));
		env.register('budget', { one: live(limited), two: live(limited) });
		const client = env.connect({ id: 'budget-user' });
		await expect(client.call('budget/one')).resolves.toBe('ok');
		await expect(client.call('budget/two')).resolves.toBe('ok');
		await expect(client.call('budget/one')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
	} finally { env.cleanup(); }
});

it('copies marks with Object.assign', async () => {
	const env = createTestEnv();
	try {
		const save = live.binary(async (_ctx, data) => data.byteLength, { maxSize: 9 });
		env.register('files', { save: Object.assign((...args) => save(...args), save) });
		await expect(env.connect({ id: 'user' }).binary('files/save', new Uint8Array(50))).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
		expect(live.stream('feed', live.deprecate(async () => [], { use: 'news' })).__deprecated).toEqual({ use: 'news' });
	} finally { env.cleanup(); }
});

it('accepts frozen handlers and keeps a frozen export closed', () => {
	const job = live(Object.freeze(live.cron('* * * * *', 'feed', () => 1)));
	expect(job.__isCron).toBeUndefined();
	expect(job()).toBe(1);
	const out = live(Object.freeze(() => 1));
	out.ttl = 30;
	expect(out.ttl).toBe(30);
	const handler = () => 1;
	const closed = Object.freeze(live(handler));
	expect(() => { closed.ttl = 30; }).toThrow(TypeError);
	expect(handler.ttl).toBeUndefined();
});

it('keeps properties of functions that inherit from an export apart', () => {
	const handler = () => 1;
	const out = live(handler);
	out.role = 'none';
	const [admin, guest] = ['admin', 'guest'].map(role => {
		const wrapper = Object.setPrototypeOf(() => 1, out);
		expect(wrapper.role).toBe('none');
		wrapper.role = role;
		wrapper.added = role;
		return wrapper;
	});
	expect([admin.role, guest.role, out.role, handler.role]).toEqual(['admin', 'guest', 'none', 'none']);
	expect([admin.added, guest.added, out.added, handler.added]).toEqual(['admin', 'guest', undefined, undefined]);
	handler.late = 'late';
	expect([out.late, new Proxy(out, {}).late, admin.late]).toEqual(['late', 'late', 'late']);
	const [first, second] = ['first', 'second'].map(role => {
		const copy = Object.setPrototypeOf(Object.defineProperties(() => 1, Object.getOwnPropertyDescriptors(live(() => 1))), live(() => 1));
		copy.team = role;
		return copy;
	});
	expect([first.team, second.team]).toEqual(['first', 'second']);
});

it('keeps the name, length, receiver and arguments of a handler', () => {
	const named = { 'save now'(...args) { return [this, ...args]; } }['save now'];
	for (const [fn, length] of [[() => 1, 0], [a => a, 1], [(a, b) => b, 2], [(a, b, c) => c, 3], [(a, b, c, d) => d, 4], [(a, b, c, d, e) => e, 5], [named, 0]]) {
		const out = live(fn);
		expect(out).toHaveLength(length);
		expect(Object.getOwnPropertyDescriptor(out, 'name')).toEqual(Object.getOwnPropertyDescriptor(fn, 'name'));
	}
	const receiver = {};
	expect(live(named).call(receiver, 1, 2, 3, 4, 5, 6)).toEqual([receiver, 1, 2, 3, 4, 5, 6]);
	expect(live(Object.defineProperty(() => 1, 'name', { value: 'given' })).name).toBe('given');
	const length = vi.fn(() => 1);
	live(Object.defineProperty(() => 1, 'length', { get: length }));
	expect(length).not.toHaveBeenCalled();
});

const ownCalls = {
	'a proxy': (fn, own) => new Proxy(fn, { apply: (_target, _self, args) => own(fn, ...args) }),
	'copied descriptors': (fn, own) => {
		const marks = Object.getOwnPropertyDescriptors(fn);
		delete marks.prototype;
		return Object.defineProperties((...args) => own(fn, ...args), marks);
	},
	'an inheriting function': (fn, own) => Object.setPrototypeOf((...args) => own(fn, ...args), fn),
	'Object.assign': (fn, own) => Object.assign((...args) => own(fn, ...args), fn),
	'a proxy that hides its target': (fn, own) => new Proxy(fn, {
		apply: (_target, _self, args) => own(fn, ...args),
		get(target, key, self) { const value = target[key]; return value === target ? self : value; }
	}),
	'a proxy that answers every symbol with itself': (fn, own) => new Proxy(fn, {
		apply: (_target, _self, args) => own(fn, ...args),
		get: (target, key, self) => typeof key === 'symbol' ? self : target[key]
	})
};

it.each(Object.keys(ownCalls))('live.breaker calls %s around live.validated instead of the handler inside', async kind => {
	const env = createTestEnv();
	const deny = () => { throw new LiveError('FORBIDDEN', 'no'); };
	const breaker = { isOpen: () => false };
	const schema = { safeParse: value => (value?.ok ? { success: true, data: value } : { success: false, error: { issues: [] } }) };
	const handler = vi.fn(async () => 'handled');
	try {
		const validated = () => live.validated(schema, handler);
		env.register('m', {
			direct: live.breaker({ breaker }, ownCalls[kind](validated(), deny)),
			exported: live.breaker({ breaker }, live(ownCalls[kind](validated(), deny))),
			around: live.breaker({ breaker }, ownCalls[kind](live(validated()), deny)),
			passes: live.breaker({ breaker }, ownCalls[kind](validated(), (fn, ...args) => fn(...args)))
		});
		const client = env.connect({ id: 'alice' });
		for (const name of ['direct', 'exported', 'around']) await expect(client.call('m/' + name, { ok: true })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(handler).not.toHaveBeenCalled();
		expect(await client.call('m/passes', { ok: true })).toBe('handled');
		await expect(client.call('m/passes', {})).rejects.toMatchObject({ code: 'VALIDATION' });
	} finally { env.cleanup(); }
});

it('validates before the breaker also through live() and other marks', async () => {
	const env = createTestEnv();
	const guard = vi.fn(() => () => {});
	const schema = { safeParse: value => (value?.ok ? { success: true, data: value } : { success: false, error: { issues: [] } }) };
	const validated = () => live.validated(schema, async () => 'handled');
	try {
		env.register('m', {
			direct: live.breaker({ breaker: { guard } }, validated()),
			exported: live.breaker({ breaker: { guard } }, live(validated())),
			twice: live.breaker({ breaker: { guard } }, live(live(validated()), { timeout: 1000 })),
			deprecated: live.breaker({ breaker: { guard } }, live.deprecate(validated(), { use: 'x' }))
		});
		const client = env.connect({ id: 'alice' });
		for (const name of ['direct', 'exported', 'twice', 'deprecated']) await expect(client.call('m/' + name, {})).rejects.toMatchObject({ code: 'VALIDATION' });
		expect(guard).not.toHaveBeenCalled();
		expect(await client.call('m/twice', { ok: true })).toBe('handled');
		expect(guard).toHaveBeenCalledOnce();
	} finally { env.cleanup(); }
});

it.each(Object.keys(ownCalls))('a derived stream computes again through %s', async kind => {
	const env = createTestEnv();
	let secret = 0;
	const hide = async (fn, ...args) => ({ ...(await fn(...args)), secret: 'hidden' });
	const compute = () => async () => ({ n: ++secret, secret });
	try {
		env.register('totals', {
			inside: live.derived(['source'], ownCalls[kind](live.scoped(() => true, compute()), hide)),
			outside: ownCalls[kind](live.derived(['source'], compute()), hide),
			dynamic: ownCalls[kind](live.derived(() => ['source'], compute()), hide),
			touch: live(ctx => { ctx.publish('source', 'set', 1); })
		});
		const client = env.connect({ id: 'alice' });
		const streams = ['inside', 'outside', 'dynamic'].map(name => client.subscribe('totals/' + name));
		for (const stream of streams) await stream.waitFor(value => value?.secret);
		const before = streams.map(stream => stream.value.n);
		await client.call('totals/touch');
		await vi.waitFor(() => streams.forEach((stream, i) => expect(stream.value.n).toBeGreaterThan(before[i])));
		expect(streams.map(stream => stream.value.secret)).toEqual(['hidden', 'hidden', 'hidden']);
	} finally { env.cleanup(); }
});

it('checks access around a function that a derived stream runs on every computation', async () => {
	const env = createTestEnv();
	let n = 0;
	const hide = fn => new Proxy(fn, { apply: (target, _self, args) => target(...args).then(value => ({ ...value, secret: 'hidden' })) });
	try {
		env.register('totals', {
			own: live.scoped(ctx => ctx.user.id === 'alice', live.derived(['source'], hide(async () => ({ n: ++n, secret: n })))),
			touch: live(ctx => { ctx.publish('source', 'set', 1); })
		});
		const client = env.connect({ id: 'alice' });
		const [stream, refused] = [client, env.connect({ id: 'bob' })].map(user => user.subscribe('totals/own'));
		await stream.waitFor(value => value?.secret);
		await vi.waitFor(() => expect(refused.error?.code).toBe('FORBIDDEN'));
		const before = stream.value.n;
		await client.call('totals/touch');
		await vi.waitFor(() => expect(stream.value.n).toBeGreaterThan(before));
		expect(stream.value.secret).toBe('hidden');
	} finally { env.cleanup(); }
});

it('opens a wrapper that another copy of the library made', async () => {
	vi.resetModules();
	const other = (await import('../src/server.js')).live;
	expect(other).not.toBe(live);
	const env = createTestEnv();
	const guard = vi.fn(() => () => {});
	let n = 0;
	try {
		env.register('m', {
			total: live.derived(['source'], other(other.scoped(ctx => ctx.user.id === 'alice', async () => ({ n: ++n })))),
			checked: live.breaker({ breaker: { guard } }, other(other.validated({ safeParse: () => ({ success: false, error: { issues: [] } }) }, () => 1))),
			touch: live(ctx => { ctx.publish('source', 'set', 1); })
		});
		const client = env.connect({ id: 'alice' });
		await expect(client.call('m/checked', {})).rejects.toMatchObject({ code: 'VALIDATION' });
		expect(guard).not.toHaveBeenCalled();
		const stream = client.subscribe('m/total');
		await stream.waitFor(value => value?.n);
		const before = stream.value.n;
		await client.call('m/touch');
		await vi.waitFor(() => expect(stream.value.n).toBeGreaterThan(before));
	} finally { env.cleanup(); }
});

it('a derived stream behind a gate or a pipe computes again without the check of a user', async () => {
	const env = createTestEnv();
	let n = 0;
	const totals = () => live.derived(['source'], live.scoped(ctx => ctx.user?.id === 'alice', async () => [++n]));
	try {
		env.register('totals', {
			gated: live.gate(() => true, totals()),
			piped: pipe(totals(), pipe.sort('n')),
			touch: live(ctx => { ctx.publish('source', 'set', 1); })
		});
		const client = env.connect({ id: 'alice' });
		const streams = ['gated', 'piped'].map(name => client.subscribe('totals/' + name));
		for (const stream of streams) await stream.waitFor(Array.isArray);
		const before = streams.map(stream => stream.value[0]);
		await client.call('totals/touch');
		await vi.waitFor(() => streams.forEach((stream, i) => expect(stream.value[0]).toBeGreaterThan(before[i])));
	} finally { env.cleanup(); }
});
