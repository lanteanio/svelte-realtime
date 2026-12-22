import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as smoothRuntime from 'svelte-adapter-uws/plugins/smooth';
import {
	live,
	guard,
	handleRpc,
	close,
	__register,
	__registerGuard,
	_setSmoothRuntime,
	_resetSmooth
} from '../src/server.js';
import { _smoothTopics, _purgeSmoothUser } from '../src/server/smooth.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _generateRegistry } from '../src/vite/codegen-registry.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';
import { _loadRegistryDirect } from '../src/vite/hmr.js';
import { createTestEnv } from '../src/testing.js';
import { registry } from '../src/server/state.js';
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
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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
	handleRpc(ws, toArrayBuffer({ rpc: path, id: 'l' + ++_seq, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
	return platform.sent[before]?.data;
}

async function sendOneWay(ws, platform, path, args) {
	handleRpc(ws, toArrayBuffer({ rpc: path, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
}

function declareSmooth(extra = {}) {
	const name = 'smleave' + ++_seq;
	const shape = live.smooth({
		topic: (_ctx, roomId) => 'leave:' + roomId,
		topicArgs: 1,
		tickMs: 20,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		...extra
	});
	__register(name + '/shape/__smooth/sync', shape.__smoothSync, name);
	__register(name + '/shape/__smooth/command', shape.__smoothCommand, name);
	__register(name + '/shape/__smooth/center', shape.__smoothCenter, name);
	__register(name + '/shape/__smooth/action', shape.__smoothAction, name);
	__register(name + '/shape/__smooth/shoot', shape.__smoothShoot, name);
	__register(name + '/shape/__smooth/leave', shape.__smoothLeave, name);
	return { name, shape };
}

describe('live.smooth explicit view leave (unit)', () => {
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
		['onMissing', { onMissing: (s) => ({ x: s.x + 1, y: s.y }) }],
		['interest', { interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) } }],
		['cells', { interest: { cells: true, radius: 500, cell: 256, position: (s) => ({ x: s.x, y: s.y }) } }]
	])('removes entity, unsubscribes room and cells, and calls onEmpty once when all leave while sockets stay open (%s)', async (_mode, extra) => {
		let empties = 0;
		const { name } = declareSmooth({ ...extra, onEmpty: () => { empties++; } });
		const platform = wirePlatform();
		const ann = mockWs({ id: 'ann' });
		const bob = mockWs({ id: 'bob' });
		const annView = uuid(++_seq);
		const bobView = uuid(++_seq);

		expect((await call(ann, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: annView }])).ok).toBe(true);
		expect((await call(bob, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: bobView }])).ok).toBe(true);
		await call(ann, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 10 } }], { __smoothView: annView }]);
		await vi.advanceTimersByTimeAsync(25);

		expect(ann.isSubscribed('__smooth:leave:r1')).toBe(true);
		if (extra.interest?.cells) expect(ann.isSubscribed('__smoothcell:leave:r1#0,0')).toBe(true);

		platform.wirePublished.length = 0;
		// Ann leaves while her socket stays open
		await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['r1', { __smoothView: annView }]);
		const rec = _smoothTopics.get('leave:r1');
		expect(rec.authority.get('ann')).toBeUndefined();
		expect(ann.isSubscribed('__smooth:leave:r1')).toBe(false);
		expect([...ann.getTopics()].filter((t) => t.startsWith('__smoothcell:leave:r1#'))).toEqual([]);
		expect(platform.wirePublished.some((m) => (m.event === 'remove' && m.data?.key === 'ann')
			|| (m.event === 'cell-batch' && m.data?.entries?.some((e) => e.key === 'ann' && e.remove)))).toBe(true);
		expect(empties).toBe(0);

		// Returning later starts from initial
		const annAgain = uuid(++_seq);
		const rejoined = await call(ann, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: annAgain }]);
		expect(rejoined.ok).toBe(true);
		expect(rejoined.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 0, y: 0 });

		// Both leave -> onEmpty fires ONCE although both sockets stay open
		await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['r1', { __smoothView: annAgain }]);
		expect(empties).toBe(0);
		await sendOneWay(bob, platform, name + '/shape/__smooth/leave', ['r1', { __smoothView: bobView }]);
		expect(_smoothTopics.has('leave:r1')).toBe(false);
		expect(empties).toBe(1);
		expect(bob.isSubscribed('__smooth:leave:r1')).toBe(false);
	});

	it.each([1, 100])('shows a user who left and came back without moving to a neighbour in interest mode (%d ms apart)', async (gap) => {
		const { name } = declareSmooth({ interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) } });
		const platform = wirePlatform();
		const ann = mockWs({ id: 'ann' });
		const bob = mockWs({ id: 'bob' });
		const bobSees = () => platform.wireSent.filter((m) => m.ws === bob && m.event === 'update' && m.data.key === 'ann').length;
		await call(bob, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: uuid(++_seq) }]);
		for (let visits = 1; visits <= 3; visits++) {
			const view = uuid(++_seq);
			await call(ann, platform, name + '/shape/__smooth/sync', ['r1', { __smoothView: view }]);
			await vi.advanceTimersByTimeAsync(60);
			expect(bobSees()).toBe(visits);
			await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['r1', { __smoothView: view }]);
			await vi.advanceTimersByTimeAsync(gap);
		}
	});

	it('shows a user who left and came back in the same state on a server that only relays the room', async () => {
		let handlers;
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-back',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			requestSync(wire, key, _origin, corr) {
				handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
			},
			relayLeave() {}
		};
		const { name } = declareSmooth({ interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) } });
		const bob = mockWs({ id: 'bob' });
		await call(bob, platform, name + '/shape/__smooth/sync', ['edge', { __smoothView: uuid(++_seq) }]);
		const wire = '__smooth:leave:edge';
		const still = { x: 5, y: 0 };
		const bobSees = () => platform.wireSent.filter((m) => m.ws === bob && m.event === 'update' && m.data.key === 'ann').length;
		handlers.onBroadcast(wire, 'update', { key: 'ann', data: still }, undefined, 1, 'owner', '1');
		await vi.advanceTimersByTimeAsync(60);
		expect(bobSees()).toBe(1);
		handlers.onBroadcast(wire, 'remove', { key: 'ann' }, undefined, 2, 'owner', '1');
		handlers.onBroadcast(wire, 'update', { key: 'ann', data: still }, undefined, 3, 'owner', '1');
		await vi.advanceTimersByTimeAsync(60);
		expect(bobSees()).toBe(2);
	});

	it('unsubscribes observers from room and cell topics and triggers onEmpty when last observer leaves', async () => {
		let empties = 0;
		const { name } = declareSmooth({
			interest: { cells: true, radius: 200, cell: 256, position: (s) => ({ x: s.x, y: s.y }), observer: () => true },
			onEmpty: () => { empties++; }
		});
		const platform = wirePlatform();
		const obs = mockWs({ id: 'spec' });
		const view = uuid(++_seq);
		expect((await call(obs, platform, name + '/shape/__smooth/sync', ['obs', { __smoothView: view }])).ok).toBe(true);
		await call(obs, platform, name + '/shape/__smooth/center', ['obs', { x: 100, y: 100 }, { __smoothView: view }]);
		expect(obs.isSubscribed('__smooth:leave:obs')).toBe(true);
		expect(obs.isSubscribed('__smoothcell:leave:obs#all')).toBe(true);
		expect(obs.isSubscribed('__smoothcell:leave:obs#0,0')).toBe(true);

		await sendOneWay(obs, platform, name + '/shape/__smooth/leave', ['obs', { __smoothView: view }]);
		expect(obs.isSubscribed('__smooth:leave:obs')).toBe(false);
		expect([...obs.getTopics()].filter((t) => t.startsWith('__smoothcell:leave:obs#'))).toEqual([]);
		expect(_smoothTopics.has('leave:obs')).toBe(false);
		expect(empties).toBe(1);
	});

	it('keeps entity and state when a new view joins before the old view leaves (either order) and when one of two views on a page leaves', async () => {
		const { name } = declareSmooth();
		const platform = wirePlatform();
		const ann = mockWs({ id: 'ann' });
		const v1 = uuid(++_seq);
		const v2 = uuid(++_seq);

		await call(ann, platform, name + '/shape/__smooth/sync', ['remount', { __smoothView: v1 }]);
		await call(ann, platform, name + '/shape/__smooth/command', ['remount', [{ id: 1, cmd: { dx: 12 } }], { __smoothView: v1 }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(_smoothTopics.get('leave:remount').authority.get('ann').state).toEqual({ x: 12, y: 0 });

		// New view joins before old view's leave arrives
		const res = await call(ann, platform, name + '/shape/__smooth/sync', ['remount', { __smoothView: v2 }]);
		expect(res.data.states.find((s) => s.key === 'ann').state).toEqual({ x: 12, y: 0 });
		platform.wirePublished.length = 0;

		// Old view v1 leaves: entity stays, subscription stays, v2 commands still work
		await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['remount', { __smoothView: v1 }]);
		expect(_smoothTopics.get('leave:remount').authority.get('ann').state).toEqual({ x: 12, y: 0 });
		expect(ann.isSubscribed('__smooth:leave:remount')).toBe(true);
		expect(platform.wirePublished.some((m) => m.event === 'remove')).toBe(false);
		await call(ann, platform, name + '/shape/__smooth/command', ['remount', [{ id: 1, cmd: { dx: 3 } }], { __smoothView: v2 }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(_smoothTopics.get('leave:remount').authority.get('ann').state).toEqual({ x: 15, y: 0 });

		// Two views on one page, destroying the NEWER view (v3) while v2 stays open keeps entity and prompts v2
		const v3 = uuid(++_seq);
		await call(ann, platform, name + '/shape/__smooth/sync', ['remount', { __smoothView: v3 }]);
		platform.wireSent.length = 0;
		await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['remount', { __smoothView: v3 }]);
		expect(_smoothTopics.get('leave:remount').authority.get('ann').state).toEqual({ x: 15, y: 0 });
		expect(ann.isSubscribed('__smooth:leave:remount')).toBe(true);
		expect(platform.wireSent.some((m) => m.ws === ann && m.event === 'resync')).toBe(true);
	});

	it('unsubscribes a taken-over tab without touching the owning tab, and hands over when the owning tab leaves', async () => {
		const { name } = declareSmooth();
		const platform = wirePlatform();
		const tab1 = mockWs({ id: 'ann' });
		const tab2 = mockWs({ id: 'ann' });
		const v1 = uuid(++_seq);
		const v2 = uuid(++_seq);

		await call(tab1, platform, name + '/shape/__smooth/sync', ['tabs', { __smoothView: v1 }]);
		await call(tab1, platform, name + '/shape/__smooth/command', ['tabs', [{ id: 1, cmd: { dx: 9 } }], { __smoothView: v1 }]);
		await vi.advanceTimersByTimeAsync(25);
		await call(tab2, platform, name + '/shape/__smooth/sync', ['tabs', { __smoothView: v2 }]);

		// Taken-over tab1 leaves -> tab1 unsubscribes, tab2's entity is untouched
		platform.wirePublished.length = 0;
		await sendOneWay(tab1, platform, name + '/shape/__smooth/leave', ['tabs', { __smoothView: v1 }]);
		expect(tab1.isSubscribed('__smooth:leave:tabs')).toBe(false);
		expect(tab2.isSubscribed('__smooth:leave:tabs')).toBe(true);
		expect(_smoothTopics.get('leave:tabs').authority.get('ann').ws).toBe(tab2);
		expect(_smoothTopics.get('leave:tabs').authority.get('ann').state).toEqual({ x: 9, y: 0 });
		expect(platform.wirePublished.some((m) => m.event === 'remove')).toBe(false);

		// Now open tab3 taking over from tab2, and have controlling tab3 leave -> tab2 receives resync and keeps entity
		const tab3 = mockWs({ id: 'ann' });
		const v3 = uuid(++_seq);
		await call(tab3, platform, name + '/shape/__smooth/sync', ['tabs', { __smoothView: v3 }]);
		platform.wireSent.length = 0;
		await sendOneWay(tab3, platform, name + '/shape/__smooth/leave', ['tabs', { __smoothView: v3 }]);
		expect(tab3.isSubscribed('__smooth:leave:tabs')).toBe(false);
		expect(_smoothTopics.get('leave:tabs').authority.get('ann').state).toEqual({ x: 9, y: 0 });
		expect(platform.wireSent.filter((m) => m.event === 'resync').map((m) => m.ws)).toEqual([tab2]);
	});

	it('does not reset the 5 joins/sec rate limit across join and leave cycles (both empty and populated rooms)', async () => {
		const { name } = declareSmooth();
		const platform = wirePlatform();
		const ws = mockWs({ id: 'flood' });

		// Empty room (onEmpty tears down record after each leave): 5 joins succeed, 6th is RATE_LIMITED
		for (let i = 0; i < 5; i++) {
			const v = uuid(++_seq);
			const res = await call(ws, platform, name + '/shape/__smooth/sync', ['empty-rate', { __smoothView: v }]);
			expect(res.ok).toBe(true);
			await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['empty-rate', { __smoothView: v }]);
			expect(_smoothTopics.has('leave:empty-rate')).toBe(false);
		}
		const sixthEmpty = await call(ws, platform, name + '/shape/__smooth/sync', ['empty-rate', { __smoothView: uuid(++_seq) }]);
		expect(sixthEmpty).toMatchObject({ ok: false, code: 'RATE_LIMITED' });

		// Populated room (peer stays): 5 joins succeed, 6th is RATE_LIMITED
		const peer = mockWs({ id: 'peer' });
		await call(peer, platform, name + '/shape/__smooth/sync', ['pop-rate', { __smoothView: uuid(++_seq) }]);
		for (let i = 0; i < 5; i++) {
			const v = uuid(++_seq);
			const res = await call(ws, platform, name + '/shape/__smooth/sync', ['pop-rate', { __smoothView: v }]);
			expect(res.ok).toBe(true);
			await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['pop-rate', { __smoothView: v }]);
		}
		const sixthPop = await call(ws, platform, name + '/shape/__smooth/sync', ['pop-rate', { __smoothView: uuid(++_seq) }]);
		expect(sixthPop).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
	});

	it('skips the declaration guard on leave so revoked users can still leave, while module _guard still runs', async () => {
		let allowDecl = true;
		let allowModule = true;
		const { name } = declareSmooth({
			guard: () => { if (!allowDecl) throw new Error('revoked'); }
		});
		__registerGuard(name, guard(() => { if (!allowModule) throw new Error('module blocked'); }));
		const platform = wirePlatform();
		const ws = mockWs({ id: 'ann' });
		const view = uuid(++_seq);

		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['guarded', { __smoothView: view }])).ok).toBe(true);

		// Declaration guard now denies access, but leave STILL succeeds
		allowDecl = false;
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['guarded', { __smoothView: view }]);
		expect(_smoothTopics.has('leave:guarded')).toBe(false);
		expect(ws.isSubscribed('__smooth:leave:guarded')).toBe(false);

		// Re-join with both guards open, then block module _guard -> leave is blocked by module _guard
		allowDecl = true;
		const view2 = uuid(++_seq);
		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['guarded', { __smoothView: view2 }])).ok).toBe(true);
		allowModule = false;
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['guarded', { __smoothView: view2 }]);
		expect(_smoothTopics.get('leave:guarded')?.authority.get('ann')).toBeDefined();
	});

	it('prevents an in-flight camera report or async cell subscription from bringing back a left connection', async () => {
		const { name } = declareSmooth({
			interest: { cells: true, radius: 200, cell: 256, position: (s) => ({ x: s.x, y: s.y }), observer: () => true }
		});
		const platform = wirePlatform();
		let releaseCell;
		const baseSub = platform.subscribe.bind(platform);
		let gateNextCell = false;
		platform.subscribe = (ws, topic) => {
			if (gateNextCell && topic.startsWith('__smoothcell:')) {
				gateNextCell = false;
				return new Promise((resolve) => {
					releaseCell = () => { baseSub(ws, topic); resolve(null); };
				});
			}
			return baseSub(ws, topic);
		};
		const ws = mockWs({ id: 'cam' });
		const view = uuid(++_seq);
		await call(ws, platform, name + '/shape/__smooth/sync', ['inflight', { __smoothView: view }]);
		gateNextCell = true;
		// Start async cell subscription from camera report
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/center', args: ['inflight', { x: 1000, y: 1000 }, { __smoothView: view }] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		expect(typeof releaseCell).toBe('function');

		// Leave while camera cell grant is still in flight
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['inflight', { __smoothView: view }]);
		// Now the late cell grant settles -> must NOT leave socket subscribed or recreate state
		releaseCell();
		await vi.advanceTimersByTimeAsync(1);
		expect(ws.isSubscribed('__smooth:leave:inflight')).toBe(false);
		expect([...ws.getTopics()].filter((t) => t.startsWith('__smoothcell:leave:inflight#'))).toEqual([]);
		expect(_smoothTopics.has('leave:inflight')).toBe(false);

		// A subsequent camera report with the old view id is ignored
		await sendOneWay(ws, platform, name + '/shape/__smooth/center', ['inflight', { x: 500, y: 500 }, { __smoothView: view }]);
		expect(_smoothTopics.has('leave:inflight')).toBe(false);
	});

	it('relays leave from a non-owner server, ignores unknown view ids, and stays compatible with old clients and old servers', async () => {
		let handlers;
		const leaves = [];
		const platform = wirePlatform();
		platform.smooth = {
			ownershipVersion: 1,
			instanceId: 'edge-leave',
			acquireOwner: async () => null,
			renewOwner: async () => null,
			releaseOwner() {},
			onMessage(h) { handlers = h; },
			requestSync(wire, key, _origin, corr) {
				handlers.onSyncReply(wire, corr, { ack: 0, states: [{ key, state: { x: 0, y: 0 } }] }, '1');
			},
			relayLeave(wire, key, origin) { leaves.push({ wire, key, origin }); }
		};
		const { name } = declareSmooth();
		const ws = mockWs({ id: 'ann' });
		const view = uuid(++_seq);
		await call(ws, platform, name + '/shape/__smooth/sync', ['edge', { __smoothView: view }]);

		// Unknown view id (e.g. from a previous connection) is ignored
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['edge', { __smoothView: uuid(++_seq) }]);
		expect(leaves).toEqual([]);
		expect(ws.isSubscribed('__smooth:leave:edge')).toBe(true);

		// Real view id relays leave and unsubscribes
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['edge', { __smoothView: view }]);
		expect(leaves).toEqual([{ wire: '__smooth:leave:edge', key: 'ann', origin: 'edge-leave' }]);
		expect(ws.isSubscribed('__smooth:leave:edge')).toBe(false);
		expect(_smoothTopics.has('leave:edge')).toBe(false);

		// Old client (no __smoothView) stays until close; new client calling unregistered __smooth/leave gets no error reply
		const oldWs = mockWs({ id: 'legacy' });
		const oldRes = await call(oldWs, platform, name + '/shape/__smooth/sync', ['legacy-room']);
		expect(oldRes.ok).toBe(true);
		const sentBefore = platform.sent.length;
		await sendOneWay(oldWs, platform, 'unknown-old-server/shape/__smooth/leave', ['legacy-room', { __smoothView: uuid(++_seq) }]);
		expect(platform.sent.length).toBe(sentBefore);
		close(oldWs, { platform });
		expect(_smoothTopics.has('leave:legacy-room')).toBe(false);
	});

	it('wires __smooth/leave in client codegen, typegen, registry codegen, hmr direct loader (plus __smooth/action), and testing helper', async () => {
		const dir = mkdtempSync(resolve(tmpdir(), 'smooth-leave-cg-'));
		try {
			const liveDir = resolve(dir, 'src/live');
			mkdirSync(liveDir, { recursive: true });
			const file = resolve(liveDir, 'board.js');
			writeFileSync(file, `// realtime-allow-public
import { live } from ${JSON.stringify(new URL('../src/server.js', import.meta.url).href)};
export const shape = live.smooth({ topic: (ctx, id) => 'cg:' + id, topicArgs: 1, apply: (s) => s, initial: { x: 0, y: 0 } });
`);
			const clientStub = _generateClientStubs(file, 'board', 'src/live');
			expect(clientStub).toContain('_leave: __rpc("board/shape/__smooth/leave")');

			const regCode = _generateRegistry(liveDir);
			expect(regCode).toContain('board/shape/__smooth/leave');

			const dts = _generateTypeDeclarations(liveDir, 'src/live');
			expect(dts).toContain('_leave:');

			const env = createTestEnv();
			const mod = await import(new URL(`file:///${file.replace(/\\/g, '/')}`).href);
			env.register('board', mod);
			expect(registry.has('board/shape/__smooth/leave')).toBe(true);
			await env.cleanup();

			// Direct HMR loader registers both __smooth/action and __smooth/leave
			const serverMod = await import('../src/server.js');
			await _loadRegistryDirect({
				ssrLoadModule: async (id) => id.endsWith('board.js') ? mod : serverMod
			}, liveDir, 'src/live');
			expect(registry.has('board/shape/__smooth/action')).toBe(true);
			expect(registry.has('board/shape/__smooth/leave')).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each(['the subscription', 'the room lease'])('refuses a first join whose view leaves while it waits for %s', async (waitsFor) => {
		let proceed;
		const platform = wirePlatform();
		if (waitsFor === 'the subscription') {
			platform.subscribe = (ws, topic) => new Promise((resolve) => { proceed = () => { ws.subscribe(topic); resolve(null); }; });
		} else {
			platform.smooth = {
				ownershipVersion: 1,
				instanceId: 'left-early',
				acquireOwner: () => new Promise((resolve) => { proceed = () => resolve({ epoch: '1', leaseMs: 10000 }); }),
				renewOwner: async () => ({ epoch: '1', leaseMs: 10000 }),
				releaseOwner() {},
				onMessage() {},
				relayBroadcast() {},
				relayLeave() {}
			};
		}
		const { name } = declareSmooth();
		const ws = mockWs({ id: 'ann' });
		const view = uuid(++_seq);
		const id = 'r' + ++_seq;
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id, args: ['early', { __smoothView: view }] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['early', { __smoothView: view }]);

		proceed();
		await vi.advanceTimersByTimeAsync(1);
		expect(platform.sent.find((f) => f.event === id)?.data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(platform.wirePublished.some((m) => m.event === 'update')).toBe(false);
		expect(_smoothTopics.has('leave:early')).toBe(false);
		expect(ws.isSubscribed('__smooth:leave:early')).toBe(false);
	});

	it('completes room leave when a replacement view sync fails after the previous view left', async () => {
		let releaseSub;
		const platform = wirePlatform();
		let calls = 0;
		platform.subscribe = (ws, topic) => {
			calls++;
			if (calls === 1) { ws.subscribe(topic); return null; }
			return new Promise((resolve) => { releaseSub = () => resolve('DENIED'); });
		};
		const { name } = declareSmooth();
		const ws = mockWs({ id: 'ann' });
		const v1 = uuid(++_seq);
		const v2 = uuid(++_seq);

		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['race', { __smoothView: v1 }])).ok).toBe(true);
		const rec = _smoothTopics.get('leave:race');
		expect(rec.authority.get('ann')).toBeDefined();

		// Start a second view sync that suspends during subscribe admission
		const req2 = 'r' + ++_seq;
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: req2, args: ['race', { __smoothView: v2 }] }), platform);
		await Promise.resolve();

		// v1 leaves while v2 is still uncommitted: room stays alive for pending v2,
		// and uncommitted v2 is NOT promoted into rec.views
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['race', { __smoothView: v1 }]);
		expect(rec.authority.get('ann')).toBeDefined();
		expect(rec.views.has(ws)).toBe(false);

		// v2's admission fails -> finally finishes leaving the room cleanly
		releaseSub();
		await vi.advanceTimersByTimeAsync(1);
		const res2 = platform.sent.find((f) => f.event === req2)?.data;
		expect(res2?.ok).toBe(false);
		expect(_smoothTopics.has('leave:race')).toBe(false);
		expect(ws.isSubscribed('__smooth:leave:race')).toBe(false);
	});

	it('keeps a view open when an overlapping sync for the same view fails after a sibling sync committed', async () => {
		const platform = wirePlatform();
		let releaseFirst;
		let calls = 0;
		platform.subscribe = (ws, topic) => {
			calls++;
			if (calls === 1) return new Promise((resolve) => { releaseFirst = () => resolve('DENIED'); });
			ws.subscribe(topic);
			return null;
		};
		const { name } = declareSmooth();
		const ws = mockWs({ id: 'ann' });
		const v1 = uuid(++_seq);

		const reqA = 'r' + ++_seq;
		const reqB = 'r' + ++_seq;
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: reqA, args: ['overlap', { __smoothView: v1 }] }), platform);
		await Promise.resolve();
		handleRpc(ws, toArrayBuffer({ rpc: name + '/shape/__smooth/sync', id: reqB, args: ['overlap', { __smoothView: v1 }] }), platform);
		await vi.advanceTimersByTimeAsync(1);
		expect(platform.sent.find((f) => f.event === reqB)?.data?.ok).toBe(true);

		releaseFirst();
		await vi.advanceTimersByTimeAsync(1);
		expect(platform.sent.find((f) => f.event === reqA)?.data?.ok).toBe(false);

		// v1 must still be registered so explicit leave tears down the room
		expect(_smoothTopics.get('leave:overlap').authority.get('ann')).toBeDefined();
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['overlap', { __smoothView: v1 }]);
		expect(_smoothTopics.has('leave:overlap')).toBe(false);
		expect(ws.isSubscribed('__smooth:leave:overlap')).toBe(false);
	});

	it('resets lastAckedId when the newer of two views on one socket leaves and the older view resyncs', async () => {
		const platform = wirePlatform();
		const { name } = declareSmooth();
		const ws = mockWs({ id: 'ann' });
		const v1 = uuid(++_seq);
		const v2 = uuid(++_seq);

		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['two-ack', { __smoothView: v1 }])).ok).toBe(true);
		expect((await call(ws, platform, name + '/shape/__smooth/sync', ['two-ack', { __smoothView: v2 }])).ok).toBe(true);
		const rec = _smoothTopics.get('leave:two-ack');

		// v2 advances lastAckedId to 50
		await call(ws, platform, name + '/shape/__smooth/command', ['two-ack', [{ id: 50, cmd: { dx: 10 } }], { __smoothView: v2 }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(rec.authority.get('ann').lastAckedId).toBe(50);
		expect(rec.authority.get('ann').state).toEqual({ x: 10, y: 0 });

		// v2 leaves -> rec.views entry cleared (not pre-promoted to v1) and resync sent
		const wireBefore = platform.wireSent.length;
		await sendOneWay(ws, platform, name + '/shape/__smooth/leave', ['two-ack', { __smoothView: v2 }]);
		expect(rec.views.has(ws)).toBe(false);
		expect(platform.wireSent.slice(wireBefore).some((f) => f.ws === ws && f.event === 'resync')).toBe(true);

		// Pre-resync command from v1 is ignored until v1 resyncs
		await call(ws, platform, name + '/shape/__smooth/command', ['two-ack', [{ id: 1, cmd: { dx: 99 } }], { __smoothView: v1 }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(rec.authority.get('ann').state).toEqual({ x: 10, y: 0 });

		// v1 resyncs -> lastAckedId resets so v1's command id 1 (<= 50) is accepted
		const resync = await call(ws, platform, name + '/shape/__smooth/sync', ['two-ack', { __smoothView: v1 }]);
		expect(resync.ok).toBe(true);
		expect(resync.data.ack).toBe(0);
		await call(ws, platform, name + '/shape/__smooth/command', ['two-ack', [{ id: 1, cmd: { dx: 7 } }], { __smoothView: v1 }]);
		await vi.advanceTimersByTimeAsync(25);
		expect(rec.authority.get('ann').state).toEqual({ x: 17, y: 0 });
	});

	it('prunes expired syncRate on leave and purges left users on live.forget', async () => {
		const platform = wirePlatform();
		const { name } = declareSmooth();
		const bob = mockWs({ id: 'bob' });
		const guest1 = mockWs({ id: 'guest-expired' });
		const guest2 = mockWs({ id: 'guest-forged' });
		const vBob = uuid(++_seq);
		const v1 = uuid(++_seq);
		const v2 = uuid(++_seq);

		await call(bob, platform, name + '/shape/__smooth/sync', ['rate-clean', { __smoothView: vBob }]);
		await call(guest1, platform, name + '/shape/__smooth/sync', ['rate-clean', { __smoothView: v1 }]);
		await call(guest2, platform, name + '/shape/__smooth/sync', ['rate-clean', { __smoothView: v2 }]);
		const rec = _smoothTopics.get('leave:rate-clean');
		expect(rec.syncRate.has('guest-expired')).toBe(true);
		expect(rec.syncRate.has('guest-forged')).toBe(true);

		// guest2 leaves within 1s -> stays in syncRate for flood protection,
		// then _purgeSmoothUser (live.forget) erases it even though guest2 is no longer in registry
		await sendOneWay(guest2, platform, name + '/shape/__smooth/leave', ['rate-clean', { __smoothView: v2 }]);
		expect(rec.registry.has('guest-forged')).toBe(false);
		expect(rec.syncRate.has('guest-forged')).toBe(true);
		expect(_purgeSmoothUser(null, 'guest-forged')).toBeGreaterThanOrEqual(1);
		expect(rec.syncRate.has('guest-forged')).toBe(false);

		// guest1 leaves after the 1s window has expired (normal 5s browser leave) -> pruned immediately
		await vi.advanceTimersByTimeAsync(5000);
		await sendOneWay(guest1, platform, name + '/shape/__smooth/leave', ['rate-clean', { __smoothView: v1 }]);
		expect(rec.syncRate.has('guest-expired')).toBe(false);
	});

	it('does not reset an unexpired sync rate limit when a subsequent sync fails before admission', async () => {
		let denyNext = false;
		const platform = wirePlatform();
		platform.subscribe = (ws, topic) => {
			if (denyNext) { denyNext = false; return 'DENIED'; }
			ws.subscribe(topic);
			return null;
		};
		const { name } = declareSmooth();
		const bob = mockWs({ id: 'bob' });
		const ann = mockWs({ id: 'ann' });

		// Keep room populated via Bob
		expect((await call(bob, platform, name + '/shape/__smooth/sync', ['no-bypass', { __smoothView: uuid(++_seq) }])).ok).toBe(true);

		// Ann burns all 5 syncs in the 1s window with join+leave cycles
		for (let i = 0; i < 5; i++) {
			const v = uuid(++_seq);
			expect((await call(ann, platform, name + '/shape/__smooth/sync', ['no-bypass', { __smoothView: v }])).ok).toBe(true);
			await sendOneWay(ann, platform, name + '/shape/__smooth/leave', ['no-bypass', { __smoothView: v }]);
		}

		// A denied subscribe fails before _smoothSyncAdmit; it MUST NOT wipe Ann's rate-limit counter
		denyNext = true;
		const denied = await call(ann, platform, name + '/shape/__smooth/sync', ['no-bypass', { __smoothView: uuid(++_seq) }]);
		expect(denied.ok).toBe(false);

		// Next allowed subscribe must still hit RATE_LIMITED
		const blocked = await call(ann, platform, name + '/shape/__smooth/sync', ['no-bypass', { __smoothView: uuid(++_seq) }]);
		expect(blocked.ok).toBe(false);
		expect(blocked.code).toBe('RATE_LIMITED');
	});
});

describe('live.smooth explicit view leave against real adapter sockets', () => {
	let server;
	const sockets = [];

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
		await server?.close();
		_resetSmooth();
		_setSmoothRuntime(null);
	});

	it.each([
		['plain', {}],
		['onMissing', { onMissing: (s) => ({ x: s.x + 1, y: s.y }) }],
		['interest', { interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) } }],
		['cells', { interest: { cells: true, radius: 500, cell: 256, position: (s) => ({ x: s.x, y: s.y }) } }]
	])('stops all room frames to the leaving browser and fires onEmpty once all leave (%s)', async (mode, extra) => {
		_setSmoothRuntime(smoothRuntime);
		let empties = 0;
		const declName = 'realLeave' + ++_seq;
		const shape = live.smooth({
			topic: (_ctx, room) => 'rl:' + mode + ':' + room,
			topicArgs: 1,
			tickMs: 20,
			initial: { x: 0, y: 0 },
			apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y }),
			...extra,
			onEmpty: () => { empties++; }
		});
		for (const op of ['Sync', 'Command', 'Center', 'Action', 'Shoot', 'Leave']) {
			__register(declName + '/shape/__smooth/' + op.toLowerCase(), shape['__smooth' + op], declName);
		}
		server = await createTestServer({
			handler: {
				upgrade(req) {
					const url = new URL(req.url, 'http://localhost');
					return { id: url.searchParams.get('id') || 'guest' };
				},
				message(ws, ctx) {
					if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
				},
				close(ws, ctx) { close(ws, ctx); }
			}
		});
		const connect = async (id) => {
			const ws = new WebSocket(server.wsUrl + '?id=' + id);
			const frames = [];
			ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
			sockets.push(ws);
			await new Promise((resolve, reject) => {
				ws.addEventListener('open', resolve, { once: true });
				ws.addEventListener('error', reject, { once: true });
			});
			const rpc = async (op, args) => {
				const reqId = 'r-' + ++_seq;
				ws.send(JSON.stringify({ rpc: declName + '/shape/__smooth/' + op, id: reqId, args }));
				await until(() => frames.some((f) => f.topic === '__rpc' && f.event === reqId));
				return frames.find((f) => f.topic === '__rpc' && f.event === reqId).data;
			};
			const leave = (room, view) => {
				ws.send(JSON.stringify({ rpc: declName + '/shape/__smooth/leave', args: [room, { __smoothView: view }] }));
			};
			return { ws, frames, rpc, leave };
		};

		const ann = await connect('ann');
		const bob = await connect('bob');
		const annView = crypto.randomUUID();
		const bobView = crypto.randomUUID();

		expect((await ann.rpc('sync', ['r1', { __smoothView: annView }])).ok).toBe(true);
		expect((await bob.rpc('sync', ['r1', { __smoothView: bobView }])).ok).toBe(true);
		await ann.rpc('command', ['r1', [{ id: 1, cmd: { dx: 10 } }], { __smoothView: annView }]);
		await until(() => bob.frames.some((f) => (f.event === 'update' && f.data?.key === 'ann')
			|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann'))));

		const bobBeforeLeave = bob.frames.length;
		ann.leave('r1', annView);
		await until(() => bob.frames.slice(bobBeforeLeave).some((f) => (f.event === 'remove' && f.data?.key === 'ann')
			|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann' && e.remove))));

		// After Ann left, Bob keeps moving -> Ann's open socket receives ZERO frames for the room
		const annFramesAfterLeave = ann.frames.length;
		for (let i = 1; i <= 5; i++) {
			await bob.rpc('command', ['r1', [{ id: i, cmd: { dx: 2 } }], { __smoothView: bobView }]);
			await sleep(25);
		}
		await sleep(60);
		const annRoomFrames = ann.frames.slice(annFramesAfterLeave).filter((f) => f.topic?.startsWith('__smooth'));
		expect(annRoomFrames).toEqual([]);
		expect(empties).toBe(0);

		// Bob also leaves while both sockets remain open -> onEmpty runs once
		bob.leave('r1', bobView);
		await until(() => empties === 1);
		expect(ann.ws.readyState).toBe(WebSocket.OPEN);
		expect(bob.ws.readyState).toBe(WebSocket.OPEN);
	}, 15000);
});

describe.skipIf(!process.env.REDIS_URL)('live.smooth explicit view leave across two real Redis servers', () => {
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
		return { child, url: ready.url, inspect };
	}

	async function connectClient(url, id) {
		const ws = new WebSocket(url + '?id=' + id);
		const frames = [];
		const view = crypto.randomUUID();
		ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
		sockets.push(ws);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', reject, { once: true });
		});
		const rpc = async (op, args) => {
			const reqId = 'r-' + ++_seq;
			ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/' + op, id: reqId, args }));
			await until(() => frames.some((f) => f.topic === '__rpc' && f.event === reqId));
			return frames.find((f) => f.topic === '__rpc' && f.event === reqId).data;
		};
		const leave = (room) => {
			ws.send(JSON.stringify({ rpc: 'board/shape/__smooth/leave', args: [room, { __smoothView: view }] }));
		};
		return { ws, frames, view, rpc, leave };
	}

	it.each([
		['plain', { mode: 'plain' }],
		['onMissing', { mode: 'plain', onMissing: true }],
		['interest', { mode: 'interest' }],
		['cells', { mode: 'cells' }],
		['observer', { mode: 'cells', observer: 'ann' }]
	])('removes entity, stops frames on non-owner edge, and triggers onEmpty on both servers (%s)', async (room, extra) => {
		const keyPrefix = 'rt-lv-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ':';
		const topicPrefix = 'lv-' + ++_seq;
		const fullTopic = topicPrefix + ':' + room;
		const common = { redisUrl: process.env.REDIS_URL, keyPrefix, topicPrefix, tickMs: 20, ...extra };
		const owner = await spawnWorker(common);
		const edge = await spawnWorker(common);

		// Bob joins on owner (acquires Redis lease); Ann joins on non-owner edge
		const bob = await connectClient(owner.url, 'bob');
		expect((await bob.rpc('sync', [room, { __smoothView: bob.view }])).ok).toBe(true);
		await until(async () => (await owner.inspect(fullTopic)).owned);

		const ann = await connectClient(edge.url, 'ann');
		expect((await ann.rpc('sync', [room, { __smoothView: ann.view }])).ok).toBe(true);
		if (extra.observer === 'ann') {
			await ann.rpc('center', [room, { x: 0, y: 0 }, { __smoothView: ann.view }]);
			await bob.rpc('command', [room, [{ id: 1, cmd: { dx: 1 } }], { __smoothView: bob.view }]);
			await until(() => ann.frames.some((f) => (f.event === 'update' && f.data?.key === 'bob')
				|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'bob'))));
		} else {
			await ann.rpc('command', [room, [{ id: 1, cmd: { dx: 10 } }], { __smoothView: ann.view }]);
			await until(() => bob.frames.some((f) => (f.event === 'update' && f.data?.key === 'ann')
				|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann'))));
		}

		// Ann leaves on the non-owner edge while her socket stays open
		const bobBefore = bob.frames.length;
		ann.leave(room);
		if (extra.observer !== 'ann') {
			await until(() => bob.frames.slice(bobBefore).some((f) => (f.event === 'remove' && f.data?.key === 'ann')
				|| (f.event === 'cell-batch' && f.data?.entries?.some((e) => e.key === 'ann' && e.remove))));
		}
		await until(async () => !(await edge.inspect(fullTopic)).hasTopic);
		// Flush Ann's TCP socket stream so any pre-leave frame is delivered before snapshotting
		await ann.rpc('center', [room, { x: 0, y: 0 }, { __smoothView: ann.view }]);

		// Bob moves several times: Ann's open socket receives ZERO room frames
		const annAfter = ann.frames.length;
		const cmdStart = extra.observer === 'ann' ? 2 : 1;
		for (let i = cmdStart; i < cmdStart + 5; i++) {
			await bob.rpc('command', [room, [{ id: i, cmd: { dx: 3 } }], { __smoothView: bob.view }]);
			await sleep(25);
		}
		await sleep(80);
		expect(ann.frames.slice(annAfter).filter((f) => f.topic?.startsWith('__smooth'))).toEqual([]);

		// Bob leaves on owner -> onEmpty fires on both servers while both sockets stay open
		bob.leave(room);
		await until(async () => !(await owner.inspect(fullTopic)).hasTopic);
		const ownerInfo = await owner.inspect(fullTopic);
		const edgeInfo = await edge.inspect(fullTopic);
		expect(ownerInfo.empties).toEqual([fullTopic]);
		expect(edgeInfo.empties).toEqual([fullTopic]);
		expect(ann.ws.readyState).toBe(WebSocket.OPEN);
		expect(bob.ws.readyState).toBe(WebSocket.OPEN);
	}, 20000);
});
