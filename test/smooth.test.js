// Smoothed entities: live.smooth() registration, the sync/command handlers,
// the authoritative tick orchestration (drain -> publish updates -> send
// acks), close-path entity removal, and the vite codegen surfaces. The
// authority/codec machinery itself lives in the adapter and is tested there;
// these tests inject a scripted runtime through the _setSmoothRuntime seam
// and assert the orchestration contract around it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { resolve } from 'path';
import {
	live,
	handleRpc,
	__register,
	close,
	_setSmoothRuntime,
	_setSmoothSpecifierForTest,
	_resetSmooth,
	_prepareHmr,
	_restoreHmr,
	_smoothLoadError,
	LiveError
} from '../src/server.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform, MOCK_PLATFORM_CONTRACT } from './helpers/mock-platform.js';
import { resolvePlatformContract } from '../src/server/platform-contract.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import svelteRealtime from '../src/vite.js';
// Internal record map, for asserting a topic record is reclaimed (same module
// instance server.js uses - ESM dedupes the import).
import { _smoothTopics, _resetSmoothFanoutWarning, _purgeSmoothUser } from '../src/server/smooth.js';

// Keep duration and wall clocks on the same virtual timer axis in this suite.
beforeEach(() => setRuntimeEnv({ clock: { monotonic: () => Date.now() } }));
afterEach(() => resetRuntimeEnv());

const textEncoder = new TextEncoder();
const toArrayBuffer = (obj) => textEncoder.encode(JSON.stringify(obj)).buffer;

let _id = 0;

/** Invoke a registered handler and return the RPC reply payload. */
async function call(ws, platform, path, args) {
	const before = platform.sent.length;
	handleRpc(ws, toArrayBuffer({ rpc: path, id: 'c' + ++_id, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
	return platform.sent[before]?.data;
}

/**
 * A scripted smooth runtime: records every orchestration call and returns
 * canned drain results, so the tests pin exactly what realtime asks of the
 * authority and what it does with the answers.
 */
function fakeRuntime() {
	const entities = new Map();
	const calls = { ensure: [], enqueue: [], enqueueWs: [], drains: 0, lastDrainAt: 0, removeWs: 0, inject: [], set: [] };
	let drainQueue = [];
	const authority = {
		ensure(key, ws, initial, opts) {
			calls.ensure.push({ key, initial, ...(opts !== undefined && { opts }) });
			let e = entities.get(key);
			if (e === undefined) {
				e = { state: initial, ws, lastAckedId: 0 };
				entities.set(key, e);
			} else if (e.ws !== ws) {
				e.ws = ws;
				e.lastAckedId = 0;
			}
			return { state: e.state, lastAckedId: e.lastAckedId };
		},
		set(key, state) {
			// Mirror the real authority: replace + wake; unknown keys ignored.
			const e = entities.get(key);
			if (e === undefined) return false;
			calls.set.push({ key, state });
			e.state = state;
			return true;
		},
		get(key) {
			return entities.get(key);
		},
		enqueue(key, batch, ws) {
			calls.enqueue.push({ key, batch });
			calls.enqueueWs.push(ws);
			return true;
		},
		inject(key, cmd) {
			// Mirror the real authority: a server-initiated command is accepted only
			// for a live entity (unknown key -> false, the cue the caller uses to skip
			// arming). The drained effect is scripted via queueDrain in the test.
			calls.inject.push({ key, cmd });
			return entities.has(key);
		},
		drain() {
			calls.drains++;
			calls.lastDrainAt = Date.now();
			const result = drainQueue.length > 0 ? drainQueue.shift() : { updates: [], acks: [], events: [], idle: true };
			if (Object.hasOwn(result, 'throws')) throw result.throws;
			// The real authority advances each entity's state during the drain, so a
			// post-drain catalog() reflects this tick's updates. Mirror that here so the
			// interest relevancy pass (which reads catalog() after drain) sees the moved
			// states, not the stale initial.
			for (const u of (result.updates || [])) {
				const e = entities.get(u.key);
				if (e) e.state = u.state;
			}
			return result;
		},
		remove(key) {
			return entities.delete(key);
		},
		removeWs(ws) {
			calls.removeWs++;
			const removed = [];
			for (const [k, e] of entities) {
				if (e.ws === ws) {
					entities.delete(k);
					removed.push(k);
				}
			}
			return removed;
		},
		catalog() {
			return [...entities].map(([key, e]) => ({ key, state: e.state }));
		},
		get size() {
			return entities.size;
		}
	};
	return {
		calls,
		entities,
		queueDrain(result) {
			drainQueue.push(result);
		},
		mod: {
			SMOOTH_TOPIC_PREFIX: '__smooth:',
			SmoothDrainError: class SmoothDrainError extends Error {
				constructor(cause, partial, failures = []) {
					super('drain failed', { cause });
					Object.defineProperty(this, 'partial', { value: partial });
					this.failures = failures;
				}
			},
			createSmoothAuthority: () => authority,
			createSmoothWireCodec: () => ({
				capability: 'smooth.protocol:1',
				schemaVersion: 1,
				encode: () => null,
				state: { onAttach: () => null, onDetach: () => {} }
			})
		}
	};
}

/** A mock platform extended with recording wire methods. */
function wirePlatform() {
	const p = mockPlatform();
	p.wirePublished = [];
	p.wireSent = [];
	p.publishWire = (topic, event, data, codec, options) => {
		p.wirePublished.push({ topic, event, data, options });
		return true;
	};
	p.sendWire = (ws, topic, event, data, codec) => {
		p.wireSent.push({ ws, topic, event, data });
		return 1;
	};
	return p;
}

function registerSmooth(moduleName, smoothExport) {
	__register(moduleName + '/shape/__smooth/sync', smoothExport.__smoothSync, moduleName);
	__register(moduleName + '/shape/__smooth/command', smoothExport.__smoothCommand, moduleName);
	__register(moduleName + '/shape/__smooth/center', smoothExport.__smoothCenter, moduleName);
	__register(moduleName + '/shape/__smooth/shoot', smoothExport.__smoothShoot, moduleName);
}

let moduleSeq = 0;

function declareShape(extra = {}) {
	const name = 'sm' + ++moduleSeq;
	const shape = live.smooth({
		topic: (ctx, roomId) => 'shape:' + roomId,
		topicArgs: 1,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		...extra
	});
	registerSmooth(name, shape);
	return { name, shape };
}

describe('live.smooth config validation', () => {
	it('requires a function and cells mode for observer roles', () => {
		const interest = { radius: 100, position: state => state, observer: () => true };
		expect(() => declareShape({ interest })).toThrow('interest.observer');
		expect(() => declareShape({ interest: { ...interest, cells: true, observer: true } })).toThrow('interest.observer');
	});

	it('refuses duplicate literal topics and restores their reservations after a failed reload', () => {
		const config = { topic: 'literal-smooth-declaration', apply: (state) => state, initial: {} };
		live.smooth(config);
		expect(() => live.smooth(config)).toThrow(/duplicates a declaration/);

		const previous = _prepareHmr();
		live.smooth({ ...config, topic: 'smooth-failed-reload-declaration' });
		_restoreHmr(previous);
		expect(() => live.smooth(config)).toThrow(/duplicates a declaration/);
		expect(() => live.smooth({ ...config, topic: 'smooth-failed-reload-declaration' })).not.toThrow();
		_resetSmooth();
	});

	it('rejects a missing config object', () => {
		expect(() => live.smooth()).toThrow('config object');
	});
	it('rejects a missing topic', () => {
		expect(() => live.smooth({ apply: () => ({}), initial: {} })).toThrow('topic');
	});
	it('rejects a missing apply', () => {
		expect(() => live.smooth({ topic: 't', initial: {} })).toThrow('apply');
	});
	it('rejects a missing initial', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}) })).toThrow('initial');
	});
	it('rejects a non-function onMissing', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, onMissing: 5 })).toThrow('onMissing');
	});
	it('rejects a non-positive tickMs', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, tickMs: 0 })).toThrow('tickMs');
	});
	it('rejects a non-positive broadcastHz', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, broadcastHz: 0 })).toThrow('broadcastHz');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, broadcastHz: -20 })).toThrow('broadcastHz');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, broadcastHz: NaN })).toThrow('broadcastHz');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, broadcastHz: '20' })).toThrow('broadcastHz');
	});
	it('rejects a queueCap that is not an integer of at least 1', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, queueCap: 0 })).toThrow('queueCap');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, queueCap: 1.5 })).toThrow('queueCap');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, queueCap: Infinity })).toThrow('queueCap');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, queueCap: '64' })).toThrow('queueCap');
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, queueCap: 1 })).not.toThrow();
	});
});

describe('live.smooth sync', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		_resetTenantResolver();
		vi.useRealTimers();
	});

	it('refuses a dynamic sync that resolves to an unmounted literal', async () => {
		declareShape({ topic: 'reserved:1', topicArgs: 0 });
		const other = declareShape({ topic: (ctx, name) => name });
		const result = await call(mockWs({ id: 'guest' }), wirePlatform(), other.name + '/shape/__smooth/sync', ['reserved:1']);
		expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(_smoothTopics.has('reserved:1')).toBe(false);
	});

	it('keeps overlapping dynamic declarations separate while a world is joining and after admission', async () => {
		const owner = declareShape({ interest: { radius: 100, position: state => state } });
		const other = declareShape({ topic: (ctx, name) => name });
		const path = other.name + '/shape/__smooth/';
		const joining = wirePlatform();
		let release;
		joining.subscribe = () => new Promise(resolve => { release = resolve; });
		const ws = mockWs({ id: 'one' });
		const platform = wirePlatform();
		expect(await call(ws, joining, owner.name + '/shape/__smooth/sync', ['1'])).toBeUndefined();
		expect(typeof release).toBe('function');
		const denied = { ok: false, code: 'FORBIDDEN' };
		expect(await call(mockWs({ id: 'two' }), platform, path + 'sync', ['shape:1'])).toMatchObject(denied);
		release(null);
		await vi.advanceTimersByTimeAsync(1);
		expect(joining.sent[0].data.ok).toBe(true);
		expect(await call(ws, platform, path + 'sync', ['shape:1'])).toMatchObject(denied);
		expect(await call(ws, platform, path + 'command', ['shape:1', [{ id: 1, cmd: { dx: 1 } }]])).toMatchObject(denied);
		expect(await call(ws, platform, path + 'center', ['shape:1', { x: 1, y: 1 }])).toMatchObject(denied);
		expect(await call(ws, platform, path + 'sync', ['other:1'])).toMatchObject({ ok: true });
	});

	it('prevents an old guard completion from reclaiming a name after hot reload', async () => {
		let release;
		const old = declareShape({ guard: () => new Promise(resolve => { release = resolve; }) });
		const ws = mockWs({ id: 'one' });
		const platform = wirePlatform();
		expect(await call(ws, platform, old.name + '/shape/__smooth/sync', ['one'])).toBeUndefined();
		const previous = _prepareHmr();
		try {
			const fresh = declareShape();
			release();
			await vi.advanceTimersByTimeAsync(1);
			expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			expect(_smoothTopics.has('shape:one')).toBe(false);
			expect(await call(ws, platform, fresh.name + '/shape/__smooth/sync', ['one'])).toMatchObject({ ok: true });
		} finally { _restoreHmr(previous); }
	});

	it('passes the tenant wire name to the observer predicate', async () => {
		_setTenantResolver(u => u.org);
		const observer = vi.fn((_id, topic) => topic === '@t/a/shape:r1');
		const { name } = declareShape({ interest: { cells: true, radius: 100, position: state => state, observer } });
		for (const org of ['a', 'b']) {
			const ws = mockWs({ id: 'pat', org });
			const result = await call(ws, wirePlatform(), name + '/shape/__smooth/sync', ['r1']);
			expect(observer).toHaveBeenCalledWith('pat', '@t/' + org + '/shape:r1');
			expect(result.data.states.map(e => e.key)).toEqual(org === 'a' ? [] : ['pat']);
		}
	});

	it('isolates the smooth record and wire topic per tenant', async () => {
		_setTenantResolver((u) => u.org);
		const { name } = declareShape();
		const wsA = mockWs({ id: 'u1', org: 'a' });
		const wsB = mockWs({ id: 'u2', org: 'b' });
		await call(wsA, wirePlatform(), name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, wirePlatform(), name + '/shape/__smooth/sync', ['r1']);
		// Same logical room id, two tenants -> two distinct records + wire topics; the
		// un-prefixed (shared) record never exists, so no cross-tenant entity/relay.
		expect(_smoothTopics.has('@t/a/shape:r1')).toBe(true);
		expect(_smoothTopics.has('@t/b/shape:r1')).toBe(true);
		expect(_smoothTopics.has('shape:r1')).toBe(false);
		expect(wsA.isSubscribed('__smooth:@t/a/shape:r1')).toBe(true);
		expect(wsB.isSubscribed('__smooth:@t/b/shape:r1')).toBe(true);
		expect(wsA.isSubscribed('__smooth:@t/b/shape:r1')).toBe(false);
	});

	it('refuses a tenant-scoped smooth sync that the subscribe hooks never saw', async () => {
		_setTenantResolver((u) => u.org);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { name } = declareShape();
			const ws = mockWs({ id: 'u1', org: 'a' });
			const platform = wirePlatform();
			platform.subscribeHook = null;
			const res = await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
			expect(res).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(ws.isSubscribed('__smooth:@t/a/shape:r1')).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});

	it.each([['INTERNAL_ERROR', 'UNAVAILABLE'], [false, 'FORBIDDEN'], ['UNAUTHENTICATED', 'UNAUTHENTICATED']])('answers a subscribe hook that ends in %s with %s', async (denial, code) => {
		const { name } = declareShape();
		const platform = wirePlatform();
		platform.subscribeHook = () => denial;
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res).toMatchObject({ ok: false, code });
	});

	it('subscribes the socket, ensures the entity, and returns the catalog basis', async () => {
		const { name } = declareShape();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const res = await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res.ok).toBe(true);
		expect(res.data.topic).toBe('shape:r1');
		expect(typeof res.data.t).toBe('number');
		expect(res.data.you).toBe('u1');
		expect(res.data.ack).toBe(0);
		expect(res.data.states).toEqual([{ key: 'u1', state: { x: 0, y: 0 } }]);
		expect(ws.isSubscribed('__smooth:shape:r1')).toBe(true);
		expect(rt.calls.ensure).toHaveLength(1);
	});

	// A re-sync exists to recover correct state, so it must never serve a
	// remembered roster. The authority REPLACES e.state on every command, and a
	// tick only carries entities that changed THAT tick, so an entity that moved
	// and then stopped would never be re-sent to a client handed a cached roster.
	it('always serves fresh state, including a state-only change with no membership change', async () => {
		const { name } = declareShape();
		const wsA = mockWs({ id: 'A' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(mockWs({ id: 'B' }), platform, name + '/shape/__smooth/sync', ['r1']);

		rt.entities.get('B').state = { x: 99, y: 99 };
		const res2 = await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res2.ok).toBe(true);
		expect(res2.data.states.find((s) => s.key === 'B').state).toEqual({ x: 99, y: 99 });
		expect(res2.data.you).toBe('A');

		// A leave+rejoin returns the catalog to its original SIZE - the case a
		// size-based invalidation misses, and exactly the reconnect a re-sync serves.
		rt.entities.delete('B');
		rt.entities.set('C', { state: { x: 5, y: 5 }, ws: {}, lastAckedId: 0 });
		const res3 = await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res3.data.states.map((s) => s.key).sort()).toEqual(['A', 'C']);
		expect(res3.data.states.find((s) => s.key === 'C').state).toEqual({ x: 5, y: 5 });
	});

	it('refuses a re-sync flood from one connection, and lets a legitimate burst through', async () => {
		const { name } = declareShape();
		const wsA = mockWs({ id: 'A' });
		const platform = wirePlatform();

		// A reconnect burst stays under the allowance.
		for (let i = 0; i < 5; i++) {
			const ok = await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
			expect(ok.ok).toBe(true);
		}
		// Past it the RPC is refused rather than answered with the whole roster.
		const denied = await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(denied.ok).toBe(false);
		expect(denied.code).toBe('RATE_LIMITED');

		// The allowance is per connection, so another client is unaffected.
		const other = await call(mockWs({ id: 'Z' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(other.ok).toBe(true);

		// It refills on the next window.
		await vi.advanceTimersByTimeAsync(1100);
		const after = await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(after.ok).toBe(true);
	});

	it('resolves a function-shaped initial per entity key', async () => {
		const { name } = declareShape({ initial: (key) => ({ x: 0, y: 0, who: key }) });
		const res = await call(mockWs({ id: 'u2' }), wirePlatform(), name + '/shape/__smooth/sync', ['r1']);
		expect(res.data.states).toEqual([{ key: 'u2', state: { x: 0, y: 0, who: 'u2' } }]);
	});

	it('surfaces a subscribe denial as an error reply', async () => {
		const { name } = declareShape();
		const platform = wirePlatform();
		platform.checkSubscribe = () => 'FORBIDDEN';
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res.ok).toBe(false);
		expect(res.code).toBe('FORBIDDEN');
	});

	it('runs the guard before resolving anything', async () => {
		const { name } = declareShape({
			guard: async (ctx, roomId) => {
				if (roomId === 'locked') throw new Error('denied');
			}
		});
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), name + '/shape/__smooth/sync', ['locked']);
		expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN', error: 'Access denied' });
	});

	it.each(['Command', 'Action', 'Center', 'Shoot'])('classifies guard refusals on %s and passes only room arguments', async kind => {
		const guard = vi.fn(() => { throw new Error('private reason'); });
		const { shape } = declareShape({ guard, onAction: () => {} });
		const ctx = { ws: mockWs({ id: 'u1' }), user: { id: 'u1' } };
		const invoke = () => shape['__smooth' + kind](ctx, 'locked', { x: 4, y: 5 });
		await expect(invoke()).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Access denied' });
		expect(guard).toHaveBeenCalledExactlyOnceWith(ctx, 'locked');
		const typed = new LiveError('RATE_LIMITED', 'Please wait');
		guard.mockRejectedValueOnce(typed);
		await expect(invoke()).rejects.toBe(typed);
	});

});

describe('live.smooth without the adapter smooth plugin', () => {
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		_setSmoothSpecifierForTest(null);
	});

	it('reports an actionable error instead of a resolution crash', async () => {
		// Force the lazy plugin import to reject (bogus specifier) so this
		// exercises the load-failure path regardless of whether the installed
		// adapter ships the smooth plugin.
		_setSmoothRuntime(null);
		_setSmoothSpecifierForTest('svelte-adapter-uws/plugins/__smooth_absent__');
		const { name } = declareShape();
		const platform = wirePlatform();
		handleRpc(mockWs({ id: 'u1' }), toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'c' + ++_id, args: ['r1'] }), platform);
		const deadline = Date.now() + 2000;
		while (platform.sent.length === 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 5));
		}
		const res = platform.sent[0]?.data;
		expect(res).toBeDefined();
		// Vite gives the failed import a code that hides the message, Node does not.
		expect(res).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', error: expect.stringMatching(/could not load the smooth plugin|^Internal server error$/) });
		expect(res.error).not.toContain('__smooth_absent__');
	});

	it('a runtime injected while the real import is in flight is not clobbered by its settlement', async () => {
		_setSmoothRuntime(null);
		const local = fakeRuntime();
		const { name } = declareShape();
		const platform = wirePlatform();
		const ws = mockWs({ id: 'u1' });
		// Kick off a sync against the real lazy loader (the import of the
		// adapter subpath rejects in this repo), then inject the scripted
		// runtime before that import settles. The pending sync and every
		// later call must ride the injected runtime - the late rejection
		// must neither error the sync nor reinstate the loader.
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'c' + ++_id, args: ['r1'] }), platform);
		_setSmoothRuntime(local.mod);
		const deadline = Date.now() + 2000;
		while (platform.sent.length === 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 5));
		}
		const res = platform.sent[0]?.data;
		expect(res).toBeDefined();
		expect(res.ok).toBe(true);
		expect(res.data.states).toEqual([{ key: 'u1', state: { x: 0, y: 0 } }]);
		expect(local.calls.ensure).toHaveLength(1);

		// A later sync still rides the injected runtime.
		handleRpc(mockWs({ id: 'u2' }), toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'c' + ++_id, args: ['r1'] }), platform);
		while (platform.sent.length < 2 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 5));
		}
		const res2 = platform.sent[1]?.data;
		expect(res2).toBeDefined();
		expect(res2.ok).toBe(true);
		expect(local.calls.ensure).toHaveLength(2);
	});
});

describe('smooth load-error classification', () => {
	it('a missing module surfaces as a plugin installation fault', () => {
		for (const code of ['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED']) {
			const e = _smoothLoadError(Object.assign(new Error('not found'), { code }));
			expect(e).toBeInstanceOf(LiveError);
			expect(e.code).toBe('INTERNAL_ERROR');
			expect(e.message).toContain('could not load the smooth plugin');
		}
	});

	it('keeps unexpected failures server-side', () => {
		const cause = new SyntaxError('Unexpected token');
		const broken = _smoothLoadError(cause);
		expect(broken).not.toBeInstanceOf(LiveError);
		expect(broken.cause).toBe(cause);
		expect(broken.message).not.toContain('Unexpected token');
		expect(broken.message).not.toContain('could not load the smooth plugin');
		const weird = _smoothLoadError('plain string rejection');
		expect(weird.cause).toBe('plain string rejection');
		expect(weird.message).not.toContain('plain string rejection');
		const empty = _smoothLoadError(undefined);
		expect(empty.message).toContain('failed to load');
	});
});

describe('live.smooth commands and the authoritative tick', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	it('enqueues after sync, drains on the tick, publishes with sender exclusion, and acks the owner', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 5, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 3, state: { x: 5, y: 0 } }],
			idle: true
		});

		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 3, cmd: { dx: 5 } }]]);
		expect(rt.calls.ensure).toHaveLength(1);
		expect(rt.calls.enqueue).toEqual([{ key: 'u1', batch: [{ id: 3, cmd: { dx: 5 } }] }]);
		expect(rt.calls.drains).toBe(0);

		await vi.advanceTimersByTimeAsync(20);
		expect(rt.calls.drains).toBe(1);
		expect(platform.wirePublished).toHaveLength(1);
		expect(platform.wirePublished[0].topic).toBe('__smooth:shape:r1');
		expect(platform.wirePublished[0].event).toBe('update');
		expect(platform.wirePublished[0].data).toEqual({ key: 'u1', data: { x: 5, y: 0 } });
		expect(platform.wirePublished[0].options).toEqual({ excludeWs: ws, seq: false });
		expect(platform.wireSent).toHaveLength(1);
		expect(platform.wireSent[0].event).toBe('ack');
		expect(platform.wireSent[0].data.id).toBe(3);
		expect(platform.wireSent[0].data.state).toEqual({ x: 5, y: 0 });
		expect(typeof platform.wireSent[0].data.t).toBe('number');
	});

	it('publishes without exclusion when noEcho is off', async () => {
		const { name } = declareShape({ tickMs: 20, noEcho: false });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({ updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished[0].options?.excludeWs).toBeUndefined();
	});

	it('does not announce a join that departed or was purged before its tick', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const platform = wirePlatform();
		await call(mockWs({ id: 'viewer' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(20);
		platform.wirePublished.length = 0;
		const departed = mockWs({ id: 'departed' });
		await call(departed, platform, name + '/shape/__smooth/sync', ['r1']);
		await close(departed, { platform });
		await call(mockWs({ id: 'purged' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(_smoothTopics.get('shape:r1').pendingJoins.has('purged')).toBe(true);
		_purgeSmoothUser(null, 'purged');
		expect(_smoothTopics.get('shape:r1').pendingJoins.has('purged')).toBe(false);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter(p => p.event === 'update')).toEqual([]);
	});

	it('excludes only commanded updates - onMissing motion reaches its owner', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const owner = mockWs({ id: 'u1' });
		const drifter = mockWs({ id: 'u2' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [
				{ key: 'u1', state: { x: 5, y: 0 }, ws: owner, commanded: true },
				{ key: 'u2', state: { x: 7, y: 0 }, ws: drifter, commanded: false }
			],
			acks: [],
			idle: true
		});
		await call(owner, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(owner, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 5 } }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished).toHaveLength(2);
		// Commanded: the acknowledgement is the owner's copy, so the owner is excluded.
		expect(platform.wirePublished[0].data).toEqual({ key: 'u1', data: { x: 5, y: 0 } });
		expect(platform.wirePublished[0].options).toEqual({ excludeWs: owner, seq: false });
		// onMissing motion produced no acknowledgement, so the owner must hear the broadcast.
		expect(platform.wirePublished[1].data).toEqual({ key: 'u2', data: { x: 7, y: 0 } });
		expect(platform.wirePublished[1].options?.excludeWs).toBeUndefined();
	});

	it('broadcastHz gates updates to every Nth tick, coalescing skipped motion into the current state', async () => {
		// tickMs 20 = 50 ticks/s; broadcastHz 25 = broadcast every 2nd tick.
		const { name } = declareShape({ tickMs: 20, broadcastHz: 25 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 1, state: { x: 1, y: 0 } }],
			idle: false
		});
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 2, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 2, state: { x: 2, y: 0 } }],
			idle: false
		});
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 3, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 3, state: { x: 3, y: 0 } }],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);

		// Tick 1 (skipped): no update on the wire, but the acknowledgement still
		// went out - the owner's reconciliation never lags behind the gate.
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		expect(platform.wireSent).toHaveLength(1);
		expect(platform.wireSent[0].data.id).toBe(1);

		// Tick 2 (send): ONE update carrying the CURRENT state - the skipped
		// tick's motion is coalesced, not replayed and not lost.
		await vi.advanceTimersByTimeAsync(20);
		let ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(1);
		expect(ups[0].data).toEqual({ key: 'u1', data: { x: 2, y: 0 } });
		expect(ups[0].options).toEqual({ excludeWs: ws, seq: false });
		expect(platform.wireSent).toHaveLength(2);

		// Tick 3 (off-cadence but idle): motion stopped, so the final rest state
		// flushes immediately instead of waiting out the gate.
		await vi.advanceTimersByTimeAsync(20);
		ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(2);
		expect(ups[1].data).toEqual({ key: 'u1', data: { x: 3, y: 0 } });
		expect(platform.wireSent).toHaveLength(3);
	});

	it('a gated flush carries every mover of the window, each at its current state', async () => {
		const { name } = declareShape({ tickMs: 20, broadcastHz: 25 });
		const w1 = mockWs({ id: 'u1' });
		const w2 = mockWs({ id: 'u2' });
		const platform = wirePlatform();
		// u2 moves only on the skipped tick; u1 moves on both. The flush must
		// carry BOTH - u1 at its newest state, u2 at its last (still-current) one.
		rt.queueDrain({
			updates: [
				{ key: 'u1', state: { x: 1, y: 0 }, ws: w1, commanded: true },
				{ key: 'u2', state: { x: 10, y: 0 }, ws: w2, commanded: false }
			],
			acks: [],
			idle: false
		});
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 2, y: 0 }, ws: w1, commanded: true }],
			acks: [],
			idle: true
		});
		await call(w1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(w2, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(w1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		// u2 needs an entity for the flush to read its current state from.
		await call(w2, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 10 } }]]);

		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(20);
		const ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(2);
		expect(ups[0].data).toEqual({ key: 'u1', data: { x: 2, y: 0 } });
		expect(ups[1].data).toEqual({ key: 'u2', data: { x: 10, y: 0 } });
	});

	it('phase-staggers movers across sub-ticks while coalescing each entity to its current state', async () => {
		const { name } = declareShape({ tickMs: 20, stagger: true, broadcastHz: 25 });
		const w1 = mockWs({ id: 'u1' });
		const w2 = mockWs({ id: 'u2' });
		const platform = wirePlatform();
		// stride = 2: u1 takes phase 0 (flushes on tick 2), u2 takes phase 1
		// (flushes on tick 1). u2 moves only on tick 1; u1 moves on both ticks.
		rt.queueDrain({
			updates: [
				{ key: 'u1', state: { x: 1, y: 0 }, ws: w1, commanded: true },
				{ key: 'u2', state: { x: 10, y: 0 }, ws: w2, commanded: false }
			],
			acks: [],
			idle: false
		});
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 2, y: 0 }, ws: w1, commanded: true }],
			acks: [],
			idle: true
		});
		await call(w1, platform, name + '/shape/__smooth/sync', ['r1']);
		// u2 needs an entity for the flush to read its current state from.
		await call(w2, platform, name + '/shape/__smooth/sync', ['r1']);

		// Tick 1 (slot 1): u2 publishes immediately; u1 stays buffered for slot 0.
		await vi.advanceTimersByTimeAsync(20);
		let ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(1);
		expect(ups[0].data).toEqual({ key: 'u2', data: { x: 10, y: 0 } });
		expect(ups[0].options?.excludeWs).toBeUndefined();

		// Tick 2 (slot 0): u1 publishes its coalesced current state; u2 is not resent.
		await vi.advanceTimersByTimeAsync(20);
		ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(2);
		expect(ups[1].data).toEqual({ key: 'u1', data: { x: 2, y: 0 } });
		expect(ups[1].options).toEqual({ excludeWs: w1, seq: false });
	});

	function assertStaggerInvariants(rec) {
		if (rec.pendingBuckets === null) return;
		let total = 0;
		if (rec.phaseCounts !== null) {
			const expected = new Int32Array(rec.phaseCounts.length);
			for (const p of rec.entityPhase.values()) expected[p]++;
			expect([...rec.phaseCounts]).toEqual([...expected]);
			for (const b of rec.pendingBuckets) total += b.size;
		} else {
			for (const b of rec.pendingBuckets.values()) {
				expect(b.size).toBeGreaterThan(0);
				total += b.size;
			}
		}
		expect(rec.pendingWire.size).toBe(total);
	}

	it('distributes 60Hz/20Hz broadcast updates evenly across all 3 sub-ticks and flushes remaining buckets on idle', async () => {
		const tickMs = 1000 / 60;
		const { name } = declareShape({ tickMs, stagger: true, broadcastHz: 20 });
		const platform = wirePlatform();
		const batches = [];
		platform.publishWireBatch = (topic, event, entries) => {
			batches.push({ topic, event, entries });
			for (const e of entries) platform.wirePublished.push({ topic, event, data: e.data, options: e.excludeWs ? { excludeWs: e.excludeWs, seq: false } : { seq: false } });
			return true;
		};
		const sockets = Array.from({ length: 60 }, (_, i) => mockWs({ id: 'p' + i }));
		// Dispatch all 60 joins within the same tick window before the first timer fires.
		for (let i = 0; i < sockets.length; i++) {
			handleRpc(sockets[i], toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'j' + i, args: ['r1'] }), platform);
		}
		await vi.advanceTimersByTimeAsync(1);
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.authority.size).toBe(60);
		expect(rec.tickNo).toBe(0);

		// Run 9 active ticks (3 full broadcast cycles) + 1 idle tick.
		for (let t = 1; t <= 9; t++) {
			rt.queueDrain({
				updates: sockets.map((ws, i) => ({ key: 'p' + i, state: { x: t * 10 + i, y: 0 }, ws, commanded: true })),
				acks: [],
				idle: false
			});
		}
		rt.queueDrain({ updates: [], acks: [], idle: true });

		const perTickCounts = [];
		const seenTicksByKey = new Map();
		for (let t = 1; t <= 9; t++) {
			const before = platform.wirePublished.length;
			const batchBefore = batches.length;
			await vi.advanceTimersByTimeAsync(t === 1 ? 16 : 17);
			assertStaggerInvariants(rec);
			// One batched publishWireBatch call of 20 entities per sub-tick.
			expect(batches.length - batchBefore).toBe(1);
			const batch = platform.wirePublished.slice(before).filter((p) => p.event === 'update');
			perTickCounts.push(batch.length);
			for (const msg of batch) {
				const key = msg.data.key;
				const idx = Number(key.slice(1));
				// Every published entity carries its CURRENT state at tick t.
				expect(msg.data.data).toEqual({ x: t * 10 + idx, y: 0 });
				let arr = seenTicksByKey.get(key);
				if (!arr) { arr = []; seenTicksByKey.set(key, arr); }
				arr.push(t);
			}
		}
		// Zero 3x sawtooth: every tick publishes exactly 20 of the 60 entities.
		expect(perTickCounts).toEqual([20, 20, 20, 20, 20, 20, 20, 20, 20]);
		// Every entity broadcasts exactly once every 3 ticks (exact 20Hz cadence).
		expect(seenTicksByKey.size).toBe(60);
		for (const ticks of seenTicksByKey.values()) {
			expect(ticks).toHaveLength(3);
			expect(ticks[1] - ticks[0]).toBe(3);
			expect(ticks[2] - ticks[1]).toBe(3);
		}
		// Idle tick flushes only the 40 entities whose latest tick-9 state was buffered
		// in the other 2 buckets (the 20 flushed on tick 9 are not duplicated).
		const beforeIdle = platform.wirePublished.length;
		await vi.advanceTimersByTimeAsync(17);
		const idleBatch = platform.wirePublished.slice(beforeIdle).filter((p) => p.event === 'update');
		expect(idleBatch).toHaveLength(40);
		expect(rec.pendingWire.size).toBe(0);
		assertStaggerInvariants(rec);
		for (const msg of idleBatch) {
			const idx = Number(msg.data.key.slice(1));
			expect(msg.data.data).toEqual({ x: 90 + idx, y: 0 });
		}
	});

	it('rebalances phase buckets across join/leave churn and drops pending updates for removed entities', async () => {
		const { name } = declareShape({ tickMs: 1000 / 60, stagger: true, broadcastHz: 20 });
		const platform = wirePlatform();
		const sockets = Array.from({ length: 9 }, (_, i) => mockWs({ id: 'c' + i }));
		for (let i = 0; i < sockets.length; i++) {
			await call(sockets[i], platform, name + '/shape/__smooth/sync', ['r1']);
		}
		// Tick 1 assigns phases 0,1,2,0,1,2,0,1,2 -> counts [3, 3, 3] and flushes phase 1.
		rt.queueDrain({
			updates: sockets.map((ws, i) => ({ key: 'c' + i, state: { x: i + 1, y: 0 }, ws, commanded: true })),
			acks: [],
			idle: false
		});
		await vi.advanceTimersByTimeAsync(17);
		const rec = _smoothTopics.get('shape:r1');
		expect([...rec.phaseCounts]).toEqual([3, 3, 3]);
		expect(rec.pendingWire.size).toBe(6);
		assertStaggerInvariants(rec);

		// Disconnect all 3 phase-0 entities while their tick-1 updates are still pending.
		close(sockets[0], { platform });
		close(sockets[3], { platform });
		close(sockets[6], { platform });
		expect([...rec.phaseCounts]).toEqual([0, 3, 3]);
		expect(rec.entityPhase.size).toBe(6);
		expect(rec.pendingWire.size).toBe(3);
		assertStaggerInvariants(rec);

		// Join 3 new entities: min-load assignment fills phase 0 back to [3, 3, 3].
		const newcomers = [mockWs({ id: 'n0' }), mockWs({ id: 'n1' }), mockWs({ id: 'n2' })];
		for (let i = 0; i < newcomers.length; i++) {
			await call(newcomers[i], platform, name + '/shape/__smooth/sync', ['r1']);
		}
		rt.queueDrain({
			updates: newcomers.map((ws, i) => ({ key: 'n' + i, state: { x: 100 + i, y: 0 }, ws, commanded: true })),
			acks: [],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });

		const beforeTick2 = platform.wirePublished.length;
		await vi.advanceTimersByTimeAsync(17); // tick 2 (slot 2): newcomers assigned to phase 0
		expect([...rec.phaseCounts]).toEqual([3, 3, 3]);
		expect(rec.pendingWire.size).toBe(3);
		assertStaggerInvariants(rec);
		const tick2Keys = platform.wirePublished.slice(beforeTick2).filter((p) => p.event === 'update').map((p) => p.data.key);
		expect(tick2Keys.sort()).toEqual(['c2', 'c5', 'c8']);

		// Disconnect all 3 pending newcomers BEFORE tick 3: pendingWire.size must drop to 0.
		close(newcomers[0], { platform });
		close(newcomers[1], { platform });
		close(newcomers[2], { platform });
		expect(rec.pendingWire.size).toBe(0);
		assertStaggerInvariants(rec);

		const beforeTick3 = platform.wirePublished.length;
		await vi.advanceTimersByTimeAsync(17); // tick 3 (idle): nothing left buffered
		expect(platform.wirePublished.slice(beforeTick3).filter((p) => p.event === 'update')).toHaveLength(0);
		assertStaggerInvariants(rec);
	});

	it('rejects a non-boolean stagger option', () => {
		expect(() => declareShape({ stagger: 'false' })).toThrow(/stagger/);
	});

	it('staggers same-cell motion and sends arrivals and cell transitions immediately', async () => {
		const tickMs = 1000 / 60;
		rt.mod.createCellWireCodec = () => ({ capability: 'cellsnap.protocol:1', schemaVersion: 1, encode: () => null, shared: true });
		const { name } = declareShape({
			tickMs,
			stagger: true, broadcastHz: 20,
			interest: { cells: true, radius: 100, cell: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const platform = wirePlatform();
		const sockets = Array.from({ length: 6 }, (_, i) => mockWs({ id: 'cell' + i }));
		for (let i = 0; i < sockets.length; i++) {
			await call(sockets[i], platform, name + '/shape/__smooth/sync', ['r1']);
		}
		// All six arrive, then move in cell 0,0. On tick 4 two cross boundaries.
		for (let t = 1; t <= 3; t++) {
			rt.queueDrain({
				updates: sockets.map((ws, i) => ({ key: 'cell' + i, state: { x: t * 10 + i, y: 0 }, ws, commanded: true })),
				acks: [],
				idle: false
			});
		}
		rt.queueDrain({
			updates: [
				{ key: 'cell0', state: { x: 250, y: 0 }, ws: sockets[0], commanded: true },
				{ key: 'cell1', state: { x: 350, y: 0 }, ws: sockets[1], commanded: true }
			],
			acks: [],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });

		const rec = _smoothTopics.get('shape:r1');
		const cellCounts = [];
		for (let t = 1; t <= 3; t++) {
			const before = platform.wirePublished.length;
			await vi.advanceTimersByTimeAsync(17);
			assertStaggerInvariants(rec);
			const cellUpdates = platform.wirePublished
				.slice(before)
				.filter((p) => p.topic.startsWith('__smoothcell:') && p.event === 'update');
			cellCounts.push(cellUpdates.length);
		}
		expect(cellCounts).toEqual([6, 2, 2]);

		// Tick 4 sends cell1 and the off-phase cell0 together.
		const beforeT4 = platform.wirePublished.length;
		await vi.advanceTimersByTimeAsync(17);
		const t4Frames = platform.wirePublished.slice(beforeT4);
		expect(t4Frames.some((p) => p.topic.endsWith('#0,0') && p.event === 'remove' && p.data.key === 'cell1')).toBe(true);
		expect(t4Frames.some((p) => p.topic.endsWith('#3,0') && p.event === 'update' && p.data.key === 'cell1')).toBe(true);
		expect(t4Frames.some((p) => p.topic.endsWith('#0,0') && p.event === 'remove' && p.data.key === 'cell0')).toBe(true);
		expect(t4Frames.some((p) => p.topic.endsWith('#2,0') && p.event === 'update' && p.data.key === 'cell0')).toBe(true);

		// Tick 5 flushes other buffered movement without repeating transitions.
		const beforeT5 = platform.wirePublished.length;
		await vi.advanceTimersByTimeAsync(17);
		const t5Frames = platform.wirePublished.slice(beforeT5);
		expect(t5Frames.some((p) => p.data.key === 'cell0')).toBe(false);
		expect(t5Frames.some((p) => p.data.key === 'cell2')).toBe(true);
		expect(rec.pendingWire.size).toBe(0);
		assertStaggerInvariants(rec);
	});

	it('keeps whole-tick broadcastHz gating for per-client interest topics so culling and LOD stay aligned', async () => {
		const { name } = declareShape({
			tickMs: 20,
			stagger: true, broadcastHz: 25,
			interest: { radius: 200, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const platform = wirePlatform();
		const w1 = mockWs({ id: 'i1' });
		const w2 = mockWs({ id: 'i2' });
		await call(w1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(w2, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [
				{ key: 'i1', state: { x: 1, y: 0 }, ws: w1, commanded: true },
				{ key: 'i2', state: { x: 2, y: 0 }, ws: w2, commanded: true }
			],
			acks: [],
			idle: false
		});
		rt.queueDrain({
			updates: [
				{ key: 'i1', state: { x: 3, y: 0 }, ws: w1, commanded: true },
				{ key: 'i2', state: { x: 4, y: 0 }, ws: w2, commanded: true }
			],
			acks: [],
			idle: true
		});
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.pendingBuckets).toBeNull();

		// Tick 1 (skipped): no interest culling or updates on the wire.
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestTick).toBe(0);
		expect(platform.wireSent.filter((s) => s.event === 'update')).toHaveLength(0);

		// Tick 2 (broadcast tick): single culled pass delivers both latest states.
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestTick).toBe(1);
		const sent = platform.wireSent.filter((s) => s.event === 'update');
		expect(sent.find((s) => s.ws === w1)?.data).toEqual({ key: 'i2', data: { x: 4, y: 0 } });
		expect(sent.find((s) => s.ws === w2)?.data).toEqual({ key: 'i1', data: { x: 3, y: 0 } });
	});

	it('keeps onTick server-entity motion staggered while rearming, releases phase on world.remove, and flushes once stopped', async () => {
		let step = 0;
		const { name } = declareShape({
			tickMs: 20,
			stagger: true, broadcastHz: 25,
			onTick: (world) => {
				step++;
				if (step <= 2) {
					for (let i = 0; i < 4; i++) {
						const k = 'npc' + i;
						world.ensure(k, { x: 0, y: 0 });
						world.set(k, { x: step * 10 + i, y: 0 });
					}
					return true;
				}
				if (step === 3) {
					// Remove a buffered entity (npc1, phase 1, buffered on tick 2) before idle flush.
					world.remove('npc1');
				}
				return false;
			}
		});
		const platform = wirePlatform();
		const viewer = mockWs({ id: 'viewer' });
		await call(viewer, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({ updates: [], acks: [], idle: true });
		rt.queueDrain({ updates: [], acks: [], idle: true });
		rt.queueDrain({ updates: [], acks: [], idle: true });

		const rec = _smoothTopics.get('shape:r1');
		const counts = [];
		for (let t = 1; t <= 3; t++) {
			const before = platform.wirePublished.length;
			await vi.advanceTimersByTimeAsync(20);
			assertStaggerInvariants(rec);
			const ups = platform.wirePublished.slice(before).filter((p) => p.event === 'update' && p.data.key.startsWith('npc'));
			counts.push(ups.length);
		}
		// Ticks 1 & 2 stagger 2 NPCs each; tick 3 removes npc1 and flushes only the 1 remaining buffered NPC (npc3).
		expect(counts).toEqual([2, 2, 1]);
		expect(rec.entityPhase.has('npc1')).toBe(false);
		expect(rec.pendingWire.size).toBe(0);
	});

	it('uses sparse bucket storage for large strides (> 64), flushes on idle, clamps tiny broadcastHz, and bypasses when broadcastHz >= tickHz', async () => {
		// broadcastHz >= tickHz -> broadcastEvery === 1 bypass (no phase structures allocated).
		const { name: fastName } = declareShape({ tickMs: 20, stagger: true, broadcastHz: 60 });
		const fastPlatform = wirePlatform();
		await call(mockWs({ id: 'f1' }), fastPlatform, fastName + '/shape/__smooth/sync', ['fast']);
		const fastRec = _smoothTopics.get('shape:fast');
		expect(fastRec.broadcastEvery).toBe(1);
		expect(fastRec.pendingBuckets).toBeNull();
		expect(fastRec.entityPhase).toBeNull();

		// Degenerate tiny broadcastHz overflowing 1000 / tickMs / broadcastHz clamps to finite MAX_SAFE_INTEGER.
		const { name: tinyName } = declareShape({ tickMs: 1, stagger: true, broadcastHz: 1e-308 });
		await call(mockWs({ id: 't1' }), fastPlatform, tinyName + '/shape/__smooth/sync', ['tiny']);
		const tinyRec = _smoothTopics.get('shape:tiny');
		expect(Number.isFinite(tinyRec.broadcastEvery)).toBe(true);
		expect(tinyRec.broadcastEvery).toBe(Number.MAX_SAFE_INTEGER);

		const { name } = declareShape({ tickMs: 10, stagger: true, broadcastHz: 1 }); // stride = 100
		const platform = wirePlatform();
		const w1 = mockWs({ id: 's1' });
		const w2 = mockWs({ id: 's2' });
		const w3 = mockWs({ id: 's3' });
		await call(w1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(w2, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(w3, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [
				{ key: 's1', state: { x: 1, y: 0 }, ws: w1, commanded: true },
				{ key: 's2', state: { x: 2, y: 0 }, ws: w2, commanded: true },
				{ key: 's3', state: { x: 3, y: 0 }, ws: w3, commanded: true }
			],
			acks: [],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });

		const rec = _smoothTopics.get('shape:r1');
		expect(rec.broadcastEvery).toBe(100);
		expect(rec.phaseCounts).toBeNull();
		expect(rec.pendingBuckets).toBeInstanceOf(Map);

		// Tick 1 (slot 1): s2 (phase 1) flushes; s1 (phase 0) and s3 (phase 2) stay buffered in 2 sparse buckets.
		await vi.advanceTimersByTimeAsync(10);
		expect(platform.wirePublished.filter((p) => p.event === 'update').map((p) => p.data.key)).toEqual(['s2']);
		expect(rec.pendingBuckets.size).toBe(2);
		expect(rec.pendingWire.size).toBe(2);
		assertStaggerInvariants(rec);

		// Framework cleanup leaves the application's live entity intact. Its
		// last change must still reach viewers, with no extra erasure count.
		expect(_purgeSmoothUser(null, 's1')).toBe(0);
		expect(rec.entityPhase.has('s1')).toBe(true);
		expect(rec.pendingBuckets.size).toBe(2);
		expect(rec.pendingWire.size).toBe(2);
		assertStaggerInvariants(rec);

		// Tick 2 (idle) delivers both final positions.
		await vi.advanceTimersByTimeAsync(10);
		expect(platform.wirePublished.filter((p) => p.event === 'update').map((p) => p.data.key)).toEqual(['s2', 's1', 's3']);
		expect(rec.pendingBuckets.size).toBe(0);
		expect(rec.pendingWire.size).toBe(0);
		assertStaggerInvariants(rec);
	});

	it('releases buffered phase state when a ghost socket self-heals during ack delivery', async () => {
		const { name } = declareShape({ tickMs: 20, stagger: true, broadcastHz: 25 });
		const platform = wirePlatform();
		const ghost = mockWs({ id: 'g1' });
		const alive = mockWs({ id: 'g2' });
		await call(ghost, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(alive, platform, name + '/shape/__smooth/sync', ['r1']);
		// Mark ghost as closed WITHOUT removing its authority entry (simulating mid-tick close before ack).
		const rec = _smoothTopics.get('shape:r1');
		const savedEntity = rt.entities.get('g1');
		close(ghost, { platform });
		rt.entities.set('g1', savedEntity);

		rt.queueDrain({
			updates: [
				{ key: 'g1', state: { x: 1, y: 0 }, ws: ghost, commanded: true },
				{ key: 'g2', state: { x: 2, y: 0 }, ws: alive, commanded: true }
			],
			acks: [{ key: 'g1', ws: ghost, id: 1, state: { x: 1, y: 0 } }],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });

		// Tick 1 (slot 1): g1 buffered in phase 0, then self-healed on ack -> phase 0 released immediately.
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.entityPhase.has('g1')).toBe(false);
		expect(rec.pendingWire.size).toBe(0);
		assertStaggerInvariants(rec);
		// Tick 2 (idle): departed ghost is never published.
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter((p) => p.event === 'update').map((p) => p.data.key)).toEqual(['g2']);
	});

	it('the flush exclusion follows the LAST motion: trailing onMissing reaches the owner', async () => {
		const { name } = declareShape({ tickMs: 20, broadcastHz: 25 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		// Commanded on the skipped tick (acked), then onMissing on the send tick
		// (no ack): the owner's last ack does NOT carry the final state, so the
		// flushed update must NOT be owner-excluded.
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 1, state: { x: 1, y: 0 } }],
			idle: false
		});
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 5 }, ws, commanded: false }],
			acks: [],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await vi.advanceTimersByTimeAsync(20);
		await vi.advanceTimersByTimeAsync(20);
		const ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(1);
		expect(ups[0].data).toEqual({ key: 'u1', data: { x: 1, y: 5 } });
		expect(ups[0].options?.excludeWs).toBeUndefined();
	});

	it('a mover removed before the flush is skipped - its departure already broadcast', async () => {
		const { name } = declareShape({ tickMs: 20, broadcastHz: 25 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }],
			acks: [],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await vi.advanceTimersByTimeAsync(20); // skipped tick: u1 pends
		rt.entities.delete('u1'); // the entity departs before the send tick
		await vi.advanceTimersByTimeAsync(20); // idle flush: nothing to read, nothing sent
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
	});

	it('interest.budget bounds per-subscriber delivery, and a backpressured socket tightens it', async () => {
		const { name } = declareShape({
			tickMs: 20,
			initial: (key) => ({ A: { x: 0, y: 0 }, B: { x: 10, y: 0 }, C: { x: 20, y: 0 } }[key] || { x: 0, y: 0 }),
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }), budget: 2 }
		});
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const wsC = mockWs({ id: 'C' });
		// B's socket is wedged past the transport's shed point: its ceiling floors to 1.
		wsB.getBufferedAmount = () => 2 * 1024 * 1024;
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsC, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [
				{ key: 'A', state: { x: 1, y: 0 }, ws: wsA, commanded: false },
				{ key: 'B', state: { x: 11, y: 0 }, ws: wsB, commanded: false },
				{ key: 'C', state: { x: 21, y: 0 }, ws: wsC, commanded: false }
			],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const sent = platform.wireSent.filter((s) => s.event === 'update');
		// A (healthy socket): the full budget of 2 - itself and its nearest neighbour.
		expect(sent.filter((s) => s.ws === wsA).map((s) => s.data.key).sort()).toEqual(['A', 'B']);
		// B (congested): floored to 1 - only the nearest entity flows.
		expect(sent.filter((s) => s.ws === wsB).map((s) => s.data.key)).toEqual(['B']);
		// C (healthy): the full budget of 2.
		expect(sent.filter((s) => s.ws === wsC).map((s) => s.data.key).sort()).toEqual(['B', 'C']);
	});

	it('discrete events stay per-tick under the gate', async () => {
		const { name } = declareShape({ tickMs: 20, broadcastHz: 25 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }],
			acks: [],
			events: [{ type: 'shot', key: '1:0', data: {}, id: 1, opts: null, ws, commanded: true }],
			idle: false
		});
		rt.queueDrain({ updates: [], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		// The skipped tick withholds the update but fires the one-shot event NOW.
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		expect(platform.wirePublished.filter((p) => p.event === 'event')).toHaveLength(1);
	});

	it('publishes drain events author-excluded, except toAuthor and global which reach the author', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const owner = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [],
			acks: [],
			events: [
				// A normal owner-authored event: the owner drew it optimistically, so exclude its echo.
				{ type: 'shot', key: '3:0', data: { dir: 'N' }, id: 3, opts: null, ws: owner, commanded: true },
				// toAuthor: the owner must receive the authoritative copy.
				{ type: 'hit', key: '3:1', data: { dmg: 10 }, id: 3, opts: { toAuthor: true }, ws: owner, commanded: true },
				// global: the author needs the broadcast too (forward-compat for interest culling).
				{ type: 'kill', key: '3:2', data: { who: 'u2' }, id: 3, opts: { global: true }, ws: owner, commanded: true }
			],
			idle: true
		});
		await call(owner, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(owner, platform, name + '/shape/__smooth/command', ['r1', [{ id: 3, cmd: { fire: true } }]]);
		await vi.advanceTimersByTimeAsync(20);
		const evs = platform.wirePublished.filter((p) => p.event === 'event');
		expect(evs).toHaveLength(3);
		// The wire data carries only {type,key,data,id} - never ws/commanded/opts.
		expect(evs[0].data).toEqual({ type: 'shot', key: '3:0', data: { dir: 'N' }, id: 3 });
		expect(evs[0].options).toEqual({ excludeWs: owner, seq: false }); // normal: author-excluded
		expect(evs[1].data).toEqual({ type: 'hit', key: '3:1', data: { dmg: 10 }, id: 3 });
		expect(evs[1].options?.excludeWs).toBeUndefined(); // toAuthor: reaches the author
		expect(evs[2].data).toEqual({ type: 'kill', key: '3:2', data: { who: 'u2' }, id: 3 });
		expect(evs[2].options?.excludeWs).toBeUndefined(); // global: reaches the author
	});

	it('does not author-exclude events when noEcho is off', async () => {
		const { name } = declareShape({ tickMs: 20, noEcho: false });
		const owner = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [],
			acks: [],
			events: [{ type: 'shot', key: '1:0', data: {}, id: 1, opts: null, ws: owner, commanded: true }],
			idle: true
		});
		await call(owner, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(owner, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { fire: true } }]]);
		await vi.advanceTimersByTimeAsync(20);
		const ev = platform.wirePublished.find((p) => p.event === 'event');
		expect(ev.options?.excludeWs).toBeUndefined();
	});

	it.each([false, true])('uses JSON for smooth updates and acks without declared wire methods (methods present: %s)', async (present) => {
		_resetSmoothFanoutWarning();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { name } = declareShape({ tickMs: 20 });
			const ws = mockWs({ id: 'u1' });
			const worker = present ? wirePlatform() : mockPlatform();
			resolvePlatformContract(MOCK_PLATFORM_CONTRACT, 'test').assertWorker(worker);
			const platform = Object.create(worker);
			rt.queueDrain({
				updates: [{ key: 'u1', state: { x: 2, y: 0 }, ws }],
				acks: [{ key: 'u1', ws, id: 1, state: { x: 2, y: 0 } }],
				idle: true
			});
			await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
			await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 2 } }]]);
			const sentBefore = platform.sent.length;
			await vi.advanceTimersByTimeAsync(20);
			const update = platform.published.find((p) => p.event === 'update');
			expect(update).toBeDefined();
			expect(update.options).toEqual({ compress: false, seq: false });
			const ack = platform.sent.slice(sentBefore).find((s) => s.event === 'ack');
			expect(ack).toBeDefined();
			if (present) {
				expect(worker.wirePublished).toHaveLength(0);
				expect(worker.wireSent).toHaveLength(0);
			}
			// The wire-less platform trips the one-shot dev warning.
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain('publishWire');
		} finally {
			warn.mockRestore();
			_resetSmoothFanoutWarning();
		}
	});

	it('warns at most once, and never when the platform provides the wire methods', async () => {
		_resetSmoothFanoutWarning();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// A platform WITH publishWire/sendWire never warns.
			const { name: capable } = declareShape();
			await call(mockWs({ id: 'u1' }), wirePlatform(), capable + '/shape/__smooth/sync', ['r1']);
			expect(warn).not.toHaveBeenCalled();
			// A wire-less platform warns - but only once, however many topics register on it.
			const { name: a } = declareShape({ topic: (ctx, room) => 'legacy-a:' + room });
			const { name: b } = declareShape({ topic: (ctx, room) => 'legacy-b:' + room });
			await call(mockWs({ id: 'u2' }), mockPlatform(), a + '/shape/__smooth/sync', ['r1']);
			await call(mockWs({ id: 'u3' }), mockPlatform(), b + '/shape/__smooth/sync', ['r1']);
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
			_resetSmoothFanoutWarning();
		}
	});

	it('re-arms the tick while the drain reports pending work and stops once idle', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({ updates: [], acks: [], idle: false });
		rt.queueDrain({ updates: [], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(rt.calls.drains).toBe(1);
		await vi.advanceTimersByTimeAsync(20);
		expect(rt.calls.drains).toBe(2);
		await vi.advanceTimersByTimeAsync(100);
		expect(rt.calls.drains).toBe(2);
	});

	it('ignores commands from a socket that does not own the entity', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const owner = mockWs({ id: 'u1' });
		const intruder = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(owner, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(intruder, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 9 } }]]);
		expect(rt.calls.enqueue).toHaveLength(0);
	});

	it('a second socket takes ownership by syncing', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const first = mockWs({ id: 'u1' });
		const second = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(first, platform, name + '/shape/__smooth/sync', ['r1']);
		const res = await call(second, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res.data.ack).toBe(0);
		await call(second, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		expect(rt.calls.enqueue).toHaveLength(1);
	});

	it('ignores a malformed command batch', async () => {
		const { name } = declareShape();
		const platform = wirePlatform();
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/command', ['r1', 'nope']);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/command', ['r1', []]);
		expect(rt.calls.enqueue).toHaveLength(0);
	});

	it('drops malformed command entries before queueing anything and rejects unsynced commands', async () => {
		const { name } = declareShape();
		const platform = wirePlatform();
		const ws = mockWs({ id: 'u1' });
		const command = args => call(ws, platform, name + '/shape/__smooth/command', ['r1', args]);
		// Unsynced commands never create records or entities (even when well-formed).
		await command([{ id: 1, cmd: { dx: 1 } }]);
		expect(rt.calls.ensure).toHaveLength(0);
		expect(rt.calls.enqueue).toHaveLength(0);
		expect(_smoothTopics.has('shape:r1')).toBe(false);

		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await command([null, 7, [], { cmd: {} }, { id: -1, cmd: {} }, { id: 1.5, cmd: {} }, { id: '2', cmd: {} }]);
		expect(rt.calls.enqueue).toHaveLength(0);
		const kept = { id: 3, cmd: { dx: 1 } };
		await command([{ id: 2, cmd: null }, null, kept]);
		expect(rt.calls.enqueue).toEqual([{ key: 'u1', batch: [{ id: 2, cmd: null }, kept] }]);
	});

	it('drops unsynced commands in cells mode without creating entities or subscribing cell topics', async () => {
		const { name } = declareShape({
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const platform = wirePlatform();
		const synced = mockWs({ id: 'u1' });
		const intruder = mockWs({ id: 'u2' });
		await call(synced, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(intruder, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 5 } }]]);
		expect(rt.entities.has('u2')).toBe(false);
		expect(_smoothTopics.get('shape:r1').cells.subs.has('u2')).toBe(false);
		expect(intruder.isSubscribed('__smoothcell:shape:r1#0,0')).toBe(false);
	});
});

describe('live.smooth socket close during in-flight handlers', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	it('a sync that resumes after its socket closed errors instead of creating a ghost entity', async () => {
		let releaseGuard;
		const gate = new Promise((r) => { releaseGuard = r; });
		const { name } = declareShape({ guard: () => gate });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'c' + ++_id, args: ['r1'] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		expect(platform.sent).toHaveLength(0);

		close(ws, { platform });
		releaseGuard();
		await vi.advanceTimersByTimeAsync(1);

		const res = platform.sent[0]?.data;
		expect(res).toBeDefined();
		expect(res.ok).toBe(false);
		expect(res.code).toBe('CONNECTION_CLOSED');
		expect(rt.entities.size).toBe(0);

		// A fresh sync from a live socket sees an empty catalog plus itself -
		// no ghost survived the race.
		const fresh = await call(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(fresh.ok).toBe(true);
		expect(fresh.data.states).toEqual([{ key: 'u2', state: { x: 0, y: 0 } }]);
	});

	it('a command that resumes after its socket closed bails without ensuring or enqueueing', async () => {
		let releaseGuard;
		const gate = new Promise((r) => { releaseGuard = r; });
		const { name } = declareShape({ guard: () => gate });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/command', id: 'c' + ++_id, args: ['r1', [{ id: 1, cmd: { dx: 1 } }]] }), platform);
		await vi.advanceTimersByTimeAsync(1);

		close(ws, { platform });
		releaseGuard();
		await vi.advanceTimersByTimeAsync(1);

		expect(rt.calls.ensure).toHaveLength(0);
		expect(rt.calls.enqueue).toHaveLength(0);
		expect(rt.entities.size).toBe(0);
	});

	it('queues commands only from the socket that last synced an identity, naming that socket', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const platform = wirePlatform();
		const first = mockWs({ id: 'u1' });
		const second = mockWs({ id: 'u1' });
		const command = (ws, id) => call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id, cmd: { dx: 1 } }]]);
		await call(first, platform, name + '/shape/__smooth/sync', ['r1']);
		// The same identity on a socket that never synced cannot steer the entity.
		await command(second, 1);
		expect(rt.calls.enqueue).toHaveLength(0);
		await command(first, 1);
		expect(rt.calls.enqueueWs).toEqual([first]);
		// Syncing takes the entity over; the earlier socket's commands stop.
		await call(second, platform, name + '/shape/__smooth/sync', ['r1']);
		await command(first, 2);
		await command(second, 2);
		expect(rt.calls.enqueueWs).toEqual([first, second]);
	});

	it('a dead socket cannot steal ownership from a live tab through a resumed sync', async () => {
		let releaseGuard;
		let gate = null;
		const { name } = declareShape({
			tickMs: 20,
			guard: () => (gate !== null ? gate : undefined)
		});
		const live1 = mockWs({ id: 'u1' });
		const dying = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(live1, platform, name + '/shape/__smooth/sync', ['r1']);

		gate = new Promise((r) => { releaseGuard = r; });
		handleRpc(dying, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'c' + ++_id, args: ['r1'] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		close(dying, { platform });
		releaseGuard();
		await vi.advanceTimersByTimeAsync(1);

		// The live tab still owns the entity: its commands keep flowing.
		gate = null;
		await call(live1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		expect(rt.calls.enqueue).toHaveLength(1);
	});
});

describe('live.smooth close drain', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	it('removes the closing socket entities, broadcasts departures, and drops the emptied record', async () => {
		const { name } = declareShape();
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(rt.entities.size).toBe(1);

		close(ws, { platform });
		expect(rt.calls.removeWs).toBe(0);
		expect(rt.entities.size).toBe(0);
		const removeFrame = platform.wirePublished.find((p) => p.event === 'remove');
		expect(removeFrame).toBeDefined();
		expect(removeFrame.data).toEqual({ key: 'u1' });
		expect(removeFrame.topic).toBe('__smooth:shape:r1');
	});

	it('calls onEmpty once per discarded room and preserves cleanup when it throws', async () => {
		const onEmpty = vi.fn(() => { throw new Error('teardown failed'); });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { name } = declareShape({ onEmpty });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		close(ws, { platform });
		close(ws, { platform });
		expect(onEmpty).toHaveBeenCalledExactlyOnceWith('shape:r1');
		expect(_smoothTopics.has('shape:r1')).toBe(false);
		const rejoined = mockWs({ id: 'u2' });
		await call(rejoined, platform, name + '/shape/__smooth/sync', ['r1']);
		close(rejoined, { platform });
		expect(onEmpty).toHaveBeenCalledTimes(2);
	});

	it('rejects a non-function onEmpty at registration', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, onEmpty: 5 })).toThrow('onEmpty must be a function');
	});

	it('the tick self-heals an entity bound to a closed socket: removed and broadcast, never acked', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ghost = mockWs({ id: 'u1' });
		const alive = mockWs({ id: 'u2' });
		const platform = wirePlatform();
		await call(alive, platform, name + '/shape/__smooth/sync', ['r1']);

		close(ghost, { platform });
		const removeWsBaseline = rt.calls.removeWs;
		// An entity that slipped past the close drain and stayed bound to the
		// closed socket - exactly what the per-ack liveness check must catch.
		rt.entities.set('u1', { state: { x: 9, y: 9 }, ws: ghost, lastAckedId: 0 });
		rt.queueDrain({
			updates: [],
			acks: [
				{ key: 'u1', ws: ghost, id: 5, state: { x: 9, y: 9 } },
				{ key: 'u2', ws: alive, id: 1, state: { x: 0, y: 0 } }
			],
			idle: true
		});

		await call(alive, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);

		expect(rt.calls.removeWs).toBeGreaterThan(removeWsBaseline);
		expect(rt.entities.has('u1')).toBe(false);
		const removeFrame = platform.wirePublished.find((p) => p.event === 'remove');
		expect(removeFrame).toBeDefined();
		expect(removeFrame.data).toEqual({ key: 'u1' });
		// The live owner is still acked; the ghost never is.
		const acks = platform.wireSent.filter((s) => s.event === 'ack');
		expect(acks).toHaveLength(1);
		expect(acks[0].ws).toBe(alive);
	});
});

describe('live.smooth across HMR', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	it('snapshots and clears smooth records, cancels armed ticks, and restores on failed re-import', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		expect(rt.calls.drains).toBe(0);

		const snap = _prepareHmr();
		expect(snap.smooth).toBeDefined();
		expect(snap.smooth.size).toBe(1);
		expect(snap.smooth.has('shape:r1')).toBe(true);

		// The armed tick was cancelled along with the registry snapshot.
		await vi.advanceTimersByTimeAsync(200);
		expect(rt.calls.drains).toBe(0);

		// The live map emptied: a close drain finds no record to walk.
		const removeWsBaseline = rt.calls.removeWs;
		close(mockWs({ id: 'probe' }), { platform });
		expect(rt.calls.removeWs).toBe(removeWsBaseline);

		_restoreHmr(snap);

		// The restored record re-arms on the next enqueue and drains again.
		rt.queueDrain({ updates: [], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(rt.calls.drains).toBe(1);

		// The entity survived the round trip: a fresh sync sees it in the catalog.
		const res = await call(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res.ok).toBe(true);
		expect(res.data.states).toEqual(
			expect.arrayContaining([{ key: 'u1', state: { x: 0, y: 0 } }])
		);
	});
});

// ---------------------------------------------------------------------------
// Codegen: the vite plugin detects a live.smooth() export and emits the
// client namespace, the SSR stub, the registry lines, and the typegen entry.
// ---------------------------------------------------------------------------

const testRoot = resolve(import.meta.dirname, '__smooth_fixtures__');
const liveDir = resolve(testRoot, 'src/live');

function setup(files = {}) {
	mkdirSync(liveDir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(resolve(liveDir, name), content);
	}
}

function teardown() {
	if (existsSync(testRoot)) rmSync(testRoot, { recursive: true, force: true });
}

function createPlugin(opts = {}) {
	const plugin = svelteRealtime({ dir: 'src/live', ...opts });
	plugin.configResolved({ root: testRoot, build: {} });
	return plugin;
}

const SMOOTH_SOURCE = `
import { live } from 'svelte-realtime/server';
import { apply } from './board.shared.js';
export const shape = live.smooth({
  topic: (ctx, boardId) => 'shape:' + boardId,
  topicArgs: 1,
  apply,
  initial: { x: 0, y: 0 }
});
`;

const SHARED_SOURCE = `export function apply(state, command) { return state; }`;

describe('live.smooth() vite integration', () => {
	afterEach(teardown);

	it('generates the smooth namespace with send paths and the view factory', () => {
		setup({ 'board.js': SMOOTH_SOURCE, 'board.shared.js': SHARED_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:board', {});
		expect(code).toContain('export const shape = {');
		expect(code).toContain('_command: __rpc("board/shape/__smooth/command")');
		expect(code).toContain('_sync: __rpc("board/shape/__smooth/sync")');
		expect(code).toContain("import { createSmoothView as $createSmoothView } from 'svelte-realtime/smooth';");
		expect(code).toContain("import * as $smoothAdapter from 'svelte-adapter-uws/plugins/smooth/client';");
		expect(code).toContain('smooth(...args)');
		expect(code).toContain('$createSmoothView($smoothAdapter, $smoothNetwork, shape, target');
		expect(code).toContain('_action: __rpc("board/shape/__smooth/action")');
		// The app apply travels at the factory call site, never through the
		// generated module - the stub must not serialize functions.
		expect(code).not.toContain('apply:');
	});

	it('registers the command and sync paths in the build registry', () => {
		setup({ 'board.js': SMOOTH_SOURCE, 'board.shared.js': SHARED_SOURCE });
		const plugin = createPlugin();
		const registry = plugin.load('\0live:__registry', { ssr: true });
		expect(registry).toContain('board/shape/__smooth/command');
		expect(registry).toContain('board/shape/__smooth/sync');
		expect(registry).toContain('__smoothCommand');
		expect(registry).toContain('__smoothSync');
	});

	it('emits an inert SSR namespace whose factory echoes the initial state', () => {
		setup({ 'board.js': SMOOTH_SOURCE, 'board.shared.js': SHARED_SOURCE });
		const plugin = createPlugin();
		const code = plugin.load('\0live:board', { ssr: true });
		expect(code).toContain('smooth:');
		expect(code).toContain("status: readable('connecting')");
		expect(code).toContain('o.initial');
		// The inert view mirrors the live surface so an isomorphic component
		// calling view.onEvent during SSR gets a no-op that returns a disposer.
		expect(code).toContain('onEvent: () => () => {}');
		expect(code).not.toContain('createSmoothChannel');
	});
});

/**
 * A scripted smooth cluster coordinator (the `platform.smooth` surface): records
 * every relay call and exposes `emit.*` to drive the inbound handlers, so the
 * tests pin exactly what the realtime layer forwards and how it reacts to a
 * peer's frame - the cluster analog of fakeRuntime() scripting the authority.
 */
function scriptedSmoothCluster(opts = {}) {
	const calls = {
		relayCommand: [], relayShoot: [], requestSync: [], sendSyncReply: [],
		relayBroadcast: [], relayAck: [], relayLeave: [],
		acquireOwner: [], renewOwner: [], releaseOwner: [],
		writeSnapshot: [], readSnapshot: []
	};
	let handlers = null;
	let owner = opts.owner !== undefined ? opts.owner : true;
	let resolveReadFn = null;
	let epoch = 1;
	const lease = () => ({ epoch: String(epoch), leaseMs: 10000 });
	const cluster = {
		ownershipVersion: 1,
		instanceId: opts.instanceId || 'A',
		onMessage(h) { handlers = h; },
		relayCommand(...a) { calls.relayCommand.push(a); },
		relayShoot(...a) { calls.relayShoot.push(a); },
		requestSync(...a) { calls.requestSync.push(a); },
		sendSyncReply(...a) { calls.sendSyncReply.push(a); },
		relayBroadcast(...a) { calls.relayBroadcast.push(a); },
		relayAck(...a) { calls.relayAck.push(a); },
		relayLeave(...a) { calls.relayLeave.push(a); },
		async acquireOwner(t) { calls.acquireOwner.push(t); return owner ? lease() : null; },
		async renewOwner(t) { calls.renewOwner.push(t); return opts.renew === false ? null : lease(); },
		async releaseOwner(t) { calls.releaseOwner.push(t); return true; },
		async writeSnapshot(t, payload) { calls.writeSnapshot.push([t, payload]); },
		async readSnapshot(t) {
			calls.readSnapshot.push(t);
			const val = opts.snapshot !== undefined ? opts.snapshot : null;
			if (opts.deferRead) return new Promise((res) => { resolveReadFn = () => res(val); });
			return val;
		}
	};
	return {
		cluster,
		calls,
		setOwner(v) { if (v) epoch++; owner = v; },
		resolveRead() { if (resolveReadFn) resolveReadFn(); },
		emit: {
			command: (...a) => handlers.onCommand(...a),
			sync: (...a) => handlers.onSync(...a),
			syncReply: (...a) => handlers.onSyncReply(...a, String(epoch)),
			broadcast: (...a) => handlers.onBroadcast(...(a.length === 7 ? a : [...a, String(epoch)])),
			ack: (...a) => handlers.onAck(...a, String(epoch)),
			leave: (...a) => handlers.onLeave(...a),
			shoot: (...a) => handlers.onShoot(...a)
		}
	};
}

describe('live.smooth cluster (platform.smooth)', () => {
	const WT = '__smooth:shape:r1';
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	/** Fire an RPC without awaiting the reply (for handlers that suspend on a relay). */
	function fire(ws, platform, path, args) {
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 'k' + ++_id, args }), platform);
	}

	function clusterPlatform(sc) {
		const platform = wirePlatform();
		platform.smooth = sc.cluster;
		return platform;
	}

	it('owner sync acquires the lease, ensures locally, and returns the catalog basis', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(sc.calls.acquireOwner).toEqual([WT]);
		expect(rt.calls.ensure).toHaveLength(1);
		expect(res.data.you).toBe('u1');
		expect(res.data.states).toEqual([{ key: 'u1', state: { x: 0, y: 0 } }]);
		expect(sc.calls.requestSync).toHaveLength(0); // the owner answers itself
	});

	it('an interest owner culls its own local subscribers and still relays every update', async () => {
		const { name } = declareShape({
			tickMs: 20,
			initial: (key) => ({ A: { x: 0, y: 0 }, B: { x: 500, y: 0 } }[key] || { x: 0, y: 0 }),
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [
				{ key: 'A', state: { x: 1, y: 0 }, ws: wsA, commanded: false },
				{ key: 'B', state: { x: 501, y: 0 }, ws: wsB, commanded: false }
			],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		// Local delivery is culled per subscriber (no shared publishWire updates).
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		const sent = platform.wireSent.filter((s) => s.event === 'update');
		expect(sent.filter((s) => s.ws === wsA).map((s) => s.data.key)).toEqual(['A']);
		expect(sent.filter((s) => s.ws === wsB).map((s) => s.data.key)).toEqual(['B']);
		// Every update is still relayed cross-instance (the owner cannot cull per remote
		// subscriber); each receiving instance runs its own cull over its local
		// subscribers - see the non-owner receive-side cull tests below.
		const relayed = sc.calls.relayBroadcast.filter((a) => a[1] === 'update').map((a) => a[2].key);
		expect(relayed.sort()).toEqual(['A', 'B']);
	});

	it('releases phase assignments on remote onLeave and on owner demotion, and starts clean on reacquire', async () => {
		const { name } = declareShape({ tickMs: 20, stagger: true, broadcastHz: 25 });
		let renewOk = true;
		const sc = scriptedSmoothCluster({ owner: true });
		const origRenew = sc.cluster.renewOwner;
		sc.cluster.renewOwner = async (t) => (renewOk ? origRenew(t) : null);
		const platform = clusterPlatform(sc);
		const localWs = mockWs({ id: 'u1' });
		await call(localWs, platform, name + '/shape/__smooth/sync', ['r1']);
		// Remote surrogates u2 and u3 join from instance B.
		sc.emit.sync(WT, 'u2', 'B', 'corr-u2');
		sc.emit.sync(WT, 'u3', 'B', 'corr-u3');
		const rec = _smoothTopics.get('shape:r1');
		const s2 = rec.authority.get('u2').ws;
		const s3 = rec.authority.get('u3').ws;

		rt.queueDrain({
			updates: [
				{ key: 'u1', state: { x: 1, y: 0 }, ws: localWs, commanded: true },
				{ key: 'u2', state: { x: 2, y: 0 }, ws: s2, commanded: true },
				{ key: 'u3', state: { x: 3, y: 0 }, ws: s3, commanded: true }
			],
			acks: [],
			idle: false
		});
		// Tick 1 (slot 1): u2 (phase 1) flushes; u1 and u3 (phase 0) stay buffered.
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.owned).toBe(true);
		expect([...rec.phaseCounts]).toEqual([2, 1]);
		expect(rec.entityPhase.size).toBe(3);
		expect(rec.pendingWire.size).toBe(2);

		// Remote u3 departs via onLeave: its buffered phase-0 entry drops cleanly.
		sc.emit.leave(WT, 'u3', 'B');
		expect(rec.entityPhase.has('u3')).toBe(false);
		expect([...rec.phaseCounts]).toEqual([1, 1]);
		expect(rec.pendingWire.size).toBe(1);

		// Failed renewal demotes this owner while localWs remains in rec.registry:
		// demotion must clear entityPhase, phaseCounts, and pendingWire.size (no stale surrogate leak).
		renewOk = false;
		await vi.advanceTimersByTimeAsync(3100);
		expect(rec.owned).toBe(false);
		expect(rec.registry.has('u1')).toBe(true);
		expect(rec.entityPhase.size).toBe(0);
		expect([...rec.phaseCounts]).toEqual([0, 0]);
		expect(rec.pendingWire.size).toBe(0);

		// Reacquiring ownership starts with clean phase state and staggers fresh entities.
		renewOk = true;
		sc.setOwner(true);
		const localWs2 = mockWs({ id: 'u4' });
		await call(localWs2, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(rec.owned).toBe(true);
		expect(rec.entityPhase.size).toBe(0);
		expect([...rec.phaseCounts]).toEqual([0, 0]);
	});

	it('non-owner sync forwards a request and resolves with the owner reply', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const before = platform.sent.length;
		fire(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		expect(sc.calls.requestSync).toHaveLength(1);
		const [wireTopic, identity, originInstance, corr] = sc.calls.requestSync[0];
		expect([wireTopic, identity, originInstance]).toEqual([WT, 'u2', 'B']);
		sc.emit.syncReply(WT, corr, { ack: 9, states: [{ key: 'u1', state: { x: 1, y: 2 } }] });
		await vi.advanceTimersByTimeAsync(1);
		const reply = platform.sent[before]?.data;
		expect(reply.data.ack).toBe(9);
		expect(reply.data.states).toEqual([{ key: 'u1', state: { x: 1, y: 2 } }]);
		expect(rt.calls.ensure).toHaveLength(0); // a non-owner never ensures locally
	});

	it('retries through the default lease and rolls back an unanswered join', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(10001);
		expect(sc.calls.acquireOwner).toHaveLength(6);
		expect(sc.calls.requestSync).toHaveLength(6);
		expect(platform.sent).toHaveLength(0);
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.registry.size).toBe(0);
		await vi.advanceTimersByTimeAsync(2000);
		expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(ws.isSubscribed(WT)).toBe(false);
		expect(sc.calls.relayLeave).toEqual([[WT, 'u2', 'A']]);
		expect(rec.pendingSync.size).toBe(0);
		expect(rec.joiningSockets).toBeNull();
		expect(_smoothTopics.has('shape:r1')).toBe(false);
	});

	it('forwards a command to the owner when this instance is not the owner, and drops unsynced or wrong-socket commands', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		const unsynced = mockWs({ id: 'ghost' });
		const wrongTab = mockWs({ id: 'u2' });
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		// Unsynced socket and different socket for the same identity must not relay commands (prevents owner ghost entities).
		await call(unsynced, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await call(wrongTab, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		expect(sc.calls.relayCommand).toHaveLength(0);

		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		expect(sc.calls.relayCommand).toEqual([[WT, 'u2', 'B', [{ id: 1, cmd: { dx: 1 } }]]]);
		expect(rt.calls.enqueue).toHaveLength(0); // a non-owner does not tick locally
	});

	it('blocks __smoothCommand when platform.subscribe denies sync, while sync is in flight, or with null ws', async () => {
		const { name, shape } = declareShape({ tickMs: 20 });
		const platform = wirePlatform();
		const wsDenied = mockWs({ id: 'denied' });
		const origSub = platform.subscribe.bind(platform);
		let releaseSub = null;
		const wsSlow = mockWs({ id: 'slow' });
		const wsOwner = mockWs({ id: 'u1' });
		const spy = vi.spyOn(platform, 'subscribe').mockImplementation((ws, topic) => {
			if (ws === wsDenied) return 'FORBIDDEN';
			if (ws === wsSlow) return new Promise((resolve) => { releaseSub = () => { origSub(ws, topic); resolve(null); }; });
			return origSub(ws, topic);
		});
		try {
			// u1 syncs so the topic record is active.
			await call(wsOwner, platform, name + '/shape/__smooth/sync', ['r1']);
			// Denied socket fails sync and cannot submit commands.
			const deniedRes = await call(wsDenied, platform, name + '/shape/__smooth/sync', ['r1']);
			expect(deniedRes.ok).toBe(false);
			await call(wsDenied, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
			expect(rt.entities.has('denied')).toBe(false);
			expect(rt.calls.enqueue.filter((e) => e.key === 'denied')).toHaveLength(0);

			// In-flight sync (suspended inside platform.subscribe) must not accept commands yet.
			const pendingSync = call(wsSlow, platform, name + '/shape/__smooth/sync', ['r1']);
			await vi.advanceTimersByTimeAsync(1);
			await call(wsSlow, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 2 } }]]);
			expect(rt.entities.has('slow')).toBe(false);
			expect(rt.calls.enqueue.filter((e) => e.key === 'slow')).toHaveLength(0);
			releaseSub();
			await pendingSync;
			await call(wsSlow, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: { dx: 3 } }]]);
			expect(rt.calls.enqueue.filter((e) => e.key === 'slow')).toHaveLength(1);

			// Socket-less context (ctx.ws === null) cannot steer an existing entity.
			await shape.__smoothCommand({ ws: null, user: { id: 'u1' }, platform }, 'r1', [{ id: 1, cmd: { dx: 9 } }]);
			expect(rt.calls.enqueue.filter((e) => e.key === 'u1')).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
	});

	it('cluster non-owner blocks relayCommand while requestSync is in flight, and promoted owner re-ensures only synced sockets', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const wsSynced = mockWs({ id: 'u2' });
		const wsUnsynced = mockWs({ id: 'ghost' });
		const wsWrongTab = mockWs({ id: 'u2' });

		// Start sync on non-owner; requestSync is in flight (no syncReply yet).
		fire(wsSynced, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		await call(wsSynced, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		expect(sc.calls.relayCommand).toHaveLength(0);

		// Complete syncReply -> wsSynced is now registered in rec.registry.
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);

		// Promote B to cluster owner via another client's sync (simulating failover):
		// u2 is in rec.registry on B but not yet in B's local authority.
		sc.setOwner(true);
		await call(mockWs({ id: 'u3' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(rt.entities.has('u2')).toBe(false);

		// Unsynced socket and wrong tab are rejected on the promoted owner.
		await call(wsUnsynced, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await call(wsWrongTab, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		expect(rt.entities.has('ghost')).toBe(false);
		expect(rt.entities.has('u2')).toBe(false);

		// Already-synced socket re-ensures cleanly across failover and enqueues its command.
		await call(wsSynced, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: { dx: 4 } }]]);
		expect(rt.entities.has('u2')).toBe(true);
		expect(rt.calls.enqueue).toContainEqual({ key: 'u2', batch: [{ id: 2, cmd: { dx: 4 } }] });
	});

	it('forwards only well-formed command entries to the owner', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		const command = args => call(ws, platform, name + '/shape/__smooth/command', ['r1', args]);
		await command([null, { id: -1, cmd: {} }, { id: 2, cmd: null }, { cmd: {} }, { id: '3', cmd: {} }]);
		expect(sc.calls.relayCommand).toEqual([[WT, 'u2', 'B', [{ id: 2, cmd: null }]]]);
		await command([null, 7, { id: 1.5, cmd: {} }]);
		expect(sc.calls.relayCommand).toHaveLength(1);
	});

	it('owner tick relays each broadcast with a monotonic per-topic seq; the local-author ack stays local', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 5, y: 0 }, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 3, state: { x: 5, y: 0 } }],
			events: [{ type: 'shot', key: '3:0', data: {}, id: 3, opts: null, ws, commanded: true }],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 3, cmd: { dx: 5 } }]]);
		await vi.advanceTimersByTimeAsync(20);
		// Local emit: the owner's own client is excluded from its own update/event.
		const localUpdate = platform.wirePublished.find((p) => p.event === 'update');
		expect(localUpdate.options).toEqual({ excludeWs: ws, seq: false });
		// Relay: update then event, each with the next seq; a native author needs
		// no cross-instance exclude (it is on no other instance).
		expect(sc.calls.relayBroadcast.map((r) => [r[1], r[3], r[4]])).toEqual([
			['update', undefined, 0],
			['event', undefined, 1]
		]);
		// The owner's own client ack is delivered locally, never relayed.
		expect(sc.calls.relayAck).toHaveLength(0);
		expect(platform.wireSent.filter((s) => s.event === 'ack')).toHaveLength(1);
	});

	it('owner discards forwarded commands for an entity held after its callback threw', async () => {
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		const enqueued = () => rt.calls.enqueue.filter((e) => e.key === 'u2').length;
		sc.emit.command(WT, 'u2', 'B', [{ id: 1, cmd: null }]);
		expect(enqueued()).toBe(1);
		// What the authority keeps queued after apply threw on that command.
		rt.entities.get('u2').queue = [{ id: 1, cmd: null }];
		const cause = new TypeError('apply failed');
		rt.queueDrain({ throws: new rt.mod.SmoothDrainError(cause, { updates: [], acks: [], events: [], idle: false },
			[{ key: 'u2', commandId: 1, cause }]) });
		await vi.advanceTimersByTimeAsync(20);
		expect(rt.entities.get('u2').queue).toEqual([]);
		sc.emit.command(WT, 'u2', 'B', [{ id: 2, cmd: { dx: 1 } }]);
		expect(enqueued()).toBe(1);
		await vi.advanceTimersByTimeAsync(20); // the first hold lasts one tick
		sc.emit.command(WT, 'u2', 'B', [{ id: 3, cmd: { dx: 1 } }]);
		expect(enqueued()).toBe(2);
		expect(printed.mock.calls.filter((c) => String(c[0]).includes('REALTIME-ERR-SMOOTH-DRAIN'))).toHaveLength(1);
		printed.mockRestore();
	});

	it('owner relays the committed output of a failed drain to the other instances', async () => {
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		sc.emit.command(WT, 'u2', 'B', [{ id: 5, cmd: { dx: 9 } }]);
		const surrogate = rt.entities.get('u2').ws;
		const partial = {
			updates: [{ key: 'u2', state: { x: 9, y: 0 }, ws: surrogate, commanded: true }],
			acks: [{ key: 'u2', ws: surrogate, id: 5, state: { x: 9, y: 0 } }],
			events: [],
			idle: false
		};
		sc.calls.relayBroadcast.length = 0;
		rt.queueDrain({ throws: new rt.mod.SmoothDrainError(new TypeError('apply failed'), partial) });
		await vi.advanceTimersByTimeAsync(20);
		expect(sc.calls.relayAck).toHaveLength(1);
		expect(sc.calls.relayAck[0][1]).toBe('u2');
		expect(sc.calls.relayAck[0][3]).toMatchObject({ id: 5, state: { x: 9, y: 0 } });
		// The same tick also announces u1's join; count u2's committed update only.
		const updates = () => sc.calls.relayBroadcast.filter((c) => c[1] === 'update' && c[2].key === 'u2');
		expect(updates()).toHaveLength(1);
		expect(updates()[0][2]).toEqual({ key: 'u2', data: { x: 9, y: 0 } });
		// The remote author is excluded on its own instance, as for a completed drain.
		expect(updates()[0][3]).toBe('u2');
		// The next tick delivers nothing again.
		await vi.advanceTimersByTimeAsync(20);
		expect(sc.calls.relayAck).toHaveLength(1);
		expect(updates()).toHaveLength(1);
		printed.mockRestore();
	});

	it('non-owner contains throwing wire.state.pack and cells position callbacks on relayed frames', async () => {
		const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { name } = declareShape({
			tickMs: 20,
			interest: {
				cells: true,
				radius: 100,
				cell: 100,
				position: (s) => ({ x: s.pos.x, y: s.pos.y })
			},
			wire: {
				state: {
					pack: (s) => [s.pos.x, s.pos.y],
					unpack: (a) => ({ pos: { x: a[0], y: a[1] } })
				}
			}
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [{ key: 'u2', state: { pos: { x: 0, y: 0 } } }] });
		await vi.advanceTimersByTimeAsync(1);

		// Relayed cell update and ack with bad state must not throw out of cluster relay handlers.
		expect(() => sc.emit.broadcast('__smoothcell:' + name + ':r1#0,0', 'update', { key: 'u2', data: { pos: null } }, undefined, 1, 'A')).not.toThrow();
		expect(() => sc.emit.ack(WT, 'u2', { id: 1, state: { pos: null }, t: 10 })).not.toThrow();
		// Healthy subsequent frames still deliver cleanly.
		sc.emit.ack(WT, 'u2', { id: 2, state: { pos: { x: 10, y: 0 } }, t: 20 });
		expect(platform.wireSent.filter(s => s.event === 'ack').map(s => s.data.id)).toEqual([2]);
		expect(printed.mock.calls.some(c => String(c[0]).includes('REALTIME-ERR-SMOOTH-DRAIN'))).toBe(true);
		printed.mockRestore();
	});

	it('owner enqueues a forwarded command (dropping already-acked ids) and relays its ack + update back', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']); // A owns + wires handlers
		sc.emit.command(WT, 'u2', 'B', [{ id: 5, cmd: { dx: 9 } }]);
		expect(rt.calls.ensure.some((e) => e.key === 'u2')).toBe(true); // surrogate ensured
		expect(rt.calls.enqueue).toContainEqual({ key: 'u2', batch: [{ id: 5, cmd: { dx: 9 } }] });
		// A redelivery of an already-acked id is dropped, not re-applied.
		rt.entities.get('u2').lastAckedId = 5;
		sc.emit.command(WT, 'u2', 'B', [{ id: 5, cmd: {} }, { id: 4, cmd: {} }]);
		expect(rt.calls.enqueue.filter((e) => e.key === 'u2')).toHaveLength(1);
		// On the tick, the remote client's ack relays back to its instance and the
		// update relays excluding the remote author identity.
		const surrogate = rt.entities.get('u2').ws;
		rt.queueDrain({
			updates: [{ key: 'u2', state: { x: 9, y: 0 }, ws: surrogate, commanded: true }],
			acks: [{ key: 'u2', ws: surrogate, id: 5, state: { x: 9, y: 0 } }],
			idle: true
		});
		await vi.advanceTimersByTimeAsync(20);
		expect(sc.calls.relayAck).toHaveLength(1);
		expect(sc.calls.relayAck[0].slice(0, 3)).toEqual([WT, 'u2', 'B']);
		expect(sc.calls.relayAck[0][3].id).toBe(5);
		const upRelay = sc.calls.relayBroadcast.find((r) => r[1] === 'update');
		expect(upRelay[3]).toBe('u2'); // relay excludes the remote author identity
	});

	it('re-emits a relayed broadcast to local subscribers, excluding only a local author', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		// Author is the local subscriber -> excluded.
		sc.emit.broadcast(WT, 'update', { key: 'a', data: { x: 1 } }, 'viewer', 0, 'A');
		// Author is on another instance -> nobody local excluded.
		sc.emit.broadcast(WT, 'update', { key: 'b', data: { x: 2 } }, 'elsewhere', 1, 'A');
		const ups = platform.wirePublished.filter((p) => p.event === 'update');
		expect(ups).toHaveLength(2);
		expect(ups[0].options).toEqual({ excludeWs: sub, seq: false });
		expect(ups[1].options?.excludeWs).toBeUndefined();
	});

	it('non-owner culls a relayed update outside a local subscriber AoI and delivers one inside it', async () => {
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		// The owner answers with the catalog basis; this seeds the receive-side shadow,
		// including the subscriber's own entity (which resolves its area-of-interest center).
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], {
			ack: 0,
			states: [{ key: 'viewer', state: { x: 0, y: 0 } }]
		});
		await vi.advanceTimersByTimeAsync(1);
		// Two remote-owned entities move: one inside the viewer's AoI, one far outside.
		sc.emit.broadcast(WT, 'update', { key: 'near', data: { x: 40, y: 0 } }, undefined, 0, 'A');
		sc.emit.broadcast(WT, 'update', { key: 'far', data: { x: 500, y: 0 } }, undefined, 1, 'A');
		// Relayed updates are buffered into the shadow, not immediately broadcast.
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(20); // the receive-side cull tick fires
		const sent = platform.wireSent
			.filter((s) => s.event === 'update' && s.ws === sub)
			.map((s) => s.data.key);
		expect(sent).toEqual(['near']); // 'far' is culled; 'viewer' own entity is suppressed
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
	});

	describe('relayed changes on a server that does not run the room', () => {
		const tickMs = 50;
		/** One viewer at 0, and the arrival time of every change on the wire. */
		async function edge(options = {}, interest = {}) {
			const { name } = declareShape({ tickMs, interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }), ...interest }, ...options });
			const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
			const platform = clusterPlatform(sc);
			const sub = mockWs({ id: 'viewer' });
			fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
			await vi.advanceTimersByTimeAsync(1);
			sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [{ key: 'viewer', state: { x: 0, y: 0 } }] });
			await vi.advanceTimersByTimeAsync(1);
			await call(sub, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
			await vi.advanceTimersByTimeAsync(200);
			let seq = 0;
			const sentAt = new Map(), seenAt = new Map(), passes = new Set();
			const send = platform.sendWire;
			platform.sendWire = (ws, topic, event, data, ...rest) => {
				if (event === 'update') { seenAt.set(data.key + data.data.x, Date.now()); passes.add(Date.now()); }
				return send.call(platform, ws, topic, event, data, ...rest);
			};
			const relay = (key, x) => {
				sentAt.set(key + x, Date.now());
				sc.emit.broadcast(WT, 'update', { key, data: { x, y: 0 } }, undefined, seq++, 'A');
			};
			const seen = (key) => [...seenAt].filter(([id]) => id.startsWith(key));
			const age = () => Math.max(...[...seenAt].map(([id, at]) => at - sentAt.get(id)));
			const report = () => call(sub, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
			return { relay, seen, age, passes, report };
		}

		it.each([
			['a plain radius', {}],
			['bands', { lod: [{ within: 50, rate: 1 }, { within: 100, rate: 4 }] }],
			['a budget', { budget: 30 }],
			['a hotspot', { hotspot: { nearest: 2, rate: 4 }, perViewer: true }]
		])('are all delivered within half a tick with %s', async (_, interest) => {
			const { relay, seen, age, report } = await edge({}, interest);
			for (let i = 0; i < 40; i++) {
				// One change for each tick, up to 1 ms early or late.
				relay('near', i / 10);
				if (i === 10 || i === 25) await report();
				await vi.advanceTimersByTimeAsync(tickMs + [1, -1, -1, 1][i % 4]);
			}
			expect(seen('near')).toHaveLength(40);
			expect(age()).toBeLessThanOrEqual(tickMs / 2);
		});

		it('of far entities keep their own rate, also when each tick arrives in two parts', async () => {
			const { relay, seen, passes } = await edge({}, { lod: [{ within: 50, rate: 1 }, { within: 100, rate: 4 }] });
			for (let i = 0; i < 40; i++) {
				relay('near', i / 10);
				relay('far', 70 + i / 10);
				await vi.advanceTimersByTimeAsync(10);
				relay('two', i / 10);
				await vi.advanceTimersByTimeAsync(tickMs - 10);
			}
			expect(seen('near')).toHaveLength(40);
			expect(seen('two')).toHaveLength(40);
			expect(passes.size).toBeLessThanOrEqual(80);
			// The first sight, and one of four ticks after it.
			expect(seen('far').length).toBeGreaterThanOrEqual(10);
			expect(seen('far').length).toBeLessThanOrEqual(12);
			await vi.advanceTimersByTimeAsync(1000);
			expect(seen('far').at(-1)[0]).toBe('far73.9');
			const { size } = passes;
			await vi.advanceTimersByTimeAsync(5000);
			expect(passes.size).toBe(size);
		});
	});

	it('non-owner delivers a stationary remote entity present only in the cold-join snapshot (never under-delivers)', async () => {
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		// 'stat' is in the snapshot, in range, and never broadcasts a move - without the
		// shadow seed the cull would have no state for it and drop it (an under-delivery).
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], {
			ack: 0,
			states: [
				{ key: 'viewer', state: { x: 0, y: 0 } },
				{ key: 'stat', state: { x: 60, y: 0 } }
			]
		});
		await vi.advanceTimersByTimeAsync(1);
		// A center report arms the cull tick with no entity having moved (a spectator
		// refreshing its view over a still board) - the stationary in-range entity must
		// still be delivered, from the shadow seed (first-sight catch-up).
		await call(sub, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const sent = platform.wireSent
			.filter((s) => s.event === 'update' && s.ws === sub)
			.map((s) => s.data.key);
		expect(sent).toContain('stat');
	});

	it('non-owner scopes the join snapshot while retaining far stationary entities for a later center change', async () => {
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		const before = platform.sent.length;
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], {
			ack: 0,
			states: [
				{ key: 'viewer', state: { x: 0, y: 0 } },
				{ key: 'near', state: { x: 60, y: 0 } },
				{ key: 'far', state: { x: 500, y: 0 } }
			]
		});
		await vi.advanceTimersByTimeAsync(1);
		expect(platform.sent[before].data.data.states.map(s => s.key)).toEqual(['viewer', 'near']);
		// The far entity never sends an update. Moving the observer's center must
		// still reveal it from the full receive-side shadow, then remove it on exit.
		await call(sub, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wireSent.filter(s => s.ws === sub && s.event === 'update').map(s => s.data.key)).toEqual(['far']);
		await call(sub, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wireSent.filter(s => s.ws === sub && s.event === 'remove').map(s => s.data.key)).toContain('far');
	});

	it('interest off: a non-owner re-emits relayed updates immediately (no receive-side cull, byte-identical)', async () => {
		const { name } = declareShape(); // no interest
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.broadcast(WT, 'update', { key: 'a', data: { x: 1 } }, undefined, 0, 'A');
		// Immediate shared broadcast, no buffering, no per-socket cull walk.
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(1);
		expect(platform.wireSent.filter((s) => s.event === 'update')).toHaveLength(0);
	});

	it('becoming the owner discards the receive-side shadow and rejects old owner frames', async () => {
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'viewer' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], {
			ack: 0,
			states: [{ key: 'viewer', state: { x: 0, y: 0 } }]
		});
		await vi.advanceTimersByTimeAsync(1);
		// While a non-owner, a relayed in-AoI update is buffered (culled), not published.
		sc.emit.broadcast(WT, 'update', { key: 'near', data: { x: 10, y: 0 } }, undefined, 0, 'A');
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(0);
		// This instance now wins the lease; a fresh sync acquires ownership and discards
		// the shadow (the authoritative catalog supersedes it).
		sc.setOwner(true);
		await call(mockWs({ id: 'owner1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		// The previous owner cannot publish into the new tenure.
		sc.emit.broadcast(WT, 'update', { key: 'late', data: { x: 5, y: 0 } }, undefined, 5, 'A', '1');
		expect(
			platform.wirePublished.filter((p) => p.event === 'update' && p.data.key === 'late')
		).toHaveLength(0);
	});

	it('delivers a relayed ack to the registered local socket', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false });
		const platform = clusterPlatform(sc);
		const sub = mockWs({ id: 'u2' });
		fire(sub, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.ack(WT, 'u2', { id: 7, state: { x: 1 }, t: 123 });
		const ack = platform.wireSent.find((s) => s.event === 'ack');
		expect(ack.ws).toBe(sub);
		expect(ack.data.id).toBe(7);
	});

	it('drops a redelivered or regressing broadcast seq, and resets the watermark on a higher epoch', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false });
		const platform = clusterPlatform(sc);
		fire(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		const ev = (key, seq, owner, epoch = '1') => sc.emit.broadcast(WT, 'event', { type: 'x', key, data: {}, id: 1 }, undefined, seq, owner, epoch);
		ev('1:0', 5, 'A');
		ev('1:1', 5, 'A'); // duplicate seq -> dropped
		ev('1:2', 3, 'A'); // regressing seq -> dropped
		expect(platform.wirePublished.filter((p) => p.event === 'event')).toHaveLength(1);
		// A new owner restarts the seq counter; the watermark resets so its lower
		// seqs are NOT dropped.
		ev('2:0', 0, 'B', '2');
		expect(platform.wirePublished.filter((p) => p.event === 'event')).toHaveLength(2);
	});

	it('relays a leave to the owner when a local subscriber closes (non-owner)', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		close(ws, { platform });
		expect(sc.calls.relayLeave).toEqual([[WT, 'u2', 'B']]);
	});

	it('owner drops a remote client surrogate and broadcasts the removal on leave', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		sc.emit.command(WT, 'u2', 'B', [{ id: 1, cmd: {} }]); // ensures the surrogate
		expect(rt.entities.has('u2')).toBe(true);
		sc.emit.leave(WT, 'u2', 'B');
		expect(rt.entities.has('u2')).toBe(false);
		const remove = sc.calls.relayBroadcast.find((r) => r[1] === 'remove');
		expect(remove[2]).toEqual({ key: 'u2' });
	});

	it('renews the ownership lease from the tick while owning', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({ updates: [], acks: [], idle: false });
		rt.queueDrain({ updates: [], acks: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(40);
		expect(sc.calls.renewOwner).toContain(WT);
	});

	it('a fenced owner stands down: releases the lease and stops renewing', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		let fenced = false;
		platform.clockFence = { fenced: () => fenced };
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(40);
		expect(sc.calls.renewOwner.length).toBeGreaterThanOrEqual(1);
		const renewsBefore = sc.calls.renewOwner.length;

		// The fence trips: the next tick demotes through the failed-renew path
		// and proactively releases the lease so a healthy sibling claims
		// immediately instead of waiting out the TTL.
		fenced = true;
		await vi.advanceTimersByTimeAsync(40);
		expect(sc.calls.releaseOwner).toContain(WT);
		await vi.advanceTimersByTimeAsync(200);
		expect(sc.calls.renewOwner.length).toBe(renewsBefore);
	});

	it('an attached-but-healthy clock fence changes nothing', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		platform.clockFence = { fenced: () => false };
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(40);
		expect(sc.calls.renewOwner.length).toBeGreaterThanOrEqual(1);
		expect(sc.calls.releaseOwner).toHaveLength(0);
	});

	it('keeps renewing the lease while holding an IDLE entity (does not stop when the drain goes idle)', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		// No queued drains: every drain reports idle while the entity is still held.
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const after1 = sc.calls.renewOwner.length;
		expect(after1).toBeGreaterThanOrEqual(1);
		// The tick must keep firing across renew intervals despite being idle, or
		// the lease would silently expire under a live owner.
		await vi.advanceTimersByTimeAsync(6500);
		expect(sc.calls.renewOwner.length).toBeGreaterThan(after1);
	});

	it('a non-owner sync that closes mid-flight resolves (no hang) and relays a leave', async () => {
		const { name } = declareShape();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		const before = platform.sent.length;
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		expect(sc.calls.requestSync).toHaveLength(1); // suspended awaiting the owner reply
		close(ws, { platform }); // forgets the record while the sync is in flight
		await vi.advanceTimersByTimeAsync(1);
		// The suspended handler resumed (its pending sync was resolved, not orphaned),
		// hit its liveness re-check, and errored - it did NOT hang.
		const res = platform.sent[before]?.data;
		expect(res).toBeDefined();
		expect(res.ok).toBe(false);
		expect(res.code).toBe('CONNECTION_CLOSED');
		expect(sc.calls.relayLeave).toEqual([[WT, 'u2', 'B']]);
	});

	it('keeps a live replacement room when an earlier lease renewal settles late', async () => {
		const onEmpty = vi.fn();
		const { name } = declareShape({ tickMs: 20, onEmpty });
		const sc = scriptedSmoothCluster({ owner: true });
		let settleRenew;
		sc.cluster.renewOwner = () => new Promise(resolve => { settleRenew = resolve; });
		const platform = clusterPlatform(sc);
		const first = mockWs({ id: 'u1' });
		await call(first, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(first, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		close(first, { platform });
		expect(onEmpty).toHaveBeenCalledTimes(1);
		const replacement = mockWs({ id: 'u2' });
		await call(replacement, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(_smoothTopics.get('shape:r1').authority.size).toBe(1);
		settleRenew(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(_smoothTopics.get('shape:r1').authority.size).toBe(1);
		expect(onEmpty).toHaveBeenCalledTimes(1);
	});

	it('a demoted owner (failed renew) stops ticking and relaying', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, renew: false }); // the renew fails -> demotion
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({ updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }], acks: [], idle: false });
		rt.queueDrain({ updates: [{ key: 'u1', state: { x: 2, y: 0 }, ws, commanded: true }], acks: [], idle: false });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20); // tick 1: relays (still owned), renew fires -> false -> demote
		const afterTick1 = sc.calls.relayBroadcast.length;
		expect(afterTick1).toBeGreaterThanOrEqual(1);
		expect(sc.calls.renewOwner.length).toBeGreaterThanOrEqual(1);
		await vi.advanceTimersByTimeAsync(80); // subsequent ticks must bail: no new relays
		expect(sc.calls.relayBroadcast.length).toBe(afterTick1);
	});

	it('reclaims a demoted owner that holds only remote surrogates (no local subscriber)', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, renew: false }); // renew fails -> demotion
		const platform = clusterPlatform(sc);
		const local = mockWs({ id: 'u1' });
		await call(local, platform, name + '/shape/__smooth/sync', ['r1']); // owner, local u1
		// A remote client commands -> the owner mints a surrogate entity for it.
		sc.emit.command(WT, 'remoteUser', 'B', [{ id: 1, cmd: {} }]);
		expect(rt.entities.has('remoteUser')).toBe(true);
		// The only LOCAL subscriber leaves: the record is retained (a remote
		// surrogate still lives) and keeps ticking/renewing - registry now empty.
		close(local, { platform });
		expect(_smoothTopics.has('shape:r1')).toBe(true);
		// A failed renew demotes it. With no local subscriber there is no future
		// close to reclaim it, so the demotion path must forget it now (else leak).
		await vi.advanceTimersByTimeAsync(20);
		expect(_smoothTopics.has('shape:r1')).toBe(false);
	});

	it('a relayed frame resolves to a record RE-CREATED after HMR (no stale wire index)', async () => {
		const { name, shape } = declareShape();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		// A local subscriber 'u1' on the pre-reload record.
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		// HMR success path: the topics map is cleared and the snapshot discarded; the
		// module re-registers its exports and a fresh sync builds a NEW record object
		// for the same topic (this is the case a stale separate index would break -
		// the FAILED-reimport restore path reuses the same object and masks the bug).
		_prepareHmr();
		registerSmooth(name, shape); // the re-import re-registers the same export
		await call(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		// A relayed ack for 'u2' must route to the NEW record (which registered u2).
		// A stale index pointing at the discarded pre-reload record - where only u1
		// was registered - would drop the ack, so this discriminates the fix.
		sc.emit.ack(WT, 'u2', { id: 5, state: { x: 0, y: 0 }, t: 1 });
		const ack = platform.wireSent.find((s) => s.event === 'ack');
		expect(ack).toBeDefined();
		expect(ack.data.id).toBe(5);
	});

	// --- Warm-handoff snapshot opt-in (live.smooth({ snapshot: true })) ---

	it('owner sync with snapshot on seeds the entity from the recovered state', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({ owner: true, snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }] });
		const platform = clusterPlatform(sc);
		const res = await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(sc.calls.readSnapshot).toEqual([WT]); // read once, on acquire
		// The recovered state seeds the entity instead of the declared initial {x:0,y:0}.
		expect(rt.calls.ensure).toEqual([{ key: 'u1', initial: { x: 7, y: 9 } }]);
		expect(res.data.states).toEqual([{ key: 'u1', state: { x: 7, y: 9 } }]);
	});

	it('seeds a roster member when its client re-binds; reads the snapshot once per tenure', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({
			owner: true,
			snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }, { key: 'u2', state: { x: 1, y: 2 } }]
		});
		const platform = clusterPlatform(sc);
		// u1 syncs first: owner acquires, reads the snapshot, seeds u1.
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		// u2 syncs next on the SAME owner: no second read, but u2 still seeds from
		// the pending snapshot the moment it binds.
		await call(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(sc.calls.readSnapshot).toEqual([WT]); // once per tenure, not per sync
		expect(rt.calls.ensure).toEqual([
			{ key: 'u1', initial: { x: 7, y: 9 } },
			{ key: 'u2', initial: { x: 1, y: 2 } }
		]);
	});

	it('a key absent from the snapshot falls back to the declared initial', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({ owner: true, snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }] });
		const platform = clusterPlatform(sc);
		// u2 is not in the snapshot -> it starts from the declared initial.
		await call(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(rt.calls.ensure).toEqual([{ key: 'u2', initial: { x: 0, y: 0 } }]);
	});

	it('snapshot off (the default) never reads a snapshot and seeds the declared initial', async () => {
		const { name } = declareShape(); // no snapshot opt-in
		const sc = scriptedSmoothCluster({ owner: true, snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }] });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(sc.calls.readSnapshot).toEqual([]); // never read
		expect(rt.calls.ensure).toEqual([{ key: 'u1', initial: { x: 0, y: 0 } }]); // declared initial
	});

	it('the owner tick debounce-writes the catalog snapshot when snapshot is on', async () => {
		const { name } = declareShape({ snapshot: true, tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']); // ensures u1 -> authority non-empty
		// A command arms the tick (a cluster owner then re-arms every tick).
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await vi.advanceTimersByTimeAsync(20); // one owned tick
		expect(sc.calls.writeSnapshot).toHaveLength(1);
		const [topic, payload] = sc.calls.writeSnapshot[0];
		expect(topic).toBe(WT);
		expect(payload).toEqual([{ key: 'u1', state: { x: 0, y: 0 } }]); // the catalog
	});

	it('snapshot off: the owner tick never writes a snapshot', async () => {
		const { name } = declareShape({ tickMs: 20 }); // no snapshot
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(40);
		expect(sc.calls.writeSnapshot).toEqual([]);
	});

	it('a re-acquire after demotion re-reads the snapshot fresh', async () => {
		const { name } = declareShape({ snapshot: true, tickMs: 20 });
		const sc = scriptedSmoothCluster({ owner: true, renew: false, snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }] });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']); // tenure 1: reads the snapshot
		expect(sc.calls.readSnapshot).toHaveLength(1);
		// A command arms the tick; on it the renew fails -> the owner is demoted and
		// drops its snapshot state. A local subscriber remains, so the record is kept.
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		// The same client re-syncs and re-acquires: snapshotLoaded was reset, so the
		// new tenure reads the snapshot again rather than reusing the stale pending.
		sc.setOwner(true);
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(sc.calls.readSnapshot).toHaveLength(2);
	});

	it('a concurrent sync during a pending snapshot read still seeds from the snapshot (barrier, not a race)', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({
			owner: true,
			deferRead: true,
			snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }, { key: 'u2', state: { x: 1, y: 2 } }]
		});
		const platform = clusterPlatform(sc);
		// u1's sync acquires and suspends on the in-flight readSnapshot.
		fire(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		// u2 syncs WHILE the read is in flight: it must await the same read, not seed
		// from `initial` (which would spawn u2 here).
		fire(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		expect(sc.calls.readSnapshot).toHaveLength(1); // ONE shared read for both
		sc.resolveRead();
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.ensure).toEqual([
			{ key: 'u1', initial: { x: 7, y: 9 } },
			{ key: 'u2', initial: { x: 1, y: 2 } }
		]);
	});

	it('a relay sync during a pending snapshot read is not answered from initial (ownership is unpublished until ready)', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({ owner: true, deferRead: true, snapshot: [{ key: 'remote', state: { x: 5, y: 5 } }] });
		const platform = clusterPlatform(sc);
		fire(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']); // acquires, suspends on the read
		await vi.advanceTimersByTimeAsync(1);
		// A relay sync for a remote client arrives mid-read: rec.owned is still false,
		// so it is ignored rather than answered with an initial-seeded basis.
		sc.emit.sync(WT, 'remote', 'B', 'corr-1');
		expect(rt.calls.ensure.filter((e) => e.key === 'remote')).toHaveLength(0);
		expect(sc.calls.sendSyncReply).toHaveLength(0);
		sc.resolveRead();
		await vi.advanceTimersByTimeAsync(1);
		// Once ownership is published a fresh relay sync seeds the remote from the snapshot.
		sc.emit.sync(WT, 'remote', 'B', 'corr-2');
		expect(rt.calls.ensure).toContainEqual({ key: 'remote', initial: { x: 5, y: 5 } });
	});

	it('the owner re-persists not-yet-rebound recovered entities (the snapshot write unions catalog + pending)', async () => {
		const { name } = declareShape({ snapshot: true, tickMs: 20 });
		const sc = scriptedSmoothCluster({
			owner: true,
			snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }, { key: 'gone', state: { x: 4, y: 4 } }]
		});
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']); // u1 re-binds; 'gone' stays pending
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]); // arms the tick
		await vi.advanceTimersByTimeAsync(20);
		expect(sc.calls.writeSnapshot).toHaveLength(1);
		const payload = sc.calls.writeSnapshot[0][1];
		// The live entity AND the still-pending recovered one are both persisted, so a
		// second failover before 'gone' reconnects still recovers it.
		expect(payload).toContainEqual({ key: 'u1', state: { x: 7, y: 9 } }); // catalog (re-bound, live)
		expect(payload).toContainEqual({ key: 'gone', state: { x: 4, y: 4 } }); // pending (not yet rebound)
	});

	it('a sync-observed demotion (acquireOwner returns false) resets the snapshot so a re-acquire re-reads', async () => {
		const { name } = declareShape({ snapshot: true });
		const sc = scriptedSmoothCluster({ owner: true, snapshot: [{ key: 'u1', state: { x: 7, y: 9 } }] });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']); // tenure 1: reads (1)
		expect(sc.calls.readSnapshot).toHaveLength(1);
		// The lease is lost; a new client's sync observes acquireOwner === false.
		sc.setOwner(false);
		fire(mockWs({ id: 'u2' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		// The lease frees again and a sync re-acquires: it must read a FRESH snapshot
		// rather than reuse the prior tenure's pending set.
		sc.setOwner(true);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']); // tenure 2: reads (2)
		expect(sc.calls.readSnapshot).toHaveLength(2);
	});
});

describe('live.smooth cross-node cells (cluster relay of cell topics)', () => {
	const WT = '__smooth:shape:r1';
	const CT = (cell) => '__smoothcell:shape:r1#' + cell;
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	// radius 100 over a 256 grid: a block at the origin covers cells -1..0 on each
	// axis; an entity at x=600 sits in cell "2,0", outside that block.
	function declareCells() {
		return declareShape({
			tickMs: 20,
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
	}

	/** Fire an RPC without awaiting the reply (for handlers that suspend on a relay). */
	function fire(ws, platform, path, args) {
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 'x' + ++_id, args }), platform);
	}

	function clusterPlatform(sc) {
		const platform = wirePlatform();
		platform.smooth = sc.cluster;
		return platform;
	}

	/** Sync a non-owner subscriber and answer the owner request with `states`. */
	async function nonOwnerSync(sc, platform, name, ws, states) {
		const before = platform.sent.length;
		fire(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		const corr = sc.calls.requestSync[sc.calls.requestSync.length - 1][3];
		sc.emit.syncReply(WT, corr, { ack: 0, states });
		await vi.advanceTimersByTimeAsync(1);
		return platform.sent[before]?.data;
	}

	function declareRoleRoom(roles) {
		const initial = vi.fn(key => key === 'global' ? {} : { x: 500, y: 0 });
		const observer = vi.fn((key, topic) => roles.get(topic)?.has(key) === true);
		const { name } = declareShape({ initial, interest: { cells: true, radius: 100, cell: 256, position: state => state, observer } });
		return { name, rpc: name + '/shape/__smooth/', initial, observer };
	}

	it('keeps a positioned player at its own entity when role lookup stops working', async () => {
		let fail = false;
		const { name } = declareShape({ interest: {
			cells: true, radius: 100, cell: 256, position: state => state, centerPolicy: 'own-entity',
			observer() { if (fail) throw Error('lookup'); return false; }
		} });
		const platform = wirePlatform();
		const ws = mockWs({ id: 'player' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		fail = true;
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(ws.isSubscribed(CT('39,39'))).toBe(false);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true);
		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['r1'])).code).toBe('UNAVAILABLE');
	});

	it.each([async () => true, () => undefined, () => Promise.reject(Error('lookup'))])('refuses non-boolean role results before creating a player', async observer => {
		const { name } = declareShape({ interest: { cells: true, radius: 100, position: state => state, observer } });
		const ws = mockWs({ id: 'pat' });
		expect((await call(ws, wirePlatform(), name + '/shape/__smooth/sync', ['r1'])).code).toBe('UNAVAILABLE');
		expect(_smoothTopics.has('shape:r1')).toBe(false);
	});

	it('binds a camera to the current view without creating a player', async () => {
		const room = declareRoleRoom(new Map([['shape:r1', new Set(['pat'])]]));
		const platform = wirePlatform();
		const ws = mockWs({ id: 'pat' });
		const view = { __smoothView: '6272b072-8612-4c12-b2e6-f044b22dd234' };
		await call(ws, platform, room.rpc + 'sync', ['r1', view]);
		await call(ws, platform, room.rpc + 'center', ['r1', { x: 500, y: 0 }, view]);
		expect(ws.isSubscribed(CT('1,0'))).toBe(true);
		expect(_smoothTopics.get('shape:r1').authority.size).toBe(0);
	});

	it('keeps observers out of the roster and tick and promotes a participant on reconnect', async () => {
		const watchers = new Set(['pat', 'lee']);
		const room = declareRoleRoom(new Map([['shape:r1', watchers]]));
		const platform = wirePlatform();
		const pat = mockWs({ id: 'pat' });
		const lee = mockWs({ id: 'lee' });
		const sync = ws => call(ws, platform, room.rpc + 'sync', ['r1']);
		const center = point => call(pat, platform, room.rpc + 'center', ['r1', point]);
		await call(pat, platform, room.rpc + 'command', ['r1', [{ id: 1, cmd: {} }]]);
		expect(_smoothTopics.has('shape:r1')).toBe(false);
		expect((await sync(pat)).data).toMatchObject({ you: 'pat', ack: 0, states: [] });
		await sync(lee);
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.timer).toBeNull();
		expect(room.initial).not.toHaveBeenCalled();
		expect(room.observer).toHaveBeenCalledWith('pat', 'shape:r1');
		expect([...rec.cells.subs.get('pat').keys()]).toEqual(['all']);
		const player = mockWs({ id: 'alex' });
		const global = mockWs({ id: 'global' });
		await sync(player);
		await sync(global);
		await center({ x: 500, y: 0 });
		expect(pat.isSubscribed(CT('1,0'))).toBe(true);
		expect((await sync(pat)).data.states.map(e => e.key)).toEqual(['alex', 'global']);
		await center(null);
		expect([...rec.cells.subs.get('pat').keys()]).toEqual(['all']);
		expect(pat.isSubscribed(CT('1,0'))).toBe(false);
		await vi.advanceTimersByTimeAsync(150);
		expect(rec.authority.catalog().map(e => e.key)).toEqual(['alex', 'global']);
		expect(rec.cells.entityCell.get('global')).toBe('all');
		expect(rec.cells.entityCell.get('pat')).toBeUndefined();
		close(player, { platform });
		close(global, { platform });
		expect(_smoothTopics.get('shape:r1')).toBe(rec);
		close(pat, { platform });
		expect(rec.registry.has('pat')).toBe(false);
		expect(rec.cells.subs.has('pat')).toBe(false);
		watchers.delete('pat');
		const promoted = mockWs({ id: 'pat' });
		expect((await sync(promoted)).data.states.map(e => e.key)).toEqual(['pat']);
		close(promoted, { platform });
		watchers.add('pat');
		const demoted = mockWs({ id: 'pat' });
		expect((await sync(demoted)).data.states).toEqual([]);
		close(demoted, { platform });
		close(lee, { platform });
		expect(_smoothTopics.has('shape:r1')).toBe(false);
	});

	it('retires a player during a live role change and moves camera subscriptions to a replacement socket', async () => {
		const watchers = new Set();
		const room = declareRoleRoom(new Map([['shape:r1', watchers]]));
		const platform = wirePlatform();
		const first = mockWs({ id: 'pat' });
		const next = mockWs({ id: 'pat' });
		const sync = ws => call(ws, platform, room.rpc + 'sync', ['r1']);
		const center = (ws, point) => call(ws, platform, room.rpc + 'center', ['r1', point]);
		await sync(first);
		await vi.advanceTimersByTimeAsync(150);
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.cells.entityCell.get('pat')).toBe('1,0');
		watchers.add('pat');
		expect((await sync(first)).data.states).toEqual([]);
		expect(rec.authority.get('pat')).toBeUndefined();
		expect(rec.cells.entityCell.get('pat')).toBeUndefined();
		expect(platform.published.some(p => p.event === 'remove' && p.data.key === 'pat')).toBe(true);
		expect(first.isSubscribed(CT('1,0'))).toBe(false);
		await center(first, { x: 5000, y: 0 });
		expect(first.isSubscribed(CT('19,0'))).toBe(true);
		await sync(next);
		expect(next.isSubscribed(CT('19,0'))).toBe(true);
		expect(first.isSubscribed(CT('19,0'))).toBe(false);
		expect(first.isSubscribed(CT('all'))).toBe(false);
		await center(first, { x: -3000, y: 0 });
		expect(rec.cells.centers.get('pat')).toEqual({ x: 5000, y: 0 });
		watchers.delete('pat');
		await call(first, platform, room.rpc + 'command', ['r1', [{ id: 1, cmd: {} }]]);
		expect(rec.authority.size).toBe(0);
		expect((await sync(next)).data.states.map(e => e.key)).toEqual(['pat']);
		expect(rec.authority.get('pat').ws).toBe(next);
		close(first, { platform });
		expect(rec.registry.get('pat')).toBe(next);
		expect(rec.authority.get('pat').ws).toBe(next);
	});

	it('honors owner-forwarded role changes for remote and native players before either socket closes', async () => {
		const watchers = new Set();
		const room = declareRoleRoom(new Map([['shape:r1', watchers]]));
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const pat = mockWs({ id: 'pat' });
		await call(pat, platform, room.rpc + 'sync', ['r1']);
		sc.emit.sync(WT, 'lee', 'B', 'player');
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.authority.size).toBe(2);
		watchers.add('lee');
		sc.emit.sync(WT, 'lee', 'C', 'observer');
		expect(sc.calls.sendSyncReply.at(-1)[3].states.map(e => e.key)).toEqual(['pat']);
		expect(rec.surrogates.size).toBe(0);
		watchers.add('pat');
		sc.emit.sync(WT, 'pat', 'B', 'camera');
		expect(sc.calls.sendSyncReply.at(-1)[3]).toEqual({ ack: 0, states: [] });
		expect(pat.isSubscribed(CT('1,0'))).toBe(false);
		expect(pat.isSubscribed(CT('all'))).toBe(true);
		watchers.delete('lee');
		sc.emit.sync(WT, 'lee', 'C', 'promoted');
		sc.emit.leave(WT, 'lee', 'B');
		expect(rec.authority.get('lee').ws.originInstance).toBe('C');
	});

	it.each([false, true])('sends one sleeping transition per revision and continues acknowledging (viewer tiers=%s)', async tiers => {
		const { name } = declareShape({ tickMs: 20, noEcho: false,
			interest: { cells: true, radius: 100, cell: 256, position: state => state, sleepKey: state => state.resting ? state.rev : null,
				...(tiers && { perViewer: true, lod: [{ within: 100, rate: 2 }], hotspot: { nearest: 1, rate: 4 } }) } });
		const paths = name + '/shape/__smooth/';
		const platform = wirePlatform();
		const a = mockWs({ id: 'mover' }), viewer = mockWs({ id: 'viewer' });
		await call(a, platform, paths + 'sync', ['r1']);
		const sync = await call(viewer, platform, paths + 'sync', ['r1']);
		expect(sync.data.cells === 1).toBe(!tiers);
		await vi.advanceTimersByTimeAsync(20);
		const frames = () => tiers ? platform.wireSent.filter(f => f.ws === viewer && f.event === 'update' && f.data.key === 'mover')
			: platform.published.filter(f => f.topic === CT('0,0') && f.event === 'update' && f.data.key === 'mover');
		const before = frames().length;
		for (const [i, revision] of [1, 1, 1, 2, null].entries()) {
			const state = { x: 1, y: 0, resting: revision !== null, rev: revision, physicsTick: i };
			rt.queueDrain({ updates: [{ key: 'mover', ws: a, state, commanded: true }],
				acks: [{ key: 'mover', ws: a, state, id: i + 1 }], idle: false });
			await call(a, platform, paths + 'command', ['r1', [{ id: i + 1, cmd: {} }]]);
			await vi.advanceTimersByTimeAsync(20);
		}
		expect(frames().slice(before).map(f => f.data.data.physicsTick)).toEqual([0, 3, 4]);
		expect(platform.wireSent.filter(f => f.ws === a && f.event === 'ack').map(f => f.data.state.physicsTick)).toEqual([0, 1, 2, 3, 4]);
	});

	it('runs cells LOD at the cluster edge for an entity-free observer', async () => {
		const { name } = declareShape({ tickMs: 20, interest: { cells: true, perViewer: true, radius: 300, cell: 256, position: s => s,
			lod: [{ within: 100, rate: 1 }, { within: 300, rate: 2 }], observer: key => key === 'camera' } });
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc), ws = mockWs({ id: 'camera' });
		const catalog = [{ key: 'near', state: { x: 10, y: 0 } }, { key: 'far', state: { x: 200, y: 0 } }];
		const reply = await nonOwnerSync(sc, platform, name, ws, catalog);
		expect(reply.data.states).toEqual(catalog);
		expect(reply.data.cells).toBeUndefined();
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		platform.wireSent.length = 0;
		let seq = 0;
		for (let tick = 0; tick < 4; tick++) {
			for (const e of catalog) sc.emit.broadcast(WT, 'update', { key: e.key, data: { ...e.state, tick } }, undefined, ++seq, 'A');
			await vi.advanceTimersByTimeAsync(20);
		}
		const frames = platform.wireSent.filter(f => f.ws === ws && f.event === 'update');
		expect(frames.filter(f => f.data.key === 'near')).toHaveLength(4);
		expect(frames.filter(f => f.data.key === 'far')).toHaveLength(2);
		expect(_smoothTopics.get('shape:r1').authority.size).toBe(0);
	});

	it('answers remote observers without creating surrogates, including on forwarded commands', async () => {
		const room = declareRoleRoom(new Map([['shape:r1', new Set(['pat', 'lee'])]]));
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const pat = mockWs({ id: 'pat' });
		await call(pat, platform, room.rpc + 'sync', ['r1']);
		sc.emit.sync(WT, 'lee', 'B', 'watch');
		sc.emit.command(WT, 'lee', 'B', [{ id: 1, cmd: {} }]);
		const rec = _smoothTopics.get('shape:r1');
		expect(sc.calls.sendSyncReply[0][3]).toEqual({ ack: 0, states: [] });
		expect(rec.surrogates.size).toBe(0);
		expect(rec.authority.size).toBe(0);
		expect(room.initial).not.toHaveBeenCalled();
		sc.emit.sync(WT, 'alex', 'B', 'play');
		expect(rec.authority.size).toBe(1);
		sc.emit.leave(WT, 'alex', 'B');
		expect(_smoothTopics.get('shape:r1')).toBe(rec);
		await vi.advanceTimersByTimeAsync(150);
		expect(_smoothTopics.get('shape:r1')).toBe(rec);
		expect(rec.timer).toBeNull();
		expect(sc.calls.releaseOwner).toContain(WT);
		expect(pat.isSubscribed(CT('all'))).toBe(true);
	});

	it('lets an observer on a non-owner follow its camera and suppresses input forwarding', async () => {
		const room = declareRoleRoom(new Map([['shape:r1', new Set(['pat'])]]));
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'pat' });
		const catalog = [{ key: 'near', state: { x: 500, y: 0 } }, { key: 'far', state: { x: 5000, y: 0 } }];
		await nonOwnerSync(sc, platform, room.name, ws, catalog);
		expect(ws.isSubscribed(CT('all'))).toBe(true);
		expect(ws.isSubscribed(CT('1,0'))).toBe(false);
		await call(ws, platform, room.rpc + 'center', ['r1', { x: 500, y: 0 }]);
		expect(ws.isSubscribed(CT('1,0'))).toBe(true);
		const joined = await nonOwnerSync(sc, platform, room.name, ws, catalog);
		expect(joined.data.states.map(e => e.key)).toEqual(['near']);
		await call(ws, platform, room.rpc + 'command', ['r1', [{ id: 1, cmd: {} }]]);
		expect(sc.calls.relayCommand).toHaveLength(0);
		expect(room.initial).not.toHaveBeenCalled();
	});

	it('the owner relays cell updates and transition removes with the shared broadcast seq', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);

		rt.queueDrain({ updates: [{ key: 'u1', state: { x: 5, y: 0 }, ws, commanded: true }], acks: [], idle: false });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		rt.queueDrain({ updates: [{ key: 'u1', state: { x: 600, y: 0 }, ws, commanded: true }], acks: [], idle: true });
		await vi.advanceTimersByTimeAsync(20);

		const relayed = sc.calls.relayBroadcast.map((r) => [r[0], r[1], r[4]]);
		expect(relayed).toEqual([
			[CT('0,0'), 'update', 0],
			[CT('0,0'), 'remove', 1], // the transition tells the old cell to drop it...
			[CT('2,0'), 'update', 2] // ...and the new cell gets the state
		]);
		expect(sc.calls.relayBroadcast[2][2]).toMatchObject({ key: 'u1', data: { x: 600, y: 0 } });
	});

	it('a non-owner republishes an inbound cell frame to ITS local cell topic, never the base topic', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		await nonOwnerSync(sc, platform, name, ws, [{ key: 'u2', state: { x: 0, y: 0 } }]);

		sc.emit.broadcast(CT('0,0'), 'update', { key: 'r9', data: { x: 5, y: 0 }, t: 1 }, undefined, 0, 'OWN');
		const cellPub = platform.published.filter((p) => p.topic === CT('0,0') && p.event === 'update');
		expect(cellPub).toHaveLength(1);
		expect(cellPub[0].data).toEqual({ key: 'r9', data: { x: 5, y: 0 }, t: 1 });
		// Not rebroadcast on the base wire topic, and never re-relayed (no loop).
		expect(platform.wirePublished.filter((p) => p.topic === WT)).toHaveLength(0);
		expect(sc.calls.relayBroadcast).toHaveLength(0);

		// A replayed / regressing seq is dropped by the per-owner watermark.
		sc.emit.broadcast(CT('0,0'), 'update', { key: 'r9', data: { x: 6, y: 0 }, t: 2 }, undefined, 0, 'OWN');
		expect(platform.published.filter((p) => p.topic === CT('0,0') && p.event === 'update')).toHaveLength(1);
	});

	it('an owner ignores an inbound cell frame (no republish of a stale relay)', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		const before = platform.published.length;
		sc.emit.broadcast(CT('0,0'), 'update', { key: 'r9', data: { x: 5, y: 0 }, t: 1 }, undefined, 0, 'OLD');
		expect(platform.published.length).toBe(before);
	});

	it('an owner cluster sync places the joiner cell block (it previously received nothing until first motion)', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: true });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(ws.isSubscribed(CT('all'))).toBe(true);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true);
		expect(ws.isSubscribed(CT('-1,-1'))).toBe(true); // the block covers radius on all sides
	});

	it('a non-owner sync places the block from the owner reply and scopes the client roster to it', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		const reply = await nonOwnerSync(sc, platform, name, ws, [
			{ key: 'u2', state: { x: 0, y: 0 } },
			{ key: 'near', state: { x: 50, y: 0 } },
			{ key: 'far', state: { x: 5000, y: 0 } }
		]);
		// Placement from the reply's own entry (the local authority is empty here).
		expect(ws.isSubscribed(CT('all'))).toBe(true);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true);
		// The owner's full catalog is scoped to the joiner's block before it goes out.
		expect(reply.data.states.map((s) => s.key).sort()).toEqual(['near', 'u2']);
		expect(reply.data.cells).toBe(1);
	});

	it('an ack re-places a non-owner subscriber own cell block (the follow has no local tick)', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		await nonOwnerSync(sc, platform, name, ws, [{ key: 'u2', state: { x: 0, y: 0 } }]);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true);

		sc.emit.ack(WT, 'u2', { id: 1, state: { x: 600, y: 0 }, t: Date.now() });
		expect(ws.isSubscribed(CT('2,0'))).toBe(true); // moved block
		expect(ws.isSubscribed(CT('-1,0'))).toBe(false); // left cell beyond the keep margin
	});

	it('a relayed cell update for a local identity follows it too (onMissing motion, no ack)', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		await nonOwnerSync(sc, platform, name, ws, [{ key: 'u2', state: { x: 0, y: 0 } }]);

		sc.emit.broadcast(CT('0,0'), 'update', { key: 'u2', data: { x: 600, y: 0 }, t: 1 }, undefined, 0, 'OWN');
		expect(ws.isSubscribed(CT('2,0'))).toBe(true);
	});

	it('a reported center on a non-owner scopes the block; clearing re-places from the last-known position', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u2' });
		await nonOwnerSync(sc, platform, name, ws, [{ key: 'u2', state: { x: 0, y: 0 } }]);

		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(ws.isSubscribed(CT('39,39'))).toBe(true);
		expect(ws.isSubscribed(CT('0,0'))).toBe(false); // far outside the keep margin

		// Clearing reverts to the own entity - resolved from lastPos on a non-owner
		// (the local authority holds no entity here).
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', null]);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true);
	});

	it('the cluster close drain releases a departed subscriber cells bookkeeping', async () => {
		const { name } = declareCells();
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws2 = mockWs({ id: 'u2' });
		const ws3 = mockWs({ id: 'u3' });
		await nonOwnerSync(sc, platform, name, ws2, [{ key: 'u2', state: { x: 0, y: 0 } }]);
		await nonOwnerSync(sc, platform, name, ws3, [{ key: 'u3', state: { x: 0, y: 0 } }]);

		const rec = _smoothTopics.get('shape:r1');
		expect(rec.cells.subs.has('u2')).toBe(true);
		close(ws2, { platform });
		await vi.advanceTimersByTimeAsync(1);
		expect(rec.cells.subs.has('u2')).toBe(false);
		expect(rec.cells.lastPos.has('u2')).toBe(false);
		expect(rec.cells.subs.has('u3')).toBe(true); // the survivor keeps its block
	});
});

describe('live.smooth interest.centerPolicy (the center-report gate)', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	// A positionless state models a spectator: it owns an entity (every synced
	// connection does) but resolves no position, so it cannot anchor a clamp.
	const posOf = { A: { x: 0, y: 0 }, B: { x: 500, y: 0 } };
	const specPosition = (s) => (s.free ? null : { x: s.x, y: s.y });
	const specInitial = (key) => (key === 'S' ? { free: true } : { ...(posOf[key] || { x: 0, y: 0 }) });

	function declarePolicy(centerPolicy) {
		return declareShape({
			tickMs: 20,
			initial: specInitial,
			interest: { radius: 100, position: specPosition, centerPolicy }
		});
	}

	function declareCellsPolicy(centerPolicy) {
		return declareShape({
			tickMs: 20,
			initial: specInitial,
			interest: { cells: true, radius: 100, cell: 256, position: specPosition, centerPolicy }
		});
	}

	const CT = (cell) => '__smoothcell:shape:r1#' + cell;

	it("preset 'own-entity': a positioned entity owner's report is ignored, a spectator's is honored", async () => {
		const { name } = declarePolicy('own-entity');
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const wsS = mockWs({ id: 'S' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsS, platform, name + '/shape/__smooth/sync', ['r1']);
		// A owns a positioned entity at the origin: recentering on B is the radar
		// move and is rejected. S is a spectator: its free-cam report is honored.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await call(wsS, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		rt.queueDrain({
			updates: [
				{ key: 'B', state: { x: 501, y: 0 }, ws: wsB, commanded: false },
				{ key: 'A', state: { x: 1, y: 0 }, ws: wsA, commanded: false }
			],
			acks: [],
			idle: true
		});
		await call(wsB, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const to = (ws) => platform.wireSent.filter((s) => s.event === 'update' && s.ws === ws).map((s) => s.data.key);
		expect(to(wsS)).toEqual(['B']); // recentered onto B's area, A's move culled
		// A stays centered on its own entity: B invisible. (S's always-visible
		// spectator entity is caught up to everyone on first sight.)
		expect(to(wsA).sort()).toEqual(['A', 'S']);
		expect(to(wsA)).not.toContain('B');
	});

	it("preset 'own-entity' in cells mode: a player's report cannot move its block, a spectator's can", async () => {
		const { name } = declareCellsPolicy('own-entity');
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		const wsS = mockWs({ id: 'S' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsS, platform, name + '/shape/__smooth/sync', ['r1']);

		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(wsA.isSubscribed(CT('39,39'))).toBe(false); // rejected: block stays at the entity
		expect(wsA.isSubscribed(CT('0,0'))).toBe(true);

		await call(wsS, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(wsS.isSubscribed(CT('39,39'))).toBe(true); // spectator free-cam honored
	});

	it('callback: a point substitutes, false rejects and drops the stale override, a throw rejects', async () => {
		let behave = () => true;
		const seen = [];
		const { name } = declareCellsPolicy((ctx, center, ownPos) => {
			seen.push({ center, ownPos });
			return behave();
		});
		const platform = wirePlatform();
		const ws = mockWs({ id: 'A' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);

		// Substitute: the app clamps the far report to a nearer point.
		behave = () => ({ x: 2000, y: 0 });
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(seen[0].center).toEqual({ x: 10000, y: 10000 });
		expect(seen[0].ownPos).toEqual({ x: 0, y: 0 });
		expect(ws.isSubscribed(CT('7,0'))).toBe(true); // placed at the substituted point
		expect(ws.isSubscribed(CT('39,39'))).toBe(false);

		// Reject: behaves like no report AND drops the previously-accepted override.
		behave = () => false;
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(ws.isSubscribed(CT('0,0'))).toBe(true); // re-placed from the own entity
		expect(ws.isSubscribed(CT('7,0'))).toBe(false); // the substituted block is gone

		// A throwing policy rejects (fail safe) - the block does not move.
		behave = () => { throw new Error('boom'); };
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(ws.isSubscribed(CT('39,39'))).toBe(false);
		// A garbage verdict rejects too.
		behave = () => 'yes';
		await call(ws, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(ws.isSubscribed(CT('39,39'))).toBe(false);
	});

	it("a pre-entity report cannot persist as radar once the connection owns an entity ('own-entity')", async () => {
		const { name } = declareCellsPolicy('own-entity');
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		const wsC = mockWs({ id: 'C' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']); // the record exists

		// C reports before ever syncing: it owns no entity anywhere, so the report
		// is accepted (it IS a spectator at this instant) and the block is placed.
		await call(wsC, platform, name + '/shape/__smooth/center', ['r1', { x: 10000, y: 10000 }]);
		expect(wsC.isSubscribed(CT('39,39'))).toBe(true);

		// Then it syncs and owns a positioned entity: the own entity now beats the
		// stored override at every consumption site - the block re-places at the
		// entity and the far subscription is gone. No report-time race to exploit.
		await call(wsC, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(wsC.isSubscribed(CT('0,0'))).toBe(true);
		expect(wsC.isSubscribed(CT('39,39'))).toBe(false);
	});

	it('clearing a center (null report) is allowed under every policy and reverts cleanly', async () => {
		const { name } = declarePolicy('own-entity');
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		const wsS = mockWs({ id: 'S' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsS, platform, name + '/shape/__smooth/sync', ['r1']);
		// The spectator narrows its view to B's area, then clears: whole board again.
		await call(wsS, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		rt.queueDrain({ updates: [{ key: 'A', state: { x: 1, y: 0 }, ws: wsA, commanded: false }], acks: [], idle: true });
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const toS = () => platform.wireSent.filter((s) => s.event === 'update' && s.ws === wsS).map((s) => s.data.key);
		expect(toS()).not.toContain('A'); // A's move is outside the reported area

		await call(wsS, platform, name + '/shape/__smooth/center', ['r1', null]);
		rt.queueDrain({ updates: [{ key: 'A', state: { x: 2, y: 0 }, ws: wsA, commanded: false }], acks: [], idle: true });
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(toS()).toContain('A'); // whole board restored (no resolvable center)
	});
});

describe('live.smooth onTick (the server world hook)', () => {
	let rt;
	// Behavior is swapped per test; the declared hook stays one stable function.
	let tickFn;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
		tickFn = null;
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	function declareWorld(extra = {}) {
		return declareShape({
			tickMs: 20,
			onTick: (world, t) => (tickFn ? tickFn(world, t) : undefined),
			...extra
		});
	}

	/** Arm one tick via a command and run it with the scripted drain result. */
	async function runTick(platform, ws, name, drain) {
		rt.queueDrain(drain || { updates: [], acks: [], events: [], idle: true });
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: ++_id, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
	}

	it('rejects a non-function onTick at registration', () => {
		expect(() => live.smooth({ topic: 't', apply: () => ({}), initial: {}, onTick: 5 })).toThrow('onTick must be a function');
	});

	it('world.topic names the resolved room, so one hook can key per-room state', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		let seen = null;
		tickFn = (world) => {
			seen = world.topic;
		};
		await runTick(platform, ws, name);
		expect(seen).toBe('shape:r1');
	});

	it('world.set broadcasts the replaced state in the same tick (owner included)', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws2, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => {
			expect(world.get('u2')).toEqual({ x: 0, y: 0 }); // post-drain read
			world.set('u2', { x: 9, y: 9 });
		};
		await runTick(platform, ws1, name);
		const sent = platform.wirePublished.filter((p) => p.event === 'update' && p.data.key === 'u2');
		expect(sent).toHaveLength(1);
		expect(sent[0].data.data).toEqual({ x: 9, y: 9 });
		expect(sent[0].options?.excludeWs).toBeUndefined(); // non-commanded: the owner receives it
		expect(rt.entities.get('u2').state).toEqual({ x: 9, y: 9 });
	});

	it('world.set on an entity that moved this tick yields ONE frame and an ack with the final state', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => world.set('u1', { x: 50, y: 0 });
		await runTick(platform, ws1, name, {
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws: ws1, commanded: true }],
			acks: [{ key: 'u1', ws: ws1, id: 3, state: { x: 1, y: 0 } }],
			idle: true
		});
		const updates = platform.wirePublished.filter((p) => p.event === 'update' && p.data.key === 'u1');
		expect(updates).toHaveLength(1); // overwritten, not doubled
		expect(updates[0].data.data).toEqual({ x: 50, y: 0 });
		const acks = platform.wireSent.filter((s) => s.event === 'ack');
		expect(acks).toHaveLength(1);
		expect(acks[0].data.state).toEqual({ x: 50, y: 0 }); // the ack carries the FINAL state
	});

	it('matches large ack arrays by key independently of update order after a hook throws', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const sockets = Array.from({ length: 16 }, (_, i) => mockWs({ id: 'key' + i }));
		const updates = sockets.map((ws, i) => ({ key: 'key' + i, ws, state: { x: 0, y: 0 }, commanded: true }));
		for (const ws of sockets) await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		const acks = updates.map(({ key, ws, state }, i) => ({ key, ws, id: i + 1, state })).reverse();
		tickFn = world => {
			world.remove('key2');
			for (let i = 3; i < sockets.length; i++) world.set('key' + i, { x: i, y: 1 });
			throw Error('after world changes');
		};
		await runTick(platform, sockets[0], name, { updates, acks, events: [], idle: true });
		const frames = platform.wirePublished.filter(entry => entry.event === 'update');
		expect(frames.map(entry => entry.data.key)).toEqual(sockets.flatMap((_, i) => i === 2 ? [] : ['key' + i]));
		const sent = platform.wireSent.filter(entry => entry.event === 'ack');
		expect(sent.map(entry => entry.data.state.x)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 0, 0, 0]);
	});

	it('keeps tick updates ordered when the hook removes, replaces and re-adds entities', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		const keys = Array.from({ length: 20 }, (_, i) => 'npc:' + i);
		tickFn = world => { for (const key of keys) world.ensure(key, { x: 0, y: 0 }); };
		await runTick(platform, ws, name);
		platform.wirePublished.length = 0;
		tickFn = world => {
			for (const key of keys) world.set(key, { x: 1, y: 0 });
			for (const key of keys.slice(0, 10)) world.remove(key);
			world.ensure(keys[0], { x: 2, y: 0 });
			world.set(keys[0], { x: 3, y: 0 });
		};
		await runTick(platform, ws, name);
		const updates = platform.wirePublished.filter(entry => entry.event === 'update');
		expect(updates.map(entry => entry.data.key)).toEqual([...keys.slice(10), keys[0]]);
		expect(updates.at(-1).data.data.x).toBe(3);
	});

	it('world.ensure spawns an active server entity, broadcasts it, and is a read for existing keys', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => {
			world.ensure('npc:1', { x: 5, y: 5 });
			world.ensure('npc:2'); // no initialState: seeds via the declared initial
		};
		await runTick(platform, ws1, name);
		await runTick(platform, ws1, name); // second tick re-ensures: must be a read
		const npcEnsures = rt.calls.ensure.filter((e) => e.key.startsWith('npc:'));
		expect(npcEnsures).toHaveLength(2); // one authority.ensure per key, ever
		expect(npcEnsures[0]).toMatchObject({ key: 'npc:1', initial: { x: 5, y: 5 }, opts: { active: true } });
		expect(npcEnsures[1]).toMatchObject({ key: 'npc:2', initial: { x: 0, y: 0 }, opts: { active: true } });
		const spawn = platform.wirePublished.find((p) => p.event === 'update' && p.data.key === 'npc:1');
		expect(spawn.data.data).toEqual({ x: 5, y: 5 });
	});

	it('world.applyTo injects through apply and arms the next tick', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => {
			world.applyTo('u1', { damage: 5 });
			tickFn = null; // once
		};
		await runTick(platform, ws1, name);
		expect(rt.calls.inject).toEqual([{ key: 'u1', cmd: { damage: 5 } }]);
		const drains = rt.calls.drains;
		await vi.advanceTimersByTimeAsync(20); // the injection armed the next tick
		expect(rt.calls.drains).toBe(drains + 1);
	});

	it('world.remove drops the entity with a departure broadcast', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws2, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => {
			world.remove('u2');
			tickFn = null;
		};
		await runTick(platform, ws1, name);
		expect(rt.entities.has('u2')).toBe(false);
		expect(platform.wirePublished.some((p) => p.event === 'remove' && p.data.key === 'u2')).toBe(true);
	});

	it('returning true from onTick sustains the tick with no motion (the heartbeat)', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		let beats = 0;
		tickFn = () => ++beats < 3; // request two more ticks, then rest
		await runTick(platform, ws1, name); // beat 1 (idle drain - without the heartbeat this would be the last)
		await vi.advanceTimersByTimeAsync(20); // beat 2
		await vi.advanceTimersByTimeAsync(20); // beat 3 returns false
		const drains = rt.calls.drains;
		await vi.advanceTimersByTimeAsync(40); // no re-arm: ticking stopped
		expect(beats).toBe(3);
		expect(rt.calls.drains).toBe(drains);
	});

	it('a throwing onTick never kills the tick (the drained updates still publish)', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = () => {
			throw new Error('boom');
		};
		await runTick(platform, ws1, name, {
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws: ws1, commanded: false }],
			acks: [],
			idle: true
		});
		const sent = platform.wirePublished.filter((p) => p.event === 'update' && p.data.key === 'u1');
		expect(sent).toHaveLength(1);
	});

	it('a cluster non-owner never runs onTick (its tick is the receive-side cull)', async () => {
		let ran = 0;
		const { name } = declareShape({
			tickMs: 20,
			initial: () => ({ x: 0, y: 0 }),
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) },
			onTick: () => {
				ran++;
			}
		});
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = wirePlatform();
		platform.smooth = sc.cluster;
		const ws = mockWs({ id: 'u2' });
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'w' + ++_id, args: ['r1'] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply('__smooth:shape:r1', sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
		// An inbound relayed update arms the non-owner's cull tick - which must
		// return before the drain/hook site.
		sc.emit.broadcast('__smooth:shape:r1', 'update', { key: 'r9', data: { x: 5, y: 0 } }, undefined, 0, 'OWN');
		await vi.advanceTimersByTimeAsync(20);
		expect(ran).toBe(0);
	});

	it('arms the tick on a bare subscribe so a watching-but-idle client sees server-driven entities', async () => {
		const { name } = declareWorld();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		let spawned = false;
		// The hook spawns a server entity: proves onTick RAN and produced an entity a
		// purely-watching subscriber (no client command) can see. The tick arms
		// without any client command, so onTick runs for a watching subscriber.
		tickFn = (world) => { world.ensure('npc:1', { x: 1, y: 2 }); spawned = true; };
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(rt.calls.drains).toBe(0);
		await vi.advanceTimersByTimeAsync(20);
		expect(spawned).toBe(true);
		expect(rt.calls.drains).toBeGreaterThan(0);
		const spawn = platform.wirePublished.find((p) => p.event === 'update' && p.data.key === 'npc:1');
		expect(spawn && spawn.data.data).toEqual({ x: 1, y: 2 });
	});

	it('announces an idle join in one tick then rests without an onTick world', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(60);
		expect(rt.calls.drains).toBe(1);
		expect(platform.wirePublished.filter(p => p.event === 'update').map(p => p.data.key)).toEqual(['u1']);
		expect(_smoothTopics.get('shape:r1').timer).toBeNull();
	});

	it('arms the tick on a bare subscribe in the cluster owned path too', async () => {
		let ran = 0;
		const { name } = declareShape({ tickMs: 20, onTick: () => { ran++; } });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = wirePlatform();
		platform.smooth = sc.cluster;
		const ws = mockWs({ id: 'u1' });
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(20);
		expect(ran).toBeGreaterThan(0);
	});

	it('composes with cells mode: a world.set routes to the entity cell topic', async () => {
		const { name } = declareShape({
			tickMs: 20,
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) },
			onTick: (world, t) => (tickFn ? tickFn(world, t) : undefined)
		});
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		tickFn = (world) => {
			world.set('u1', { x: 600, y: 0 });
			tickFn = null;
		};
		await runTick(platform, ws1, name);
		const cellPub = platform.published.filter((p) => p.topic === '__smoothcell:shape:r1#2,0' && p.event === 'update');
		expect(cellPub).toHaveLength(1);
		expect(cellPub[0].data.data).toEqual({ x: 600, y: 0 });
	});
});

describe('live.smooth interest validation', () => {
	const base = { topic: 't', apply: () => ({}), initial: {} };
	it('rejects a non-object interest', () => {
		expect(() => live.smooth({ ...base, interest: 5 })).toThrow('interest must be an object');
	});
	it('requires a positive radius', () => {
		expect(() => live.smooth({ ...base, interest: {} })).toThrow('interest.radius');
		expect(() => live.smooth({ ...base, interest: { radius: 0, position: () => null } })).toThrow('interest.radius');
	});
	it('requires a position function', () => {
		expect(() => live.smooth({ ...base, interest: { radius: 100 } })).toThrow('interest.position');
	});
	it('rejects a non-positive cell', () => {
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: () => null, cell: 0 } })).toThrow('interest.cell');
	});
	it('rejects malformed lod bands', () => {
		const p = () => null;
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, lod: [] } })).toThrow('interest.lod');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, lod: [{ within: 100, rate: 0 }] } })).toThrow('rate');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, lod: [{ within: 100, rate: 1.5 }] } })).toThrow('rate');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, lod: [{ within: -5, rate: 1 }] } })).toThrow('within');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, lod: [{ within: 200, rate: 1 }, { within: 100, rate: 2 }] } })).toThrow('ascending');
	});
	it('accepts a well-formed interest config', () => {
		expect(() => live.smooth({
			...base,
			interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }), lod: [{ within: 100, rate: 1 }, { within: 500, rate: 4 }], budget: 1000 }
		})).not.toThrow();
	});
	it('rejects a malformed budget', () => {
		const p = () => null;
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, budget: 0 } })).toThrow('interest.budget');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, budget: 1.5 } })).toThrow('interest.budget');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, budget: '50' } })).toThrow('interest.budget');
	});
	it('rejects budget combined with cells (no per-subscriber walk to bound)', () => {
		const p = () => null;
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, cells: true, budget: 50 } })).toThrow('cells mode');
	});
	it('validates centerPolicy: presets and a callback pass, anything else is rejected', () => {
		const p = () => null;
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, centerPolicy: 'nope' } })).toThrow('centerPolicy');
		expect(() => live.smooth({ ...base, interest: { radius: 100, position: p, centerPolicy: 5 } })).toThrow('centerPolicy');
		expect(() => live.smooth({ ...base, topic: 'policy-any', interest: { radius: 100, position: p, centerPolicy: 'any' } })).not.toThrow();
		expect(() => live.smooth({ ...base, topic: 'policy-owner', interest: { radius: 100, position: p, centerPolicy: 'own-entity' } })).not.toThrow();
		expect(() => live.smooth({ ...base, topic: 'policy-callback', interest: { radius: 100, position: p, centerPolicy: () => true } })).not.toThrow();
	});
});

describe('live.smooth hitTest validation (lag compensation)', () => {
	const position = (s) => ({ x: s.x, y: s.y });
	const base = { topic: 't', apply: () => ({}), initial: {}, interest: { radius: 500, position } };
	const shot = { type: 'ray', origin: () => ({ x: 0, y: 0 }), dir: () => 0, maxDist: 1000 };
	const onHit = () => {};

	it('rejects a non-object hitTest', () => {
		expect(() => live.smooth({ ...base, hitTest: 5 })).toThrow('hitTest must be an object');
	});
	it('requires interest (the candidate set is the security gate)', () => {
		expect(() => live.smooth({
			topic: 't', apply: () => ({}), initial: {},
			hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 } }
		})).toThrow('hitTest requires interest');
	});
	it('accepts hitTest with cell-topic interest (the cell subscription is the candidate gate)', () => {
		expect(() => live.smooth({
			topic: 'hit-test-cells', apply: () => ({}), initial: {},
			interest: { cells: true, radius: 500, position },
			hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 } }
		})).not.toThrow();
	});
	it('requires an onHit function', () => {
		expect(() => live.smooth({ ...base, hitTest: { shot, hitbox: { shape: 'circle', radius: 10 } } })).toThrow('onHit');
	});
	it('requires a ray shot', () => {
		expect(() => live.smooth({ ...base, hitTest: { onHit, hitbox: { shape: 'circle', radius: 10 } } })).toThrow('hitTest.shot');
		expect(() => live.smooth({ ...base, hitTest: { onHit, shot: { type: 'cone' }, hitbox: { shape: 'circle', radius: 10 } } })).toThrow('hitTest.shot');
		expect(() => live.smooth({ ...base, hitTest: { onHit, shot: { type: 'ray', origin: 1, dir: () => 0, maxDist: 1 }, hitbox: { shape: 'circle', radius: 10 } } })).toThrow('origin and shot.dir');
		expect(() => live.smooth({ ...base, hitTest: { onHit, shot: { type: 'ray', origin: () => ({}), dir: () => 0, maxDist: 0 }, hitbox: { shape: 'circle', radius: 10 } } })).toThrow('maxDist');
	});
	it('requires a hitbox OR a resolve function', () => {
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit } })).toThrow('hitbox (declarative) or a resolve function');
	});
	it('rejects a malformed hitbox', () => {
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'blob' } } })).toThrow("'circle' or 'aabb'");
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'circle' } } })).toThrow('positive radius');
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'aabb', w: 0, h: 10 } } })).toThrow('positive w and h');
	});
	it('warns about a rewind limit below the delay with which views draw the others', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const declare = (options, maxRewindMs) => {
			warn.mockClear();
			live.smooth({ ...base, ...options, topic: () => 'late', hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 }, maxRewindMs } });
			return warn.mock.calls.flat().filter((text) => text.includes('hitTest.maxRewindMs'));
		};
		try {
			expect(declare({ tickMs: 50, broadcastHz: 10 })).toEqual([expect.stringMatching(/maxRewindMs \(100\) is shorter than the 200 ms .* interpolationMs/)]);
			expect(declare({ tickMs: 50, broadcastHz: 10 }, 199)).toHaveLength(1);
			expect(declare({ tickMs: 50, broadcastHz: 10 }, 200)).toEqual([]);
			expect(declare({ tickMs: 16, broadcastHz: 20 })).toEqual([]);
			expect(declare({ tickMs: 50 })).toEqual([]);
			expect(declare({ tickMs: 100 })).toHaveLength(1);
			// A view never waits longer than 250 ms.
			expect(declare({ tickMs: 50, broadcastHz: 1 }, 250)).toEqual([]);
			live.smooth({ ...base, topic: () => 'late', tickMs: 50, broadcastHz: 10 });
			expect(warn).not.toHaveBeenCalled();
		} finally { warn.mockRestore(); }
	});

	it('rejects a malformed maxRewindMs / teleportThreshold / broadphase', () => {
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 }, maxRewindMs: 0 } })).toThrow('maxRewindMs');
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 }, teleportThreshold: -1 } })).toThrow('teleportThreshold');
		expect(() => live.smooth({ ...base, hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 10 }, broadphase: { cone: 2 } } })).toThrow('cone');
	});
	it('accepts a well-formed declarative hitTest', () => {
		expect(() => live.smooth({ ...base, topic: 'hit-test-circle', hitTest: { shot, onHit, hitbox: { shape: 'circle', radius: 24 }, teleportThreshold: 300 } })).not.toThrow();
		expect(() => live.smooth({ ...base, topic: 'hit-test-aabb', hitTest: { shot, onHit, hitbox: { shape: 'aabb', w: 20, h: 40 } } })).not.toThrow();
	});
	it('accepts the resolve escape hatch without a hitbox', () => {
		expect(() => live.smooth({ ...base, topic: 'hit-test-resolve', hitTest: { shot, onHit, resolve: () => null, broadphase: { maxDist: 1500, cone: 0.707 } } })).not.toThrow();
	});
});

describe('live.smooth interest (area-of-interest culling)', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	// A and B own entities 500 apart; with radius 100 neither is in the other's
	// area of interest, so each must see only its own entity's updates.
	const posOf = { A: { x: 0, y: 0 }, B: { x: 500, y: 0 } };
	function declareInterest(extra = {}) {
		return declareShape({
			tickMs: 20,
			initial: (key) => ({ ...(posOf[key] || { x: 0, y: 0 }) }),
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) },
			...extra
		});
	}
	const updatesSent = (platform) => platform.wireSent.filter((s) => s.event === 'update');
	const updatesPublished = (platform) => platform.wirePublished.filter((p) => p.event === 'update');

	// An entity that leaves the radius has to be RELEASED, not just stopped being
	// updated. The client drops a remote entity only on an explicit `remove` or
	// its TTL sweep, so without a targeted remove a panning subscriber keeps
	// accumulating entities it can no longer see and only sheds them once the
	// sweep catches up.
	it('sends a targeted remove when an entity leaves a subscriber area of interest', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		// Look at B (500,0) so it is inside the radius-100 area of interest.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const removesTo = (ws) => platform.wireSent.filter((s) => s.event === 'remove' && s.ws === ws);
		expect(removesTo(wsA)).toHaveLength(0);

		// Pan far away: B is now out of range and must be released.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 5000, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const removed = removesTo(wsA).map((s) => s.data.key);
		expect(removed).toContain('B');
		// The subscriber's OWN entity is never evicted, wherever it is looking.
		expect(removed).not.toContain('A');
	});

	it('does not re-send a remove for an entity that already left', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 5000, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const after1 = platform.wireSent.filter((s) => s.event === 'remove' && s.ws === wsA).length;
		// Another pass with nothing newly leaving owes no further removes.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 5100, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const after2 = platform.wireSent.filter((s) => s.event === 'remove' && s.ws === wsA).length;
		expect(after2).toBe(after1);
	});

	it('delivers each subscriber only the updates inside its area of interest, via the per-subscriber wire', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		// onMissing-style motion (commanded: false) so each owner receives its own.
		rt.queueDrain({
			updates: [
				{ key: 'A', state: { x: 1, y: 0 }, ws: wsA, commanded: false },
				{ key: 'B', state: { x: 501, y: 0 }, ws: wsB, commanded: false }
			],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);

		// Interest-on routes updates through the per-subscriber wire, never the
		// shared publishWire fan-out.
		expect(updatesPublished(platform)).toHaveLength(0);
		const sent = updatesSent(platform);
		const toA = sent.filter((s) => s.ws === wsA);
		const toB = sent.filter((s) => s.ws === wsB);
		expect(toA).toHaveLength(1);
		expect(toA[0].data).toEqual({ key: 'A', data: { x: 1, y: 0 } });
		expect(toB).toHaveLength(1);
		expect(toB[0].data).toEqual({ key: 'B', data: { x: 501, y: 0 } });
	});

	it('suppresses an owner own commanded update (the ack is its copy) but delivers onMissing motion', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [{ key: 'A', state: { x: 2, y: 0 }, ws: wsA, commanded: true }],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		// Own commanded update is echo-suppressed and no one else is in range.
		expect(updatesSent(platform)).toHaveLength(0);

		// An onMissing (non-commanded) update for the same owner IS delivered to it.
		rt.queueDrain({
			updates: [{ key: 'A', state: { x: 3, y: 0 }, ws: wsA, commanded: false }],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const sent = updatesSent(platform);
		expect(sent).toHaveLength(1);
		expect(sent[0].ws).toBe(wsA);
		expect(sent[0].data).toEqual({ key: 'A', data: { x: 3, y: 0 } });
	});

	it('delivers an idle in-range entity to a subscriber that moved toward it, from the catalog (not this tick updates)', async () => {
		const { name } = declareShape({
			tickMs: 20,
			initial: (key) => ({ A: { x: 0, y: 0 }, X: { x: 1000, y: 0 } }[key] || { x: 0, y: 0 }),
			interest: { radius: 100, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const wsA = mockWs({ id: 'A' });
		const wsX = mockWs({ id: 'X' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']); // A at 0
		await call(wsX, platform, name + '/shape/__smooth/sync', ['r1']); // X at 1000 (out of A's range)
		// This tick ONLY A moves (to 950, now 50 from X). X is idle - no update of its own.
		rt.queueDrain({
			updates: [{ key: 'A', state: { x: 950, y: 0 }, ws: wsA, commanded: false }],
			acks: [],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		// A must receive X's CURRENT state (from the catalog) - first-sight catch-up -
		// even though X produced no update this tick. The old (updates-only) cull dropped it.
		const toA = updatesSent(platform).filter((s) => s.ws === wsA);
		const xToA = toA.find((s) => s.data.key === 'X');
		expect(xToA).toBeDefined();
		expect(xToA.data.data).toEqual({ x: 1000, y: 0 });
	});

	it('leaves discrete events on the shared broadcast (unculled) even for an out-of-range entity', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']);
		rt.queueDrain({
			updates: [],
			acks: [],
			events: [{ type: 'boom', key: 'B', data: { n: 1 }, id: 1, opts: null, ws: wsB, commanded: false }],
			idle: true
		});
		await call(wsA, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		const events = platform.wirePublished.filter((p) => p.event === 'event');
		expect(events).toHaveLength(1);
		expect(events[0].data).toEqual({ type: 'boom', key: 'B', data: { n: 1 }, id: 1 });
	});

	it('a topic without interest keeps the shared publishWire fan-out (byte-identical)', async () => {
		const { name } = declareShape({ tickMs: 20 }); // no interest
		const ws = mockWs({ id: 'A' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [{ key: 'A', state: { x: 1, y: 0 }, ws, commanded: false }],
			acks: [],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: {} }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(platform.wirePublished.filter((p) => p.event === 'update')).toHaveLength(1);
		expect(platform.wireSent.filter((s) => s.event === 'update')).toHaveLength(0);
	});

	it('a reported smooth-center overrides the own-entity center and recomputes on a still board', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const wsB = mockWs({ id: 'B' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']); // A at 0
		await call(wsB, platform, name + '/shape/__smooth/sync', ['r1']); // B at 500 (out of A's own-entity AoI)
		// A reports a center at B's position. NOTHING moves this tick - the dirty
		// flag must still force a relevancy pass, and A is caught up to B from the
		// catalog (first-sight) despite no update.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		const toAKeys = () => updatesSent(platform).filter((s) => s.ws === wsA).map((s) => s.data.key);
		expect(toAKeys()).toContain('B'); // A now sees B via the reported center
		const bToA = updatesSent(platform).filter((s) => s.ws === wsA && s.data.key === 'B')[0];
		expect(bToA.data.data).toEqual({ x: 500, y: 0 });

		// Clearing the center reverts A to its own-entity center; B leaves A's AoI.
		platform.wireSent.length = 0;
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', null]);
		await vi.advanceTimersByTimeAsync(20);
		expect(toAKeys()).not.toContain('B');
	});

	it('drops a departed subscriber from the registry and interest state on close', async () => {
		const { name } = declareInterest();
		const wsA = mockWs({ id: 'A' });
		const platform = wirePlatform();
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.registry.has('A')).toBe(true);
		close(wsA, { platform });
		await vi.advanceTimersByTimeAsync(1);
		// The record is reclaimed once its last entity leaves; if it survives (other
		// entities), the departed identity must at least be gone from the registry.
		const after = _smoothTopics.get('shape:r1');
		if (after) expect(after.registry.has('A')).toBe(false);
		else expect(after).toBeUndefined();
	});

	it('scopes the join snapshot to the joiner area of interest (own entity + in-range + always-visible)', async () => {
		const { name } = declareShape({
			tickMs: 20,
			initial: (key) => (key === 'F' ? { flag: true } : { ...(posOf[key] || { x: 0, y: 0 }) }),
			interest: { radius: 100, position: (s) => (s.flag ? null : { x: s.x, y: s.y }) }
		});
		const platform = wirePlatform();
		await call(mockWs({ id: 'B' }), platform, name + '/shape/__smooth/sync', ['r1']); // far entity at (500,0)
		// F's own entity is always-visible (null position), so F resolves no center
		// and gets the whole board - the over-deliver polarity.
		const resF = await call(mockWs({ id: 'F' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(resF.data.states.map((s) => s.key).sort()).toEqual(['B', 'F']);
		// A joins at the origin: its roster carries itself (the reconciliation
		// basis), the always-visible F, and NOT the out-of-range B.
		const resA = await call(mockWs({ id: 'A' }), platform, name + '/shape/__smooth/sync', ['r1']);
		expect(resA.data.states.map((s) => s.key).sort()).toEqual(['A', 'F']);
	});

	it('ignores a center report from a connection that is not a subscriber', async () => {
		const { name } = declareInterest();
		const platform = wirePlatform();
		await call(mockWs({ id: 'A' }), platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(20); // settle the join announcement
		const rec = _smoothTopics.get('shape:r1');
		// X never synced, so it holds no registry membership: its report must not
		// dirty relevancy nor arm a tick (which would force a full O(S x N)
		// interest.compute() pass) on the idle board.
		await call(mockWs({ id: 'X' }), platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		expect(rec.interestDirty).toBe(false);
		expect(rec.timer).toBe(null);
	});

	it('forces a relevancy pass only when a subscriber center actually changes', async () => {
		const { name } = declareInterest();
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		const rec = _smoothTopics.get('shape:r1');
		// A first report is a new center: dirty + an armed tick, as before.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		expect(rec.interestDirty).toBe(true);
		expect(rec.timer).not.toBe(null);
		// The armed tick consumes the dirty flag and disarms on the idle board.
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestDirty).toBe(false);
		expect(rec.timer).toBe(null);
		// An identical re-report changes nothing: no dirty, no tick, no pass.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		expect(rec.interestDirty).toBe(false);
		expect(rec.timer).toBe(null);
		// A moved center still forces the pass.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 400, y: 0 }]);
		expect(rec.interestDirty).toBe(true);
		await vi.advanceTimersByTimeAsync(20);
		// Clearing with an override held forces one last pass; clearing again is a no-op.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', null]);
		expect(rec.interestDirty).toBe(true);
		await vi.advanceTimersByTimeAsync(20);
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', null]);
		expect(rec.interestDirty).toBe(false);
		expect(rec.timer).toBe(null);
	});

	// Exact equality alone is not a defence. A subscriber that alternates between
	// two near-identical centers defeats it and forces the full O(subscribers x
	// entities) pass on every frame - the actual DoS, at ~800 bytes/s.
	it('ignores sub-threshold center jitter, including an alternating A/B attack', async () => {
		const { name } = declareInterest();
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		const rec = _smoothTopics.get('shape:r1');

		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestDirty).toBe(false);

		// Alternate by a hair, many times. None of it owes a pass.
		for (let i = 0; i < 20; i++) {
			await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500 + (i % 2) * 0.001, y: 0 }]);
			expect(rec.interestDirty).toBe(false);
			expect(rec.timer).toBe(null);
		}

		// A real move still does.
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 900, y: 0 }]);
		expect(rec.interestDirty).toBe(true);
	});

	// The threshold memory has to outlive a clear, or report -> clear -> report
	// is a free bypass: each report would hit the "no entry yet" branch and owe a
	// pass without the threshold ever being consulted - a pass per tick for zero
	// movement, which is the whole attack.
	it('ignores a report/clear/report cycle that never moves', async () => {
		const { name } = declareInterest();
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		const rec = _smoothTopics.get('shape:r1');

		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', null]);
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestDirty).toBe(false);

		// Now oscillate report/clear at the SAME point. Nothing moves, so nothing
		// is owed after the first revert.
		for (let i = 0; i < 10; i++) {
			await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 500, y: 0 }]);
			expect(rec.interestDirty).toBe(false);
			await call(wsA, platform, name + '/shape/__smooth/center', ['r1', null]);
			expect(rec.interestDirty).toBe(false);
		}
	});

	// A slow drift must not be thresholded away one step at a time: the
	// comparison is against the center the last pass was owed at, not the
	// previous report, so accumulated movement eventually owes a pass.
	it('accumulates a slow drift into a pass', async () => {
		const { name } = declareInterest();
		const platform = wirePlatform();
		const wsA = mockWs({ id: 'A' });
		await call(wsA, platform, name + '/shape/__smooth/sync', ['r1']);
		const rec = _smoothTopics.get('shape:r1');

		await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: 0, y: 0 }]);
		await vi.advanceTimersByTimeAsync(20);
		expect(rec.interestDirty).toBe(false);

		let dirty = false;
		for (let i = 1; i <= 200 && !dirty; i++) {
			await call(wsA, platform, name + '/shape/__smooth/center', ['r1', { x: i * 0.5, y: 0 }]);
			dirty = rec.interestDirty;
		}
		expect(dirty).toBe(true);
	});
});

describe('live.smooth lag-compensated shoot', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	// The default consequence: drop the victim's health authoritatively and signal
	// the hit, stopping after the first target (penetration off).
	const baseOnHit = (ctx, target) => {
		ctx.applyTo(target.key, { damage: 25 });
		ctx.emitEvent('hit', { victim: target.key, by: ctx.identity }, { key: target.key, toAuthor: true });
		return { stop: true };
	};

	function hitShape(onHit = baseOnHit, htExtra = {}) {
		return declareShape({
			tickMs: 20,
			interest: { radius: 1000, position: (s) => ({ x: s.x, y: s.y }) },
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 2000 },
				onHit,
				...htExtra
			}
		});
	}

	// Arm a tick whose scripted drain positions `key` at `state`, so the tick
	// records that position into the lag-comp ring and recomputes interest
	// relevancy. Returns the wall time the tick fired at (the ring timestamp).
	async function moveTick(platform, ws, cmdPath, key, state) {
		await call(ws, platform, cmdPath, ['r1', [{ id: 1, cmd: { step: 1 } }]]);
		rt.queueDrain({ updates: [{ key, state, ws, commanded: true }], acks: [], idle: false });
		await vi.advanceTimersByTimeAsync(20);
		return rt.calls.lastDrainAt;
	}

	function paths(name) {
		return {
			sync: name + '/shape/__smooth/sync',
			cmd: name + '/shape/__smooth/command',
			shoot: name + '/shape/__smooth/shoot'
		};
	}

	it('resolves a hit in the ray path: applies damage via the authority and broadcasts the hit', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		const drainsBefore = rt.calls.drains;
		const eventsBefore = platform.wirePublished.filter((w) => w.event === 'event').length;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);

		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
		const hitEvents = platform.wirePublished.filter((w) => w.event === 'event');
		expect(hitEvents).toHaveLength(eventsBefore + 1);
		expect(hitEvents[hitEvents.length - 1].data.type).toBe('hit');
		expect(hitEvents[hitEvents.length - 1].data.key).toBe('u2');
		expect(hitEvents[hitEvents.length - 1].data.data).toEqual({ victim: 'u2', by: 'u1' });
		// The hit armed a tick so the injected damage drains and broadcasts.
		await vi.advanceTimersByTimeAsync(20);
		expect(rt.calls.drains).toBeGreaterThan(drainsBefore);
	});

	it.each([
		{ label: 'historical state', ticks: 4, age: 20, expected: 20, fallback: false },
		{ label: 'bounded old request', ticks: 4, age: 1000, expected: 40, fallback: false },
		{ label: 'missing timestamp', ticks: 4, age: null, expected: 0, fallback: false },
		{ label: 'future timestamp', ticks: 4, age: -1000, expected: 0, fallback: false },
		{ label: 'unavailable history', ticks: 1, age: 1000, expected: 0, fallback: true }
	])('exposes applied rewind milliseconds for $label', async ({ ticks, age, expected, fallback }) => {
		const infos = [];
		const { name } = hitShape((ctx, target, info) => {
			infos.push(info);
			ctx.emitEvent('measured-hit', { victim: target.key, rewindMs: info.rewindMs });
		}, { maxRewindMs: 40 });
		const p = paths(name);
		const platform = wirePlatform();
		const shooter = mockWs({ id: 'u1' });
		const target = mockWs({ id: 'u2' });
		await call(shooter, platform, p.sync, ['r1']);
		await call(target, platform, p.sync, ['r1']);
		for (let i = 0; i < ticks; i++) await moveTick(platform, target, p.cmd, 'u2', { x: 100 + i, y: 0 });
		const now = Date.now();
		await call(shooter, platform, p.shoot, ['r1', { cmd: { aim: 0 }, ...(age === null ? {} : { rt: now - age }) }]);
		expect(infos).toHaveLength(1);
		expect(infos[0]).toMatchObject({ rewindMs: expected, fallback });
		if (!fallback) expect(infos[0].rewindAt + infos[0].rewindMs).toBe(now);
		expect(platform.wirePublished.find((frame) => frame.data.type === 'measured-hit')?.data.data)
			.toEqual({ victim: 'u2', rewindMs: expected });
	});

	it('keeps applied rewind duration on the monotonic clock across a wall backstep', async () => {
		const infos = [];
		const { name } = hitShape((_ctx, _target, info) => infos.push(info));
		const p = paths(name);
		const platform = wirePlatform();
		const shooter = mockWs({ id: 'u1' });
		const target = mockWs({ id: 'u2' });
		await call(shooter, platform, p.sync, ['r1']);
		await call(target, platform, p.sync, ['r1']);
		for (let i = 0; i < 4; i++) await moveTick(platform, target, p.cmd, 'u2', { x: 100 + i, y: 0 });
		const before = Date.now();
		vi.setSystemTime(before - 5000);
		await call(shooter, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() - 20 }]);
		expect(infos).toHaveLength(1);
		expect(infos[0]).toMatchObject({ rewindMs: 20, fallback: false });
		expect(infos[0].rewindAt).toBeGreaterThan(Date.now());
	});

	it('misses an entity off the ray path (no damage, no hit event)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 500 }); // well off the y=0 ray

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
		expect(platform.published.filter((w) => w.event === 'event')).toHaveLength(0);
		expect(platform.wirePublished.filter((w) => w.event === 'event')).toHaveLength(0);
	});

	it('cannot hit an entity outside the shooter candidate set (default-deny)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// u2 sits ON the ray and within maxDist (2000), but BEYOND the interest radius
		// (1000). The candidate gate is evaluated at the rewind instant: dist(shooter, u2)
		// = 1500 > radius, so the membership gate (now geometric at rewindAt) drops it. The
		// shot misses for the transmit-bit reason - u2 was never replicated to u1 - just
		// enforced by the rewindAt distance test rather than ray geometry (the ray would hit).
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 1500, y: 0 });

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('rewinds to where the target was: a hit at render-time that would miss against the current position', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tHit = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }); // on the ray
		const tMiss = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 }); // moved off it

		// Rewound to when the target was on the ray -> hit.
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tHit }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);

		// Same shot against the current (moved) position -> miss.
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tMiss }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('advertises lc:1 on a hitTest topic and omits it without one (byte-identical off)', async () => {
		const hit = hitShape();
		const plain = declareShape();
		const platform = wirePlatform();
		const onSync = await call(mockWs({ id: 'u1' }), platform, hit.name + '/shape/__smooth/sync', ['r1']);
		const offSync = await call(mockWs({ id: 'u9' }), platform, plain.name + '/shape/__smooth/sync', ['r2']);
		expect(onSync.data.lc).toBe(1);
		expect('lc' in offSync.data).toBe(false);
	});

	it('a shot on a topic without hitTest is inert', async () => {
		const { name } = declareShape();
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['r1']);
		// The RPC exists for every smooth topic, but a topic with no ring no-ops it.
		await call(ws1, platform, name + '/shape/__smooth/shoot', ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('orders hits nearest-first and stops after the first when onHit returns stop', async () => {
		const order = [];
		const { name } = hitShape((ctx, target) => {
			order.push(target.key);
			ctx.applyTo(target.key, { damage: 25 });
			return { stop: true };
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		const ws3 = mockWs({ id: 'u3' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await call(ws3, platform, p.sync, ['r1']);
		await moveTick(platform, ws3, p.cmd, 'u3', { x: 200, y: 0 }); // farther
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }); // nearer

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		// Nearest first, and stop halts before the farther one.
		expect(order).toEqual(['u2']);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('penetrates every candidate on the ray when onHit does not stop', async () => {
		const order = [];
		const { name } = hitShape((ctx, target) => {
			order.push(target.key);
			ctx.applyTo(target.key, { damage: 10 });
			// no stop -> penetration
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		const ws3 = mockWs({ id: 'u3' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await call(ws3, platform, p.sync, ['r1']);
		await moveTick(platform, ws3, p.cmd, 'u3', { x: 200, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(order).toEqual(['u2', 'u3']); // nearest-first, both hit
		expect(rt.calls.inject).toEqual([
			{ key: 'u2', cmd: { damage: 10 } },
			{ key: 'u3', cmd: { damage: 10 } }
		]);
	});

	it('does not false-miss a target centred just past maxDist but struck on its near edge', async () => {
		// Center at 120 is beyond maxDist (100), but the circle's near edge at 90 is in
		// range, so the ray hits. A broadphase that culls by center distance alone would
		// wrongly drop it; the cull must allow one hitbox-reach past maxDist.
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 5000, position: (s) => ({ x: s.x, y: s.y }) },
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 100 },
				onHit: baseOnHit
			}
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 120, y: 0 });

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('rejects a strictly-older renderTime (stale-lineup replay defense)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		const fireRt = Date.now();
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: fireRt }]);
		expect(rt.calls.inject).toHaveLength(1);
		// A captured shot resent with an OLDER render-time (re-resolving a stale enemy
		// lineup) is dropped - a real rendered instant only advances.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: fireRt - 50 }]);
		expect(rt.calls.inject).toHaveLength(1);
	});

	it('admits a same-instant burst: pellets sharing one render-time all resolve', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		// A shotgun fires N pellets in one frame; every pellet carries the same
		// render-time. The replay guard must admit the equal stamp (only an OLDER one
		// is a replay), so all pellets resolve.
		const burstRt = Date.now();
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: burstRt }]);
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: burstRt }]);
		expect(rt.calls.inject).toHaveLength(2);
	});

	it('holds a low-latency shooter (fresh ackT) to its measured reach, not the full window', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// On the ray only in the oldest records; off it since.
		const tOnRay = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });

		// A fresh ackT (echoing the latest server stamp) measures ~zero uplink, so the
		// reach is just the server-derived interp (~40ms at tickMs 20) - far short of
		// the ~84ms back where the target was on the ray. The renderTime is clamped to
		// the tight window edge (off-ray) -> MISS.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tOnRay, ackT: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
	});

	// The shipped client echoes the last server frame. A 120ms round trip
	// (plus up to a frame of age) needs 60ms uplink and 40ms interpolation.
	it.each([120, 139, 1000])('honors an echoed frame aged %ims with the default 100ms rewind cap', async (age) => {
		const signals = [];
		const { name } = hitShape(baseOnHit, { detectionHook: (info) => signals.push(info) });
		const p = paths(name);
		const platform = wirePlatform();
		const player = mockWs({ id: 'u1' });
		const peer = mockWs({ id: 'u2' });
		await call(player, platform, p.sync, ['r1']);
		await call(peer, platform, p.sync, ['r1']);
		const frame = await moveTick(platform, peer, p.cmd, 'u2', { x: 100, y: 0 });
		for (const y of [0, 0, 300, 300, 300, 300]) {
			await moveTick(platform, peer, p.cmd, 'u2', { x: 100, y });
		}
		// The peer has moved away at receipt. Only the earlier frame qualifies.
		const now = Date.now();
		expect(now - frame).toBeGreaterThan(100);
		await call(player, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: now - 100, ackT: now - age }]);
		expect(signals).toMatchObject([{ ackMissing: false, maxUplink: Math.min(100, age / 2), reach: 100 }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('fails closed to serverInterp when ackT is omitted or out-of-window and flags ackMissing in detectionHook', async () => {
		const detections = [];
		const { name } = hitShape(baseOnHit, {
			maxRewindMs: 300,
			detectionHook: (info) => detections.push(info)
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tOnRay = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 });

		// Omitting ackT must NOT grant maxRewindMs (300ms): reach fails closed to serverInterp (~40ms) -> MISS.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tOnRay }]);
		expect(rt.calls.inject).toEqual([]);
		expect(detections).toHaveLength(1);
		expect(detections[0].ackMissing).toBe(true);
		expect(detections[0].reach).toBeLessThan(100);

		// Stale/zero ackT also fails closed and flags ackMissing.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tOnRay + 1, ackT: 0 }]);
		expect(rt.calls.inject).toEqual([]);
		expect(detections).toHaveLength(2);
		expect(detections[1].ackMissing).toBe(true);

		// A valid recent ackT clears ackMissing.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now(), ackT: Date.now() }]);
		expect(detections).toHaveLength(3);
		expect(detections[2].ackMissing).toBe(false);

		// Even after recording a high uplink sample (200ms RTT -> 100ms uplink),
		// subsequent shots that omit ackT or send future/NaN/stale ackT still fail
		// closed to serverInterp (~40ms) rather than reusing maxUplink + serverInterp.
		const nowHigh = Date.now();
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: nowHigh, ackT: nowHigh - 200 }]);
		expect(detections[3].ackMissing).toBe(false);
		expect(detections[3].reach).toBeGreaterThanOrEqual(100);

		for (const badPayload of [
			{ cmd: { aim: 0 }, rt: nowHigh + 1 },
			{ cmd: { aim: 0 }, rt: nowHigh + 2, ackT: nowHigh + 50 },
			{ cmd: { aim: 0 }, rt: nowHigh + 3, ackT: Number.NaN },
			{ cmd: { aim: 0 }, rt: nowHigh + 4, ackT: nowHigh - 1001 }
		]) {
			const before = detections.length;
			await call(ws1, platform, p.shoot, ['r1', badPayload]);
			expect(detections).toHaveLength(before + 1);
			expect(detections[before].ackMissing).toBe(true);
			expect(detections[before].reach).toBe(detections[before].interpDelay);
			expect(detections[before].maxUplink).toBe(100);
		}
	});

	it('uses the owning socket and preserves timing on takeover until explicitly purged', async () => {
		const { name, shape } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws1Alt = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		// Secondary unsynced socket and socket-less context for u1 cannot shoot while ws1 owns the entity.
		const tNow = Date.now();
		await call(ws1Alt, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tNow, ackT: tNow }]);
		await shape.__smoothShoot({ ws: null, user: { id: 'u1' }, platform }, 'r1', { cmd: { aim: 0 }, rt: tNow, ackT: tNow });
		expect(rt.calls.inject).toEqual([]);

		// Owning socket shoots and advances lastRt to tNow.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tNow, ackT: tNow }]);
		expect(rt.calls.inject).toHaveLength(1);

		// Even after ws1Alt legitimately takes over ownership via sync, replaying an older rt is still rejected.
		await call(ws1Alt, platform, p.sync, ['r1']);
		await call(ws1Alt, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tNow - 20, ackT: tNow }]);
		expect(rt.calls.inject).toHaveLength(1);

		// Purging u1 clears lcState too.
		const rec = _smoothTopics.get('shape:r1');
		expect(rec.lcState.has('u1')).toBe(true);
		expect(_purgeSmoothUser(null, 'u1')).toBeGreaterThanOrEqual(1);
		expect(rec.lcState.has('u1')).toBe(false);
	});

	it('preserves timing on immediate rejoin, then expires it and clears departed state on purge', async () => {
		const signals = [];
		const { name } = hitShape(baseOnHit, { detectionHook: (info) => signals.push(info) });
		const p = paths(name);
		const platform = wirePlatform();
		const peer = mockWs({ id: 'u2' });
		await call(peer, platform, p.sync, ['r1']);
		const rec = _smoothTopics.get('shape:r1');
		const join = async () => {
			const ws = mockWs({ id: 'u1' });
			await call(ws, platform, p.sync, ['r1']);
			return ws;
		};
		const first = await join();
		const now = Date.now();
		await call(first, platform, p.shoot, ['r1', { cmd: {}, rt: now, ackT: now - 120 }]);
		close(first, { platform });
		const next = await join();
		await call(next, platform, p.shoot, ['r1', { cmd: {}, rt: now - 20, ackT: now }]);
		expect(signals).toHaveLength(1);
		await call(next, platform, p.shoot, ['r1', { cmd: {}, rt: Date.now(), ackT: Date.now() }]);
		expect(signals[1].maxUplink).toBe(60);
		close(next, { platform });
		await vi.advanceTimersByTimeAsync(101);
		const later = await join();
		await call(later, platform, p.shoot, ['r1', { cmd: {}, rt: Date.now(), ackT: Date.now() }]);
		expect(signals[2].maxUplink).toBe(0);
		close(later, { platform });
		expect(rec.lcDeparted.has('u1')).toBe(true);
		_purgeSmoothUser(null, 'u1');
		expect(rec.lcDeparted.has('u1')).toBe(false);
	});

	it('limits departed timing records without evicting active players', async () => {
		const { shape } = hitShape();
		const platform = wirePlatform();
		const join = async (id) => {
			const ctx = { ws: mockWs({ id }), user: { id }, platform };
			await shape.__smoothSync(ctx, 'r1');
			await shape.__smoothShoot(ctx, 'r1', { cmd: {}, rt: Date.now(), ackT: Date.now() });
			return ctx.ws;
		};
		const first = await join('first');
		const rec = _smoothTopics.get('shape:r1');
		const active = rec.lcState.get('first');
		expect(active).toBeDefined();
		// All departures occur on one clock tick.
		for (let i = 0; i < 1100; i++) close(await join('g' + i), { platform });
		expect(rec.lcState.size).toBe(1);
		expect(rec.lcState.get('first')).toBe(active);
		expect(rec.lcDeparted.size).toBe(1024);
		expect(rec.lcDeparted.has('g0')).toBe(false);
		expect(rec.lcDeparted.has('g1099')).toBe(true);
		close(first, { platform });
		expect(rec.lcState.size).toBe(0);
		expect(rec.lcDeparted.size).toBe(0);
	});

	it('clamps a hostile far-past renderTime to the window (fails safe to current state)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });

		// A renderTime a year in the past is clamped into the window; the rewind
		// resolves against the newest record (current position), still on the ray,
		// so the hit lands - never a crash, never a stale resolution.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: 1 }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('does not drop honest shots as replays after a server wall backstep', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tHit = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }); // on the ray
		// A first honest shot latches the replay floor at the pre-step render-time.
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tHit }]);
		expect(rt.calls.inject).toHaveLength(1);

		// The server wall clock steps BACK (NTP / live-migration) by less than the rewind
		// window. The monotonic ring axis is held, so the rewind survives; the replay floor
		// lives on that same axis, so the client's HONEST render-time - which re-syncs DOWN
		// to the stepped wall - is not mistaken for a stale-lineup replay. (On the raw axis
		// the stepped-down stamp would read as older than the latch and be dropped.)
		vi.setSystemTime(tHit - 50);
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tHit - 50 }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('rewound gate: hits a target that left the shooter area of interest mid-flight (honest miss fixed)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// u2 is on the ray and inside the shooter's interest (radius 1000) at the render
		// instant the shot is stamped with...
		const tOnRay = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		// ...then drifts far outside the interest before the shot arrives, so the
		// receipt-time membership no longer lists it. The pre-gate code (getCandidates at
		// receipt) would find an empty candidate set and silently miss; the rewound gate
		// recovers u2 via the broadphase and gates it in (in-range + on the ray at rewindAt).
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 1500, y: 0 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tOnRay }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('rewound gate: denies a target that entered the area of interest only after the shot (over-permissive hit fixed)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// At the render instant the shot is stamped with, u2 sits on the ray-line but
		// OUTSIDE the shooter's interest (radius 1000) - it was never replicated then...
		const tOutside = await moveTick(platform, ws2, p.cmd, 'u2', { x: 1500, y: 0 });
		// ...and only entered the interest afterward. A receipt-time gate would rewind the
		// now-in-range u2 to (1500,0), on the ray within maxDist, and wrongly hit. The
		// rewound gate denies it: it was outside the interest at the instant fired.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tOutside }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('falls back to receipt-time membership when hitTest.position uses a different coordinate space than interest', async () => {
		// interest.position is in "feet"; a custom hitTest.position scales by 100 (a
		// different coordinate space). The geometric rewindAt gate compares ring positions
		// against the interest radius, so it is sound only when the ring records the
		// interest position. With a divergent hitTest.position it must NOT gate in the
		// mismatched space - doing so would test dist 50000 against radius 1000 and wrongly
		// drop a legitimately in-range target. It falls back to the receipt-time membership.
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 1000, position: (s) => ({ x: s.x, y: s.y }) },
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x * 100, y: sh.y * 100 }), dir: (cmd) => cmd.aim, maxDist: 1e9 },
				position: (s) => ({ x: s.x * 100, y: s.y * 100 }),
				onHit: baseOnHit
			}
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// u2 is well within the interest radius by feet (500 < 1000) and on the ray. Its
		// scaled hitTest position is (50000,0); a space-mixed gate against the feet radius
		// (1000) would drop it. The fallback keeps it - it is in the receipt-time membership.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 500, y: 0 });
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('detectionHook (opt-in) emits the per-shot latency signal and a throwing hook never breaks the shot', async () => {
		const calls = [];
		const { name } = hitShape(baseOnHit, {
			detectionHook: (info) => {
				calls.push(info);
				throw new Error('boom'); // a throwing hook must not affect the shot (observability only)
			}
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now(), ackT: Date.now() }]);
		expect(calls).toHaveLength(1);
		expect(calls[0].identity).toBe('u1');
		expect(typeof calls[0].reach).toBe('number');
		expect(typeof calls[0].divergence).toBe('number');
		expect(calls[0]).toHaveProperty('minUplink');
		expect(calls[0]).toHaveProperty('maxUplink');
		expect(calls[0]).toHaveProperty('interpDelay');
		// The shot still resolved despite the hook throwing.
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('an async detectionHook that rejects never breaks the shot and leaves no unhandled rejection', async () => {
		// A plain function: a vi.fn() mock observes the promise it returns.
		let calls = 0;
		const detectionHook = async () => { calls++; throw new Error('detector offline'); };
		const { name } = hitShape(baseOnHit, { detectionHook });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		const unhandled = [];
		const note = (err) => unhandled.push(err);
		process.on('unhandledRejection', note);
		try {
			await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now(), ackT: Date.now() }]);
			expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
			// Node reports an unhandled rejection only after a real turn of the loop.
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off('unhandledRejection', note);
		}
		expect(calls).toBe(1);
		expect(unhandled).toEqual([]);
	});

	// defenderAllowance (opt-in, off by default): a graded benefit-of-the-doubt for a
	// defender that broke line of sight to the shooter in flight. The app owns occlusion;
	// here exposure() reports "in the open" as |y| < 100. A target visible at the rewind
	// instant but occluded (behind cover) by the present is DROPPED, so the shot misses -
	// favoring the defender that reached cover.
	const exposeByY = (sh, t) => Math.abs(t.y) < 100;

	it('defenderAllowance: a target visible when shot but behind cover now is graced into a miss', async () => {
		const { name } = hitShape(baseOnHit, { defenderAllowance: { exposure: exposeByY, allowanceMs: 5000 } });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// On the ray and in the open at the instant the shot is stamped with...
		const tThen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		// ...then reaches cover (|y| >= 100) before the shot resolves.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 600 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tThen }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('defenderAllowance off: the same geometry hits (proving the allowance is the cause)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tThen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 600 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tThen }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('defenderAllowance: a target still in the open at the present is NOT graced - it is hit', async () => {
		const { name } = hitShape(baseOnHit, { defenderAllowance: { exposure: exposeByY, allowanceMs: 5000 } });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tThen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		// Still on the ray and in the open at the present - no cover reached, no grace.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 200, y: 0 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tThen }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('defenderAllowance: a throwing exposure hook fails safe to no grace (the shot still resolves)', async () => {
		const { name } = hitShape(baseOnHit, { defenderAllowance: { exposure: () => { throw new Error('boom'); }, allowanceMs: 5000 } });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tThen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 });
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 600 });
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tThen }]);
		// Hook threw -> no grace granted -> resolves at the rewind instant (on-ray) -> hit.
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('defenderAllowance never turns a miss into a hit (off-ray when shot, on-ray behind cover at present)', async () => {
		// The defender is OFF the ray when the shot is stamped (a clean miss) but strafes
		// ONTO the ray while ducking behind near cover. exposure here is "visible iff y >= 30"
		// (cover is the near band y < 30, which straddles the aim line at y=0). A position-
		// relocating grace would re-sample u2 onto the ray and fabricate a kill; the strictly
		// -subtractive grace can only drop a candidate, so the clean miss stays a miss.
		const exposeFar = (sh, t) => t.y >= 30;
		const { name } = hitShape(baseOnHit, { defenderAllowance: { exposure: exposeFar, allowanceMs: 5000 } });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tThen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 50 }); // off-ray, visible
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 10 });               // on-ray, occluded
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tThen }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('defenderAllowance validation: rejects a bad shape, a non-function exposure, a non-positive allowanceMs', () => {
		const base = { topic: 't', apply: () => ({}), initial: { x: 0, y: 0 }, interest: { radius: 1000, position: (s) => ({ x: s.x, y: s.y }) } };
		const ht = { hitbox: { shape: 'circle', radius: 30 }, shot: { type: 'ray', origin: (c, s) => ({ x: s.x, y: s.y }), dir: (c) => c.aim, maxDist: 100 }, onHit: () => {} };
		expect(() => live.smooth({ ...base, hitTest: { ...ht, defenderAllowance: 'x' } })).toThrow('defenderAllowance');
		expect(() => live.smooth({ ...base, hitTest: { ...ht, defenderAllowance: { allowanceMs: 50 } } })).toThrow('exposure');
		expect(() => live.smooth({ ...base, hitTest: { ...ht, defenderAllowance: { exposure: () => true, allowanceMs: 0 } } })).toThrow('allowanceMs');
		expect(() => live.smooth({ ...base, hitTest: { ...ht, defenderAllowance: { exposure: () => true, allowanceMs: 50 } } })).not.toThrow();
	});

	it('a sparsely-served shooter gets the wider reach its render delay needs (LOD-aware interp)', async () => {
		// u1's only neighbour u2 sits in a throttled LOD band, so the server sends u1 a
		// frame only every ~5 ticks. u1's client therefore renders further in the past, and
		// the server - measuring its OWN send cadence - widens the reach to match. A far-back
		// shot that the flat 2*tickMs reach would clamp short (rewinding only into the recent
		// off-ray interval) now reaches the on-ray instant and lands.
		const { name } = declareShape({
			tickMs: 20,
			interest: {
				radius: 2000,
				position: (s) => ({ x: s.x, y: s.y }),
				lod: [{ within: 100, rate: 1 }, { within: 2000, rate: 5 }]
			},
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 3000 },
				onHit: baseOnHit
			}
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// u2 slides along the ray (y=0) in the throttled band for many ticks, so u1's measured
		// send cadence (every ~5 ticks) widens its estimated render delay well past 2*tick. It
		// stays on the ray through the whole rewind window older than ~60ms back.
		for (let i = 0; i < 36; i++) await moveTick(platform, ws2, p.cmd, 'u2', { x: 500 + i * 10, y: 0 });
		// Then u2 leaves the ray hard for the last ~60ms (3 ticks). A flat 2*tick reach (~40ms)
		// would rewind only into this off-ray interval and miss; the widened reach (~100ms,
		// capped by maxRewindMs) reaches back to where u2 was still on the ray and lands.
		for (let i = 0; i < 3; i++) await moveTick(platform, ws2, p.cmd, 'u2', { x: 860, y: 400 });
		// A far-back render-time clamps to now - reach, so the rewind lands at the reach edge:
		// ~100ms back (on the ray) for the wide cadence, not ~40ms back (off the ray) for a flat
		// estimate. The fresh ackT zeroes the uplink, so the reach is the interpolation leg alone.
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() - 1000, ackT: Date.now() }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('a sparse shooter that self-moves via onMissing is not mis-measured as dense (own frames excluded from cadence)', async () => {
		// Same throttled-LOD sparse shooter as above, but now u1's OWN entity also moves
		// every tick via onMissing (gravity/momentum - a non-commanded own update). The
		// client discards its own frame before its interpolation-delay estimator (it
		// predicts its own entity), so the server must too: if the own frame counted, u1's
		// cadence would read dense (every tick) and the reach would clamp the far-back shot
		// short. With own frames excluded, the cadence stays sparse and the shot lands.
		const { name } = declareShape({
			tickMs: 20,
			interest: {
				radius: 2000,
				position: (s) => ({ x: s.x, y: s.y }),
				lod: [{ within: 100, rate: 1 }, { within: 2000, rate: 5 }]
			},
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 3000 },
				onHit: baseOnHit
			}
		});
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// Arm the tick and seed the rings (u2 on the ray, in the throttled far band).
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 500, y: 0 });
		// Each tick: u1 self-moves (own onMissing, commanded false) AND u2 slides on the ray.
		// u2 is delivered to u1 only every ~5 ticks (far band); u1's own frame every tick.
		for (let i = 1; i < 36; i++) {
			rt.queueDrain({ updates: [
				{ key: 'u1', state: { x: i, y: 0 }, ws: ws1, commanded: false },
				{ key: 'u2', state: { x: 500 + i * 10, y: 0 }, ws: ws2, commanded: true }
			], acks: [], idle: false });
			await vi.advanceTimersByTimeAsync(20);
		}
		// u2 leaves the ray for the last ~60ms (3 ticks); u1 keeps self-moving.
		for (let i = 0; i < 3; i++) {
			rt.queueDrain({ updates: [
				{ key: 'u1', state: { x: 36 + i, y: 0 }, ws: ws1, commanded: false },
				{ key: 'u2', state: { x: 860, y: 400 }, ws: ws2, commanded: true }
			], acks: [], idle: false });
			await vi.advanceTimersByTimeAsync(20);
		}
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() - 1000, ackT: Date.now() }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
	});

	it('resolves an identical hit stream when a recorded shot sequence is replayed (determinism)', async () => {
		// Replaying a fixed, latency-varying shot stream over a moving board under the same
		// seeded clock must reproduce every hit's target, distance, and rewind instant bit
		// for bit. The whole path - monotonic clock -> per-connection latency tracker ->
		// reach -> rewindAt -> rewound candidate gate -> narrowphase - reads time only
		// through the runtime seam (faked here), and orders candidates through ordered Maps,
		// so it is deterministic. A real-monotonic read or a Map-iteration-order dependence
		// would make the two passes diverge; the static determinism check cannot see either.
		async function pass() {
			_resetSmooth();
			rt = fakeRuntime();
			_setSmoothRuntime(rt.mod);
			vi.setSystemTime(50000);
			const log = [];
			const onHit = (ctx, target, info) => {
				// No stop -> penetration, so every target on the ray is captured in order:
				// the world Map and the nearest-first sort both feed this sequence.
				log.push({
					key: target.key,
					dist: info.dist,
					rewindAt: info.rewindAt,
					rewindMs: info.rewindMs,
					fraction: info.fraction,
					fallback: info.fallback,
					px: info.point.x,
					py: info.point.y
				});
				ctx.applyTo(target.key, { damage: 10 });
			};
			// LOD bands so the shooter is served at a throttled (sub-tick) cadence: the
			// send-cadence EWMA carries a non-seed value, so the reach/rewindAt it drives is
			// exercised and pinned by the two-pass equality rather than frozen at the seed.
			// (The slow-release branch is covered deterministically by the cadence unit tests.)
			const { name } = declareShape({
				tickMs: 20,
				interest: {
					radius: 1000,
					position: (s) => ({ x: s.x, y: s.y }),
					lod: [{ within: 50, rate: 1 }, { within: 1000, rate: 3 }]
				},
				hitTest: {
					hitbox: { shape: 'circle', radius: 30 },
					shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 2000 },
					onHit
				}
			});
			const p = paths(name);
			const platform = wirePlatform();
			const ws1 = mockWs({ id: 'u1' });
			const ws2 = mockWs({ id: 'u2' });
			const ws3 = mockWs({ id: 'u3' });
			await call(ws1, platform, p.sync, ['r1']);
			await call(ws2, platform, p.sync, ['r1']);
			await call(ws3, platform, p.sync, ['r1']);
			// Two targets slide along the ray (y stays 0) over several ticks.
			const ts = [];
			ts.push(await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }));
			ts.push(await moveTick(platform, ws3, p.cmd, 'u3', { x: 200, y: 0 }));
			ts.push(await moveTick(platform, ws2, p.cmd, 'u2', { x: 110, y: 0 }));
			ts.push(await moveTick(platform, ws3, p.cmd, 'u3', { x: 210, y: 0 }));
			ts.push(await moveTick(platform, ws2, p.cmd, 'u2', { x: 120, y: 0 }));
			// rt is non-decreasing (so the replay defense never drops a shot); ackT varies,
			// so the measured uplink and the resulting reach evolve shot to shot.
			const stream = [
				{ rt: ts[1], ackT: ts[1] },
				{ rt: ts[2], ackT: ts[0] },
				{ rt: ts[3], ackT: ts[1] },
				{ rt: ts[4], ackT: ts[4] }
			];
			for (let i = 0; i < stream.length; i++) {
				log.push({ shot: i });
				await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: stream[i].rt, ackT: stream[i].ackT }]);
			}
			return log;
		}

		const first = await pass();
		const second = await pass();
		expect(second).toEqual(first);
		// The stream must actually resolve hits (not a vacuous empty == empty assertion).
		expect(first.filter((e) => e.key !== undefined).length).toBeGreaterThan(3);
	});
});

describe('live.smooth lag-compensated shoot with cell-topic interest (cells mode)', () => {
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	const baseOnHit = (ctx, target) => {
		ctx.applyTo(target.key, { damage: 25 });
		ctx.emitEvent('hit', { victim: target.key, by: ctx.identity }, { key: target.key, toAuthor: true });
		return { stop: true };
	};

	// radius 1000 over a 256-unit grid: a subscriber's block spans cells -4..3 on
	// each axis around the origin, so the geometry below can place targets inside
	// and outside the subscription precisely.
	function cellHitShape(onHit = baseOnHit, htExtra = {}) {
		return declareShape({
			tickMs: 20,
			interest: { cells: true, radius: 1000, cell: 256, position: (s) => ({ x: s.x, y: s.y }) },
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 2000 },
				onHit,
				...htExtra
			}
		});
	}

	async function moveTick(platform, ws, cmdPath, key, state) {
		await call(ws, platform, cmdPath, ['r1', [{ id: 1, cmd: { step: 1 } }]]);
		rt.queueDrain({ updates: [{ key, state, ws, commanded: true }], acks: [], idle: false });
		await vi.advanceTimersByTimeAsync(20);
		return rt.calls.lastDrainAt;
	}

	function paths(name) {
		return {
			sync: name + '/shape/__smooth/sync',
			cmd: name + '/shape/__smooth/command',
			center: name + '/shape/__smooth/center',
			shoot: name + '/shape/__smooth/shoot'
		};
	}

	it('advertises both lc:1 and cells:1 on sync', async () => {
		const { name } = cellHitShape();
		const res = await call(mockWs({ id: 'u1' }), wirePlatform(), paths(name).sync, ['r1']);
		expect(res.data.lc).toBe(1);
		expect(res.data.cells).toBe(1);
	});

	it('resolves a hit on a target in a subscribed cell: damage via the authority and the hit event', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }); // cell "0,0", subscribed

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
		const hitEvents = platform.published.filter((w) => w.event === 'event');
		expect(hitEvents).toHaveLength(1);
		expect(hitEvents[0].topic).toBe('__smoothcell:shape:r1#0,0');
		expect(hitEvents[0].data.type).toBe('hit');
		expect(hitEvents[0].data.data).toEqual({ victim: 'u2', by: 'u1' });
		expect(platform.wirePublished.filter((w) => w.event === 'event')).toHaveLength(0);
	});

	it('cannot hit a target beyond the subscribed block even when it is on the ray (default-deny)', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// On the ray and within maxDist (2000), but in cell "5,0" - outside the
		// shooter's subscribed block (radius 1000 -> cells -4..3) and outside the
		// exact radius at the rewind instant. Never replicated, never hittable.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 1500, y: 0 });

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
		expect(platform.published.filter((w) => w.event === 'event')).toHaveLength(0);
		expect(platform.wirePublished.filter((w) => w.event === 'event')).toHaveLength(0);
	});

	it('gates on receipt-time cell membership alone when the ring space is custom (no rewound-shell fallback)', async () => {
		// A custom hitTest.position (a different function instance) makes the shoot
		// path skip the rewound geometric gate and fall back to pure receipt-time
		// membership - which in cells mode IS the cell subscription.
		const { name } = cellHitShape(baseOnHit, { position: (s) => ({ x: s.x, y: s.y }) });
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		const ws3 = mockWs({ id: 'u3' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		await call(ws3, platform, p.sync, ['r1']);
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 1500, y: 0 }); // unsubscribed cell "5,0"
		await moveTick(platform, ws3, p.cmd, 'u3', { x: 100, y: 0 }); // subscribed cell "0,0"

		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		// The subscribed target resolves; the unsubscribed one is not a candidate.
		expect(rt.calls.inject).toEqual([{ key: 'u3', cmd: { damage: 25 } }]);
	});

	it('rewinds against the ring in cells mode: a render-time hit that would miss the current position', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		const tHit = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 0 }); // on the ray
		const tMiss = await moveTick(platform, ws2, p.cmd, 'u2', { x: 100, y: 300 }); // moved off it

		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tHit }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);

		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tMiss }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('recovers a target that left the shooter block mid-flight (the departed shell), and only then', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		const ws2 = mockWs({ id: 'u2' });
		await call(ws1, platform, p.sync, ['r1']);
		await call(ws2, platform, p.sync, ['r1']);
		// In the block (cell "3,0") when the shooter rendered it...
		const tSeen = await moveTick(platform, ws2, p.cmd, 'u2', { x: 900, y: 0 });
		// ...then out of the block (cell "7,0", beyond the radius) while the shot flew.
		await moveTick(platform, ws2, p.cmd, 'u2', { x: 1800, y: 0 });

		// The receipt-time set no longer lists u2, but the broadphase shell around the
		// shooter's rewound position recovers it, and at tSeen it was in range: hit.
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: tSeen }]);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);

		// A present-time shot finds it beyond the exact radius at the rewind instant: miss.
		rt.calls.inject.length = 0;
		await call(ws1, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(rt.calls.inject).toEqual([]);
	});

	it('scopes a join before the first broadcast without reading the whole authority catalog', async () => {
		const states = { alpha: { x: 30, y: 1 }, always: {}, beta: { x: -30, y: 1 }, viewer: { x: 0, y: 0 } };
		const position = vi.fn(s => s);
		const { name } = declareShape({
			tickMs: 1000, initial: key => states[key] ?? { x: 50000, y: 0 },
			interest: { cells: true, radius: 100, cell: 256, position }
		});
		const sync = paths(name).sync;
		const platform = wirePlatform();
		for (const key of ['alpha', 'always', 'beta', ...Array.from({ length: 30 }, (_, i) => 'far' + i)]) {
			await call(mockWs({ id: key }), platform, sync, ['r1']);
		}
		const catalog = vi.spyOn(_smoothTopics.get('shape:r1').authority, 'catalog');
		position.mockClear();
		const reply = await call(mockWs({ id: 'viewer' }), platform, sync, ['r1']);
		expect(reply.data.states.map(e => e.key)).toEqual(['alpha', 'always', 'beta', 'viewer']);
		expect(catalog).not.toHaveBeenCalled();
		expect(position.mock.calls.length).toBeLessThan(5);
	});

	it('reads the current cell for a join between broadcast ticks and drops a departed mover', async () => {
		const { name } = declareShape({
			tickMs: 20, broadcastHz: 1, initial: key => ({ x: key === 'mover' ? 10000 : 0, y: 0 }),
			interest: { cells: true, radius: 100, cell: 256, position: state => state }
		});
		const p = paths(name);
		const platform = wirePlatform();
		const mover = mockWs({ id: 'mover' });
		await call(mover, platform, p.sync, ['r1']);
		await vi.advanceTimersByTimeAsync(25);
		await moveTick(platform, mover, p.cmd, 'mover', { x: 8, y: 0 });
		const viewer = mockWs({ id: 'viewer' });
		const scoped = await call(viewer, platform, p.sync, ['r1']);
		expect(scoped.data.states).toEqual([{ key: 'mover', state: { x: 8, y: 0 } }, { key: 'viewer', state: { x: 0, y: 0 } }]);
		expect(_smoothTopics.get('shape:r1').cells.entityCell.get('mover')).toBe('39,0');
		close(mover, { platform });
		const { cells } = _smoothTopics.get('shape:r1');
		expect(cells.currentCells.entries.has('mover')).toBe(false);
		expect(cells.currentCells.buckets.has('39,0')).toBe(false);
		expect(cells.currentCells.buckets.has('0,0')).toBe(false);
		expect(cells.unplaced.has('mover')).toBe(false);
		const after = await call(viewer, platform, p.sync, ['r1']);
		expect(after.data.states.map(e => e.key)).toEqual(['viewer']);
	});

	it('preserves hit tie order across bucket moves and clears empty buckets on close', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const sockets = ['one', 'two', 'viewer'].map(id => mockWs({ id }));
		for (const ws of sockets) await call(ws, platform, p.sync, ['r1']);
		await vi.advanceTimersByTimeAsync(20);
		const rec = _smoothTopics.get('shape:r1');
		await moveTick(platform, sockets[0], p.cmd, 'one', { x: 8000, y: 0 });
		expect(rec.aoi.candidatesFor('viewer')).toEqual(['two', 'viewer']);
		expect(rec.aoi.broadphase(8000, 0)).toEqual(['one']);
		await moveTick(platform, sockets[0], p.cmd, 'one', { x: 1, y: 0 });
		expect(rec.aoi.candidatesFor('viewer')).toEqual(['one', 'two', 'viewer']);
		expect(rec.aoi.broadphase(0, 0)).toEqual(['one', 'two', 'viewer']);
		expect(rec.cells.entityCell.buckets.has('31,0')).toBe(false);
		close(sockets[0], { platform });
		expect(rec.aoi.broadphase(0, 0)).toEqual(['two', 'viewer']);
		const rejoined = await call(mockWs({ id: 'one' }), platform, p.sync, ['r1']);
		expect(rejoined.data.states.map(e => e.key)).toEqual(['two', 'viewer', 'one']);
	});

	it('resolves skipped moves on demand and corrects a preview when a move is reversed before broadcast', async () => {
		const position = vi.fn(state => state);
		const { name } = declareShape({ tickMs: 20, broadcastHz: 10, initial: { x: 0, y: 0 },
			interest: { cells: true, radius: 100, cell: 256, position } });
		const p = paths(name);
		const platform = wirePlatform();
		const mover = mockWs({ id: 'mover' });
		await call(mover, platform, p.sync, ['r1']);
		await vi.advanceTimersByTimeAsync(20);
		position.mockClear();
		await moveTick(platform, mover, p.cmd, 'mover', { x: 8000, y: 0 });
		expect(position).not.toHaveBeenCalled();
		const viewer = mockWs({ id: 'viewer' });
		const preview = await call(viewer, platform, p.sync, ['r1']);
		expect(preview.data.states.map(e => e.key)).toEqual(['viewer']);
		position.mockClear();
		for (let i = 0; i < 3; i++) await moveTick(platform, mover, p.cmd, 'mover', { x: 1, y: 0 });
		expect(position.mock.calls.filter(([state]) => state.x === 1)).toHaveLength(1);
		const after = await call(viewer, platform, p.sync, ['r1']);
		expect(after.data.states.map(e => e.key)).toEqual(['mover', 'viewer']);
	});

	it('the cells join snapshot always includes the joiner own entity, even under a far reported center', async () => {
		const { name } = cellHitShape();
		const p = paths(name);
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'u1' });
		await call(ws1, platform, p.sync, ['r1']);
		// A free-cam center far from the entity scopes the roster to the watched
		// block - but the subscriber's own entity is its reconciliation basis and
		// must survive the scope.
		await call(ws1, platform, p.center, ['r1', { x: 10000, y: 10000 }]);
		const res = await call(ws1, platform, p.sync, ['r1']);
		expect(res.data.states.map((s) => s.key)).toContain('u1');
	});
});

describe('live.smooth forwarded shot (cluster relayShoot / onShoot)', () => {
	const WT = '__smooth:shape:r1';
	let rt;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		rt = fakeRuntime();
		_setSmoothRuntime(rt.mod);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		vi.useRealTimers();
	});

	const baseOnHit = (ctx, target) => {
		ctx.applyTo(target.key, { damage: 25 });
		ctx.emitEvent('hit', { victim: target.key, by: ctx.identity }, { key: target.key });
		return { stop: true };
	};

	function hitShape(htExtra = {}) {
		return declareShape({
			tickMs: 20,
			interest: { radius: 1000, position: (s) => ({ x: s.x, y: s.y }) },
			hitTest: {
				hitbox: { shape: 'circle', radius: 30 },
				shot: { type: 'ray', origin: (cmd, sh) => ({ x: sh.x, y: sh.y }), dir: (cmd) => cmd.aim, maxDist: 2000 },
				onHit: baseOnHit,
				...htExtra
			}
		});
	}

	function paths(name) {
		return { sync: name + '/shape/__smooth/sync', cmd: name + '/shape/__smooth/command', shoot: name + '/shape/__smooth/shoot' };
	}

	function fire(ws, platform, path, args) {
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 'k' + ++_id, args }), platform);
	}

	function clusterPlatform(sc) {
		const platform = wirePlatform();
		platform.smooth = sc.cluster;
		return platform;
	}

	// Bring the shooter onto a NON-owning edge: sync (forwarded to the owner),
	// the owner answers an empty basis, so the local rec exists, is not owned,
	// and has the shooter's socket registered.
	async function edgeSync(sc, platform, ws, p) {
		fire(ws, platform, p.sync, ['r1']);
		await vi.advanceTimersByTimeAsync(1);
		sc.emit.syncReply(WT, sc.calls.requestSync[0][3], { ack: 0, states: [] });
		await vi.advanceTimersByTimeAsync(1);
	}

	it('an edge with no owner-clock basis forwards at the present (rewindAge null) and never touches the authority', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await edgeSync(sc, platform, ws, p);
		await call(ws, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(sc.calls.relayShoot).toHaveLength(1);
		const [wireTopic, identity, originInstance, fwd] = sc.calls.relayShoot[0];
		expect([wireTopic, identity, originInstance]).toEqual([WT, 'u1', 'B']);
		expect(fwd.rewindAge).toBeNull(); // cold start -> resolve at present (favor defender)
		expect(fwd.reach).toBe(100); // the default maxRewindMs window width
		expect(fwd.cmd).toEqual({ aim: 0 });
		expect(rt.calls.inject).toEqual([]); // the edge never resolves locally
	});

	it('an edge with an owner-clock basis forwards bounded DURATIONS only - no absolute timestamp crosses the hop', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await edgeSync(sc, platform, ws, p);
		// Seed the owner-clock basis from an inbound ack carrying the owner's `t`.
		const ownerT = Date.now();
		sc.emit.ack(WT, 'u1', { id: 1, state: { x: 0, y: 0 }, t: ownerT });
		await vi.advanceTimersByTimeAsync(40); // real wall advances; the reconstructed owner-now tracks it
		const rtStamp = Date.now() - 30;
		await call(ws, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: rtStamp, ackT: ownerT }]);
		expect(sc.calls.relayShoot).toHaveLength(1);
		const fwd = sc.calls.relayShoot[0][3];
		// Only durations + the opaque cmd; the wire never carries rt / ackT / t.
		expect(Object.keys(fwd).sort()).toEqual(['cmd', 'reach', 'rewindAge']);
		// rewindAge is a duration on the reconstructed owner axis: edgeOwnerNow - rt.
		// edgeOwnerNow = ownerT + 40 (the wall elapsed since the ack); rt = now - 30 = ownerT + 10.
		expect(fwd.rewindAge).toBe(30);
		expect(typeof fwd.reach).toBe('number');
		expect(fwd.reach).toBeGreaterThan(0);
	});

	it('an edge drops a replayed (older) render-time before it forwards', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await edgeSync(sc, platform, ws, p);
		sc.emit.ack(WT, 'u1', { id: 1, state: { x: 0, y: 0 }, t: Date.now() });
		await vi.advanceTimersByTimeAsync(40);
		const fresh = Date.now() - 10;
		await call(ws, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: fresh, ackT: Date.now() - 50 }]);
		// A captured shot resent with an OLDER render-time: dropped at the edge, never forwarded.
		await call(ws, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: fresh - 25, ackT: Date.now() - 50 }]);
		expect(sc.calls.relayShoot).toHaveLength(1);
	});

	it('the owner resolves a forwarded shot against its own ring and relays the hit back', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		// A local owner sync wires the relay handlers and records a target into the ring.
		const ws2 = mockWs({ id: 'u2' });
		await call(ws2, platform, p.sync, ['r1']);
		// A remote shooter `rs` (connected to instance B) gets a surrogate entity here.
		sc.emit.sync(WT, 'rs', 'B', 'c1');
		await call(ws2, platform, p.cmd, ['r1', [{ id: 1, cmd: { step: 1 } }]]);
		rt.queueDrain({ updates: [{ key: 'u2', state: { x: 100, y: 0 }, ws: ws2, commanded: true }], acks: [], idle: false });
		await vi.advanceTimersByTimeAsync(20);
		const eventsBefore = sc.calls.relayBroadcast.filter((a) => a[1] === 'event').length;
		// rs at (0,0) aims +x along the ray; rewindAge 0 resolves at the present.
		sc.emit.shoot(WT, 'rs', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0 });
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.inject).toEqual([{ key: 'u2', cmd: { damage: 25 } }]);
		const relayedEvents = sc.calls.relayBroadcast.filter((a) => a[1] === 'event');
		expect(relayedEvents.length).toBe(eventsBefore + 1);
		expect(relayedEvents[relayedEvents.length - 1][2].type).toBe('hit');
	});

	it.each([
		{ age: null, expected: 0 },
		{ age: 20, expected: 20 },
		{ age: 1000, expected: 40 }
	])('exposes the owner-applied rewind duration for forwarded age $age', async ({ age, expected }) => {
		const infos = [];
		const { name } = hitShape({ onHit: (_ctx, _target, info) => infos.push(info) });
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		const target = mockWs({ id: 'u2' });
		await call(target, platform, p.sync, ['r1']);
		sc.emit.sync(WT, 'rs', 'B', 'c1');
		await call(target, platform, p.cmd, ['r1', [{ id: 1, cmd: {} }]]);
		for (let i = 0; i < 4; i++) {
			rt.queueDrain({ updates: [{ key: 'u2', state: { x: 100 + i, y: 0 }, ws: target, commanded: true }], acks: [], idle: false });
			await vi.advanceTimersByTimeAsync(20);
		}
		sc.emit.shoot(WT, 'rs', 'B', { cmd: { aim: 0 }, reach: 40, rewindAge: age });
		await vi.advanceTimersByTimeAsync(1);
		expect(infos).toHaveLength(1);
		expect(infos[0]).toMatchObject({ rewindMs: expected, fallback: false });
	});

	it('a forwarded shot cannot spoof the shooter identity in the detection hook', async () => {
		const seen = [];
		const { name } = hitShape({ detectionHook: (info) => seen.push(info.identity) });
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u2' }), platform, p.sync, ['r1']); // wires the relay handlers
		sc.emit.sync(WT, 'rs', 'B', 'c1'); // the surrogate entity for the remote shooter
		// A forged payload claims a DIFFERENT identity inside the detect block.
		sc.emit.shoot(WT, 'rs', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0, detect: { identity: 'attacker', minUplink: 5, maxUplink: 5, divergence: 0 } });
		await vi.advanceTimersByTimeAsync(1);
		expect(seen).toEqual(['rs']); // the authoritative identity wins, never the forged one
	});

	it('a forwarded shot survives an async detection hook that rejects', async () => {
		let calls = 0;
		const { name } = hitShape({ detectionHook: async () => { calls++; throw new Error('detector offline'); } });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u2' }), platform, paths(name).sync, ['r1']);
		sc.emit.sync(WT, 'rs', 'B', 'c1');
		const unhandled = [];
		const note = (err) => unhandled.push(err);
		process.on('unhandledRejection', note);
		try {
			sc.emit.shoot(WT, 'rs', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0, detect: { minUplink: 5, maxUplink: 5, divergence: 0 } });
			await vi.advanceTimersByTimeAsync(1);
			// Node reports an unhandled rejection only after a real turn of the loop.
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off('unhandledRejection', note);
		}
		expect(calls).toBe(1);
		expect(unhandled).toEqual([]);
	});

	it('the owner drops a forwarded shot from a shooter with no entity here (favor defender)', async () => {
		const { name } = hitShape();
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		// Wire the relay handlers (a local owner sync registers them).
		await call(mockWs({ id: 'u1' }), platform, name + '/shape/__smooth/sync', ['r1']);
		sc.emit.shoot(WT, 'ghost', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0 });
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.inject).toEqual([]);
	});

	it('a non-owner whose coordinator predates relayShoot leaves the shot inert (no throw)', async () => {
		const { name } = hitShape();
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		delete sc.cluster.relayShoot; // an older extensions build
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await edgeSync(sc, platform, ws, p);
		await call(ws, platform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: Date.now() }]);
		expect(sc.calls.relayShoot).toHaveLength(0);
		expect(rt.calls.inject).toEqual([]);
	});
	it('forwards custom projectile measurements without resolving at the edge', async () => {
		const resolveShot = vi.fn();
		const { name } = declareShape({ tickMs: 20, interest: { radius: 1000, position: state => state }, hitTest: { resolveShot } });
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const platform = clusterPlatform(sc);
		const ws = mockWs({ id: 'u1' });
		await edgeSync(sc, platform, ws, p);
		await call(ws, platform, p.shoot, ['r1', { cmd: { id: 'cold' }, rt: Date.now() - 20 }]);
		expect(sc.calls.relayShoot[0][3]).toMatchObject({ rewindAge: null });
		const ownerT = Date.now();
		sc.emit.ack(WT, 'u1', { id: 1, state: { x: 0, y: 0 }, t: ownerT });
		await vi.advanceTimersByTimeAsync(40);
		await call(ws, platform, p.shoot, ['r1', { cmd: { id: 'warm' }, rt: Date.now() - 30, ackT: ownerT }]);
		const payload = sc.calls.relayShoot[1][3];
		expect(Object.keys(payload).sort()).toEqual(['cmd', 'detect', 'reach', 'rewindAge']);
		expect(payload).toMatchObject({ rewindAge: 30, detect: { minUplink: 20, maxUplink: 20, interpDelay: 40 } });
		expect(resolveShot).not.toHaveBeenCalled();
	});

	it('keeps a forwarded custom projectile inside the narrower edge budget', async () => {
		const resolveShot = vi.fn();
		const { name } = declareShape({ tickMs: 20, interest: { radius: 1000, position: state => state }, hitTest: { resolveShot } });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u0' }), platform, name + '/shape/__smooth/sync', ['r1']);
		sc.emit.sync(WT, 'u1', 'B', 'c1');
		sc.emit.shoot(WT, 'u1', 'B', { cmd: { projectile: true }, reach: 25, rewindAge: 80, detect: { minUplink: 9999, maxUplink: 9999, interpDelay: 9999 } });
		await vi.advanceTimersByTimeAsync(1);
		expect(resolveShot).toHaveBeenCalledTimes(1);
		expect(resolveShot.mock.calls[0][2]).toMatchObject({ rewindMs: 25, reach: 25, maxRewindMs: 100 });
	});

	it('rebases custom projectile durations on the owner and clamps forwarded reach', async () => {
		const resolveShot = vi.fn();
		const { name } = declareShape({ tickMs: 20, interest: { radius: 1000, position: state => state }, hitTest: { resolveShot } });
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		await call(mockWs({ id: 'u0' }), platform, name + '/shape/__smooth/sync', ['r1']);
		sc.emit.sync(WT, 'u1', 'B', 'c1');
		sc.emit.shoot(WT, 'u1', 'B', { cmd: { projectile: true }, reach: 9999, rewindAge: 9999, detect: { minUplink: 30, maxUplink: 40, interpDelay: 50 } });
		await vi.advanceTimersByTimeAsync(1);
		expect(resolveShot).toHaveBeenCalledTimes(1);
		expect(resolveShot.mock.calls[0][2]).toEqual({ rewindMs: 100, reach: 100, maxRewindMs: 100, minUplink: 30, maxUplink: 40, interpDelay: 50 });
	});

	it('cluster edge rejects non-owning secondary socket and forwards ackMissing to owner detectionHook', async () => {
		const detections = [];
		const { name } = hitShape({ maxRewindMs: 300, detectionHook: (info) => detections.push(info) });
		const p = paths(name);
		const scEdge = scriptedSmoothCluster({ owner: false, instanceId: 'B' });
		const edgePlatform = clusterPlatform(scEdge);
		const ws1 = mockWs({ id: 'u1' });
		const ws1Alt = mockWs({ id: 'u1' });
		await edgeSync(scEdge, edgePlatform, ws1, p);
		const ownerT = Date.now();
		scEdge.emit.ack(WT, 'u1', { id: 1, state: { x: 0, y: 0 }, t: ownerT });

		// Secondary unsynced socket for u1 is rejected at the edge.
		await call(ws1Alt, edgePlatform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: ownerT, ackT: ownerT }]);
		expect(scEdge.calls.relayShoot).toHaveLength(0);

		// Owning socket omitting ackT forwards fail-closed reach and ackMissing: true.
		await call(ws1, edgePlatform, p.shoot, ['r1', { cmd: { aim: 0 }, rt: ownerT }]);
		expect(scEdge.calls.relayShoot).toHaveLength(1);
		const forwarded = scEdge.calls.relayShoot[0][3];
		expect(forwarded.detect.ackMissing).toBe(true);
		expect(forwarded.reach).toBeLessThan(100);

		// Deliver forwarded shot to an owner and verify detectionHook observes ackMissing: true.
		_resetSmooth();
		const { name: ownerName } = hitShape({ maxRewindMs: 300, detectionHook: (info) => detections.push(info) });
		const scOwner = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const ownerPlatform = clusterPlatform(scOwner);
		await call(mockWs({ id: 'u2' }), ownerPlatform, ownerName + '/shape/__smooth/sync', ['r1']);
		scOwner.emit.sync(WT, 'u1', 'B', 'c1');
		scOwner.emit.shoot(WT, 'u1', 'B', forwarded);
		await vi.advanceTimersByTimeAsync(1);
		expect(detections).toHaveLength(1);
		expect(detections[0]).toMatchObject({ identity: 'u1', ackMissing: true });
	});

	it.each(['B', 'C'])('owner preserves the player clock after a rejoin from B to %s', async (newEdge) => {
		const { name } = hitShape({ maxRewindMs: 300 });
		const p = paths(name);
		const sc = scriptedSmoothCluster({ owner: true, instanceId: 'A' });
		const platform = clusterPlatform(sc);
		const target = mockWs({ id: 'u2' });
		await call(target, platform, p.sync, ['r1']);
		// u1 syncs via edge B before the tick records both entities into the lagComp ring.
		sc.emit.sync(WT, 'u1', 'B', 'c1');
		await call(target, platform, p.cmd, ['r1', [{ id: 1, cmd: {} }]]);
		rt.queueDrain({ updates: [{ key: 'u2', state: { x: 100, y: 0 }, ws: target, commanded: true }], acks: [], idle: false });
		await vi.advanceTimersByTimeAsync(20);

		// u1 shoots at present (rewindAge 0) from edge B -> accepted.
		sc.emit.shoot(WT, 'u1', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0 });
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.inject).toHaveLength(1);

		// The old edge may lose its local clock when the last socket leaves.
		if (newEdge === 'B') sc.emit.leave(WT, 'u1', 'B');
		sc.emit.sync(WT, 'u1', newEdge, 'c2');
		if (newEdge !== 'B') {
			sc.emit.shoot(WT, 'u1', 'B', { cmd: { aim: 0 }, reach: 100, rewindAge: 0 });
			await vi.advanceTimersByTimeAsync(1);
			expect(rt.calls.inject).toHaveLength(1);
		}
		sc.emit.shoot(WT, 'u1', newEdge, { cmd: { aim: 0 }, reach: 100, rewindAge: 50 });
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.inject).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(20);
		sc.emit.shoot(WT, 'u1', newEdge, { cmd: { aim: 0 }, reach: 100, rewindAge: 0 });
		await vi.advanceTimersByTimeAsync(1);
		expect(rt.calls.inject).toHaveLength(2);
	});

});
