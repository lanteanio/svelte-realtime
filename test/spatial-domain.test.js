import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as spatial from '../src/server/spatial.js';
import { createInterestState } from '../src/server/interest.js';
import { live, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const huge = 1e30;
const { createSpatialIndex, cellRange, MAX_CELL_BLOCK } = spatial;
const position = state => state.global ? null : { x: state.x, y: state.y };

// A regression must fail within a fixed number of probes even if a guard is
// removed: do not let an absolute-coordinate loop stall the test worker.
function indexedQuery(index, x, y, radius, positions, always = []) {
	const get = Map.prototype.get;
	let probes = 0;
	const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
		if (++probes > positions.length + 1) throw new Error('spatial query exceeded its entity work bound');
		return get.call(this, key);
	});
	try { return [...index.cullIndexed(x, y, radius, positions, positions.length, always)]; }
	finally { spy.mockRestore(); }
}

async function cellWork(run, limit = 256) {
	const add = Set.prototype.add;
	let probes = 0;
	const spy = vi.spyOn(Set.prototype, 'add').mockImplementation(function (key) {
		if (++probes > limit) throw new Error('cell placement exceeded its work bound');
		return add.call(this, key);
	});
	try { return await run(); }
	finally { spy.mockRestore(); }
}

describe('finite spatial numeric domain', () => {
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
			{ x, y: 2 }, { x: 0, y: 10 }, { x: 0, y: 20 }, { x: 0, y: 30 }, null
		];
		index.build(positions, positions.length);
		expect(indexedQuery(index, x, 0, 1, positions, [8]).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 8]);
	});

	it.each([256, Number.MIN_VALUE])('falls back to a bounded exact cull for an enormous center with cell %s', cell => {
		const index = createSpatialIndex({ cell });
		const positions = [{ x: huge, y: 0 }, { x: 0, y: 0 }, null];
		index.build(positions, positions.length);
		expect(indexedQuery(index, huge, 0, 100, positions, [2])).toEqual([2, 0]);
	});

	it('does not turn overflowing squared distances into in-range entities', () => {
		const index = createSpatialIndex();
		const positions = [
			{ x: Number.MAX_VALUE, y: 0 }, { x: -Number.MAX_VALUE, y: 0 },
			{ x: 0, y: 0 }, { x: 0, y: Number.MAX_VALUE }
		];
		index.build(positions, positions.length);
		expect(indexedQuery(index, Number.MAX_VALUE, 0, Number.MAX_VALUE, positions)).toEqual([0, 2]);
		expect([...index.cullDirect(Number.MAX_VALUE, 0, Number.MAX_VALUE, positions, positions.length, [])]).toEqual([0, 2]);
	});

	it('does not turn underflowing squared distances into in-range entities', () => {
		const index = createSpatialIndex({ cell: Number.MIN_VALUE });
		const positions = [{ x: 0, y: 0 }, { x: Number.MIN_VALUE, y: 0 }, { x: 2 * Number.MIN_VALUE, y: 0 }, { x: Number.MIN_VALUE, y: Number.MIN_VALUE }];
		index.build(positions, positions.length);
		expect(indexedQuery(index, 0, 0, Number.MIN_VALUE, positions)).toEqual([0, 1]);
		expect([...index.cullDirect(0, 0, Number.MIN_VALUE, positions, positions.length, [])]).toEqual([0, 1]);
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
		const get = Map.prototype.get;
		let probes = 0;
		const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (key) {
			if (++probes > 10000) throw new Error('interest exceeded its catalog work bound');
			return get.call(this, key);
		});
		let visible, candidates;
		try {
			visible = [...state.compute(catalog, ['viewer'], 0).get('viewer')].sort();
			candidates = state.candidatesAt(huge, 0, 100).sort();
		} finally { spy.mockRestore(); }
		expect(visible).toEqual(['near', 'viewer']);
		expect(candidates).toEqual(['near', 'viewer']);
	});
});

describe('smooth spatial placement through the declared handlers', () => {
	let sequence = 0;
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
	function declare(interest = {}, initial = key => key === 'spectator' ? { global: true } : { x: 0, y: 0 }) {
		const topic = 'numeric-domain:' + ++sequence;
		const shape = live.smooth({ topic, initial, apply: (_state, command) => command, interest: { radius: 100, cell: 256, position, ...interest } });
		const platform = mockPlatform();
		const context = id => ({ user: { id }, ws: mockWs({ id }), platform });
		return { shape, topic, context, platform };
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
		const { shape, context } = declare({ cells: true, radius: 30, cell: 1 });
		const owner = context('owner');
		await shape.__smoothSync(owner);
		expect(owner.ws.getTopics().filter(topic => topic.startsWith('__smoothcell:'))).toHaveLength(61 * 61 + 1);
	});

	it('preserves a pre-sync spectator view when an unsafe report arrives', async () => {
		const { shape, topic, context } = declare({ cells: true, centerPolicy: 'own-entity' });
		await shape.__smoothSync(context('owner'));
		const spectator = context('spectator');
		await cellWork(() => shape.__smoothCenter(spectator, { x: 10000, y: 10000 }));
		const before = spectator.ws.getTopics().sort();
		expect(before).toContain('__smoothcell:' + topic + '#39,39');
		await cellWork(() => shape.__smoothCenter(spectator, { x: huge, y: 0 }));
		expect(spectator.ws.getTopics().sort()).toEqual(before);
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual({ x: 10000, y: 10000 });
	});

	it('validates the hysteresis endpoints even when the desired block is safe', async () => {
		const { shape, topic, context } = declare({ cells: true, radius: 0.1, cell: 1 });
		await shape.__smoothSync(context('owner'));
		const spectator = context('spectator');
		const safe = { x: Number.MAX_SAFE_INTEGER - 2, y: 0 };
		await cellWork(() => shape.__smoothCenter(spectator, safe));
		const before = spectator.ws.getTopics().sort();
		expect(before).toContain('__smoothcell:' + topic + '#' + safe.x + ',0');
		await cellWork(() => shape.__smoothCenter(spectator, { x: Number.MAX_SAFE_INTEGER, y: 0 }));
		expect(spectator.ws.getTopics().sort()).toEqual(before);
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual(safe);
	});

	it('validates a custom policy result after clamping and keeps the own-entity gate', async () => {
		let clamp = { x: 500, y: 0 };
		const { shape, topic, context } = declare({ cells: true, centerPolicy: () => clamp });
		await shape.__smoothSync(context('owner'));
		const spectator = context('spectator');
		await cellWork(() => shape.__smoothCenter(spectator, { x: huge, y: 0 }));
		expect(spectator.ws.isSubscribed('__smoothcell:' + topic + '#1,0')).toBe(true);
		clamp = { x: huge, y: 0 };
		await cellWork(() => shape.__smoothCenter(spectator, { x: 0, y: 0 }));
		expect(_smoothTopics.get(topic).cells.centers.get('spectator')).toEqual({ x: 500, y: 0 });

		const own = declare({ cells: true, centerPolicy: 'own-entity' });
		const player = own.context('owner');
		await own.shape.__smoothSync(player);
		await own.shape.__smoothCenter(player, { x: 10000, y: 10000 });
		expect(player.ws.isSubscribed('__smoothcell:' + own.topic + '#0,0')).toBe(true);
		expect(player.ws.isSubscribed('__smoothcell:' + own.topic + '#39,39')).toBe(false);
	});

	it('keeps the ordinary subscriber gate ahead of custom center policies', async () => {
		const policy = vi.fn(() => ({ x: 0, y: 0 }));
		const { shape, context } = declare({ centerPolicy: policy });
		await shape.__smoothSync(context('owner'));
		await shape.__smoothCenter(context('outsider'), { x: huge, y: 0 });
		expect(policy).not.toHaveBeenCalled();
	});

	it('bounds an unsafe own-entity placement and routes its updates through the always-visible cell', async () => {
		const { shape, context, platform } = declare({ cells: true }, { x: huge, y: 0 });
		const owner = context('owner');
		const snapshot = await cellWork(() => shape.__smoothSync(owner));
		expect(snapshot.states).toEqual([{ key: 'owner', state: { x: huge, y: 0 } }]);
		expect(owner.ws.getTopics().filter(topic => topic.startsWith('__smoothcell:'))).toEqual([]);
		await shape.__smoothCommand(owner, [{ id: 1, cmd: { x: huge, y: 1 } }]);
		await cellWork(() => vi.advanceTimersByTimeAsync(60));
		expect(platform.published.filter(frame => frame.event === 'update').map(frame => [frame.topic.endsWith('#all'), frame.data.key])).toEqual([[true, 'owner']]);
	});

	it('retains out-of-range ownPos on a cluster non-owner so centerPolicy cannot be bypassed', async () => {
		for (const policyMode of ['own-entity', 'custom']) {
			const observed = [];
			const centerPolicy = policyMode === 'own-entity'
				? 'own-entity'
				: (_ctx, _center, ownPos) => { observed.push(ownPos); return false; };
			const { shape, topic, platform } = declare({ cells: true, centerPolicy });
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
			const player = { user: { id: 'player' }, ws: mockWs({ id: 'player' }), platform };
			await cellWork(() => shape.__smoothSync(player));
			expect(_smoothTopics.get(topic).cells.lastPos.get('player')).toEqual({ x: huge, y: 0 });
			expect(player.ws.getTopics().filter(t => t.startsWith('__smoothcell:'))).toEqual([]);

			await cellWork(() => shape.__smoothCenter(player, { x: 0, y: 0 }));
			expect(_smoothTopics.get(topic).cells.centers.has('player')).toBe(false);
			expect(player.ws.isSubscribed('__smoothcell:' + topic + '#0,0')).toBe(false);
			if (policyMode === 'custom') expect(observed).toEqual([{ x: huge, y: 0 }]);
		}
	});
});
