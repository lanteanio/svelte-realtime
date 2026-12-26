// Exercise the installed authority, server scheduler and relay handlers together.
// Advancing RPCs by zero keeps command and idle ticks on a fixed 20 ms grid.
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { live, __register, handleRpc, _resetSmooth, _setSmoothRuntime } from '../src/server.js';
import { _drainSmoothOnClose, _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

// Grouped cell frames (CELL_BATCH_MAX) and room entity ids (createEntityIdRegistry)
// change the frames a cell sends. Tests pin both instead of inheriting them from
// the installed adapter.
const pinned = ({ grouped = false, ids = false } = {}, limit = 256) => ({
	...runtime,
	CELL_BATCH_MAX: grouped ? limit : undefined,
	createEntityIdRegistry: ids ? runtime.createEntityIdRegistry : undefined
});
const capabilities = [false, true].flatMap(grouped =>
	(typeof runtime.createEntityIdRegistry === 'function' ? [false, true] : [false]).map(ids => ({ grouped, ids })));

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(10000);
	setRuntimeEnv({ clock: { monotonic: () => Date.now() } });
	_setSmoothRuntime(pinned());
});

afterEach(() => {
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
	vi.useRealTimers();
});

let sequence = 0;
const initial = key => ({ x: key === 'near' ? 10 : key === 'overflow' ? 70 : 0, y: 0 });
const tick = () => vi.advanceTimersByTimeAsync(20);
const lod = [{ within: 40, rate: 1 }, { within: 100, rate: 4 }];
const hotspot = { nearest: 1, rate: 4 };

function room({ observer = key => key === 'viewer', seed = initial, ...options }, edge = false, broadcastHz) {
	const topic = 'tiers' + ++sequence;
	const platform = mockContractPlatform();
	const shape = live.smooth({
		topic, tickMs: 20, broadcastHz, initial: seed, apply: (state, command) => ({ ...state, ...command }),
		interest: {
			radius: 100, cell: 256, cells: true, position: state => state,
			observer, ...options
		}
	});
	const path = topic + '/shape/__smooth/';
	__register(path + 'sync', shape.__smoothSync, topic);
	__register(path + 'command', shape.__smoothCommand, topic);
	__register(path + 'center', shape.__smoothCenter, topic);
	const viewer = mockWs({ id: 'viewer' });
	const near = mockWs({ id: 'near' });
	const overflow = mockWs({ id: 'overflow' });
	let handlers, seq = 0;
	if (edge) {
		platform.smooth = {
			ownershipVersion: 1, instanceId: 'edge',
			onMessage(h) { handlers = h; },
			async acquireOwner() { return null; },
			async renewOwner() { return null; },
			async releaseOwner() { return true; },
			relayLeave() {},
			relayCommand() {},
			requestSync(wireTopic, key, _origin, correlation) {
				const states = ['near', 'overflow'].map(key => ({ key, state: seed(key) }));
				if (!observer(key)) states.push({ key, state: seed(key) });
				const epoch = platform.smooth.ownershipVersion === 1 ? '1' : undefined;
				Promise.resolve().then(() => handlers.onSyncReply(wireTopic, correlation, { ack: 0, states, t: Date.now() }, epoch));
			}
		};
	}
	async function rpc(ws, action, ...args) {
		const id = 'r' + ++sequence;
		handleRpc(ws, toArrayBuffer({ rpc: path + action, id, args }), platform);
		await vi.advanceTimersByTimeAsync(0);
		const reply = platform.sent.find(frame => frame.event === id)?.data;
		expect(reply).toMatchObject({ ok: true });
		return reply.data;
	}
	function relay(key, state, epoch = '1', exclude) {
		const fence = platform.smooth.ownershipVersion === 1 ? epoch : undefined;
		handlers.onBroadcast('__smooth:' + topic, 'update', { key, data: state }, exclude, ++seq, 'owner' + epoch, fence);
	}
	const sync = ws => rpc(ws, 'sync');
	const command = (ws, id, cmd) => rpc(ws, 'command', [{ id, cmd }]);
	async function start() {
		if (!edge) {
			await sync(near);
			await sync(overflow);
		}
		const reply = await sync(viewer);
		await rpc(viewer, 'center', { x: 0, y: 0 });
		await tick();
		// Relayed changes that come at once would still belong to the first tick.
		if (edge) await tick();
		// Let any budget-limited first sights finish before measuring motion.
		if (options.budget) await vi.advanceTimersByTimeAsync(80);
		platform.sent.length = platform.published.length = 0;
		return reply;
	}
	const cell = '__smoothcell:' + topic + '#0,0';
	function frames(key, shared = false) {
		const updates = shared ? platform.published.filter(f => f.topic === cell) : platform.sent.filter(f => f.ws === viewer);
		return updates.filter(f => f.event === 'update' && f.data.key === key).map(f => f.data.data);
	}
	const center = (ws, x) => rpc(ws, 'center', { x, y: 0 });
	const relayCell = (cell, event, data, epoch = '1') =>
		handlers.onBroadcast('__smoothcell:' + topic + '#' + cell, event, data, undefined, ++seq, 'owner' + epoch, epoch);
	return { platform, topic, cell, viewer, near, overflow, start, sync, command, frames, relay, center, relayCell };
}

// First sight is tick 0. 'overflow' is due on ticks 3 (distance) or 4
// (hotspot), so neither the last moving tick nor the first quiet one is due.
it.each([
	['hotspot', { hotspot }, false],
	['distance', { lod }, false],
	['edge hotspot', { hotspot }, true],
	['edge distance', { lod }, true]
])('paces %s updates and flushes the last off-slot position on idle', async (_, policy, edge) => {
	const { start, near, overflow, command, relay, frames } = room({ perViewer: true, ...policy }, edge);
	await start();
	for (let i = 1; i <= 5; i++) {
		if (edge) {
			relay('near', { x: 10 + i, y: 0 });
			relay('overflow', { x: 70 + i, y: 0 });
		} else {
			await command(near, i, { x: 10 + i });
			await command(overflow, i, { x: 70 + i });
		}
		await tick();
	}
	expect(frames('near').map(s => s.x)).toEqual([11, 12, 13, 14, 15]);
	expect(frames('overflow')).toHaveLength(1);
	expect(frames('overflow')[0].x).toBeLessThan(75);
	await tick();
	// The edge cannot tell a quiet tick from a late one and waits longer.
	if (edge) await tick();
	expect(frames('overflow').at(-1)).toEqual({ x: 75, y: 0 });
	await vi.advanceTimersByTimeAsync(200);
	// The room says each last place once more. On the edge that takes a word from the owner.
	const again = edge ? 0 : 1;
	expect(frames('overflow')).toHaveLength(2 + again);
	expect(frames('near')).toHaveLength(5 + again);
});

it('waits a publication interval before declaring the edge quiet at a reduced broadcast rate', async () => {
	const { start, relay, frames } = room({ perViewer: true, hotspot }, true, 10);
	await start();
	relay('overflow', { x: 71, y: 0 });
	await tick();
	await vi.advanceTimersByTimeAsync(80);
	expect(frames('overflow')).toEqual([]);
	relay('overflow', { x: 72, y: 0 });
	await tick();
	await vi.advanceTimersByTimeAsync(80);
	expect(frames('overflow')).toEqual([]);
	// One and a half intervals, so that a late publication is not taken for the end.
	await vi.advanceTimersByTimeAsync(60);
	expect(frames('overflow')).toEqual([]);
	await tick();
	expect(frames('overflow')).toEqual([{ x: 72, y: 0 }]);
});

it('keeps the existing shared cell delivery for cells with distance bands alone', async () => {
	const { start, cell, viewer, overflow, command, frames } = room({ lod });
	expect((await start()).cells).toBe(1);
	expect(viewer.isSubscribed(cell)).toBe(true);
	for (let i = 1; i <= 4; i++) {
		await command(overflow, i, { x: 70 + i });
		await tick();
	}
	expect(frames('overflow', true).map(state => state.x)).toEqual([71, 72, 73, 74]);
	expect(frames('overflow')).toEqual([]);
});

const sleepKey = state => state.revision;

it.each([false, true])('catches up a stationary sleeper only on entering its shared cell (sync grant=%s)', async immediate => {
	const { platform, topic, viewer, near, overflow, start, command, center, frames } = room({ sleepKey, radius: 2, cell: 10 });
	if (immediate) platform.subscribe = (ws, topic) => { ws.subscribe(topic); return null; };
	await start();
	const topic50 = '__smoothcell:' + topic + '#50,0';
	const state = { x: 505, y: 0, revision: 1 };
	await command(overflow, 1, state);
	await tick();
	await command(overflow, 2, { ...state, sample: 2 });
	await tick();
	expect(viewer.isSubscribed(topic50)).toBe(false);
	expect(frames('overflow')).toEqual([]);
	platform.published.length = 0;
	await center(viewer, 505);
	expect(viewer.isSubscribed(topic50)).toBe(true);
	expect(frames('overflow')).toEqual([{ ...state, sample: 2 }]);
	expect(platform.sent.filter(m => m.topic === topic50).map(m => m.ws)).toEqual([viewer]);
	await center(viewer, 503);
	await center(viewer, 510);
	for (let i = 3; i <= 6; i++) {
		await command(overflow, i, { ...state, sample: i });
		await tick();
	}
	expect(frames('overflow')).toHaveLength(1);
	expect(platform.published.filter(m => m.topic === topic50)).toEqual([]);
	await command(near, 1, { x: 505 });
	await tick();
	expect(platform.sent.filter(m => m.ws === near && m.topic === topic50 && m.data.key === 'overflow')
		.map(m => m.data.data.sample)).toEqual([6]);
	await center(viewer, 0);
	expect(viewer.isSubscribed(topic50)).toBe(false);
	// The client still holds the equivalent state from its first visit.
	await center(viewer, 505);
	expect(frames('overflow')).toHaveLength(1);
	await center(viewer, 0);
	await command(overflow, 7, { revision: 2 });
	await tick();
	await center(viewer, 505);
	expect(frames('overflow').map(s => s.revision)).toEqual([1, 2]);
	await center(viewer, 0);
	await command(overflow, 8, { revision: null });
	await tick();
	await center(viewer, 505);
	expect(frames('overflow')).toHaveLength(2);
});

it.each(['sync', 'immediate', 'delayed'])('delivers a concurrent sleep transition once during a follow (%s admission)', async admission => {
	const { platform, topic, near, overflow, start, command } = room({ sleepKey, radius: 2, cell: 10 });
	await start();
	const cell = '__smoothcell:' + topic + '#50,0';
	if (admission === 'sync') platform.subscribe = (ws, name) => { ws.subscribe(name); return null; };
	if (admission === 'delayed') platform.checkSubscribe = async () => null;
	const received = [];
	const publish = platform.publish;
	platform.publish = (topic, event, data, options) => {
		if (topic === cell && near.isSubscribed(cell)) {
			const entries = event === 'cell-batch' ? data.entries : event === 'update' ? [data] : [];
			for (const entry of entries) if (entry.key === 'overflow') received.push(entry.data);
		}
		return publish(topic, event, data, options);
	};
	await command(near, 1, { x: 505 });
	await command(overflow, 1, { x: 505, revision: 1 });
	await tick();
	expect(near.isSubscribed(cell)).toBe(true);
	for (const m of platform.sent) {
		if (m.ws === near && m.topic === cell && m.event === 'update' && m.data.key === 'overflow') received.push(m.data.data);
	}
	expect(received).toEqual([{ x: 505, y: 0, revision: 1 }]);
});

it.each([false, true])('restores a sleeper after a same-socket sync inside the hysteresis margin (edge=%s)', async edge => {
	const { topic, viewer, start, sync, center, frames } = room({
		radius: 2, cell: 10, sleepKey: state => state.x === 70 ? 1 : null
	}, edge);
	await start();
	const cell = '__smoothcell:' + topic + '#7,0';
	await center(viewer, 75);
	expect(frames('overflow')).toEqual([initial('overflow')]);
	await center(viewer, 85);
	expect(viewer.isSubscribed(cell)).toBe(true);
	const fresh = await sync(viewer);
	expect(fresh.states.map(entry => entry.key)).not.toContain('overflow');
	expect(viewer.isSubscribed(cell)).toBe(false);
	await center(viewer, 75);
	expect((await sync(viewer)).states.find(entry => entry.key === 'overflow')?.state).toEqual(initial('overflow'));
	expect(viewer.isSubscribed(cell)).toBe(true);
	await center(viewer, 74);
	expect(frames('overflow')).toEqual([initial('overflow'), initial('overflow')]);
});

it('waits for the entire camera placement before sending a sleeping cell', async () => {
	const { platform, topic, viewer, overflow, start, command, center, frames } = room({ sleepKey, radius: 2, cell: 10 });
	await start();
	await command(overflow, 1, { x: 505, revision: 1 });
	await tick();
	platform.checkSubscribe = (_ws, cell) => cell === '__smoothcell:' + topic + '#50,0' ? 'FORBIDDEN' : null;
	await center(viewer, 505);
	expect(frames('overflow')).toEqual([]);
	delete platform.checkSubscribe;
	await center(viewer, 505);
	expect(frames('overflow')).toEqual([{ x: 505, y: 0, revision: 1 }]);
});

it.each([false, true])('seeds a stationary sleeper outside the initial view from the owner roster (legacy=%s)', async legacy => {
	const { platform, viewer, sync, center, frames, relayCell } = room({
		radius: 2, cell: 10, observer: () => false,
		sleepKey: state => state.x === 70 ? 1 : null
	}, true);
	if (legacy) {
		delete platform.smooth.ownershipVersion;
		platform.smooth.acquireOwner = async () => false;
	}
	const reply = await sync(viewer);
	expect(reply.states.map(s => s.key)).not.toContain('overflow');
	relayCell('1,0', 'update', { key: 'near', data: { x: 11, y: 0 } });
	await center(viewer, 74);
	expect(frames('overflow')).toEqual([initial('overflow')]);
});

it('catches up relayed sleepers on shared cells and drops moved, removed and superseded entries', async () => {
	const { viewer, start, center, frames, relayCell } = room({ sleepKey, radius: 2, cell: 10 }, true);
	await start();
	const first = { key: 'overflow', data: { x: 505, y: 0, revision: 1 } };
	const next = { key: 'overflow', data: { x: 705, y: 0, revision: 2 } };
	relayCell('50,0', 'update', first);
	await center(viewer, 505);
	expect(frames('overflow')).toEqual([first.data]);
	await center(viewer, 0);
	relayCell('70,0', 'cell-batch', { entries: [next] });
	relayCell('50,0', 'remove', { key: 'overflow' });
	await center(viewer, 505);
	await center(viewer, 705);
	expect(frames('overflow')).toEqual([first.data, next.data]);
	await center(viewer, 0);
	relayCell('70,0', 'cell-batch', { entries: [{ key: 'overflow', remove: true }] });
	await center(viewer, 705);
	relayCell('50,0', 'update', first);
	relayCell('20,0', 'update', { key: 'near', data: { x: 205, y: 0 } }, '2');
	await center(viewer, 505);
	expect(frames('overflow')).toEqual([first.data, next.data]);
});

it.each([false, true])('gives a late subscriber the latest sleeping state after elision (perViewer=%s)', async perViewer => {
	const { start, sync, command, overflow, frames } = room({ perViewer, sleepKey, ...(perViewer && { hotspot }) });
	await start();
	for (let i = 1; i <= 3; i++) {
		await command(overflow, i, { revision: 0, sample: i });
		await tick();
	}
	await tick();
	expect(frames('overflow', !perViewer).map(s => s.sample)).toEqual([1]);
	const joined = await sync(mockWs({ id: 'late' }));
	expect(joined.states.find(entry => entry.key === 'overflow').state).toEqual({ x: 70, y: 0, revision: 0, sample: 3 });
});

it('groups resting peers within the codec limit on the owner clock', async () => {
	_setSmoothRuntime(pinned({ grouped: true }, 2));
	const { platform, viewer, start, center, relayCell } = room({ sleepKey, radius: 2, cell: 10 }, true);
	await start();
	const t = Date.now() - 300;
	for (const key of ['a', 'b', 'c', 'd', 'e']) {
		relayCell('50,0', 'update', { key, t, data: { x: 505, y: 0, revision: 1 } });
	}
	await tick();
	await center(viewer, 505);
	const frames = platform.sent.filter(m => m.ws === viewer && m.topic.endsWith('#50,0'));
	expect(frames.map(m => m.event)).toEqual(['cell-batch', 'cell-batch', 'update']);
	expect(frames.flatMap(m => m.data.entries ?? [m.data]).map(m => m.key)).toEqual(['a', 'b', 'c', 'd', 'e']);
	expect(frames.map(m => m.data.t)).toEqual([t + 20, t + 20, t + 20]);
});

it.each([false, true])('refreshes a join when a peer rests during cell admission (edge=%s)', async edge => {
	const { platform, topic, start, command, overflow, relayCell } = room({ sleepKey }, edge);
	await start();
	const late = mockWs({ id: 'late' });
	const cell = '__smoothcell:' + topic + '#0,0';
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	platform.checkSubscribe = (ws, name) => ws === late && name === cell ? gate : null;
	handleRpc(late, toArrayBuffer({ rpc: topic + '/shape/__smooth/sync', id: 'late', args: [] }), platform);
	await vi.advanceTimersByTimeAsync(0);
	expect(late.isSubscribed(cell)).toBe(false);
	const state = { x: 33, y: 0, revision: 1 };
	if (edge) relayCell('0,0', 'update', { key: 'overflow', data: state });
	else await command(overflow, 1, state);
	await tick();
	release(null);
	await vi.advanceTimersByTimeAsync(0);
	const reply = platform.sent.find(frame => frame.event === 'late')?.data;
	expect(reply?.ok).toBe(true);
	expect(reply.data.states.filter(row => row.key === 'overflow').map(row => row.state)).toEqual([state]);
});

it.each(capabilities)('sends many resting peers in a few frames, and not again when the camera swings back and forth (grouped=$grouped, ids=$ids)', async caps => {
	_setSmoothRuntime(pinned(caps));
	const { platform, topic, viewer, start, center, relayCell } = room({ sleepKey, radius: 2, cell: 10 }, true);
	const rows = m => m.data.entries ?? m.data.updates;
	await start();
	const rest = (key, revision) => relayCell('50,0', 'update', { key, t: Date.now(), data: { x: 505, y: 0, revision } });
	for (let i = 0; i < 600; i++) rest('e' + i, 1);
	await tick();
	const received = () => platform.sent.splice(0).filter(m => m.ws === viewer && m.topic !== '__rpc');
	received();
	await center(viewer, 505);
	let frames = received();
	expect(frames.map(m => [m.topic, m.event, rows(m).length])).toEqual([256, 256, 88].map(n => caps.grouped
		? ['__smoothcell:' + topic + '#50,0', 'cell-batch', n]
		: ['__smooth:' + topic, 'update-batch', n]));
	expect(new Set(frames.flatMap(m => rows(m).map(u => u.key))).size).toBe(600);
	for (let i = 0; i < 20; i++) await center(viewer, i % 2 ? 505 : 0);
	expect(received()).toEqual([]);
	await center(viewer, 0);
	rest('e7', 2);
	await center(viewer, 505);
	expect(received().map(m => [m.event, m.data.key, m.data.data.revision])).toEqual([['update', 'e7', 2]]);
});

it.each([false, true])('leaves a peer that departs during cell admission out of the joined roster (edge=%s)', async edge => {
	const { platform, topic, start, overflow, relayCell } = room({ sleepKey, seed: key => ({ ...initial(key), revision: 1 }) }, edge);
	await start();
	const late = mockWs({ id: 'late' });
	const cell = '__smoothcell:' + topic + '#0,0';
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	platform.checkSubscribe = (ws, name) => ws === late && name === cell ? gate : null;
	handleRpc(late, toArrayBuffer({ rpc: topic + '/shape/__smooth/sync', id: 'late', args: [] }), platform);
	await vi.advanceTimersByTimeAsync(0);
	if (edge) relayCell('0,0', 'remove', { key: 'overflow' });
	else _drainSmoothOnClose(overflow);
	await tick();
	release(null);
	await vi.advanceTimersByTimeAsync(0);
	const reply = platform.sent.find(frame => frame.event === 'late')?.data;
	expect(reply.data.states.map(row => row.key).sort()).toEqual(['late', 'near']);
});

it.each(capabilities)('repeats a resting state before its cell removal unless cells are grouped (grouped=$grouped, ids=$ids)', async ({ grouped, ids }) => {
	_setSmoothRuntime(pinned({ grouped, ids }, 8));
	const { platform, topic, start, command, near, overflow } = room({ sleepKey, seed: key => ({ ...initial(key), revision: 1 }) });
	await start();
	const cellOf = m => m.topic.slice(('__smoothcell:' + topic).length);
	// Data and control frames are checked on their own: an id announcement
	// is not movement, and it only has to precede the data of its own cell.
	const data = frames => frames.filter(m => m.event !== 'entity-keys').flatMap(m => (m.event === 'cell-batch' ? m.data.entries : [m.data])
		.map(d => [cellOf(m), m.event === 'remove' || d.remove ? 'remove' : 'update', d.key, d.data?.x]));
	const control = frames => frames.filter(m => m.event === 'entity-keys').map(m => [cellOf(m), m.data.keys.map(([, key]) => key)]);
	const firstOf = (frames, cell, event) => frames.findIndex(m => cellOf(m) === cell && (event ? m.event === event : m.event !== 'entity-keys'));
	// A viewer of both cells keeps the peer, because its new cell speaks first.
	await command(near, 1, { x: 300, revision: 2 });
	await tick();
	let frames = platform.published.splice(0);
	expect(data(frames)).toEqual(grouped
		? [['#0,0', 'remove', 'near', undefined], ['#1,0', 'update', 'near', 300]]
		: [['#0,0', 'update', 'near', 10], ['#1,0', 'update', 'near', 300], ['#0,0', 'remove', 'near', undefined]]);
	expect(control(frames)).toEqual(ids ? [['#1,0', ['near']]] : []);
	if (ids) expect(firstOf(frames, '#1,0', 'entity-keys')).toBeLessThan(firstOf(frames, '#1,0'));
	_drainSmoothOnClose(overflow);
	await tick();
	frames = platform.published.splice(0);
	expect(data(frames)).toEqual([...(grouped ? [] : [['#0,0', 'update', 'overflow', 70]]), ['#0,0', 'remove', 'overflow', undefined]]);
	expect(control(frames)).toEqual([]);
});

it('gives the nearest active peer the full rate when a closer peer sleeps', async () => {
	const { start, near, overflow, command, frames } = room({ perViewer: true, hotspot, sleepKey });
	await start();
	for (let i = 1; i <= 3; i++) {
		await command(near, i, { revision: 'still' });
		await command(overflow, i, { x: 70 + i });
		await tick();
	}
	expect(frames('near')).toHaveLength(1);
	expect(frames('overflow').map(s => s.x)).toEqual([71, 72, 73]);
});

it.each([
	['throws', () => { throw new Error('unavailable'); }],
	['rejects', async () => { throw new Error('unavailable'); }],
	['returns a non-finite key', () => Infinity],
	['returns an object', () => ({})]
])('resumes delivery when sleepKey %s', async (_, failure) => {
	const { start, overflow, command, frames } = room({
		perViewer: true, sleepKey: state => state.fail ? failure() : state.revision
	});
	await start();
	for (const [i, fail] of [false, false, true, true, false, false].entries()) {
		await command(overflow, i + 1, { revision: 'same', fail, sample: i });
		await tick();
	}
	expect(frames('overflow').map(s => s.sample)).toEqual([0, 2, 3, 4]);
});

it('forgets sleep markers on owner change and accepts a reused revision', async () => {
	const { start, topic, frames, relay } = room({ perViewer: true, sleepKey }, true);
	await start();
	relay('overflow', { x: 71, y: 0, revision: 1 });
	await tick();
	const sleeping = _smoothTopics.get(topic).sleeping;
	expect(sleeping.has('overflow')).toBe(true);
	relay('near', initial('near'), '2');
	expect(sleeping.has('overflow')).toBe(false);
	relay('overflow', { x: 72, y: 0, revision: 1 }, '2');
	await tick();
	relay('overflow', { x: 80, y: 0, revision: 2 }, '1');
	await tick();
	expect(frames('overflow').map(s => s.x)).toEqual([71, 72]);
});

it('clears local sleep markers when the owner loses its lease', async () => {
	const { platform, topic, start, overflow, command } = room({ perViewer: true, sleepKey });
	const lease = { epoch: '1', leaseMs: 180 };
	let renew = true;
	platform.smooth = {
		ownershipVersion: 1, instanceId: 'owner',
		async acquireOwner() { return lease; },
		async renewOwner() { return renew ? lease : null; },
		async releaseOwner() { return true; }
	};
	await start();
	await command(overflow, 1, { revision: 1 });
	await tick();
	const rec = _smoothTopics.get(topic);
	expect(rec.owned).toBe(true);
	expect(rec.sleeping.has('overflow')).toBe(true);
	renew = false;
	await vi.advanceTimersByTimeAsync(80);
	expect(rec.owned).toBe(false);
	expect(rec.sleeping.size).toBe(0);
});

it('accepts a reused sleeping revision after a legacy owner change', async () => {
	const { platform, start, frames, relay } = room({ perViewer: true, sleepKey }, true);
	delete platform.smooth.ownershipVersion;
	platform.smooth.acquireOwner = async () => false;
	await start();
	relay('overflow', { x: 71, y: 0, revision: 1 });
	await tick();
	relay('overflow', { x: 72, y: 0, revision: 1 }, '2');
	await tick();
	expect(frames('overflow').map(s => s.x)).toEqual([71, 72]);
});

it.each([false, true])('does not spend the only slot of a moving viewer on a suppressed echo (edge=%s)', async edge => {
	const { start, viewer, near, command, frames, relay } = room({
		perViewer: true, budget: 1, hotspot, observer: () => false
	}, edge);
	await start();
	for (let i = 1; i <= 5; i++) {
		if (edge) {
			relay('viewer', { x: i, y: 0 }, '1', 'viewer');
			relay('near', { x: 10 + i, y: 0 });
		} else {
			await command(viewer, i, { x: i });
			await command(near, i, { x: 10 + i });
		}
		await tick();
	}
	expect(frames('near').map(s => s.x)).toEqual([11, 12, 13, 14, 15]);
	expect(frames('viewer')).toEqual([]);
});

it('still counts an owner-driven update to the viewer against its edge budget', async () => {
	const { start, frames, relay } = room({ perViewer: true, budget: 1, hotspot, observer: () => false }, true);
	await start();
	relay('viewer', { x: 1, y: 0 });
	relay('near', { x: 11, y: 0 });
	await tick();
	expect(frames('viewer')).toEqual([{ x: 1, y: 0 }]);
	expect(frames('near')).toEqual([]);
	await tick();
	await tick();
	expect(frames('near').at(-1)).toEqual({ x: 11, y: 0 });
});

it.each([false, true])('drains simultaneous sleeping transitions within budget even on idle (edge=%s)', async edge => {
	const { start, command, near, overflow, frames, relay } = room({ perViewer: true, budget: 1, sleepKey }, edge);
	await start();
	const changed = key => frames(key).filter(s => s.revision === 1);
	if (edge) {
		relay('near', { ...initial('near'), revision: 1 });
		relay('overflow', { ...initial('overflow'), revision: 1 });
	} else {
		await command(near, 1, { revision: 1 });
		await command(overflow, 1, { revision: 1 });
	}
	await tick();
	expect(changed('near')).toHaveLength(1);
	expect(changed('overflow')).toHaveLength(0);
	await tick();
	if (edge) await tick();
	expect(changed('overflow')).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(100);
	expect(changed('near')).toHaveLength(1);
	expect(changed('overflow')).toHaveLength(1);
});

it.each([
	[{ perViewer: 'true' }, /perViewer/],
	[{ hotspot }, /perViewer/],
	[{ budget: 1 }, /budget/],
	[{ perViewer: true, hotspot: null }, /hotspot/],
	[{ perViewer: true, hotspot: { nearest: 0, rate: 4 } }, /nearest/],
	[{ perViewer: true, hotspot: { nearest: 1.5, rate: 4 } }, /nearest/],
	[{ perViewer: true, hotspot: { nearest: 1, rate: 1 } }, /rate/],
	[{ perViewer: true, hotspot: { nearest: 1, rate: Infinity } }, /rate/],
	[{ sleepKey: 'revision' }, /sleepKey/]
])('rejects invalid cell options %j', (options, diagnostic) => {
	expect(() => room(options)).toThrow(diagnostic);
});
