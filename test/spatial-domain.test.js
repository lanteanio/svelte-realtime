import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as spatial from '../src/server/spatial.js';
import { coordinates } from './helpers/coordinates.js';
import { createInterestState } from '../src/server/interest.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';
import { close, realtime, live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothDropForReload, _smoothRestoreForReload, _smoothTopics, _purgeSmoothUser, _drainSmoothOnClose } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

import { toArrayBuffer } from './helpers/encode.js';

const huge = 1e30;
const { createSpatialIndex, cellRange, MAX_CELL_BLOCK, INDEX_CROSSOVER } = spatial;
const position = state => state.global ? null : { x: state.x, y: state.y };

// Instance-scoped work-bound assertions without patching Map.prototype or Set.prototype process-wide.
function indexedQuery(index, x, y, radius, [xs, ys, hasPos, n], always = [], maxReads = n * 4 + 32) {
	let reads = 0;
	const tracked = new Proxy(xs, {
		get(target, prop, receiver) {
			if (typeof prop === 'string' && /^\d+$/.test(prop) && ++reads > maxReads) {
				throw new Error('spatial query exceeded its entity work bound');
			}
			return Reflect.get(target, prop, receiver);
		}
	});
	return [...index.cullIndexedSoA(x, y, radius, tracked, ys, hasPos, n, always)];
}

describe('finite spatial numeric domain', () => {
	it.each([2, INDEX_CROSSOVER + 1])('clears non-finite positions on the next tick with %i entities', n => {
		const state = createInterestState({ radius: 5, cell: 32, position });
		const catalog = Array.from({ length: n }, (_, i) => ({ key: 'p' + i, state: { x: 100 * i, y: 0 } }));
		state.reportCenter('viewer', 0, 0);
		state.compute(catalog, ['viewer'], 0);
		expect(state.candidatesAt(0, 0, 5)).toEqual(['p0']);
		catalog[0].state = { x: NaN, y: 0 };
		state.reportCenter('viewer', -100, 0);
		expect([...state.compute(catalog, ['viewer'], 1).get('viewer')]).toEqual(['p0']);
		expect(state.candidatesAt(0, 0, 5)).toEqual([]);
	});
	it.each([0, -1, NaN, Infinity, -Infinity])('rejects the invalid cell size %s before indexing', cell => {
		expect(() => createSpatialIndex({ cell })).toThrow('cell');
	});

	it('validates exact endpoints and the complete cell work count', () => {
		expect(typeof cellRange).toBe('function');
		const out = { x: 0, y: 0, width: 0, height: 0 };
		expect(cellRange(0, 0, 2, 1, 25, out)).toBe(true);
		expect(out).toEqual({ x: -2, y: -2, width: 5, height: 5 });
		expect(cellRange(0, 0, 2, 1, 24, out)).toBe(false);
		expect(cellRange(Number.MAX_SAFE_INTEGER, 0, 1, 1, 25, out)).toBe(false);
		expect(cellRange(-Number.MAX_SAFE_INTEGER, 0, 1, 1, 25, out)).toBe(false);
		expect(cellRange(huge, 0, 100, 256, 25, out)).toBe(false);
		expect(cellRange(Number.MAX_VALUE, 0, Number.MAX_VALUE, 256, 25, out)).toBe(false);
		expect(cellRange(1, 0, 100, Number.MIN_VALUE, 25, out)).toBe(false);
		expect(cellRange(0, 0, Number.MAX_SAFE_INTEGER, 1, Infinity, out)).toBe(false);
		expect(cellRange(0, 0, 1e8, 1, Number.MAX_SAFE_INTEGER, out)).toBe(false);
	});

	it.each([Number.MAX_SAFE_INTEGER - 1, -Number.MAX_SAFE_INTEGER + 1])('walks the safe endpoint near %s with progressing offsets', x => {
		const index = createSpatialIndex({ cell: 1 });
		const positions = [
			{ x, y: 0 }, { x: x - 1, y: 0 }, { x: x + 1, y: 0 }, { x, y: 1 },
			{ x, y: 2 }, { x: 0, y: 10 }, { x: 0, y: 20 }, { x: 0, y: 30 }, null,
			{ x: 0, y: 40 }, { x: 0, y: 50 }, { x: 0, y: 60 }
		];
		const points = coordinates(positions);
		index.buildSoA(...points);
		expect(indexedQuery(index, x, 0, 1, points, [8], 4).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 8]);
	});

	it.each([256, Number.MIN_VALUE])('falls back to a bounded exact cull for an enormous center with cell %s', cell => {
		const index = createSpatialIndex({ cell });
		const positions = [{ x: huge, y: 0 }, { x: 0, y: 0 }, null];
		const points = coordinates(positions);
		index.buildSoA(...points);
		expect(indexedQuery(index, huge, 0, 100, points, [2])).toEqual([2, 0]);
	});

	it('does not turn overflowing squared distances into in-range entities', () => {
		const index = createSpatialIndex();
		const positions = [
			{ x: Number.MAX_VALUE, y: 0 }, { x: -Number.MAX_VALUE, y: 0 },
			{ x: 0, y: 0 }, { x: 0, y: Number.MAX_VALUE }
		];
		const points = coordinates(positions);
		index.buildSoA(...points);
		expect(indexedQuery(index, Number.MAX_VALUE, 0, Number.MAX_VALUE, points)).toEqual([0, 2]);
		expect([...index.cullDirectSoA(Number.MAX_VALUE, 0, Number.MAX_VALUE, ...points, [])]).toEqual([0, 2]);
	});

	it('does not turn underflowing squared distances into in-range entities', () => {
		const index = createSpatialIndex({ cell: Number.MIN_VALUE });
		const positions = [{ x: 0, y: 0 }, { x: Number.MIN_VALUE, y: 0 }, { x: 2 * Number.MIN_VALUE, y: 0 }, { x: Number.MIN_VALUE, y: Number.MIN_VALUE }];
		const points = coordinates(positions);
		index.buildSoA(...points);
		expect(indexedQuery(index, 0, 0, Number.MIN_VALUE, points)).toEqual([0, 1]);
		expect([...index.cullDirectSoA(0, 0, Number.MIN_VALUE, ...points, [])]).toEqual([0, 1]);
	});

	it('ignores an unsafe report without poisoning the prior center above the index crossover', () => {
		const state = createInterestState({ radius: 100, cell: 256, position });
		expect(state.reportCenter('viewer', 0, 0)).toBe(true);
		expect(state.reportCenter('viewer', huge, 0)).toBe(false);
		const catalog = Array.from({ length: 513 }, (_, i) => ({ key: 'far' + i, state: { x: 10000 + i, y: 0 } }));
		catalog[0] = { key: 'near', state: { x: 0, y: 0 } };
		expect([...state.compute(catalog, ['viewer'], 0).get('viewer')]).toEqual(['near']);
	});

	it('keeps enormous own-entity centers and retained shot queries bounded above the crossover', () => {
		const state = createInterestState({ radius: 100, cell: 256, position });
		const catalog = Array.from({ length: 513 }, (_, i) => ({ key: 'far' + i, state: { x: 10000 + i, y: 0 } }));
		catalog[0] = { key: 'viewer', state: { x: huge, y: 0 } };
		catalog[1] = { key: 'near', state: { x: huge, y: 0 } };
		let reads = 0;
		const trackedCatalog = new Proxy(catalog, {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && /^\d+$/.test(prop) && ++reads > 10000) {
					throw new Error('interest exceeded its catalog work bound');
				}
				return Reflect.get(target, prop, receiver);
			}
		});
		const visible = [...state.compute(trackedCatalog, ['viewer'], 0).get('viewer')].sort();
		const candidates = state.candidatesAt(huge, 0, 100).sort();
		expect(visible).toEqual(['near', 'viewer']);
		expect(candidates).toEqual(['near', 'viewer']);
	});
});

describe('smooth spatial placement through registered RPC dispatch', () => {
	let sequence = 0;
	let reqSeq = 0;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
		_setSmoothRuntime(smooth);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
		vi.useRealTimers();
	});
	function declare(interest = {}, initial = key => key === 'spectator' ? { global: true } : { x: 0, y: 0 }, { tickMs = 50, wire } = {}) {
		const id = ++sequence;
		const topic = 'numeric-domain:' + id;
		const base = 'spatial-' + id;
		const shape = live.smooth({ topic, tickMs, wire, initial, apply: (_state, command) => command, interest: { radius: 100, cell: 256, position, ...interest } });
		__register(base + '/__smooth/sync', shape.__smoothSync, base);
		__register(base + '/__smooth/command', shape.__smoothCommand, base);
		__register(base + '/__smooth/center', shape.__smoothCenter, base);
		const platform = mockPlatform();
		const context = (uid, subLimit) => {
			const ws = mockWs({ id: uid });
			if (subLimit !== undefined) vi.spyOn(ws, 'subscribe');
			return { user: { id: uid }, ws, platform, subLimit };
		};
		async function dispatch(ctx, kind, args = []) {
			const rpcId = 'sp-' + (++reqSeq);
			handleRpc(ctx.ws, toArrayBuffer({ rpc: base + '/__smooth/' + kind, id: rpcId, args }), platform);
			for (let i = 0; i < 40; i++) {
				const frame = platform.sent.find(f => f.event === rpcId);
				if (frame) {
					expect(frame.data.ok).toBe(true);
					if (ctx.subLimit !== undefined) expect(ctx.ws.subscribe.mock.calls.length).toBeLessThanOrEqual(ctx.subLimit);
					return frame.data.data;
				}
				await Promise.resolve();
			}
			throw new Error('RPC did not settle: ' + kind);
		}
		return { shape, topic, context, platform, dispatch };
	}

	it.each([
		{ radius: 1e30, cell: 256 },
		{ radius: 100, cell: Number.MIN_VALUE },
		{ radius: Number.MAX_VALUE, cell: Number.MAX_VALUE },
		{ radius: 30.75, cell: 1 }
	])('rejects an unbounded cells configuration before placement: %j', config => {
		expect(() => declare({ cells: true, ...config })).toThrow('increase interest.cell or reduce interest.radius');
	});

	it('accepts ordinary and translated blocks within the internal work limit', async () => {
		expect(MAX_CELL_BLOCK).toBe(4096);
		const { context, dispatch } = declare({ cells: true, radius: 30, cell: 1 });
		const owner = context('owner');
		await dispatch(owner, 'sync');
		expect(owner.ws.getTopics().filter(topic => topic.startsWith('__smoothcell:'))).toHaveLength(61 * 61 + 1);
	});

	it('preserves a pre-sync spectator view when an unsafe report arrives', async () => {
		const { topic, context, dispatch } = declare({ cells: true, centerPolicy: 'own-entity' });
		await dispatch(context('owner'), 'sync');
		const spectator = context('spectator', 256);
		await dispatch(spectator, 'center', [{ x: 10000, y: 10000 }]);
		const before = spectator.ws.getTopics().sort();
		expect(before).toContain('__smoothcell:' + topic + '#39,39');
		await dispatch(spectator, 'center', [{ x: huge, y: 0 }]);
		expect(spectator.ws.getTopics().sort()).toEqual(before);
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual({ x: 10000, y: 10000 });
	});

	it('validates the hysteresis endpoints even when the desired block is safe', async () => {
		const { topic, context, dispatch } = declare({ cells: true, radius: 0.1, cell: 1 });
		await dispatch(context('owner'), 'sync');
		const spectator = context('spectator', 256);
		const safe = { x: Number.MAX_SAFE_INTEGER - 2, y: 0 };
		await dispatch(spectator, 'center', [safe]);
		const before = spectator.ws.getTopics().sort();
		expect(before).toContain('__smoothcell:' + topic + '#' + safe.x + ',0');
		await dispatch(spectator, 'center', [{ x: Number.MAX_SAFE_INTEGER, y: 0 }]);
		expect(spectator.ws.getTopics().sort()).toEqual(before);
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual(safe);
	});

	it('validates a custom policy result after clamping and keeps the own-entity gate', async () => {
		let clamp = { x: 500, y: 0 };
		const { topic, context, dispatch } = declare({ cells: true, centerPolicy: () => clamp });
		await dispatch(context('owner'), 'sync');
		const spectator = context('spectator', 256);
		await dispatch(spectator, 'center', [{ x: huge, y: 0 }]);
		expect(spectator.ws.isSubscribed('__smoothcell:' + topic + '#1,0')).toBe(true);
		clamp = { x: huge, y: 0 };
		await dispatch(spectator, 'center', [{ x: 0, y: 0 }]);
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual({ x: 500, y: 0 });

		const own = declare({ cells: true, centerPolicy: 'own-entity' });
		const player = own.context('owner');
		await own.dispatch(player, 'sync');
		await own.dispatch(player, 'center', [{ x: 10000, y: 10000 }]);
		expect(player.ws.isSubscribed('__smoothcell:' + own.topic + '#0,0')).toBe(true);
		expect(player.ws.isSubscribed('__smoothcell:' + own.topic + '#39,39')).toBe(false);
	});

	it('keeps the ordinary subscriber gate ahead of custom center policies', async () => {
		const policy = vi.fn(() => ({ x: 0, y: 0 }));
		const { context, dispatch } = declare({ centerPolicy: policy });
		await dispatch(context('owner'), 'sync');
		await dispatch(context('outsider'), 'center', [{ x: huge, y: 0 }]);
		expect(policy).not.toHaveBeenCalled();
	});

	it('bounds an unsafe own-entity placement and routes its updates through the always-visible cell', async () => {
		const { context, platform, dispatch } = declare({ cells: true }, { x: huge, y: 0 });
		const owner = context('owner', 256);
		const snapshot = await dispatch(owner, 'sync');
		const assignment = smooth.createEntityIdRegistry ? { entityId: 0 } : {};
		expect(snapshot.states).toEqual([{ key: 'owner', state: { x: huge, y: 0 }, ...assignment }]);
		expect(owner.ws.getTopics().filter(topic => topic.startsWith('__smoothcell:'))).toEqual([]);
		await dispatch(owner, 'command', [[{ id: 1, cmd: { x: huge, y: 1 } }]]);
		await vi.advanceTimersByTimeAsync(60);
		expect(platform.published.filter(frame => frame.event === 'update').map(frame => [frame.topic.endsWith('#all'), frame.data.key])).toEqual([[true, 'owner']]);
	});

	it.each([
		[{ x: -1, y: 513 }, '-1,2'],
		[{ global: true }, 'all'],
		[{ x: huge, y: 0 }, 'all']
	])('routes a same-tick departure event from %j to cell %s', async (finalState, cell) => {
		const topic = 'numeric-domain:' + ++sequence;
		const platform = mockPlatform();
		const owner = { user: { id: 'owner' }, ws: mockWs({ id: 'owner' }), platform };
		let removed = false;
		const shape = live.smooth({
			topic, tickMs: 50, initial: { x: 0, y: 0 },
			interest: { cells: true, radius: 100, cell: 256, position },
			apply(_state, cmd, ctx) {
				ctx.emitEvent('departure', {}, { toAuthor: true });
				return { ...cmd, leaving: true };
			},
			onTick(world) {
				if (world.get('owner')?.leaving) removed = world.remove('owner');
			}
		});
		await shape.__smoothSync(owner);
		await vi.advanceTimersByTimeAsync(50);
		await shape.__smoothCommand(owner, [{ id: 1, cmd: finalState }]);
		await vi.advanceTimersByTimeAsync(50);
		expect(removed).toBe(true);
		expect(platform.published.filter(frame => frame.event === 'event')).toMatchObject([
			{ topic: '__smoothcell:' + topic + '#' + cell, data: { type: 'departure' } }
		]);
	});

	it('retains out-of-range ownPos on a cluster non-owner so centerPolicy cannot be bypassed', async () => {
		for (const policyMode of ['own-entity', 'custom']) {
			const observed = [];
			const centerPolicy = policyMode === 'own-entity'
				? 'own-entity'
				: (_ctx, _center, ownPos) => { observed.push(ownPos); return false; };
			const { topic, platform, dispatch, context } = declare({ cells: true, centerPolicy });
			let handlers = null;
			platform.smooth = {
				ownershipVersion: 1,
				instanceId: 'edge',
				onMessage(h) { handlers = h; },
				async acquireOwner() { return null; },
				async renewOwner() { return null; },
				async releaseOwner() { return true; },
				requestSync(t, _key, _from, corr) {
					queueMicrotask(() => {
						handlers.onSyncReply(t, corr, {
							states: [{ key: 'player', state: { x: huge, y: 0 } }],
							tick: 1
						}, '1');
					});
				},
				sendSyncReply() {},
				relayCommand() {},
				relayBroadcast() {},
				relayAck() {},
				relayLeave() {},
				async readSnapshot() { return null; },
				async writeSnapshot() {}
			};
			const player = context('player', 256);
			await dispatch(player, 'sync');
			expect(_smoothTopics.get(topic).cells.lastPos.get('player')).toEqual({ x: huge, y: 0 });
			expect(player.ws.getTopics().filter(t => t.startsWith('__smoothcell:'))).toEqual([]);

			await dispatch(player, 'center', [{ x: 0, y: 0 }]);
			expect(_smoothTopics.get(topic).cells.centers.has('player')).toBe(false);
			expect(player.ws.isSubscribed('__smoothcell:' + topic + '#0,0')).toBe(false);
			if (policyMode === 'custom') expect(observed).toEqual([{ x: huge, y: 0 }]);
		}
	});

	it.each(['deny', 'async deny', 'throw', 'reject'])('keeps partially admitted cameras and syncs out of the roster (%s)', async mode => {
		const { shape, context, topic, platform } = declare({ cells: true });
		const player = context('player'), viewer = context('viewer'), other = context('player');
		await shape.__smoothSync(player);
		const rec = _smoothTopics.get(topic);
		const subscribe = platform.subscribe.bind(platform);
		const refused = '__smoothcell:' + topic + '#0,0';
		platform.subscribe = (ws, name) => {
			if (name !== refused) return subscribe(ws, name);
			if (mode === 'throw') throw Error('refused');
			if (mode === 'reject') return Promise.reject(Error('refused'));
			return mode === 'deny' ? 'FORBIDDEN' : Promise.resolve('FORBIDDEN');
		};
		await shape.__smoothCenter(viewer, { x: 0, y: 0 });
		expect(viewer.ws.getTopics()).toEqual([]);
		expect(rec.cells.tabs.has('viewer')).toBe(false);
		expect(rec.closeMembers.has(viewer.ws)).toBe(false);
		await expect(shape.__smoothSync(other)).rejects.toThrow(/refused|denied/);
		expect(other.ws.getTopics()).toEqual([]);
		expect(rec.registry.get('player')).toBe(player.ws);
		expect(rec.authority.get('player').ws).toBe(player.ws);
		expect(player.ws.isSubscribed(refused)).toBe(true);
		await shape.__smoothCenter(viewer, { x: 4000, y: 4000 });
		const before = viewer.ws.getTopics();
		await shape.__smoothCenter(viewer, { x: 0, y: 0 });
		expect(viewer.ws.getTopics()).toEqual(before);
		expect(rec.cells.centers.get('viewer')).toEqual({ x: 4000, y: 4000 });
	});

	it.each([null, 'FORBIDDEN'])('keeps synchronous grants provisional during a mixed pan (%s)', async denial => {
		const { shape, context, topic, platform } = declare({ cells: true });
		await shape.__smoothSync(context('owner'));
		const viewer = context('viewer');
		await shape.__smoothCenter(viewer, { x: 0, y: 0 });
		const cells = _smoothTopics.get(topic).cells;
		const before = [...cells.subs.get('viewer').keys()];
		const held = viewer.ws.getTopics();
		let finish;
		platform.subscribe = (ws, name) => {
			if (name.endsWith('#20,20')) return new Promise(resolve => {
				finish = () => {
					if (!denial) ws.subscribe(name);
					resolve(denial);
				};
			});
			ws.subscribe(name);
			return null;
		};
		const pending = shape.__smoothCenter(viewer, { x: 5120, y: 5120 });
		expect([...cells.subs.get('viewer').keys()]).toEqual(before);
		expect(cells.centers.get('viewer')).toEqual({ x: 0, y: 0 });
		finish();
		await pending;
		if (denial) {
			expect(viewer.ws.getTopics()).toEqual(held);
			expect([...cells.subs.get('viewer').keys()]).toEqual(before);
		} else {
			const expected = ['all', '19,19', '19,20', '20,19', '20,20'].sort();
			expect([...cells.subs.get('viewer').keys()].sort()).toEqual(expected);
			expect(viewer.ws.getTopics().sort()).toEqual(expected.map(k => cells.prefix + k));
		}
	});

	it('checks tenant subscribe hooks on each cell topic, including pre-sync cameras', async () => {
		_setTenantResolver(user => user?.org ?? null);
		const checked = [];
		const env = createTestEnv({ hooks: realtime({
			subscribe(ws, topic) {
				if (!topic.startsWith('__smoothcell:')) return true;
				checked.push(topic);
				return !topic.endsWith('#all') || ws.getUserData().id !== 'blocked';
			}
		}) });
		try {
			const { shape, topic } = declare({ cells: true });
			env.register('camera', { sync: shape.__smoothSync, center: shape.__smoothCenter });
			const member = env.connect({ id: 'member', org: 'acme' });
			const blocked = env.connect({ id: 'blocked', org: 'acme' });
			await member.call('camera/sync');
			const rec = _smoothTopics.get('@t/acme/' + topic);
			expect(rec.cells.subs.get('member').has('all')).toBe(true);
			checked.length = 0;
			await blocked.call('camera/center', { x: 0, y: 0 });
			expect(checked).toContain('__smoothcell:' + topic + '#all');
			expect(rec.cells.tabs.has('blocked')).toBe(false);

			const user = { id: 'missing-hooks', org: 'acme' };
			const ws = mockWs(user);
			vi.spyOn(rec.platform, 'subscribe').mockImplementation((socket, name) => { socket.subscribe(name); return null; });
			await shape.__smoothCenter({ user, ws, platform: rec.platform }, { x: 0, y: 0 });
			expect(ws.getTopics()).toEqual([]);
			expect(rec.cells.tabs.has(user.id)).toBe(false);
		} finally {
			env.cleanup();
			_resetTenantResolver();
		}
	});

	it.each(['close', 'purge', 'clear', 'pan', 'reload'])('discards late grants after %s, retaining only the latest camera', async action => {
		const { shape, context, topic, platform } = declare({ cells: true });
		const viewer = context('viewer');
		await shape.__smoothSync(context('member'));
		const rec = _smoothTopics.get(topic);
		const subscribe = platform.subscribe.bind(platform);
		const releases = [];
		platform.subscribe = (ws, name) => new Promise(resolve => {
			releases.push(() => { ws.subscribe(name); resolve(null); });
		});
		const pending = shape.__smoothCenter(viewer, { x: 0, y: 0 });
		expect(releases.length).toBe(5);
		expect(rec.cells.subs.has('viewer')).toBe(false);
		platform.subscribe = subscribe;
		if (action === 'close') close(viewer.ws, { platform });
		if (action === 'purge') _purgeSmoothUser(null, 'viewer');
		if (action === 'clear') await shape.__smoothCenter(viewer, null);
		if (action === 'pan') await shape.__smoothCenter(viewer, { x: 256, y: 256 });
		if (action === 'reload') {
			const saved = new Map(_smoothTopics);
			_smoothDropForReload();
			_smoothRestoreForReload(saved);
		}
		const before = viewer.ws.getTopics().sort();
		for (const release of releases) release();
		await pending;
		expect(viewer.ws.getTopics().sort()).toEqual(before);
		if (action === 'pan') {
			expect(rec.cells.centers.get('viewer')).toEqual({ x: 256, y: 256 });
			expect(before).toHaveLength(5);
			expect(viewer.ws.isSubscribed(rec.cells.allTopic)).toBe(true);
		} else {
			expect(before).toEqual([]);
			expect(rec.cells.tabs.has('viewer')).toBe(false);
			expect(rec.closeMembers.has(viewer.ws)).toBe(false);
		}
	});

	it('serves two pre-sync cameras independently through pan, close and erasure', async () => {
		const { shape, context, topic } = declare({ cells: true });
		await shape.__smoothSync(context('member'));
		const first = context('viewer'), second = context('viewer');
		await shape.__smoothCenter(first, { x: 0, y: 0 });
		const before = first.ws.getTopics();
		await shape.__smoothCenter(second, { x: 3000, y: 3000 });
		const after = second.ws.getTopics();
		expect(after).toHaveLength(5);
		expect(after.filter(name => before.includes(name))).toEqual(['__smoothcell:' + topic + '#all']);
		expect(first.ws.getTopics()).toEqual(before);
		await shape.__smoothCenter(first, { x: -3000, y: -3000 });
		expect(second.ws.getTopics()).toEqual(after);
		close(first.ws, { platform: first.platform });
		expect(second.ws.getTopics()).toEqual(after);
		_purgeSmoothUser(null, 'viewer');
		expect(second.ws.getTopics()).toEqual([]);
		expect(_smoothTopics.get(topic).closeMembers.has(second.ws)).toBe(false);
	});

	it.each(['close', 'newer sync'])('fences a delayed replacement after %s and releases its grants', async event => {
		const { shape, context, topic, platform } = declare({ cells: true });
		const current = context('player'), slow = context('player'), fresh = context('player');
		await shape.__smoothSync(current);
		const rec = _smoothTopics.get(topic);
		const subscribe = platform.subscribe.bind(platform);
		let release, entered;
		const waiting = new Promise(resolve => { entered = resolve; });
		platform.subscribe = (ws, name) => {
			if (ws !== slow.ws || name !== rec.cells.allTopic) return subscribe(ws, name);
			return new Promise(resolve => {
				release = () => { ws.subscribe(name); resolve(null); };
				entered();
			});
		};
		const pending = shape.__smoothSync(slow);
		await waiting;
		expect(rec.registry.get('player')).toBe(current.ws);
		expect(current.ws.isSubscribed(rec.cells.allTopic)).toBe(true);
		if (event === 'close') close(slow.ws, { platform });
		else await shape.__smoothSync(fresh);
		const winner = event === 'close' ? current : fresh;
		release();
		await expect(pending).rejects.toMatchObject({ code: event === 'close' ? 'CONNECTION_CLOSED' : 'UNAVAILABLE' });
		expect(slow.ws.getTopics().filter(name => name.startsWith('__smoothcell:'))).toEqual([]);
		expect(rec.closeMembers.has(slow.ws)).toBe(false);
		expect(rec.registry.get('player')).toBe(winner.ws);
		expect(rec.authority.get('player')?.ws).toBe(winner.ws);
		expect(winner.ws.isSubscribed(rec.cells.allTopic)).toBe(true);
	});

	it('commits individual grants delayed 30ms while the player crosses cells every 20ms', async () => {
		const { shape, context, topic, platform } = declare({ cells: true, radius: 2, cell: 10 }, undefined, { tickMs: 20 });
		const player = context('player');
		await shape.__smoothSync(player);
		const rec = _smoothTopics.get(topic);
		const attempts = new Map();
		let deny = true;
		platform.checkSubscribe = async (ws, name) => {
			attempts.set(name, (attempts.get(name) ?? 0) + 1);
			await new Promise(resolve => setTimeout(resolve, 30));
			if (deny && (name.endsWith('#2,-1') || name.endsWith('#6,-1'))) return 'FORBIDDEN';
			return null;
		};
		const prefix = '__smoothcell:' + topic + '#';
		const held = name => {
			const subscribed = player.ws.isSubscribed(prefix + name);
			expect(rec.cells.subs.get('player').has(name)).toBe(subscribed);
			return subscribed;
		};
		for (let id = 1; id <= 6; id++) {
			await shape.__smoothCommand(player, [{ id, cmd: { x: 10 * id + 5, y: 0 } }]);
			await vi.advanceTimersByTimeAsync(id === 1 ? 35 : 20);
			// The newest grant is pending, the previous column has landed,
			// and anything older has left the one-cell hysteresis margin.
			expect(held(id + ',0')).toBe(false);
			if (id > 1) {
				expect(held((id - 1) + ',0')).toBe(true);
				expect(held((id - 1) + ',-1')).toBe(id !== 3);
				expect(held((id - 2) + ',0')).toBe(false);
			}
			expect(held('all')).toBe(true);
		}
		await vi.advanceTimersByTimeAsync(20);
		expect(held('6,0')).toBe(true);
		expect(held('6,-1')).toBe(false);
		expect(attempts.get(prefix + '6,0')).toBe(1);
		deny = false;
		await shape.__smoothCommand(player, [{ id: 7, cmd: { x: 66, y: 0 } }]);
		await vi.advanceTimersByTimeAsync(55);
		expect(held('6,-1')).toBe(true);
		expect(attempts.get(prefix + '6,-1')).toBe(2);
		expect(attempts.get(prefix + '6,0')).toBe(1);
	});

	it.each([false, true])('refreshes the moving player during a delayed sync, with repack failure %s', async fail => {
		let refuse = false;
		const wire = { state: {
			pack(state) {
				if (refuse) throw Error('repack refused');
				return [state.x, state.y];
			},
			unpack: ([x, y]) => ({ x, y })
		} };
		const { shape, context, topic, platform } = declare({ cells: true }, undefined, { wire });
		const current = context('player'), next = context('player');
		await shape.__smoothSync(current);
		const rec = _smoothTopics.get(topic);
		const subscribe = platform.subscribe.bind(platform);
		let release, entered;
		const waiting = new Promise(resolve => { entered = resolve; });
		platform.subscribe = (ws, name) => {
			if (ws !== next.ws || name !== rec.cells.allTopic) return subscribe(ws, name);
			return new Promise(resolve => {
				release = () => { ws.subscribe(name); resolve(null); };
				entered();
			});
		};
		const pending = shape.__smoothSync(next);
		await waiting;
		await shape.__smoothCommand(current, [{ id: 1, cmd: { x: 2048, y: 0 } }]);
		await vi.advanceTimersByTimeAsync(60);
		const far = rec.cells.prefix + '8,0';
		expect(current.ws.isSubscribed(far)).toBe(true);
		refuse = fail;
		release();
		if (fail) {
			await expect(pending).rejects.toThrow('repack refused');
			expect(rec.registry.get('player')).toBe(current.ws);
			expect(current.ws.isSubscribed(far)).toBe(true);
			expect(next.ws.getTopics()).toEqual([]);
		} else {
			const result = await pending;
			expect(result.states.find(s => s.key === 'player').state).toEqual([2048, 0]);
			expect(next.ws.isSubscribed(far)).toBe(true);
			expect(next.ws.isSubscribed(rec.cells.prefix + '0,0')).toBe(false);
			expect(current.ws.isSubscribed(far)).toBe(false);
			expect(rec.registry.get('player')).toBe(next.ws);
		}
	});

	it.each(['pan', 'follow'])('matches the ordered subscription changes of the original set-based walk on %s', async mode => {
		const radius = 97, cell = 64;
		const { shape, context, topic, platform } = declare({ cells: true, radius, cell });
		await shape.__smoothSync(context('owner'));
		const viewer = context('walker');
		if (mode === 'follow') await shape.__smoothSync(viewer);
		const prefix = '__smoothcell:' + topic + '#';
		const actual = [];
		let delayed = false;
		platform.subscribe = (ws, topic) => {
			actual.push('+' + topic);
			ws.subscribe(topic);
			if (delayed) return Promise.resolve(null);
		};
		platform.unsubscribe = (ws, topic) => { actual.push('-' + topic); ws.unsubscribe(topic); };
		const held = new Set(viewer.ws.getTopics().filter(name => name.startsWith(prefix)));
		let seed = 1234567;
		function step() {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return (seed >>> 24) - 128;
		}
		function block(x, y, r) {
			const out = new Set();
			for (let cy = Math.floor((y - r) / cell); cy <= Math.floor((y + r) / cell); cy++) {
				for (let cx = Math.floor((x - r) / cell); cx <= Math.floor((x + r) / cell); cx++) {
					out.add(prefix + cx + ',' + cy);
				}
			}
			return out.add(prefix + 'all');
		}
		let x = 0, y = 0;
		for (let i = 0; i < 500; i++) {
			if (mode === 'follow') {
				// Move longer than a full block before each reversal or turn.
				const leg = i % 100;
				if (leg < 25) x += cell;
				else if (leg < 50) x -= cell;
				else if (leg < 75) y += cell;
				else y -= cell;
				delayed = i % 41 === 0;
			} else if (i % 7 !== 0) { x += step(); y += step(); }
			if (i % 83 === 0) x = -x + (i % 2 ? 65536 : -65536) * cell;
			const want = block(x, y, radius);
			const keep = block(x, y, radius + cell);
			const expected = [];
			for (const name of want) {
				if (!held.has(name)) expected.push('+' + name);
				held.add(name);
			}
			for (const name of held) {
				if (!keep.has(name)) { expected.push('-' + name); held.delete(name); }
			}
			actual.length = 0;
			if (mode === 'follow') {
				await shape.__smoothCommand(viewer, [{ id: i + 1, cmd: { x, y } }]);
				await vi.advanceTimersByTimeAsync(50);
			} else await shape.__smoothCenter(viewer, { x, y });
			expect(actual).toEqual(expected);
		}
		expect(viewer.ws.getTopics().filter(name => name.startsWith(prefix))).toEqual([...held]);
	});

	it('hits the zero-allocation bounds fast path when moving within a cell and preserves exact hysteresis across crossings', async () => {
		const { shape, topic, context, platform } = declare({ cells: true, radius: 100, cell: 256 });
		const player = context('owner');
		await shape.__smoothSync(player);
		const prefix = '__smoothcell:' + topic + '#';
		const subscribedCells = (ws) => ws.getTopics().filter(t => t.startsWith(prefix)).map(t => t.slice(prefix.length)).sort();
		expect(subscribedCells(player.ws)).toEqual(['-1,-1', '-1,0', '0,-1', '0,0', 'all']);

		// Moving inside cell (0,0) and re-reporting nearby centers must hit the O(1) bounds fast path
		// (zero cells.subs.get lookups, zero cell membership writes, zero subscribe/unsubscribe work).
		const rec = _smoothTopics.get(topic);
		const subSpy = vi.spyOn(platform, 'subscribe');
		const unsubSpy = vi.spyOn(platform, 'unsubscribe');
		const membershipWrites = vi.spyOn(rec.cells.subs.get('owner'), 'set');
		const subsGetSpy = vi.spyOn(rec.cells.subs, 'get');
		try {
			await shape.__smoothCommand(player, [{ id: 1, cmd: { x: 20, y: 20 } }]);
			await vi.advanceTimersByTimeAsync(60);
			await shape.__smoothCommand(player, [{ id: 2, cmd: { x: 40, y: 30 } }]);
			await vi.advanceTimersByTimeAsync(60);
			await shape.__smoothCenter(player, { x: 45, y: 35 });
			expect(subSpy).not.toHaveBeenCalled();
			expect(unsubSpy).not.toHaveBeenCalled();
			expect(subsGetSpy).not.toHaveBeenCalled();
			expect(membershipWrites).not.toHaveBeenCalled();
		} finally {
			subSpy.mockRestore();
			unsubSpy.mockRestore();
			subsGetSpy.mockRestore();
			membershipWrites.mockRestore();
		}
		// Clear center override so subsequent own-entity commands drive placement.
		await shape.__smoothCenter(player, null);

		// Cross into (1,0) so want expands to [0..1] x [-1..0]; hysteresis keeps [-1,-1] and [-1,0].
		await shape.__smoothCommand(player, [{ id: 3, cmd: { x: 260, y: 0 } }]);
		await vi.advanceTimersByTimeAsync(60);
		expect(subscribedCells(player.ws)).toEqual(['-1,-1', '-1,0', '0,-1', '0,0', '1,-1', '1,0', 'all']);

		// Stepping back into (0,0) keeps the hysteresis margin with zero subscribe/unsubscribe churn.
		const subBack = vi.spyOn(platform, 'subscribe');
		const unsubBack = vi.spyOn(platform, 'unsubscribe');
		try {
			await shape.__smoothCommand(player, [{ id: 4, cmd: { x: 20, y: 0 } }]);
			await vi.advanceTimersByTimeAsync(60);
			expect(subBack).not.toHaveBeenCalled();
			expect(unsubBack).not.toHaveBeenCalled();
		} finally {
			subBack.mockRestore();
			unsubBack.mockRestore();
		}

		// Moving far right to (520,0) (want=[1..2], keep=[0..3]) drops the -1 column while adding column 2.
		await shape.__smoothCommand(player, [{ id: 5, cmd: { x: 520, y: 0 } }]);
		await vi.advanceTimersByTimeAsync(60);
		expect(subscribedCells(player.ws)).toEqual(['0,-1', '0,0', '1,-1', '1,0', '2,-1', '2,0', 'all']);
	});

	it('rebuilds cell subscriptions on socket takeover and rolls back takeover, same-socket re-sync, and new-joiner placement cleanly', async () => {
		const { shape, topic, platform } = declare({ cells: true, radius: 100, cell: 256 });
		const prefix = '__smoothcell:' + topic + '#';
		const cellTopics = (ws) => ws.getTopics().filter(t => t.startsWith(prefix)).sort();
		const tab1 = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab1' }), platform };
		await shape.__smoothSync(tab1);
		expect(tab1.ws.isSubscribed(prefix + '0,0')).toBe(true);
		expect(tab1.ws.isSubscribed(prefix + 'all')).toBe(true);

		// A replacement socket for the same identity must receive its own full cell subscriptions.
		const tab2 = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab2' }), platform };
		await shape.__smoothSync(tab2);
		expect(tab2.ws.isSubscribed(prefix + '0,0')).toBe(true);
		expect(tab2.ws.isSubscribed(prefix + 'all')).toBe(true);

		const rec = _smoothTopics.get(topic);
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'owner',
			onMessage() {},
			async acquireOwner() { return { epoch: '1', leaseMs: 1000 }; },
			async renewOwner() { return { epoch: '1', leaseMs: 1000 }; },
			async releaseOwner() { return true; },
			requestSync() {},
			sendSyncReply() {},
			relayCommand() {},
			relayBroadcast() {},
			relayAck() {},
			relayLeave() {},
			async readSnapshot() { return null; },
			async writeSnapshot() {}
		};
		rec.owned = true;
		rec.ownerEpoch = '1';
		rec.ownerDeadline = Date.now() + 1000;

		// Case 1: Takeover sync enters _updateCellSubs at a shifted position and loses ownership
		// inside platform.subscribe -> tab3 must end with zero cell topics (no leaked tab2 topics!),
		// while tab2 keeps its topics and subs/bounds remain restored to tab2.
		const priorSubs = new Map(rec.cells.subs.get('player'));
		const priorBounds = { ...rec.cells.bounds.get('player') };
		const priorTab2Topics = cellTopics(tab2.ws);
		rec.authority.get('player').state = { x: 1024, y: 0 }; // shifted far from tab2's (0,0) block
		const origSub = platform.subscribe.bind(platform);
		let subCount = 0;
		const subSpy1 = vi.spyOn(platform, 'subscribe').mockImplementation((ws, t) => {
			const res = origSub(ws, t);
			if (t.startsWith(prefix) && ++subCount === 2) rec.owned = false;
			return res;
		});
		const tab3 = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab3' }), platform };
		try {
			await expect(shape.__smoothSync(tab3)).rejects.toThrow('Smooth owner');
		} finally {
			subSpy1.mockRestore();
		}
		expect(subCount).toBeGreaterThanOrEqual(2);
		expect(cellTopics(tab3.ws)).toEqual([]);
		expect(cellTopics(tab2.ws)).toEqual(priorTab2Topics);
		expect(rec.cells.subs.get('player')).toEqual(priorSubs);
		expect(rec.cells.bounds.get('player')).toEqual(priorBounds);

		// Case 2: Takeover sync throws mid-loop in platform.subscribe -> tab3_err ends with zero
		// cell topics and tab2's subs/bounds stay intact.
		rec.owned = true;
		let throwCount = 0;
		const subSpy2 = vi.spyOn(platform, 'subscribe').mockImplementation((ws, t) => {
			if (t.startsWith(prefix) && ++throwCount === 2) throw new Error('subscribe boom');
			return origSub(ws, t);
		});
		const tab3Err = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab3-err' }), platform };
		try {
			await expect(shape.__smoothSync(tab3Err)).rejects.toThrow('subscribe boom');
		} finally {
			subSpy2.mockRestore();
		}
		expect(throwCount).toBe(2);
		expect(cellTopics(tab3Err.ws)).toEqual([]);
		expect(cellTopics(tab2.ws)).toEqual(priorTab2Topics);
		expect(rec.cells.subs.get('player')).toEqual(priorSubs);
		expect(rec.cells.bounds.get('player')).toEqual(priorBounds);

		// Case 3: Takeover fails before _updateCellSubs replaces cells.subs -> tab3_early must NOT
		// invoke unsubscribe for tab2's cells.
		rec.owned = true;
		rec.cells.centers.set('player', { x: 1e30, y: 0 }); // cellRange rejects before replacing subs
		const tab3Early = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab3-early' }), platform };
		const unsubSpyEarly = vi.spyOn(tab3Early.ws, 'unsubscribe');
		// Expire the lease after the roster check, before placement can replace
		// the previous socket's block. No dependence on snapshot read counts.
		const ensure = rec.authority.ensure.bind(rec.authority);
		const expire = vi.spyOn(rec.authority, 'ensure').mockImplementation((...args) => {
			const entity = ensure(...args);
			rec.owned = false;
			return entity;
		});
		try {
			await expect(shape.__smoothSync(tab3Early)).rejects.toThrow('Smooth owner');
		} finally {
			expire.mockRestore();
			rec.cells.centers.delete('player');
		}
		expect(unsubSpyEarly.mock.calls.filter(([t]) => t.startsWith(prefix))).toEqual([]);
		expect(cellTopics(tab2.ws)).toEqual(priorTab2Topics);
		expect(rec.cells.subs.get('player')).toEqual(priorSubs);
		expect(rec.cells.bounds.get('player')).toEqual(priorBounds);

		// Case 4: Same-socket re-sync at shifted position loses ownership after adding new cells
		// and dropping old cells -> new cells unsubscribed, old cells re-subscribed, bounds restored.
		vi.setSystemTime(Date.now() + 1100);
		rec.owned = true;
		rec.ownerDeadline = Date.now() + 1000;
		let sameSubCount = 0;
		const subSpySame = vi.spyOn(platform, 'subscribe').mockImplementation((ws, t) => {
			const res = origSub(ws, t);
			if (t.startsWith(prefix) && ++sameSubCount === 2) rec.owned = false;
			return res;
		});
		try {
			await expect(shape.__smoothSync(tab2)).rejects.toThrow('Smooth owner');
		} finally {
			subSpySame.mockRestore();
		}
		expect(sameSubCount).toBeGreaterThanOrEqual(2);
		expect(cellTopics(tab2.ws)).toEqual(priorTab2Topics);
		expect(rec.cells.subs.get('player')).toEqual(priorSubs);
		expect(rec.cells.bounds.get('player')).toEqual(priorBounds);

		// Case 5: Brand-new joiner loses ownership during placement -> all cell topics unsubscribed
		// and subs/bounds deleted.
		rec.owned = true;
		let newSubCount = 0;
		const subSpyNew = vi.spyOn(platform, 'subscribe').mockImplementation((ws, t) => {
			const res = origSub(ws, t);
			if (t.startsWith(prefix) && ++newSubCount === 2) rec.owned = false;
			return res;
		});
		const newcomer = { user: { id: 'newcomer' }, ws: mockWs({ id: 'newcomer' }), platform };
		try {
			await expect(shape.__smoothSync(newcomer)).rejects.toThrow('Smooth owner');
		} finally {
			subSpyNew.mockRestore();
		}
		expect(newSubCount).toBeGreaterThanOrEqual(2);
		expect(cellTopics(newcomer.ws)).toEqual([]);
		expect(rec.cells.subs.has('newcomer')).toBe(false);
		expect(rec.cells.bounds.has('newcomer')).toBe(false);
	});

	it('keeps distant cells distinct after cache collisions, coordinate wraparound and eviction', async () => {
		const { shape, topic, context } = declare({ cells: true, radius: 0.1, cell: 1 });
		const owner = context('owner');
		await shape.__smoothSync(owner);
		const prefix = '__smoothcell:' + topic + '#';
		const rec = _smoothTopics.get(topic);

		// 65536 aliases 0 under 16-bit wraparound; both cells must remain strictly distinct.
		const far = context('far-spec');
		await shape.__smoothCenter(far, { x: 65536, y: 0 });
		expect(far.ws.isSubscribed(prefix + '65536,0')).toBe(true);
		expect(far.ws.isSubscribed(prefix + '0,0')).toBe(false);
		expect(owner.ws.isSubscribed(prefix + '0,0')).toBe(true);
		expect(owner.ws.isSubscribed(prefix + '65536,0')).toBe(false);

		// Pan a spectator across > 16,384 distinct cells inside the 16-bit packed window;
		// cells.intern must stay bounded at <= 16,384 and evicted cells must still re-subscribe cleanly.
		const pan = context('panner');
		for (let cx = 0; cx < 17000; cx += 3) {
			await shape.__smoothCenter(pan, { x: cx + 0.5, y: 0.5 });
		}
		for (let cy = 1; cy <= 4; cy++) {
			for (let cx = 0; cx < 12000; cx += 3) {
				await shape.__smoothCenter(pan, { x: cx + 0.5, y: cy + 0.5 });
			}
		}
		expect(rec.cells.intern.size).toBeGreaterThan(0);
		expect(rec.cells.intern.size).toBeLessThanOrEqual(16384);
		// Cells 0 and 12113 share a direct-mapped slot. Retained
		// memberships keep their original coordinates and topics.
		await shape.__smoothCenter(pan, { x: 12113.5, y: 0.5 });
		expect(pan.ws.isSubscribed(prefix + '12113,0')).toBe(true);
		await shape.__smoothCenter(pan, { x: 0.5, y: 0.5 });
		expect(pan.ws.isSubscribed(prefix + '0,0')).toBe(true);
		expect(pan.ws.isSubscribed(prefix + '12113,0')).toBe(false);
	});

	it('scopes join snapshots and broadphase to nearby entities at large grid coordinates', async () => {
		const topic = 'numeric-domain:' + ++sequence;
		const shape = live.smooth({
			topic,
			initial: key => key === 'far' ? { x: 65536 * 256, y: 0 } : key === 'global' ? { global: true } : { x: 0, y: 0 },
			apply: (_s, cmd) => cmd,
			interest: { cells: true, radius: 100, cell: 256, position },
			hitTest: {
				shot: { type: 'ray', origin: (s) => ({ x: s.x, y: s.y }), dir: () => ({ x: 1, y: 0 }), maxDist: 500 },
				hitbox: { shape: 'circle', radius: 16 },
				onHit: () => {}
			}
		});
		const platform = mockPlatform();
		const near = { user: { id: 'near' }, ws: mockWs({ id: 'near' }), platform };
		const far = { user: { id: 'far' }, ws: mockWs({ id: 'far' }), platform };
		const globalEnt = { user: { id: 'global' }, ws: mockWs({ id: 'global' }), platform };

		await shape.__smoothSync(near);
		await shape.__smoothSync(far);
		await shape.__smoothSync(globalEnt);
		// Tick once so entityCell / entityEntry are populated for all entities.
		await shape.__smoothCommand(near, [{ id: 1, cmd: { x: 10, y: 0 } }]);
		await shape.__smoothCommand(far, [{ id: 1, cmd: { x: 65536 * 256 + 10, y: 0 } }]);
		await shape.__smoothCommand(globalEnt, [{ id: 1, cmd: { global: true } }]);
		await vi.advanceTimersByTimeAsync(60);

		// New joiner at (0,0) gets near + own + global, NOT far (despite 65536 mod 65536 === 0).
		const joiner = { user: { id: 'joiner' }, ws: mockWs({ id: 'joiner' }), platform };
		const snap = await shape.__smoothSync(joiner);
		const snapKeys = snap.states.map(s => s.key).sort();
		expect(snapKeys).toEqual(['global', 'joiner', 'near']);

		// The hit-test broadphase reuses this room's bounded work range.
		const rec = _smoothTopics.get(topic);
		const query = vi.spyOn(rec.cells.entityCell, 'keysInRange');
		const candidates = rec.aoi.broadphase(0, 0);
		expect(query.mock.calls[0][1]).toBe(rec.cells.wantRange);
		expect(rec.cells.wantRange.width * rec.cells.wantRange.height).toBeLessThanOrEqual(4 * MAX_CELL_BLOCK);
		query.mockRestore();
		expect(candidates).toContain('near');
		expect(candidates).not.toContain('far');
		expect(candidates).not.toContain('global');
	});

	it('erases reported centers for synced users and pre-sync spectators without affecting others', async () => {
		const { shape, topic, context } = declare({ cells: true, radius: 100, cell: 256 });
		const alice = context('alice');
		const bob = context('bob');
		const spec = context('spec');
		await shape.__smoothSync(alice);
		await shape.__smoothSync(bob);
		await shape.__smoothCommand(alice, [{ id: 1, cmd: { x: 10, y: 20 } }]);
		await shape.__smoothCommand(bob, [{ id: 1, cmd: { x: 30, y: 40 } }]);
		await vi.advanceTimersByTimeAsync(60);
		await shape.__smoothCenter(alice, { x: 10, y: 20 });
		await shape.__smoothCenter(spec, { x: 500, y: 500 });

		const rec = _smoothTopics.get(topic);
		rec.cells.lastPos.set('alice', { x: 10, y: 20 });
		rec.cells.lastPos.set('bob', { x: 30, y: 40 });

		expect(rec.cells.bounds.has('alice')).toBe(true);
		expect(rec.cells.subs.has('alice')).toBe(true);
		expect(rec.cells.centers.has('alice')).toBe(true);
		expect(rec.cells.lastPos.has('alice')).toBe(true);
		expect(rec.cells.entityCell.has('alice')).toBe(true);
		expect(rec.cells.entityEntry.has('alice')).toBe(true);
		expect(rec.cells.bounds.has('spec')).toBe(true);
		expect(rec.cells.subs.has('spec')).toBe(true);
		expect(rec.cells.centers.has('spec')).toBe(true);

		const alicePurged = _purgeSmoothUser(null, 'alice');
		expect(alicePurged).toBeGreaterThanOrEqual(5);
		expect(rec.cells.bounds.has('alice')).toBe(false);
		expect(rec.cells.subs.has('alice')).toBe(false);
		expect(rec.cells.centers.has('alice')).toBe(false);
		expect(rec.cells.lastPos.has('alice')).toBe(false);
		expect(rec.cells.wsIdentity.has(alice.ws)).toBe(false);
		// Live entity's cell routing survives purge so disconnect still publishes 'remove' to peers.
		expect(rec.cells.entityCell.has('alice')).toBe(true);
		const pubSpy = vi.spyOn(alice.platform, 'publish');
		try {
			_drainSmoothOnClose(alice.ws);
			expect(pubSpy.mock.calls.some(([, ev, data]) => ev === 'remove' && data?.key === 'alice')).toBe(true);
		} finally {
			pubSpy.mockRestore();
		}
		expect(rec.cells.entityCell.has('alice')).toBe(false);
		expect(rec.cells.entityEntry.has('alice')).toBe(false);

		// Orphaned entityCell/entityEntry (no live authority entity) is scrubbed directly by _purgeSmoothUser.
		rec.cells.entityCell.set('orphan', '0,0');
		rec.cells.entityEntry.set('orphan', null);
		expect(_purgeSmoothUser(null, 'orphan')).toBe(1);
		expect(rec.cells.entityCell.has('orphan')).toBe(false);
		expect(rec.cells.entityEntry.has('orphan')).toBe(false);

		const erased = await live.forget('spec');
		expect(erased.surfaces.smooth).toBeGreaterThan(0);
		expect(rec.cells.bounds.has('spec')).toBe(false);
		expect(rec.cells.subs.has('spec')).toBe(false);
		expect(rec.cells.centers.has('spec')).toBe(false);
		expect(rec.cells.wsIdentity.has(spec.ws)).toBe(false);
		const returning = context('spec');
		await shape.__smoothSync(returning);
		const prefix = '__smoothcell:' + topic + '#';
		expect(returning.ws.isSubscribed(prefix + '0,0')).toBe(true);
		expect(returning.ws.isSubscribed(prefix + '2,2')).toBe(false);

		// Bob must remain completely intact.
		expect(rec.cells.bounds.get('bob')?.ws).toBe(bob.ws);
		expect(rec.cells.subs.has('bob')).toBe(true);
		expect(rec.cells.lastPos.has('bob')).toBe(true);
		expect(rec.cells.entityCell.has('bob')).toBe(true);
		expect(rec.cells.entityEntry.has('bob')).toBe(true);
	});

	it('releases pre-sync spectator cell bookkeeping on socket close without touching live players or superseding tabs', async () => {
		const { shape, topic, context } = declare({ cells: true, radius: 100, cell: 256 });
		const player = context('player');
		const spec = context('spec');
		await shape.__smoothSync(player);
		await shape.__smoothCenter(spec, { x: 256, y: 256 });

		const rec = _smoothTopics.get(topic);
		expect(rec.cells.bounds.get('spec')?.ws).toBe(spec.ws);
		expect(rec.cells.subs.has('spec')).toBe(true);
		expect(rec.cells.centers.has('spec')).toBe(true);

		_drainSmoothOnClose(spec.ws);
		expect(rec.cells.bounds.has('spec')).toBe(false);
		expect(rec.cells.subs.has('spec')).toBe(false);
		expect(rec.cells.centers.has('spec')).toBe(false);
		expect(rec.cells.wsIdentity.has(spec.ws)).toBe(false);
		expect(rec.cells.bounds.get('player')?.ws).toBe(player.ws);
		const reconnected = context('spec');
		await shape.__smoothSync(reconnected);
		expect(reconnected.ws.isSubscribed('__smoothcell:' + topic + '#0,0')).toBe(true);
		expect(reconnected.ws.isSubscribed('__smoothcell:' + topic + '#1,1')).toBe(false);

		// Supersede player's socket with a newer tab; closing the old tab must not clear the new tab.
		vi.setSystemTime(Date.now() + 1100);
		const playerTab2 = { user: { id: 'player' }, ws: mockWs({ id: 'player-tab2' }), platform: player.platform };
		await shape.__smoothSync(playerTab2);
		expect(rec.cells.bounds.get('player')?.ws).toBe(playerTab2.ws);

		_drainSmoothOnClose(player.ws);
		expect(rec.cells.bounds.get('player')?.ws).toBe(playerTab2.ws);
		expect(rec.cells.subs.has('player')).toBe(true);
	});
});
