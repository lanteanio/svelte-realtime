// What the server publishes while init of the app runs. The live files with a
// stream policy are not loaded then, so each publish waits for them.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	__directCall, __expectServerInit, __holdForInit, __holdForServerInit, __register, __registerStreamPolicy, _activateDerived, _beginHmrReload,
	_prepareHmr, _restoreHmr, handleRpc, live, publish, realtime, setCronPlatform
} from '../src/server.js';
import { _getCtxHelpers, _publishTransformedAndRedacted } from '../src/server/ctx.js';
import { _afterInit, _isLazyResolved, _resetLazy, _resolveAllLazy } from '../src/server/lazy.js';
import { _debouncePublish, _throttlePublish } from '../src/server/publish-helpers.js';
import { toArrayBuffer } from './helpers/encode.js';
import { MOCK_PLATFORM_CONTRACT, mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const row = (id) => ({ id, email: 'SECRET' });
const sent = (platform) => platform.published.filter(({ topic }) => topic.startsWith('members')).map(({ data }) => data);
let count = 0;
/** A live file with a redacted topic, evaluated when it loads. */
const members = (topic) => vi.fn(async () => {
	__register('members' + ++count + '/list', live.stream(topic, async () => [], { public: true, piiRedact: { fields: { email: 'omit' } } }));
});
let error;
beforeEach(() => { _prepareHmr(); _resetLazy(); error = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { error.mockRestore(); vi.useRealTimers(); _prepareHmr(); _resetLazy(); });

const NOTIFY = Symbol.for('svelte-realtime.project-notify.v1');
const WAYS = {
	'platform.publish': (platform, topic) => { platform.publish(topic, 'created', row(1)); platform.publish(topic, 'created', row(2)); },
	'platform.batch': (platform, topic) => { expect(platform.batch([1, 2].map((id) => ({ topic, event: 'created', data: row(id) })))).toEqual([true, true]); },
	'platform.topic': (platform, topic) => { platform.topic(topic).created(row(1)); platform.topic(topic).created(row(2)); },
	'publish()': (platform, topic) => { setCronPlatform(platform); publish(topic, 'created', row(1)); publish(topic, 'created', row(2)); },
	'ctx.publish': (platform, topic) => { const ctx = _getCtxHelpers(platform); ctx.publish(topic, 'created', row(1)); ctx.publish(topic, 'created', row(2)); },
	'ctx.batch': (platform, topic) => { _getCtxHelpers(platform).batch([1, 2].map((id) => ({ topic, event: 'created', data: row(id) }))); },
	'a webhook': (platform, topic) => { for (const id of [1, 2]) _publishTransformedAndRedacted(platform, topic, 'created', row(id)); },
	'throttle and debounce': (platform, topic) => { _throttlePublish(platform, topic, 'created', row(1), 1); _debouncePublish(platform, topic, 'created', row(2), 1); },
	'a database notification': (platform, topic) => { for (const id of [1, 2]) platform.publish(topic, 'created', platform[NOTIFY](topic, row(id), 'created').data); },
	'a database notification that is delivered here': (platform, topic) => { for (const id of [1, 2]) platform.deliverReceived(topic, 'created', platform[NOTIFY](topic, row(id), 'created').data); }
};

it.each(Object.entries(WAYS))('sends what init publishes by %s once the file is there, redacted and in order', async (_, send) => {
	const topic = 'members-' + ++count, load = members(topic), platform = mockPlatform();
	platform.deliverReceived = platform.publish;
	__registerStreamPolicy(load, true);
	await __holdForInit(async () => {
		_activateDerived(platform);
		send(platform, topic);
		await new Promise((done) => setTimeout(done, 20));
		expect(load).not.toHaveBeenCalled();
		expect(sent(platform)).toEqual([]);
	})();
	await expect.poll(() => sent(platform)).toEqual([{ id: 1 }, { id: 2 }]);
	platform.publish(topic, 'created', row(3));
	expect(sent(platform).at(-1)).toEqual({ id: 3 });
});

it('keeps an event without a value in its place', async () => {
	const platform = mockPlatform();
	__registerStreamPolicy(members('members-order'), true);
	await __holdForInit(async () => {
		_activateDerived(platform);
		for (const data of ['busy', null, 'open', undefined]) platform.publish('status', 'set', data);
		platform.batch([{ topic: 'status', event: 'set', data: null }]);
		platform.topic('status').set(null);
	})();
	expect(platform.published.map(({ data }) => data)).toEqual(['busy', null, 'open', undefined, null, null]);
});

it('keeps the rows as they were published', async () => {
	const platform = mockPlatform();
	__registerStreamPolicy(members('members-copy'), true);
	await __holdForInit(async () => {
		_activateDerived(platform);
		const changing = row(1);
		platform.publish('members-copy', 'created', changing);
		changing.id = 9;
	})();
	expect(sent(platform)).toEqual([{ id: 1 }]);
});

it('refuses past 10,000 publishes, and sends those before', async () => {
	const platform = mockPlatform();
	__registerStreamPolicy(members('members-many'), true);
	await __holdForInit(async () => {
		_activateDerived(platform);
		for (let id = 0; id < 10_000; id++) platform.publish('members-many', 'created', row(id));
		expect(() => platform.publish('members-many', 'created', row(1))).toThrow('Too much was published before init');
	})();
	expect(sent(platform)).toHaveLength(10_000);
	expect(JSON.stringify(sent(platform))).not.toContain('SECRET');
});

it('fails the start with the file, the reason and the remedy, and sends nothing', async () => {
	const platform = mockPlatform();
	__registerStreamPolicy(async () => { throw new Error('No client'); }, true, 'src/live/members.js');
	const init = __holdForInit(async () => { _activateDerived(platform); setCronPlatform(platform); platform.publish('members', 'created', row(1)); });
	await expect(init()).rejects.toThrow(/src\/live\/members\.js did not load: No client\n.*prepare that in init of src\/hooks\.server, or in a file that src\/hooks\.server imports/);
	expect(sent(platform)).toEqual([]);
	expect(() => platform.publish('members', 'created', row(1))).toThrow('did not load, so nothing can be published');
});

it('starts the bus after the files, and sends what waited through it', async () => {
	const order = [], platform = mockPlatform();
	const load = members('members-bus');
	__registerStreamPolicy(async () => { await load(); order.push('file'); }, true);
	const hooks = realtime({ platformContract: MOCK_PLATFORM_CONTRACT, bus: { wrap: (inner) => inner, activate: async () => { order.push('bus ' + sent(platform).length); }, deactivate: async () => {} } });
	await __holdForInit(async (ctx) => {
		await hooks.init(ctx);
		ctx.platform.publish('members-bus', 'created', row(1));
		order.push('own setup');
	})({ platform });
	expect(order).toEqual(['own setup', 'file', 'bus 0']);
	expect(sent(platform)).toEqual([{ id: 1 }]);
});

it('loads the files after an init that takes long, whatever else waits for them', async () => {
	vi.useFakeTimers();
	const platform = mockPlatform(), load = members('members-slow');
	let isReady = false, finish;
	__registerStreamPolicy(async () => { if (!isReady) throw new Error('No client'); await load(); }, true, 'src/live/members.js');
	const running = __holdForInit(async () => {
		setCronPlatform(platform);
		platform.publish('members-slow', 'created', row(1));
		await new Promise((done) => { finish = done; });
		isReady = true;
	})();
	// A cron job or a poll of the server itself.
	const work = _afterInit(_resolveAllLazy);
	await vi.advanceTimersByTimeAsync(120_000);
	platform.publish('members-slow', 'created', row(2));
	expect(sent(platform)).toEqual([]);
	finish();
	await running;
	await work;
	expect(load).toHaveBeenCalledOnce();
	expect(sent(platform)).toEqual([{ id: 1 }, { id: 2 }]);
});

it.each([['calls all the time', true], ['nobody calls', false]])('serves with an init that never ends: %s', async (_, hasCall) => {
	vi.useFakeTimers();
	const order = [], platform = mockPlatform(), topic = 'members-never-' + hasCall;
	const hooks = realtime({ platformContract: MOCK_PLATFORM_CONTRACT, bus: { wrap: (inner) => inner, activate: async () => { order.push('bus'); }, deactivate: async () => {} } });
	__registerStreamPolicy(members(topic), true, 'src/live/members.js');
	__holdForInit(async (ctx) => { await hooks.init(ctx); await new Promise(() => {}); })({ platform }).catch((failure) => order.push(failure.message));
	platform.publish(topic, 'created', row(1));
	for (let second = 0; second < 299; second += 23) {
		const call = hasCall && _resolveAllLazy();
		await vi.advanceTimersByTimeAsync(23_000);
		if (hasCall && second > 30) expect(await call).toBe(true);
		expect(sent(platform)).toEqual([]);
	}
	await vi.advanceTimersByTimeAsync(1_000);
	if (hasCall) await _resolveAllLazy();
	for (let i = 0; i < 20 && sent(platform).length === 0; i++) await vi.advanceTimersByTimeAsync(0);
	expect(order).toEqual(['bus']);
	expect(sent(platform)).toEqual([{ id: 1 }]);
	expect(_isLazyResolved()).toBe(hasCall);
});

it('refuses calls while init takes long, and answers them once it has ended', async () => {
	vi.useFakeTimers();
	const platform = mockPlatform(), topic = 'members-late', path = 'members-late/list', load = members(topic);
	const other = vi.fn(async () => 'pong');
	__register('members-late/ping', live.public(live(other)));
	__register(path, live.stream(topic, async () => [row(7)], { public: true, piiRedact: { fields: { email: 'omit' } } }));
	let isReady = false, finish, calls = 0;
	__registerStreamPolicy(async () => { if (!isReady) throw new Error('No client'); await load(); }, true, 'src/live/members.js');
	const running = __holdForInit(async () => {
		setCronPlatform(platform);
		await new Promise((done) => { finish = done; });
		isReady = true;
	})();
	platform.publish(topic, 'created', row(1));
	const call = (frame) => {
		const id = 'call-' + ++calls;
		handleRpc(mockWs(), toArrayBuffer(frame.batch ? frame : { ...frame, id, args: [] }), platform);
		return () => platform.sent.find(({ topic, event }) => topic === '__rpc' && event === (frame.batch ? '__batch' : id))?.data;
	};
	const refused = { ok: false, code: 'OVERLOADED', error: 'The server is still starting; retry', reason: 'queue_full', scope: 'global' };
	// One that has waited since the start, and those that come later.
	const early = call({ rpc: 'members-late/ping' });
	await vi.advanceTimersByTimeAsync(29_000);
	expect(early()).toBeUndefined();
	await vi.advanceTimersByTimeAsync(2_000);
	const late = [early, call({ rpc: 'members-late/ping' }), call({ rpc: path, stream: true })];
	const batch = call({ batch: [{ rpc: 'members-late/ping', id: 'one', args: [] }] });
	await expect(__directCall(path, [], platform)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'The server is still starting; retry' });
	await vi.advanceTimersByTimeAsync(0);
	for (const answer of late) expect(answer()).toMatchObject(refused);
	expect(batch().batch[0]).toMatchObject(refused);
	expect(other).not.toHaveBeenCalled();
	finish();
	await running;
	expect(load).toHaveBeenCalledOnce();
	expect(sent(platform)).toEqual([{ id: 1 }]);
	const ping = call({ rpc: 'members-late/ping' }), list = call({ rpc: path, stream: true });
	await vi.advanceTimersByTimeAsync(0);
	expect(ping()).toMatchObject({ ok: true, data: 'pong' });
	expect(list()).toMatchObject({ ok: true, data: [{ id: 7 }] });
	expect(JSON.stringify([platform.sent, platform.published])).not.toContain('SECRET');
});

it('lets no call pass whose wait ends in the moment in which init does', async () => {
	vi.useFakeTimers();
	const platform = mockPlatform();
	let isLoaded = false;
	__register('members-moment/ping', live.public(live(async () => isLoaded)));
	__registerStreamPolicy(async () => { await new Promise((done) => setTimeout(done, 50)); isLoaded = true; }, true, 'src/live/members.js');
	let finish;
	const running = __holdForInit(async () => { setCronPlatform(platform); await new Promise((done) => { finish = done; }); })();
	await vi.advanceTimersByTimeAsync(31_000);
	// One in every microtask, before and after the ones in which init ends.
	const calls = (async () => {
		for (let id = 0; id < 24; id++) {
			handleRpc(mockWs(), toArrayBuffer({ rpc: 'members-moment/ping', id: 'call-' + id, args: [] }), platform);
			await null;
		}
	})();
	finish();
	await calls;
	await vi.advanceTimersByTimeAsync(50);
	await running;
	await vi.advanceTimersByTimeAsync(0);
	const answers = platform.sent.filter(({ topic }) => topic === '__rpc').map(({ data }) => data.ok ? data.data : data.code);
	expect(answers).toHaveLength(24);
	expect(new Set(answers)).toEqual(new Set(['OVERLOADED', true]));
});

it('goes on after 5 minutes, and an init that ends later still fails with the file', async () => {
	vi.useFakeTimers();
	const platform = mockPlatform();
	__registerStreamPolicy(async () => { throw new Error('No client'); }, true, 'src/live/members.js');
	let finish;
	const running = __holdForInit(async () => { setCronPlatform(platform); await new Promise((done) => { finish = done; }); })();
	const call = _resolveAllLazy();
	await vi.advanceTimersByTimeAsync(30_000);
	expect(await call).toBe(true);
	await vi.advanceTimersByTimeAsync(270_000);
	expect(await _resolveAllLazy()).toBeUndefined();
	finish();
	await expect(running).rejects.toThrow(/src\/live\/members\.js did not load: No client\n.*It loaded 5 minutes after the start/);
});

it('lets init call a live function without loading the files', async () => {
	const load = members('members-inside');
	__registerStreamPolicy(load, true);
	const running = __holdForInit(async () => {
		_activateDerived(mockPlatform());
		await _resolveAllLazy();
		expect(load).not.toHaveBeenCalled();
		expect(_isLazyResolved()).toBe(false);
	})();
	const visitor = _resolveAllLazy().then(() => load.mock.calls.length);
	await running;
	expect(await visitor).toBe(1);
	expect(_isLazyResolved()).toBe(true);
});

describe('in development', () => {
	it('waits for the init that SvelteKit runs with the first request, publishes without a limit and calls for 5 seconds', async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = mockPlatform(), load = members('members-dev');
		__expectServerInit();
		__registerStreamPolicy(load, true, 'src/live/members.js', 'members');
		await __holdForInit(async () => { _activateDerived(platform); }, true)();
		platform.publish('members-dev', 'created', row(1));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(load).not.toHaveBeenCalled();
		const call = _resolveAllLazy();
		await vi.advanceTimersByTimeAsync(3_000);
		expect(load).not.toHaveBeenCalled();
		const served = __holdForServerInit(async () => { await new Promise((done) => setTimeout(done, 4_000)); return 'ready'; })();
		await vi.advanceTimersByTimeAsync(3_000);
		expect(load).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await served).toBe('ready');
		await call;
		expect(sent(platform)).toEqual([{ id: 1 }]);
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it('waits for no init that nobody runs', async () => {
		const load = members('members-alone');
		__holdForInit(async () => {}, true);
		__registerStreamPolicy(load, true, 'src/live/members.js', 'members');
		await _resolveAllLazy();
		expect(load).toHaveBeenCalledOnce();
	});

	it('starts with a file that fails, and an edit repairs it', async () => {
		const platform = mockPlatform();
		__registerStreamPolicy(async () => { throw new Error('No client'); }, true, 'src/live/members.js', 'members');
		await __holdForInit(async () => { _activateDerived(platform); }, true)();
		await expect.poll(() => { try { return platform.publish('members-edit', 'created', row(1)); } catch (failure) { return failure.code; } }).toBe('UNAVAILABLE');
		const done = _beginHmrReload();
		_prepareHmr();
		__registerStreamPolicy(members('members-edit'), true, 'src/live/members.js', 'members');
		platform.publish('members-edit', 'created', row(2));
		done();
		await expect.poll(() => sent(platform)).toEqual([{ id: 2 }]);
	});

	it('declares the policies of a file again that a reload takes from the cache', async () => {
		const platform = mockPlatform();
		_activateDerived(platform);
		// Vite evaluates an unchanged file once.
		const list = live.stream('members-cached', async () => [], { public: true, piiRedact: { fields: { email: 'omit' } } });
		const register = () => {
			__registerStreamPolicy(async () => {}, true, 'src/live/members.js', 'members');
			__register('members/list', Object.assign(async () => list, { __lazy: true }));
			__register('members/of/other', Object.assign(async () => { throw new Error('Another file'); }, { __lazy: true }));
		};
		for (const id of [1, 2]) {
			_prepareHmr();
			register();
			platform.publish('members-cached', 'created', row(id));
			await expect.poll(() => sent(platform).at(-1)).toEqual({ id });
		}
	});

	it('knows the files again after a reload that failed', async () => {
		const platform = mockPlatform(), load = members('members-again');
		_activateDerived(platform);
		__registerStreamPolicy(load, true, 'src/live/members.js', 'members');
		const before = _prepareHmr();
		__registerStreamPolicy(async () => { throw new Error('Broken save'); }, true, 'src/live/members.js', 'members');
		_restoreHmr(before);
		platform.publish('members-again', 'created', row(1));
		await expect.poll(() => sent(platform)).toEqual([{ id: 1 }]);
		expect(load).toHaveBeenCalledOnce();
	});
});
