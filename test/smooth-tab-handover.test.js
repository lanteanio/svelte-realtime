import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as smoothRuntime from 'svelte-adapter-uws/plugins/smooth';
import {
	live,
	handleRpc,
	close,
	__register,
	_setSmoothRuntime,
	_resetSmooth
} from '../src/server.js';
import { _smoothTopics, _purgeSmoothUser } from '../src/server/smooth.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

const textEncoder = new TextEncoder();
const toArrayBuffer = (obj) => textEncoder.encode(JSON.stringify(obj)).buffer;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, timeoutMs = 6000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
		await sleep(10);
	}
}

let _seq = 0;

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

async function call(ws, platform, path, args) {
	const before = platform.sent.length;
	handleRpc(ws, toArrayBuffer({ rpc: path, id: 'h' + ++_seq, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
	return platform.sent[before]?.data;
}

function declareSmooth(extra = {}) {
	const name = 'handover' + ++_seq;
	const shape = live.smooth({
		topic: (_ctx, roomId) => 'handover:' + roomId,
		topicArgs: 1,
		tickMs: 20,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		...extra
	});
	__register(name + '/shape/__smooth/sync', shape.__smoothSync, name);
	__register(name + '/shape/__smooth/command', shape.__smoothCommand, name);
	__register(name + '/shape/__smooth/center', shape.__smoothCenter, name);
	return { name, shape };
}

describe('live.smooth multi-tab handover (unit)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
		_setSmoothRuntime(smoothRuntime);
	});
	afterEach(() => {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
		vi.useRealTimers();
	});

	it.each([
		['plain', {}],
		['interest', { interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) } }],
		['cells', { interest: { cells: true, radius: 500, cell: 256, position: (s) => ({ x: s.x, y: s.y }) } }]
	])('keeps entity state and prompts older tab to resync when newer tab closes (%s)', async (_mode, extra) => {
		const { name } = declareSmooth(extra);
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		const bob = mockWs({ id: 'bob' });

		await call(bob, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: '11111111-1111-4111-8111-111111111111' }]);
		await call(tab1, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: '22222222-2222-4222-8222-222222222222' }]);
		// Ann walks 20 steps on tab1
		await call(tab1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 20 } }], { __smoothView: '22222222-2222-4222-8222-222222222222' }]);
		await vi.advanceTimersByTimeAsync(25);
		const rec = _smoothTopics.get('handover:r1');
		expect(rec.authority.get('ann').state).toEqual({ x: 20, y: 0 });

		// Second tab opens and takes over
		const tab2Sync = await call(tab2, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: '33333333-3333-4333-8333-333333333333' }]);
		expect(tab2Sync.ok).toBe(true);
		expect(tab2Sync.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0 });

		platform.wirePublished.length = 0;
		platform.wireSent.length = 0;

		// Second tab closes: entity stays alive and tab1 receives resync (not bob)
		close(tab2, { platform });
		expect(rec.authority.get('ann').state).toEqual({ x: 20, y: 0 });
		expect(platform.wirePublished.some((m) => m.event === 'remove' && m.data?.key === 'ann')).toBe(false);
		expect(platform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([tab1]);

		// Commands before tab1 rejoins are refused
		await call(tab1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: { dx: 5 } }], { __smoothView: '22222222-2222-4222-8222-222222222222' }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(rec.authority.get('ann').state).toEqual({ x: 20, y: 0 });

		// Tab1 answers resync and takes over with kept state
		const rejoin = await call(tab1, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: '22222222-2222-4222-8222-222222222222' }]);
		expect(rejoin.ok).toBe(true);
		expect(rejoin.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0 });
		expect(rec.handovers).toBeNull();
		expect(rec.standby).toBeNull();

		// Past 5 s the entity is still alive
		await vi.advanceTimersByTimeAsync(6000);
		expect(rec.authority.get('ann').state).toEqual({ x: 20, y: 0 });

		// Next command from tab1 counts from 20 -> 25
		await call(tab1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 3, cmd: { dx: 5 } }], { __smoothView: '22222222-2222-4222-8222-222222222222' }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(rec.authority.get('ann').state).toEqual({ x: 25, y: 0 });

		// Tab1 also receives Bob's updates again
		platform.wirePublished.length = 0;
		platform.wireSent.length = 0;
		await call(bob, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 7 } }], { __smoothView: '11111111-1111-4111-8111-111111111111' }]);
		await vi.advanceTimersByTimeAsync(25);
		const bobMoved = platform.wirePublished.some((m) => m.data?.key === 'bob' && m.data?.data?.x === 7)
			|| platform.wireSent.some((m) => m.ws === tab1 && m.event === 'update' && m.data?.key === 'bob' && m.data?.data?.x === 7);
		expect(bobMoved).toBe(true);
	});

	it('removes the entity after 5 s if no older tab rejoins, and immediately for a single tab', async () => {
		let empties = 0;
		const { name } = declareSmooth({ onEmpty: () => { empties++; } });
		const platform = wirePlatform();

		// Single tab: removed immediately on close
		const solo = mockWs({ id: 'solo' });
		await call(solo, platform, name + '/shape/__smooth/sync', ['single']);
		close(solo, { platform });
		expect(_smoothTopics.has('handover:single')).toBe(false);
		expect(empties).toBe(1);

		// Two tabs: older never rejoins -> removed at 5000 ms
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['timeout']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['timeout']);
		platform.wirePublished.length = 0;

		close(tab2, { platform });
		await vi.advanceTimersByTimeAsync(4999);
		expect(_smoothTopics.get('handover:timeout')?.authority.get('ann')).toBeDefined();
		expect(platform.wirePublished.some((m) => m.event === 'remove' && m.data?.key === 'ann')).toBe(false);

		await vi.advanceTimersByTimeAsync(1);
		expect(platform.wirePublished.some((m) => m.event === 'remove' && m.data?.key === 'ann')).toBe(true);
		expect(_smoothTopics.has('handover:timeout')).toBe(false);
		expect(empties).toBe(2);
	});

	it.each(['newer-first', 'older-first'])('removes entity immediately with no leaked timer or record when both tabs close (%s)', async (order) => {
		let empties = 0;
		const { name } = declareSmooth({ onEmpty: () => { empties++; } });
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['both']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['both']);
		platform.wirePublished.length = 0;

		if (order === 'newer-first') {
			close(tab2, { platform });
			expect(_smoothTopics.get('handover:both')?.handovers?.size).toBe(1);
			close(tab1, { platform });
		} else {
			close(tab1, { platform });
			expect(_smoothTopics.get('handover:both')?.standby).toBeNull();
			close(tab2, { platform });
		}
		// Immediately cleaned up without waiting 5 s
		expect(_smoothTopics.has('handover:both')).toBe(false);
		expect(platform.wirePublished.some((m) => m.event === 'remove' && m.data?.key === 'ann')).toBe(true);
		expect(empties).toBe(1);
		await vi.advanceTimersByTimeAsync(6000);
		expect(empties).toBe(1);
	});

	it('delays relayLeave on a non-owner with an older local tab until timeout or both tabs close', async () => {
		let handlers;
		const leaves = [];
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-1',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			requestSync(wire, key, _origin, corr) {
				handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 20, y: 0 } }] }, '1');
			},
			relayCommand() {},
			relayLeave(wire, key, origin) { leaves.push({ wire, key, origin }); }
		};
		const { name } = declareSmooth();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['edge']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['edge']);
		platform.wireSent.length = 0;

		close(tab2, { platform });
		expect(leaves).toEqual([]);
		expect(_smoothTopics.has('handover:edge')).toBe(true);
		expect(platform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([tab1]);

		// If tab1 does not rejoin within 5 s, relayLeave fires and record is dropped
		await vi.advanceTimersByTimeAsync(5000);
		expect(leaves).toEqual([{ wire: '__smooth:handover:edge', key: 'ann', origin: 'edge-1' }]);
		expect(_smoothTopics.has('handover:edge')).toBe(false);

		// When both tabs close together on a non-owner, relayLeave fires immediately
		leaves.length = 0;
		const a = mockWs({ id: 'ann' });
		const b = mockWs({ id: 'ann' });
		await call(a, platform, name + '/shape/__smooth/sync', ['edge2']);
		await call(b, platform, name + '/shape/__smooth/sync', ['edge2']);
		close(b, { platform });
		expect(leaves).toEqual([]);
		close(a, { platform });
		expect(leaves).toEqual([{ wire: '__smooth:handover:edge2', key: 'ann', origin: 'edge-1' }]);
		expect(_smoothTopics.has('handover:edge2')).toBe(false);
	});

	it('prompts the older tab again each second until it rejoins', async () => {
		const { name } = declareSmooth();
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['again']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['again']);
		const prompts = () => platform.wireSent.filter((m) => m.event === 'resync' && m.ws === tab1).length;
		close(tab2, { platform });
		expect(prompts()).toBe(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(prompts()).toBe(3);

		expect((await call(tab1, platform, name + '/shape/__smooth/sync', ['again'])).ok).toBe(true);
		await vi.advanceTimersByTimeAsync(6000);
		expect(prompts()).toBe(3);
		expect(_smoothTopics.get('handover:again').authority.get('ann')?.ws).toBe(tab1);
	});

	it('gives the kept entity to a join whose reply was lost, and survives a coordinator that throws', async () => {
		let handlers;
		const relayBroadcast = vi.fn();
		const sendSyncReply = vi.fn();
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'owner-4',
			acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			sendSyncReply,
			relayBroadcast,
			relayAck() {}
		};
		const { name } = declareSmooth({ initial: { x: 7, y: 0 } });
		const bob = mockWs({ id: 'bob' });
		await call(bob, platform, name + '/shape/__smooth/sync', ['retry']);
		const wire = '__smooth:handover:retry';
		handlers.onSync(wire, 'ann', 'edge-1', 'edge-1:1');
		handlers.onSync(wire, 'ann', 'edge-2', 'edge-2:1');
		handlers.onCommand(wire, 'ann', 'edge-2', [{ id: 1, cmd: { dx: 13 } }]);
		await vi.advanceTimersByTimeAsync(25);

		relayBroadcast.mockImplementation((_wire, event) => { if (event === 'resync') throw new Error('Redis is away'); });
		handlers.onLeave(wire, 'ann', 'edge-2');
		await vi.advanceTimersByTimeAsync(1500);
		const rec = _smoothTopics.get('handover:retry');
		expect(relayBroadcast.mock.calls.filter((c) => c[1] === 'resync')).toHaveLength(2);
		expect(rec.handovers.size).toBe(1);

		sendSyncReply.mockClear();
		handlers.onSync(wire, 'ann', 'edge-1', 'edge-1:1');
		expect(sendSyncReply).toHaveBeenCalledTimes(1);
		expect(sendSyncReply.mock.calls[0][3].states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0 });
		expect(rec.authority.get('ann').ws.originInstance).toBe('edge-1');
		expect(rec.handovers).toBe(null);
	});

	it('preserves first tab when a failed second-tab join on a non-owner sends onLeave to the owner', async () => {
		let handlers;
		const relayed = [];
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'owner-1',
			acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			sendSyncReply() {},
			relayBroadcast(wire, event, data, exclude, seq, epoch) {
				relayed.push({ wire, event, data, exclude, seq, epoch });
			},
			relayAck() {}
		};
		const { name } = declareSmooth();
		const tab1 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['failover']);
		await call(tab1, platform, name + '/shape/__smooth/command', ['failover', [{ id: 1, cmd: { dx: 15 } }]]);
		await vi.advanceTimersByTimeAsync(25);
		expect(_smoothTopics.get('handover:failover').authority.get('ann').state).toEqual({ x: 15, y: 0 });

		// Remote tab2 on edge-2 syncs on owner (stealing entity), then fails on edge-2 and sends onLeave
		handlers.onSync('__smooth:handover:failover', 'ann', 'edge-2', 'edge-2:1');
		platform.wireSent.length = 0;
		relayed.length = 0;
		handlers.onLeave('__smooth:handover:failover', 'ann', 'edge-2');

		expect(_smoothTopics.get('handover:failover').authority.get('ann').state).toEqual({ x: 15, y: 0 });
		expect(relayed.some((r) => r.event === 'remove')).toBe(false);
		expect(platform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([tab1]);

		const rejoined = await call(tab1, platform, name + '/shape/__smooth/sync', ['failover']);
		expect(rejoined.ok).toBe(true);
		expect(rejoined.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 15, y: 0 });
	});

	it('runs the documented bounded Map + onTick + initial state-persistence pattern across reconnects', async () => {
		const MAX_SAVED = 10000;
		const saved = new Map();
		const spawn = () => ({ x: 0, y: 0, score: 0 });
		const { name } = declareSmooth({
			apply: (state, cmd) => ({ ...state, x: state.x + (cmd.dx || 0), score: state.score + (cmd.points || 0) }),
			initial: (key) => saved.get(key) ?? spawn(key),
			onTick(world) {
				for (const { key, state } of world.catalog()) {
					saved.delete(key);
					saved.set(key, state);
					if (saved.size > MAX_SAVED) saved.delete(saved.keys().next().value);
				}
			}
		});
		const platform = wirePlatform();
		const ws1 = mockWs({ id: 'ann' });
		await call(ws1, platform, name + '/shape/__smooth/sync', ['persist']);
		await call(ws1, platform, name + '/shape/__smooth/command', ['persist', [{ id: 1, cmd: { dx: 20, points: 50 } }]]);
		await vi.advanceTimersByTimeAsync(25);
		close(ws1, { platform });
		expect(_smoothTopics.has('handover:persist')).toBe(false);

		// Reconnecting with a fresh socket restores the saved state via initial(key)
		const ws2 = mockWs({ id: 'ann' });
		const res = await call(ws2, platform, name + '/shape/__smooth/sync', ['persist']);
		expect(res.ok).toBe(true);
		expect(res.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0, score: 50 });
	});

	it('strips remote surrogates from standby on demotion so an empty demoted record is forgotten', async () => {
		let handlers;
		let allowRenew = true;
		let empties = 0;
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'owner-1',
			acquireOwner: async () => ({ epoch: '1', leaseMs: 1000 }),
			renewOwner: async () => allowRenew ? ({ epoch: '1', leaseMs: 1000 }) : null,
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			sendSyncReply() {},
			relayBroadcast() {},
			relayAck() {}
		};
		const { name } = declareSmooth({ onEmpty: () => { empties++; } });
		const local = mockWs({ id: 'seed' });
		await call(local, platform, name + '/shape/__smooth/sync', ['demote']);
		// Two remote tabs join -> surrogate(edge-1) goes to standby, surrogate(edge-2) owns entity
		handlers.onSync('__smooth:handover:demote', 'ann', 'edge-1', 'edge-1:1');
		handlers.onSync('__smooth:handover:demote', 'ann', 'edge-2', 'edge-2:1');
		close(local, { platform });
		const rec = _smoothTopics.get('handover:demote');
		expect(rec.standby.get('ann').size).toBe(1);

		// Lease expires -> _smoothDemote strips remote surrogates and forgets the empty record
		allowRenew = false;
		await vi.advanceTimersByTimeAsync(1100);
		expect(_smoothTopics.has('handover:demote')).toBe(false);
		expect(empties).toBe(1);
	});

	it('finishes active handovers cleanly during live.forget (_purgeSmoothUser) on owner and non-owner', async () => {
		let empties = 0;
		const { name } = declareSmooth({ onEmpty: () => { empties++; } });
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['purge']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['purge']);
		platform.wirePublished.length = 0;

		close(tab2, { platform });
		expect(_smoothTopics.get('handover:purge')?.handovers?.size).toBe(1);

		const removed = _purgeSmoothUser(null, 'ann');
		expect(removed).toBeGreaterThan(0);
		expect(platform.wirePublished.some((m) => m.event === 'remove' && m.data?.key === 'ann')).toBe(true);
		expect(_smoothTopics.has('handover:purge')).toBe(false);
		expect(empties).toBe(1);

		// Non-owner localEdge handover also flushes relayLeave on purge
		let handlers;
		const leaves = [];
		const edgePlatform = wirePlatform();
		edgePlatform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-purge',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			requestSync(wire, key, _origin, corr) {
				handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
			},
			relayLeave(wire, key, origin) { leaves.push({ wire, key, origin }); }
		};
		const e1 = mockWs({ id: 'ann' });
		const e2 = mockWs({ id: 'ann' });
		await call(e1, edgePlatform, name + '/shape/__smooth/sync', ['purge-edge']);
		await call(e2, edgePlatform, name + '/shape/__smooth/sync', ['purge-edge']);
		close(e2, { platform: edgePlatform });
		expect(leaves).toEqual([]);
		_purgeSmoothUser(null, 'ann');
		expect(leaves).toEqual([{ wire: '__smooth:handover:purge-edge', key: 'ann', origin: 'edge-purge' }]);
		expect(_smoothTopics.has('handover:purge-edge')).toBe(false);
	});

	it('cancels handovers and clears standby when world.remove removes an entity during handover', async () => {
		let shouldRemove = false;
		let empties = 0;
		const { name } = declareSmooth({
			onTick(world) {
				if (shouldRemove) {
					shouldRemove = false;
					world.remove('ann');
				}
				return true;
			},
			onEmpty: () => { empties++; }
		});
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, platform, name + '/shape/__smooth/sync', ['wrem']);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['wrem']);
		close(tab2, { platform });
		expect(_smoothTopics.get('handover:wrem')?.handovers?.size).toBe(1);

		shouldRemove = true;
		await vi.advanceTimersByTimeAsync(25);
		expect(_smoothTopics.has('handover:wrem')).toBe(false);
		expect(empties).toBe(1);
	});

	it('does not steal ownership from an active third tab on another server when a dispossessed tab closes', async () => {
		// Case A: owner holds tab1 & tab2, edge-1 takes over with tab3, then dispossessed tab2 closes on owner
		let ownerHandlers;
		const ownerPlatform = wirePlatform();
		ownerPlatform.smooth = {
			ownershipVersion: 1,
			instanceId: 'owner-3',
			acquireOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
			releaseOwner() {},
			onMessage(h) { ownerHandlers = h; },
			sendSyncReply() {},
			relayBroadcast() {},
			relayAck() {}
		};
		const { name } = declareSmooth();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		await call(tab1, ownerPlatform, name + '/shape/__smooth/sync', ['three-a']);
		await call(tab2, ownerPlatform, name + '/shape/__smooth/sync', ['three-a']);
		ownerHandlers.onSync('__smooth:handover:three-a', 'ann', 'edge-1', 'edge-1:1');
		ownerPlatform.wireSent.length = 0;

		close(tab2, { platform: ownerPlatform });
		// tab1 must NOT receive resync while tab3 on edge-1 owns the entity
		expect(ownerPlatform.wireSent.filter((m) => m.event === 'resync')).toEqual([]);
		expect(_smoothTopics.get('handover:three-a').standby.get('ann').has(tab1)).toBe(true);

		// When tab3 on edge-1 later leaves, tab1 IS still in standby and receives resync
		ownerHandlers.onLeave('__smooth:handover:three-a', 'ann', 'edge-1');
		expect(ownerPlatform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([tab1]);

		// Case B: edge-1 holds tab1 & tab2, receives __displaced because tab3 joined elsewhere, then tab2 closes on edge-1
		let edgeHandlers;
		const edgeLeaves = [];
		const edgePlatform = wirePlatform();
		edgePlatform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-3',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { edgeHandlers = h; },
			requestSync(wire, key, _origin, corr) {
				edgeHandlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
			},
			relayLeave(wire, key, origin) { edgeLeaves.push({ wire, key, origin }); }
		};
		const e1 = mockWs({ id: 'ann' });
		const e2 = mockWs({ id: 'ann' });
		await call(e1, edgePlatform, name + '/shape/__smooth/sync', ['three-b']);
		await call(e2, edgePlatform, name + '/shape/__smooth/sync', ['three-b']);
		edgeHandlers.onBroadcast('__smooth:handover:three-b', '__displaced', { key: 'ann', origin: 'edge-3' }, undefined, 1, 'owner-3', '1');
		edgePlatform.wireSent.length = 0;

		close(e2, { platform: edgePlatform });
		// e1 must NOT receive resync and relayLeave must NOT fire while e1 is still open
		expect(edgePlatform.wireSent.filter((m) => m.event === 'resync')).toEqual([]);
		expect(edgeLeaves).toEqual([]);
		// When owner later relays resync (tab3 closed), e1 receives it
		edgeHandlers.onBroadcast('__smooth:handover:three-b', 'resync', { key: 'ann' }, undefined, 2, 'owner-3', '1');
		expect(edgePlatform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([e1]);
		// When e1 also closes, relayLeave fires immediately and room is forgotten
		close(e1, { platform: edgePlatform });
		expect(edgeLeaves).toEqual([{ wire: '__smooth:handover:three-b', key: 'ann', origin: 'edge-3' }]);
		expect(_smoothTopics.has('handover:three-b')).toBe(false);
	});

	it('preserves earlier observer tabs when a third observer tab joins in cells mode', async () => {
		const { name } = declareSmooth({
			interest: { cells: true, radius: 200, cell: 256, position: (s) => ({ x: s.x, y: s.y }), observer: () => true }
		});
		const platform = wirePlatform();
		const obs1 = mockWs({ id: 'spec' });
		const obs2 = mockWs({ id: 'spec' });
		const obs3 = mockWs({ id: 'spec' });
		await call(obs1, platform, name + '/shape/__smooth/sync', ['obs3']);
		await call(obs2, platform, name + '/shape/__smooth/sync', ['obs3']);
		await call(obs3, platform, name + '/shape/__smooth/sync', ['obs3']);
		const rec = _smoothTopics.get('handover:obs3');
		expect(rec.standby.get('spec').has(obs1)).toBe(true);
		expect(rec.standby.get('spec').has(obs2)).toBe(true);

		platform.wireSent.length = 0;
		close(obs3, { platform });
		expect(platform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual(expect.arrayContaining([obs1, obs2]));
	});

	it('cancels an active localEdge handover when __displaced arrives and clears displaced on new requestSync', async () => {
		let edgeHandlers;
		let holdReply = null;
		const edgeLeaves = [];
		const edgePlatform = wirePlatform();
		edgePlatform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-disp',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { edgeHandlers = h; },
			requestSync(wire, key, _origin, corr) {
				if (holdReply === 'hold') {
					holdReply = () => edgeHandlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
					return;
				}
				edgeHandlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
			},
			relayLeave(wire, key, origin) { edgeLeaves.push({ wire, key, origin }); }
		};
		const { name } = declareSmooth();
		const e1 = mockWs({ id: 'ann' });
		const e2 = mockWs({ id: 'ann' });
		await call(e1, edgePlatform, name + '/shape/__smooth/sync', ['disp-cancel']);
		await call(e2, edgePlatform, name + '/shape/__smooth/sync', ['disp-cancel']);

		// e2 closes -> starts 5 s localEdge handover
		close(e2, { platform: edgePlatform });
		const rec = _smoothTopics.get('handover:disp-cancel');
		expect(rec.handovers?.has('ann')).toBe(true);

		// Before e1 resyncs, tab3 joins elsewhere and __displaced arrives -> cancels localEdge handover
		edgeHandlers.onBroadcast('__smooth:handover:disp-cancel', '__displaced', { key: 'ann', origin: 'edge-disp' }, undefined, 1, 'owner-1', '1');
		expect(rec.handovers).toBeNull();
		expect(rec.displaced?.has('ann')).toBe(true);
		await vi.advanceTimersByTimeAsync(6000);
		// e1 stays in standby and no premature relayLeave fired
		expect(edgeLeaves).toEqual([]);
		expect(rec.standby?.get('ann')?.has(e1)).toBe(true);

		// A new tab4 starts requestSync on this edge (clearing displaced) and closes before committing -> triggers handover for e1
		holdReply = 'hold';
		const e4 = mockWs({ id: 'ann' });
		handleRpc(e4, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: 'h' + ++_seq, args: ['disp-cancel'] }), edgePlatform);
		await vi.advanceTimersByTimeAsync(1);
		expect(rec.displaced).toBeNull();
		edgePlatform.wireSent.length = 0;
		close(e4, { platform: edgePlatform });
		expect(edgePlatform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([e1]);
		expect(rec.handovers?.has('ann')).toBe(true);
	});
});

describe.skipIf(!process.env.REDIS_URL)('live.smooth multi-tab handover across two real Redis servers', () => {
	const workerPath = fileURLToPath(new URL('./helpers/smooth-redis-worker.js', import.meta.url));
	const children = [];
	const sockets = [];
	let msgSeq = 0;

	afterEach(async () => {
		for (const ws of sockets.splice(0)) {
			if (ws.readyState !== WebSocket.CLOSED) {
				await new Promise((resolve) => {
					const t = setTimeout(resolve, 1000);
					ws.addEventListener('close', () => { clearTimeout(t); resolve(); }, { once: true });
					ws.close();
				});
			}
		}
		for (const child of children.splice(0)) {
			await new Promise((resolve) => {
				if (!child.connected) return resolve();
				const t = setTimeout(() => { child.kill(); resolve(); }, 3000);
				child.once('exit', () => { clearTimeout(t); resolve(); });
				child.send({ type: 'stop' });
			});
		}
	});

	async function spawnWorker(cfg) {
		const child = fork(workerPath, [JSON.stringify(cfg)], { stdio: 'inherit' });
		children.push(child);
		const ready = await new Promise((resolve, reject) => {
			child.once('message', (m) => m.type === 'ready' ? resolve(m) : reject(new Error('Unexpected worker message')));
			child.once('exit', (code) => reject(new Error('Worker exited early: ' + code)));
		});
		const inspect = (topic, key) => new Promise((resolve) => {
			const id = ++msgSeq;
			const onMsg = (m) => {
				if (m.type === 'inspected' && m.id === id) {
					child.off('message', onMsg);
					resolve(m);
				}
			};
			child.on('message', onMsg);
			child.send({ type: 'inspect', id, topic, key });
		});
		return { child, url: ready.url, instanceId: ready.instanceId, inspect };
	}

	async function connectClient(url, userId, autoResync = true) {
		const ws = new WebSocket(url + '?id=' + encodeURIComponent(userId));
		const frames = [];
		const viewId = crypto.randomUUID();
		let currentRoom = null;
		const resyncReplies = [];
		ws.addEventListener('message', ({ data }) => {
			if (typeof data !== 'string') return;
			const parsed = JSON.parse(data);
			frames.push(parsed);
			if (autoResync && parsed.event === 'resync' && typeof parsed.topic === 'string' && currentRoom !== null) {
				const id = 'resync-' + ++_seq;
				ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/sync', id, args: [currentRoom, { __smoothView: viewId }] }));
				resyncReplies.push(id);
			}
		});
		sockets.push(ws);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', reject, { once: true });
		});
		const rpc = async (op, args) => {
			if (op === 'sync') currentRoom = args[0];
			const id = 'c-' + ++_seq;
			ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/' + op, id, args }));
			await until(() => frames.some((f) => f.topic === '__rpc' && f.event === id));
			return frames.find((f) => f.topic === '__rpc' && f.event === id).data;
		};
		const closeWs = () => new Promise((resolve) => {
			if (ws.readyState === WebSocket.CLOSED) return resolve();
			ws.addEventListener('close', resolve, { once: true });
			ws.close();
		});
		return { ws, frames, viewId, resyncReplies, rpc, close: closeWs };
	}

	it.each([
		['both-on-edge-plain', 'edge', 'edge', 'plain'],
		['tab1-owner-tab2-edge-plain', 'owner', 'edge', 'plain'],
		['tab1-edge-tab2-owner-plain', 'edge', 'owner', 'plain'],
		['both-on-edge-interest', 'edge', 'edge', 'interest'],
		['tab1-edge-tab2-owner-cells', 'edge', 'owner', 'cells']
	])('keeps entity and transfers ownership without removal across two servers (%s)', async (room, tab1Role, tab2Role, mode) => {
		const keyPrefix = 'rt-ho-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ':';
		const topicPrefix = 'ho-' + ++_seq;
		const fullTopic = topicPrefix + ':' + room;
		const common = { redisUrl: process.env.REDIS_URL, keyPrefix, topicPrefix, mode, tickMs: 20 };
		const owner = await spawnWorker(common);
		const edge = await spawnWorker(common);

		// Bob joins on owner first so owner holds the Redis lease
		const bob = await connectClient(owner.url, 'bob');
		expect((await bob.rpc('sync', [room, { __smoothView: bob.viewId }])).ok).toBe(true);
		await until(async () => (await owner.inspect(fullTopic)).owned);

		const pickUrl = (role) => role === 'owner' ? owner.url : edge.url;
		const tab1 = await connectClient(pickUrl(tab1Role), 'ann');
		expect((await tab1.rpc('sync', [room, { __smoothView: tab1.viewId }])).ok).toBe(true);

		// Move Ann to x = 20 on tab1
		await tab1.rpc('command', [room, [{ id: 1, cmd: { dx: 20 } }], { __smoothView: tab1.viewId }]);
		await until(() => bob.frames.some((f) => f.event === 'update' && f.data?.key === 'ann' && f.data?.data?.x === 20)
			|| bob.frames.some((f) => f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann' && e.data?.x === 20)));

		// Second tab joins and takes ownership
		const tab2 = await connectClient(pickUrl(tab2Role), 'ann');
		const tab2Join = await tab2.rpc('sync', [room, { __smoothView: tab2.viewId }]);
		expect(tab2Join.ok).toBe(true);
		expect(tab2Join.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0 });

		const bobBefore = bob.frames.length;
		// Close tab2 -> tab1 receives resync and takes over without Bob ever seeing remove
		await tab2.close();
		await until(() => tab1.resyncReplies.length > 0
			&& tab1.frames.some((f) => f.topic === '__rpc' && f.event === tab1.resyncReplies[0] && f.data?.ok));
		const resyncReply = tab1.frames.find((f) => f.topic === '__rpc' && f.event === tab1.resyncReplies[0]).data;
		expect(resyncReply.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 20, y: 0 });

		// Next command from tab1 counts from kept state 20 -> 25
		await tab1.rpc('command', [room, [{ id: 2, cmd: { dx: 5 } }], { __smoothView: tab1.viewId }]);
		await until(() => bob.frames.slice(bobBefore).some((f) => f.event === 'update' && f.data?.key === 'ann' && f.data?.data?.x === 25)
			|| bob.frames.slice(bobBefore).some((f) => f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann' && e.data?.x === 25)));

		// Bob never saw Ann removed
		const removesAnn = (f) => (f.event === 'remove' && f.data?.key === 'ann')
			|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann' && e.remove));
		expect(bob.frames.slice(bobBefore).filter(removesAnn)).toEqual([]);

		// Tab1 also receives Bob's updates
		const tab1Before = tab1.frames.length;
		await bob.rpc('command', [room, [{ id: 1, cmd: { dx: 9 } }], { __smoothView: bob.viewId }]);
		await until(() => tab1.frames.slice(tab1Before).some((f) => f.event === 'update' && f.data?.key === 'bob' && f.data?.data?.x === 9)
			|| tab1.frames.slice(tab1Before).some((f) => f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'bob' && e.data?.x === 9)));

		const ownerState = await owner.inspect(fullTopic, 'ann');
		expect(ownerState.entityState).toEqual({ x: 25, y: 0 });
		expect(ownerState.handoversSize).toBe(0);

		// What somebody who comes now gets, on each server
		const annOnBoth = async () => {
			const seen = [];
			for (const { url } of [owner, edge]) {
				const late = await connectClient(url, 'late');
				const { data } = await late.rpc('sync', [room, { __smoothView: late.viewId }]);
				seen.push(data.states.find((s) => s.key === 'ann')?.state);
				await late.close();
			}
			return seen;
		};
		expect(await annOnBoth()).toEqual([{ x: 25, y: 0 }, { x: 25, y: 0 }]);

		// The last tab takes the entity with it
		await tab1.close();
		await until(() => bob.frames.slice(bobBefore).some(removesAnn));
		expect(await annOnBoth()).toEqual([undefined, undefined]);
	}, 20000);
});
