// The server side of the wait: who waits, and when the wait ends.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __holdForInit, __registerSetup, live, __register, _prepareHmr } from '../src/server.js';
import { _resolveAllLazy, _resetLazy } from '../src/server/lazy.js';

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
