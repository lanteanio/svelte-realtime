import { afterEach, expect, it, vi } from 'vitest';
import {
	guard, live, LiveError, _tickCron, setCronPlatform, __register, __registerGuard, __registerEffect,
	__registerDerived, __registerCron, __registerAggregate, _unregisterForTest
} from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { RPC_ROUTE } from '../src/server/rpc-admission.js';
import { _cronIntrospect } from '../src/server/cron-engine.js';

const environments = [];
function create(options) {
	const env = createTestEnv(options);
	environments.push(env);
	return env;
}

afterEach(() => {
	for (const env of environments.splice(0)) env.cleanup();
	setCronPlatform(null);
});

it('retires the old RPC, guard and effect until the same environment is reused', async () => {
	const original = create();
	const onEvent = vi.fn();
	original.register('news', {
		_guard: guard(ctx => { if (!ctx.user.editor) throw new LiveError('FORBIDDEN'); }),
		write: live(() => 'original'),
		watch: live.effect(['posts'], onEvent)
	});
	const editor = original.connect({ id: 'editor', editor: true });
	await expect(editor.call('news/write')).resolves.toBe('original');
	await expect(original.connect({ id: 'reader' }).call('news/write')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	original.platform.publish('posts', 'created', {});
	await vi.waitFor(() => expect(onEvent).toHaveBeenCalledOnce());
	original.cleanup();
	original.cleanup();
	const next = create();
	next.register('news', { read: live(() => 'current') });
	const reader = next.connect({ id: 'reader' });
	await expect(reader.call('news/read')).resolves.toBe('current');
	await expect(reader.call('news/write')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	next.platform.publish('posts', 'created', {});
	await reader.call('news/read');
	expect(onEvent).toHaveBeenCalledOnce();
	await expect(editor.call('news/write')).resolves.toBe('original');
	await expect(original.connect({ id: 'reader' }).call('news/write')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	original.platform.publish('posts', 'created', {});
	await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2));
	original.cleanup();
	await expect(reader.call('news/read')).resolves.toBe('current');
});

it.each([true, false])('keeps the other registration and shared callback (oldest cleaned first: %s)', async oldest => {
	const first = create();
	const second = create();
	const same = live(() => 'shared');
	const run = vi.fn();
	const one = vi.fn();
	const two = vi.fn();
	first.register('jobs', { same, run: live(() => 1), notify: live.effect(['jobs'], one) });
	second.register('jobs', { same, run: live(() => 2), notify: live.effect(['jobs'], two) });
	const [drop, keep] = oldest ? [first, second] : [second, first];
	setCronPlatform(keep.platform);
	keep.register('schedule', { job: live.cron('* * * * *', 'wake', run) });
	drop.cleanup();
	const client = keep.connect({ id: 'viewer' });
	await expect(client.call('jobs/run')).resolves.toBe(oldest ? 2 : 1);
	await expect(client.call('jobs/same')).resolves.toBe('shared');
	keep.platform.publish('jobs', 'created', {});
	await vi.waitFor(() => expect(oldest ? two : one).toHaveBeenCalledOnce());
	expect(oldest ? one : two).not.toHaveBeenCalled();
	await _tickCron();
	// The minute timer can fire as well when a minute begins right here.
	expect(run).toHaveBeenCalled();
	keep.cleanup();
	await expect(create().connect({ id: 'viewer' }).call('jobs/same')).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('detaches derived and aggregate watchers without removing another watcher on the same topic', async () => {
	const first = create();
	const second = create();
	const compute = vi.fn(() => 1);
	const reduce = vi.fn(n => n + 1);
	const notify = vi.fn();
	first.register('orders', {
		total: live.derived(['orders'], compute),
		summary: live.aggregate('orders', { count: { init: () => 0, reduce } }, { topic: 'summary' })
	});
	second.register('other', { notify: live.effect(['orders'], notify) });
	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => {
		expect(compute).toHaveBeenCalledOnce();
		expect(reduce).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledOnce();
	});
	first.cleanup();
	second.platform.publish('orders', 'created', {});
	await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
	expect(compute).toHaveBeenCalledOnce();
	expect(reduce).toHaveBeenCalledOnce();
	first.connect({ id: 'buyer' });
	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => {
		expect(compute).toHaveBeenCalledTimes(2);
		expect(reduce).toHaveBeenCalledTimes(2);
	});
});

it.each(['one', 'two'])('preserves aggregate state when a second owner leaves %s', async moduleName => {
	const first = create();
	const second = create();
	const reduce = vi.fn(n => n + 1);
	const totals = () => live.aggregate('orders', { count: { init: () => 0, reduce } }, { topic: 'totals' });
	first.register('one', { totals: totals() });
	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => expect(reduce).toHaveBeenCalledOnce());
	second.register(moduleName, { totals: totals() });
	second.cleanup();
	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => expect(reduce).toHaveBeenCalledTimes(2));
	const feed = first.connect({ id: 'm' }).subscribe('one/totals');
	await feed.waitFor(value => value !== undefined);
	expect(feed.value).toEqual({ count: 2 });
});

it('lets running calls and subscriptions finish when an environment is cleaned or reused', async () => {
	const own = create();
	const other = create();
	const release = Promise.withResolvers();
	const started = [];
	const wait = name => async () => { started.push(name); await release.promise; return name; };
	own.register('slow', { save: live(wait('own')) });
	other.register('busy', { save: live(wait('other')), rows: live.stream('busy', async () => [await wait('rows')()]) });
	const client = other.connect({ id: 'b' });
	const rows = client.subscribe('busy/rows');
	const calls = [own.connect({ id: 'a' }).call('slow/save'), client.call('busy/save')];
	await vi.waitFor(() => expect(started).toHaveLength(3));
	own.cleanup();
	own.connect({ id: 'c' });
	own.cleanup();
	release.resolve();
	await expect(Promise.all(calls)).resolves.toEqual(['own', 'other']);
	await expect(rows.waitFor(Array.isArray)).resolves.toEqual(['rows']);
});

it('gives back the registrations the process had before an environment replaced them', async () => {
	const platform = create().platform;
	const seen = [];
	const note = name => live.effect(['process'], () => { seen.push(name); });
	const add = live.aggregate('process', { n: { init: () => 0, reduce: n => n + 1 } }, { topic: 'process-total' });
	const read = live(() => 'process');
	__register('process/read', read);
	__registerGuard('process', guard(ctx => { if (ctx.user.id === 'blocked') throw new LiveError('FORBIDDEN'); }));
	__registerEffect('process/note', note('process'));
	__registerDerived('process/double', live.derived(['process'], () => { seen.push('derived'); }));
	__registerCron('process/job', live.cron('* * * * *', 'job', () => { seen.push('cron'); }));
	__register('process/total', add);
	__registerAggregate('process/total', add);
	try {
		const env = create();
		env.register('process', {
			_guard: guard(() => {}),
			read: live(() => 'test'),
			note: note('test'),
			double: live.derived(['process'], () => { seen.push('test derived'); }),
			job: live.cron('* * * * *', 'job', () => { seen.push('test cron'); }),
			total: live.aggregate('process', { n: { init: () => 100, reduce: n => n + 1 } }, { topic: 'process-total' })
		});
		await expect(env.connect({ id: 'blocked' }).call('process/read')).resolves.toBe('test');
		env.cleanup();
		const next = create();
		await expect(next.connect({ id: 'u' }).call('process/read')).resolves.toBe('process');
		await expect(next.connect({ id: 'blocked' }).call('process/read')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		setCronPlatform(platform);
		next.register('other', { read: live(() => 1) });
		next.platform.publish('process', 'created', {});
		await _tickCron();
		await vi.waitFor(() => expect(seen.toSorted()).toEqual(['cron', 'derived', 'process']));
		const total = next.connect({ id: 'u' }).subscribe('process/total');
		await expect(total.waitFor(value => value !== undefined)).resolves.toEqual({ n: 1 });
	} finally {
		for (const [path, kind] of [['process/read', 'live'], ['process/total', 'live'], ['process', 'guard'], ['process/note', 'effect'],
			['process/double', 'derived'], ['process/job', 'cron'], ['process/total', 'aggregate']]) _unregisterForTest(path, kind);
	}
});

it('leaves a path with the environment that claimed it after the cleanup', async () => {
	const old = create();
	old.register('page', { read: live(() => 'old') });
	const client = old.connect({ id: 'a' });
	old.cleanup();
	const next = create();
	next.register('page', { read: live(() => 'next') });
	await expect(client.call('page/read')).resolves.toBe('next');
	await expect(next.connect({ id: 'b' }).call('page/read')).resolves.toBe('next');
	next.cleanup();
	await expect(client.call('page/read')).resolves.toBe('old');
});

it('continues an aggregate but no cron job when an environment is used again', async () => {
	const env = create();
	const job = vi.fn();
	const reduce = vi.fn(n => n + 1);
	env.register('again', {
		job: live.cron('* * * * *', 'again-job', job),
		total: live.aggregate('again', { n: { init: () => 0, reduce } }, { topic: 'again-total' })
	});
	const publish = vi.spyOn(env.platform, 'publish');
	env.platform.publish('again', 'created', {});
	await vi.waitFor(() => expect(reduce).toHaveBeenCalledOnce());
	env.cleanup();
	expect(env.platform.publish).toHaveBeenCalled();
	publish.mockRestore();
	env.platform.publish('again', 'created', {});
	setCronPlatform(env.platform);
	await _tickCron();
	expect(job).not.toHaveBeenCalled();
	const total = env.connect({ id: 'u' }).subscribe('again/total');
	await expect(total.waitFor(value => value !== undefined)).resolves.toEqual({ n: 2 });
});

it('keeps recomputing a derived stream two environments share when the newer one is cleaned', async () => {
	const compute = vi.fn(async () => 1);
	const module = { doubled: live.derived(id => ['count:' + id], compute) };
	const first = create();
	first.register('shared', module);
	const second = create();
	second.register('shared', module);
	const open = first.connect({ id: 'v' }).subscribe('shared/doubled', 'a');
	await open.waitFor(n => n === 1);
	second.cleanup();
	first.platform.publish('count:a', 'set', 1);
	await vi.waitFor(() => expect(compute).toHaveBeenCalledTimes(2));
});

it('restores admission settings when a later registration leaves the same path', () => {
	const first = create();
	const second = create();
	const run = live(() => 1, { perRouteConcurrent: 1, timeout: 2000 });
	first.register('actions', { run });
	second.register('actions', { run: live(() => 2, { perRouteConcurrent: 4, timeout: 60000 }) });
	second.cleanup();
	expect(run[RPC_ROUTE]).toMatchObject({ cap: 1, ownTimeout: 2000 });
});

it('does not reinstall handlers when a previous call publishes after cleanup', async () => {
	const old = create();
	const started = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const watch = vi.fn();
	old.register('work', {
		read: live(() => 'retired'),
		watch: live.effect(['work'], watch),
		write: live(async ctx => {
			started.resolve();
			await finish.promise;
			ctx.publish('work', 'created', {});
		})
	});
	const pending = old.connect({ id: 'editor' }).call('work/write').catch(error => error);
	await started.promise;
	old.cleanup();
	const next = create();
	next.register('work', { list: live(() => []) });
	const reader = next.connect({ id: 'reader' });
	finish.resolve();
	await pending;
	expect(old.platform.connections).toBe(0);
	await expect(reader.call('work/read')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	expect(watch).not.toHaveBeenCalled();
	old.platform.publish('work', 'created', {});
	await vi.waitFor(() => expect(watch).toHaveBeenCalledOnce());
	const saved = old.platform;
	old.cleanup();
	saved.topic('work').created({});
	await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
});

it('keeps a late subscription hook from restoring retired handlers', async () => {
	const started = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const old = create({ hooks: {
		async subscribe(_ws, _topic, { platform }) {
			started.resolve();
			await finish.promise;
			platform.publish('events', 'created', {});
			return true;
		}
	} });
	const watch = vi.fn();
	old.register('hooks', { read: live(() => 1), watch: live.effect(['events'], watch) });
	const pending = old.platform.checkSubscribe({}, 'events');
	await started.promise;
	old.cleanup();
	finish.resolve();
	await pending;
	await expect(create().connect({ id: 'm' }).call('hooks/read')).rejects.toMatchObject({ code: 'FORBIDDEN' });
	expect(watch).not.toHaveBeenCalled();
});

it('re-arms the scheduler when restoring a 5-field process cron and preserves in-flight single-flight state', async () => {
	const started = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const processRuns = vi.fn(() => 'process');
	__registerCron('process/five', live.cron('* * * * *', 'five', processRuns));
	expect(_cronIntrospect().schedulerActive).toBe(true);
	try {
		const env = create();
		env.register('process', {
			five: live.cron('* * * * *', 'five', async () => {
				started.resolve();
				await finish.promise;
				return 'test';
			})
		});
		setCronPlatform(env.platform);
		await _tickCron();
		await started.promise;
		expect(_cronIntrospect().running).toBe(1);
		env.cleanup();
		expect(_cronIntrospect().schedulerActive).toBe(true);
		expect(_cronIntrospect().running).toBe(1);
		// Single-flight skips the restored entry while the previous run is still active.
		await _tickCron();
		expect(processRuns).not.toHaveBeenCalled();
		finish.resolve();
		await vi.waitFor(() => expect(_cronIntrospect().running).toBe(0));
		await _tickCron();
		await vi.waitFor(() => expect(processRuns).toHaveBeenCalledOnce());
	} finally {
		finish.resolve();
		_unregisterForTest('process/five', 'cron');
	}
});

it('restores accumulated aggregate state when a resumed environment outlives a newer owner', async () => {
	const first = create();
	const second = create();
	const reduceFirst = vi.fn(n => n + 1);
	const reduceSecond = vi.fn(n => n + 10);
	first.register('agg', {
		total: live.aggregate('orders', { count: { init: () => 0, reduce: reduceFirst } }, { topic: 'agg-total' })
	});
	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => expect(reduceFirst).toHaveBeenCalledOnce());
	first.cleanup();

	second.register('agg', {
		total: live.aggregate('orders', { count: { init: () => 0, reduce: reduceSecond } }, { topic: 'agg-total' })
	});
	// Resuming first while second owns the slot puts first below second in the stack.
	first.connect({ id: 'resumed' });
	second.cleanup();

	first.platform.publish('orders', 'created', {});
	await vi.waitFor(() => expect(reduceFirst).toHaveBeenCalledTimes(2));
	const feed = first.connect({ id: 'viewer' }).subscribe('agg/total');
	await expect(feed.waitFor(value => value !== undefined)).resolves.toEqual({ count: 2 });
});

it('keeps the previous registration intact when a replacement throws during registration', async () => {
	const first = create();
	const second = create();
	first.register('guarded', { read: live(() => 'first') });
	second.register('guarded', { read: live(() => 'second') });
	const bad = live.gate(() => true, live(() => 'bad'));
	expect(() => second.register('guarded', { read: bad })).toThrow(/stream/i);
	const client = second.connect({ id: 'u' });
	await expect(client.call('guarded/read')).resolves.toBe('second');
	second.cleanup();
	await expect(first.connect({ id: 'u' }).call('guarded/read')).resolves.toBe('first');
	first.cleanup();
	await expect(create().connect({ id: 'u' }).call('guarded/read')).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('keeps dynamic derived lookup working for another path sharing the same declaration', async () => {
	let runs = 0;
	const shared = live.derived(id => ['item:' + id], async (_ctx, id) => id + ':' + (++runs));
	const first = create();
	const second = create();
	first.register('one', { view: shared });
	second.register('two', { view: shared });
	second.cleanup();
	const sub = first.connect({ id: 'viewer' }).subscribe('one/view', 'x');
	await expect(sub.waitFor(value => value === 'x:1')).resolves.toBe('x:1');
	first.platform.publish('item:x', 'updated', {});
	await expect(sub.waitFor(value => value === 'x:2')).resolves.toBe('x:2');
});

it('does not throw when a cleaned environment had a platform publish method replaced with a non-function', () => {
	const env = create();
	env.register('noop', { read: live(() => 1) });
	env.platform.publish = null;
	env.cleanup();
	expect(env.platform.publish).toBeNull();
});
