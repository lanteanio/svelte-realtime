// The server side of the wait: who waits, and when the wait ends.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __holdForInit, __holdForServerInit, __registerSetup, __registerStreamPolicy, __registerEffect, live, __register, _prepareHmr, configureAlarm, _activateDerived, _tickCron, __registerCron, _clearCron, handleRpc } from '../src/server.js';
import { memoryAlarmStore } from './helpers/alarm-store.js';
import { toArrayBuffer } from './helpers/encode.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { _loadPolicies, _resolveAllLazy, _resetLazy } from '../src/server/lazy.js';
import { _lazyQueue } from '../src/server/state.js';
import { _projectAndRedactOrDrop } from '../src/server/publish-helpers.js';

let loaded;
beforeEach(() => {
	vi.useFakeTimers();
	_resetLazy();
	loaded = 0;
	__registerSetup('members', async () => { loaded++; return null; }, false);
});
afterEach(() => { vi.useRealTimers(); _prepareHmr(); _resetLazy(); });

it('loads setup files after init, but at once for what init calls itself', async () => {
	let finish;
	const init = __holdForInit(async (value) => { await new Promise((done) => { finish = done; }); return value; });
	const running = init('ctx');
	const call = _resolveAllLazy();
	await vi.advanceTimersByTimeAsync(5000);
	expect(loaded).toBe(0);
	finish();
	expect(await running).toBe('ctx');
	await call;
	expect(loaded).toBe(1);

	__registerSetup('again', async () => { loaded++; return null; }, false);
	await __holdForInit(async () => { await null; await _resolveAllLazy(); })();
	expect(loaded).toBe(2);
});

it('loads a file with a stream policy when init asks for it, not for a visitor or a publish before', async () => {
	const policy = vi.fn(async () => null);
	__registerStreamPolicy(policy, true);
	let ask, finish;
	const running = __holdForInit(async () => {
		await new Promise((done) => { ask = done; });
		await _loadPolicies();
		await new Promise((done) => { finish = done; });
	})();
	const call = _resolveAllLazy();
	expect(() => _projectAndRedactOrDrop('rows', { id: 1 }, false)).toThrow('not loaded yet');
	await vi.advanceTimersByTimeAsync(5000);
	expect(policy).not.toHaveBeenCalled();
	ask();
	await vi.advanceTimersByTimeAsync(0);
	expect(policy).toHaveBeenCalledTimes(1);
	expect(_projectAndRedactOrDrop('rows', { id: 1 }, false)).toEqual({ id: 1 });
	expect(loaded).toBe(0);
	finish();
	await running;
	await call;
	expect(loaded).toBe(1);
});

/** Calls a function and returns what it answers. */
async function ping(platform) {
	const id = 'call-' + ++pings;
	handleRpc(mockWs(), toArrayBuffer({ rpc: 'late/ping', id, args: [] }), platform);
	await vi.advanceTimersByTimeAsync(0);
	const answer = platform.sent.find(({ topic, event }) => topic === '__rpc' && event === id)?.data;
	return answer && (answer.ok ? answer.data : answer.code);
}
let pings = 0;

it('refuses calls while a long init prepares what the file with the middleware needs', async () => {
	const platform = mockPlatform();
	let isReady = false, finish;
	__register('late/ping', live.public(live(async () => 'pong')));
	__registerSetup('checks', async () => { if (!isReady) throw new Error('No client'); live.middleware((ctx, next) => next()); return null; }, true);
	const running = __holdForInit(async () => { await new Promise((done) => { finish = done; }); isReady = true; })();
	await vi.advanceTimersByTimeAsync(31_000);
	expect(await ping(platform)).toBe('OVERLOADED');
	await vi.advanceTimersByTimeAsync(200_000);
	expect(await ping(platform)).toBe('OVERLOADED');
	expect(loaded).toBe(0);
	finish();
	await running;
	expect(await ping(platform)).toBe('pong');
	expect(loaded).toBe(1);
});

it('loads the file with the middleware after 5 minutes if init never ends', async () => {
	const platform = mockPlatform();
	__register('late/ping', live.public(live(async () => 'pong')));
	__holdForInit(() => new Promise(() => {}))();
	await vi.advanceTimersByTimeAsync(299_000);
	expect([await ping(platform), loaded]).toEqual(['OVERLOADED', 0]);
	await vi.advanceTimersByTimeAsync(1_000);
	expect([await ping(platform), loaded]).toEqual(['pong', 1]);
});

it('answers at any time during init when no file needs it', async () => {
	const platform = mockPlatform();
	_resetLazy();
	_lazyQueue.length = 0;
	__register('late/ping', live.public(live(async () => 'pong')));
	__registerCron('late/nightly', Object.assign(async () => live.cron('0 0 * * *', 'nightly', async () => 1), { __lazy: true }));
	let finish;
	const running = __holdForInit(() => new Promise((done) => { finish = done; }))();
	try {
		for (const ms of [0, 31_000, 300_000]) {
			await vi.advanceTimersByTimeAsync(ms);
			expect(await ping(platform)).toBe('pong');
		}
		finish();
		await running;
	} finally { _clearCron(); }
});

it.each([
	['a poll of the alarm store', () => { configureAlarm({ store: memoryAlarmStore() }); }],
	['an event for an effect', (platform) => { platform.publish('orders', 'created', { id: 1 }); }],
	['a cron tick', () => { _tickCron(); }]
])('lets %s that init only started wait for its end', async (_, start) => {
	const lazy = (fn) => Object.assign(async () => fn, { __lazy: true });
	__registerEffect('jobs/onOrder', lazy(live.effect(['orders'], () => {})));
	__registerCron('jobs/nightly', lazy(live.cron('* * * * *', 'nightly', async () => 1)));
	const platform = mockPlatform();
	// A faked timer would lose the context in which init set it.
	vi.useRealTimers();
	const init = __holdForInit(async () => {
		_activateDerived(platform);
		start(platform);
		await new Promise((done) => setTimeout(done, 1500));
		expect(loaded).toBe(0);
	});
	try {
		await init();
		await _resolveAllLazy();
		expect(loaded).toBe(1);
	} finally { configureAlarm(null); _clearCron(); }
});

it('says in the log that calls wait for init, once and only when it takes long', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const lines = () => warn.mock.calls.filter(([line]) => String(line).includes('lazy.init.waiting')).length;
	try {
		for (const [ms, expected] of [[4_000, 0], [8_000, 1]]) {
			_resetLazy();
			__registerSetup('members', async () => null, false);
			const running = __holdForInit(() => new Promise((done) => setTimeout(done, ms)))();
			const calls = [_resolveAllLazy(), _resolveAllLazy()];
			await vi.advanceTimersByTimeAsync(10_000);
			await Promise.all([running, ...calls]);
			expect(lines()).toBe(expected);
		}
		expect(String(warn.mock.calls.at(-1)[0])).toContain('of its own server');
	} finally { warn.mockRestore(); }
});

it('waits no longer for an init that failed, never ends or never runs', async () => {
	const failing = __holdForInit(() => { throw new Error('no database'); });
	expect(failing).toThrow('no database');
	await _resolveAllLazy();
	expect(loaded).toBe(1);

	const rejecting = __holdForInit(async () => { throw new Error('no database'); });
	__registerSetup('second', async () => { loaded++; return null; }, false);
	await expect(rejecting()).rejects.toThrow('no database');
	await _resolveAllLazy();
	expect(loaded).toBe(2);

	__holdForInit(async () => {});
	__registerSetup('third', async () => { loaded++; return null; }, false);
	const call = _resolveAllLazy();
	await vi.advanceTimersByTimeAsync(29_000);
	expect(loaded).toBe(2);
	await vi.advanceTimersByTimeAsync(1_000);
	await call;
	expect(loaded).toBe(3);
});

it.each([['hooks.ws', (hooks) => __holdForInit(hooks, true)], ['hooks.server', (hooks) => __holdForServerInit(hooks)]])('wraps init in a frozen hook set of any kind: %s', async (_, wrap) => {
	class Hooks {
		#secret = 'private';
		init() { return 'inherited init'; }
		message() { return 'inherited'; }
		get close() { return this.#secret; }
	}
	const symbol = Symbol('hook'), ran = [], open = () => {};
	const set = Object.freeze(Object.defineProperties(Object.assign(Object.create({ unsubscribe: 'from the prototype' }), { open, init: async () => { ran.push('init'); }, [symbol]: 1 }), {
		hidden: { value: 'hidden' }, close: { get: () => 'from a getter', enumerable: true }
	}));
	const { init, ...rest } = wrap(set);
	expect(rest).toEqual({ open, close: 'from a getter', [symbol]: 1 });
	expect(init).not.toBe(set.init);
	await init();
	expect(ran).toEqual(['init']);
	const { hidden, unsubscribe } = wrap(set);
	expect([hidden, unsubscribe]).toEqual(['hidden', 'from the prototype']);
	const instance = wrap(Object.freeze(new Hooks()));
	expect(instance.message()).toBe('inherited');
	expect(await instance.init()).toBe('inherited init');
	const own = wrap(live.room({ topic: (ctx, id) => 'board:' + id, init: async () => [] }).hooks);
	expect(Object.keys(own)).toContain('open');
	expect(typeof own.init).toBe('function');
});

it('leaves other files, other hooks and a missing hook alone', async () => {
	await _resolveAllLazy();
	const hooks = { open() {}, init: async () => {} };
	const { init, ...rest } = __holdForInit(hooks);
	expect(rest).toEqual({ open: hooks.open });
	expect(init).not.toBe(hooks.init);
	__register('other/ping', live(async () => 'pong'));
	await _resolveAllLazy();
	await init();
	expect(__holdForInit(undefined)).toBeUndefined();
	expect(__holdForInit(rest)).toBe(rest);
});
