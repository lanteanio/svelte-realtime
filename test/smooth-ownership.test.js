import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as runtime from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, close, __register, _setSmoothRuntime, _resetSmooth, _prepareHmr, _restoreHmr } from '../src/server.js';
import { _smoothTopics, _purgeSmoothUser } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

let mono, timers, platform, ws, topic, handlers, grant, work, applied, seq = 0;
beforeEach(() => {
	mono = 0; timers = new Map(); work = 0; applied = 0;
	setRuntimeEnv({ clock: { monotonic: () => mono, wallEpoch: () => 100000 + mono }, timers: {
		set(fn, delay, ...args) { const token = {}; timers.set(token, { at: mono + delay, fn: () => fn(...args) }); return token; },
		clear(token) { timers.delete(token); }
	} });
	_setSmoothRuntime(runtime);
	platform = mockPlatform(); ws = mockWs({ id: 'player' }); topic = 'ownership-' + ++seq;
	grant = { epoch: '1', leaseMs: 100 };
	platform.smooth = {
		ownershipVersion: 1, instanceId: 'owner', onMessage(value) { handlers = value; },
		acquireOwner: vi.fn(async () => grant), renewOwner: vi.fn(async () => grant), releaseOwner: vi.fn(),
		relayBroadcast: vi.fn(), relayAck: vi.fn(), relayCommand: vi.fn(), sendSyncReply: vi.fn(),
		requestSync: vi.fn(), writeSnapshot: vi.fn(async () => {}), readSnapshot: vi.fn(async () => [])
	};
});
afterEach(() => { _resetSmooth(); _setSmoothRuntime(null); resetRuntimeEnv(); });
function declare(extra = {}) {
	const shape = live.smooth({ topic, tickMs: 20, initial: { x: 0, y: 0 },
		apply(state, command, ctx) { applied++; mono += work; ctx.emitEvent('move', {}); return { ...state, x: state.x + command.dx }; }, ...extra });
	__register(topic + '/sync', shape.__smoothSync, topic);
	__register(topic + '/command', shape.__smoothCommand, topic);
	__register(topic + '/shoot', shape.__smoothShoot, topic);
	return shape;
}
async function rpc(action, args = []) {
	const id = 'lease-' + ++seq;
	handleRpc(ws, new TextEncoder().encode(JSON.stringify({ rpc: topic + '/' + action, id, args })).buffer, platform);
	for (let i = 0; i < 100; i++) {
		const reply = platform.sent.find(message => message.event === id);
		if (reply) return reply.data;
		await new Promise(resolve => setImmediate(resolve));
	}
	throw Error('RPC did not settle');
}
function fire(at) {
	const [token, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
	timers.delete(token); mono = at ?? timer.at; timer.fn();
}
const frames = () => platform.published.filter(message => message.topic === '__smooth:' + topic);
const settle = () => new Promise(resolve => setImmediate(resolve));
async function answerSync(pending, epoch = '2') {
	for (let i = 0; i < 100 && !platform.smooth.requestSync.mock.calls.length; i++) await settle();
	expect(platform.smooth.requestSync).toHaveBeenCalled();
	const [wire, , , corr] = platform.smooth.requestSync.mock.calls.at(-1);
	handlers.onSyncReply(wire, corr, { ack: 0, states: [] }, epoch);
	return pending;
}

it.each(['acquireOwner', 'readSnapshot'])('answers forwarded joins that arrive during %s', async method => {
	let resume;
	const snapshot = method === 'readSnapshot';
	platform.smooth[method].mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
	declare({ snapshot });
	const local = rpc('sync');
	await settle();
	const rec = _smoothTopics.get(topic);
	expect(resume).toBeTypeOf('function');
	handlers.onSync(rec.wireTopic, 'remote', 'edge', 'join');
	handlers.onSync(rec.wireTopic, 'remote', 'edge', 'join');
	handlers.onSync(rec.wireTopic, 'gone', 'edge', 'left');
	handlers.onLeave(rec.wireTopic, 'gone', 'edge');
	expect(rec.authority.size).toBe(0);
	expect(platform.smooth.sendSyncReply).not.toHaveBeenCalled();

	const state = { x: snapshot ? 42 : 0, y: 0 };
	resume(snapshot ? [{ key: 'remote', state }] : grant);
	expect((await local).ok).toBe(true);
	expect(rec.authority.get('remote')?.state).toEqual(state);
	expect(rec.authority.get('gone')).toBeUndefined();
	expect(platform.smooth.sendSyncReply.mock.calls).toEqual([[rec.wireTopic, 'join', 'edge', {
		ack: 0, states: [{ key: 'player', state: { x: 0, y: 0 } }, { key: 'remote', state }]
	}, '1']]);
	fire();
	expect(platform.smooth.relayBroadcast.mock.calls.map(call => call[2].key)).toContain('remote');
});

it('preserves join order across edges and cancels held joins on erasure', async () => {
	let resume;
	platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
	declare();
	const pending = rpc('sync');
	await settle();
	const rec = _smoothTopics.get(topic);
	handlers.onSync(rec.wireTopic, 'remote', 'first', 'a');
	handlers.onSync(rec.wireTopic, 'remote', 'second', 'b');
	handlers.onSync(rec.wireTopic, 'remote', 'first', 'c');
	handlers.onSync(rec.wireTopic, 'gone', 'first', 'd');
	_purgeSmoothUser(null, 'gone');
	resume(grant);
	expect((await pending).ok).toBe(true);
	expect(platform.smooth.sendSyncReply.mock.calls.map(call => call[1])).toEqual(['a', 'b', 'c']);
	expect(rec.authority.get('remote').ws.originInstance).toBe('first');
	expect(rec.authority.get('gone')).toBeUndefined();
});

it('answers a retry without reseeding or taking control from a later join', async () => {
	const initial = vi.fn(() => ({ x: 0, y: 0 }));
	declare({ initial });
	await rpc('sync');
	const rec = _smoothTopics.get(topic);
	const join = (edge, order) => handlers.onSync(rec.wireTopic, 'remote', edge, edge + ':' + order);
	join('one', 1);
	join('one', 1);
	expect(platform.smooth.sendSyncReply).toHaveBeenCalledTimes(2);
	expect(initial).toHaveBeenCalledTimes(2); // local and remote
	join('one', 2);
	join('two', 1);
	join('one', 1);
	join('one', 2);
	expect(rec.authority.get('remote').ws.originInstance).toBe('two');
	expect(platform.smooth.sendSyncReply).toHaveBeenCalledTimes(4);
	join('one', 3);
	expect(rec.authority.get('remote').ws.originInstance).toBe('one');
});

it('drops forwarded joins if acquisition fails, even after a later grant', async () => {
	let refuse;
	platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { refuse = resolve; }));
	declare();
	const pending = rpc('sync');
	await settle();
	const rec = _smoothTopics.get(topic);
	handlers.onSync(rec.wireTopic, 'remote', 'edge', 'join');
	refuse(null);
	expect((await answerSync(pending, '1')).ok).toBe(true);
	grant = { epoch: '2', leaseMs: 10000 };
	expect((await rpc('sync')).ok).toBe(true);
	expect(rec.owned).toBe(true);
	expect(rec.authority.get('remote')).toBeUndefined();
	expect(platform.smooth.sendSyncReply).not.toHaveBeenCalled();
});

it.each(['request', 'reply'])('recovers a lost sync %s without another client action', async lost => {
	// Give each side its own record. Only the transport maps their wire names.
	grant = { epoch: '1', leaseMs: 10000 };
	declare();
	await rpc('sync');
	const owner = _smoothTopics.get(topic), receiver = handlers;
	const edge = { ...platform.smooth, instanceId: 'edge', acquireOwner: vi.fn(async () => null) };
	platform = mockPlatform();
	platform.smooth = edge;
	topic += '-edge';
	declare();
	ws = mockWs({ id: 'remote' });
	edge.requestSync.mockImplementation((_wire, key, origin, corr) => {
		if (lost === 'request' && edge.requestSync.mock.calls.length === 1) return;
		receiver.onSync(owner.wireTopic, key, origin, corr);
	});
	edge.sendSyncReply.mockImplementation((_wire, corr, _origin, payload, epoch) => {
		if (lost === 'reply' && edge.sendSyncReply.mock.calls.length === 1) return;
		handlers.onSyncReply('__smooth:' + topic, corr, payload, epoch);
	});
	const pending = rpc('sync', [{ __smoothView: crypto.randomUUID() }]);
	await settle();
	const rec = _smoothTopics.get(topic);
	expect(rec.registry.size).toBe(0);
	expect(owner.authority.size).toBe(lost === 'request' ? 1 : 2);
	const [token, timeout] = [...timers].find(([, timer]) => timer.at === 2000);
	timers.delete(token);
	mono = timeout.at;
	timeout.fn();
	const reply = await pending;
	expect(reply.data.states.map(item => item.key)).toEqual(['player', 'remote']);
	expect(owner.authority.size).toBe(2);
	expect(rec.registry.get('remote')).toBe(ws);
	expect(rec.pendingSync.size).toBe(0);
	expect(edge.acquireOwner).toHaveBeenCalledTimes(2);
	expect(edge.requestSync.mock.calls[1]).toEqual(edge.requestSync.mock.calls[0]);
});

it.each(['reply', 'takeover'])('keeps the newer socket after a delayed %s for the same identity', async reason => {
	grant = null;
	declare();
	const first = rpc('sync', [{ __smoothView: crypto.randomUUID() }]);
	await settle();
	ws = mockWs({ id: 'player' });
	const second = rpc('sync', [{ __smoothView: crypto.randomUUID() }]);
	await settle();
	const rec = _smoothTopics.get(topic);
	const reply = index => handlers.onSyncReply(rec.wireTopic, platform.smooth.requestSync.mock.calls[index][3],
		{ ack: 0, states: [{ key: 'player', state: { x: 0, y: 0 } }] }, '1');
	reply(1);
	expect((await second).ok).toBe(true);
	if (reason === 'reply') reply(0);
	else {
		grant = { epoch: '2', leaseMs: 10000 };
		fire();
	}
	expect(await first).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	expect(rec.registry.get('player')).toBe(ws);
	expect(rec.pendingSync.size).toBe(0);
	expect(rec.joiningSockets).toBeNull();
	expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(2);
});

it('acquires after a stopped owner lease expires and resumes the local player from the snapshot', async () => {
	platform.smooth.acquireOwner.mockImplementation(async () => mono < 10000 ? null : grant);
	platform.smooth.readSnapshot.mockResolvedValue([{ key: 'player', state: { x: 14, y: 0 } }]);
	declare({ snapshot: true });
	const pending = rpc('sync');
	await settle();
	const rec = _smoothTopics.get(topic);
	for (let i = 0; i < 5; i++) {
		expect(rec.registry.size).toBe(0);
		fire();
		await settle();
	}
	expect(mono).toBe(10000);
	expect((await pending).data.states).toEqual([{ key: 'player', state: { x: 14, y: 0 } }]);
	expect(rec.authority.get('player').ws).toBe(ws);
	expect(rec.registry.get('player')).toBe(ws);
	expect(rec.pendingSync.size).toBe(0);
	expect(rec.joiningSockets).toBeNull();
});

it.each(['close', 'deadline', 'refusal'])('settles a join on %s while the next lease check is pending', async reason => {
	let resume;
	platform.smooth.acquireOwner.mockResolvedValueOnce(null).mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
	platform.smooth.relayLeave = vi.fn();
	declare();
	const pending = rpc('sync');
	await settle();
	const rec = _smoothTopics.get(topic);
	const corr = platform.smooth.requestSync.mock.calls[0][3];
	fire();
	handlers.onSyncReply(rec.wireTopic, corr, { ack: 0, states: [] }, '1');
	await settle();
	expect(resume).toBeTypeOf('function');
	expect(rec.lastSeenEpoch).toBe('1');
	if (reason === 'refusal') handlers.onSync(rec.wireTopic, 'remote', 'edge', 'held');
	if (reason === 'deadline') {
		platform.smooth.relayLeave.mockImplementationOnce(() => { throw Error('coordinator offline'); });
		fire();
		expect(mono).toBe(12000);
	} else close(ws, { platform });
	expect((await pending).code).toBe(reason === 'deadline' ? 'UNAVAILABLE' : 'CONNECTION_CLOSED');
	expect(rec.pendingSync.size).toBe(0);
	expect(rec.registry.size).toBe(0);
	expect(platform.smooth.relayLeave).toHaveBeenCalledOnce();
	resume(reason === 'refusal' ? null : { epoch: '2', leaseMs: 20000 });
	await settle();
	if (reason !== 'refusal') expect(platform.smooth.releaseOwner).toHaveBeenCalledWith(rec.wireTopic, '2');
	expect(platform.smooth.sendSyncReply).not.toHaveBeenCalled();
	expect(rec.syncPending).toBe(0);
	expect(_smoothTopics.has(topic)).toBe(false);
	expect(timers.size).toBe(0);
});

it.each(['v1', 'pre-v1'])('releases a %s grant that arrives after a concurrent renewal demotes its owner', async version => {
	const coordinator = platform.smooth;
	const legacy = version === 'pre-v1';
	if (legacy) {
		delete coordinator.ownershipVersion;
		coordinator.acquireOwner.mockResolvedValue(true);
	}
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	const record = _smoothTopics.get(topic);
	let resolveRenew, resolveAcquire;
	coordinator.renewOwner.mockImplementationOnce(() => new Promise(resolve => { resolveRenew = resolve; }));
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
	fire();
	await settle();
	expect(resolveRenew).toBeTypeOf('function');
	const pendingSync = rpc('sync');
	await settle();
	expect(resolveAcquire).toBeTypeOf('function');
	resolveRenew(legacy ? false : null);
	await settle();
	expect(record.owned).toBe(false);
	resolveAcquire(legacy ? true : { epoch: '2', leaseMs: 100 });
	const reply = await answerSync(pendingSync);
	expect(reply.ok).toBe(true);
	expect(record.owned).toBe(false);
	expect(coordinator.releaseOwner.mock.calls).toEqual([legacy ? [record.wireTopic] : [record.wireTopic, '2']]);
});

it('waits for the retired record to release its boolean grant before its replacement acquires', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	let finishAcquire, finishRelease, held = false;
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => {
		finishAcquire = () => { held = true; resolve(true); };
	})).mockImplementationOnce(async () => {
		if (held) return false;
		held = true;
		return true;
	});
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise(resolve => {
		finishRelease = () => { held = false; resolve(); };
	}));
	declare();
	const retired = rpc('sync');
	await settle();
	expect(finishAcquire).toBeTypeOf('function');
	_prepareHmr();
	close(ws, { platform });
	declare();
	ws = mockWs({ id: 'replacement' });
	const replacement = rpc('sync');
	await settle();
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(1);
	finishAcquire();
	await settle();
	expect(coordinator.releaseOwner.mock.calls).toEqual([['__smooth:' + topic]]);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(1);
	finishRelease();
	expect((await retired).ok).toBe(false);
	expect((await replacement).ok).toBe(true);
	expect(held).toBe(true);
	expect(_smoothTopics.get(topic).owned).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(2);
});

it('accepts a newer v1 epoch while an older release remains pending', async () => {
	const coordinator = platform.smooth;
	const wire = '__smooth:' + topic;
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	let resolveAcquire, finishRelease;
	coordinator.renewOwner.mockResolvedValueOnce(null);
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise(resolve => { finishRelease = resolve; }));
	const stale = rpc('sync');
	await settle();
	fire();
	await settle();
	grant = { epoch: '2', leaseMs: 100 };
	resolveAcquire(grant);
	expect((await answerSync(stale)).ok).toBe(true);
	expect(coordinator.releaseOwner.mock.calls).toEqual([[wire, '2']]);
	coordinator.requestSync.mockClear();
	expect((await answerSync(rpc('sync'))).ok).toBe(true);
	expect(_smoothTopics.get(topic).owned).toBe(false);
	grant = { epoch: '3', leaseMs: 100 };
	expect((await rpc('sync')).ok).toBe(true);
	finishRelease();
	await settle();
	expect(_smoothTopics.get(topic).ownerEpoch).toBe('3');
	expect(_smoothTopics.get(topic).owned).toBe(true);
	expect(coordinator.releaseOwner.mock.calls).toEqual([[wire, '2']]);
});

it('coalesces an acquisition when the coordinator starts a second sync synchronously', async () => {
	const shape = declare();
	let inner;
	platform.smooth.acquireOwner.mockImplementationOnce(() => {
		inner = shape.__smoothSync({ platform, user: { id: 'inner' } });
		return grant;
	});
	expect((await rpc('sync')).ok).toBe(true);
	expect((await inner).topic).toBe(topic);
	expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(1);
});

it('can ask a remote owner while a legacy deletion is stalled', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	coordinator.acquireOwner.mockResolvedValue(true);
	let finishRelease;
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise(resolve => { finishRelease = resolve; }));
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	close(ws, { platform });
	ws = mockWs({ id: 'replacement' });
	const replacement = rpc('sync');
	await settle();
	const waiting = [...timers].find(([, timer]) => timer.at === mono + 2000);
	expect(waiting).toBeDefined();
	timers.delete(waiting[0]);
	mono = waiting[1].at;
	waiting[1].fn();
	expect((await answerSync(replacement)).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(1);
	expect(_smoothTopics.get(topic).owned).toBe(false);
	finishRelease();
	await settle();
	expect((await rpc('sync')).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(2);
});

it('lets a replacement use a remote owner while the retired record waits for its snapshot', async () => {
	const coordinator = platform.smooth;
	let finishSnapshot;
	coordinator.readSnapshot.mockImplementationOnce(() => new Promise(resolve => { finishSnapshot = resolve; }));
	declare({ snapshot: true });
	const retired = rpc('sync');
	await settle();
	expect(finishSnapshot).toBeTypeOf('function');
	_prepareHmr();
	close(ws, { platform });
	declare();
	ws = mockWs({ id: 'replacement' });
	const replacement = rpc('sync');
	await settle();
	const waiting = [...timers].find(([, timer]) => timer.at === mono + 2000);
	expect(waiting).toBeDefined();
	timers.delete(waiting[0]);
	mono = waiting[1].at;
	waiting[1].fn();
	expect((await answerSync(replacement)).ok).toBe(true);
	coordinator.requestSync.mockClear();
	expect((await answerSync(rpc('sync'))).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(1);
	finishSnapshot([]);
	expect((await retired).ok).toBe(false);
	expect(coordinator.releaseOwner.mock.calls).toEqual([['__smooth:' + topic, '1']]);
	grant = { epoch: '3', leaseMs: 100 };
	expect((await rpc('sync')).ok).toBe(true);
	expect(_smoothTopics.get(topic).ownerEpoch).toBe('3');
});

it('finishes both legacy deletions after a clock fence and a late positive grant', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	coordinator.acquireOwner.mockResolvedValue(true);
	const finishes = [];
	coordinator.releaseOwner.mockImplementation(() => new Promise(resolve => finishes.push(resolve)));
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	let resolveAcquire;
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
	const stale = rpc('sync');
	await settle();
	platform.clockFence = { fenced: () => true };
	fire();
	await settle();
	expect(finishes).toHaveLength(1);
	platform.clockFence = { fenced: () => false };
	resolveAcquire(true);
	expect((await answerSync(stale)).ok).toBe(true);
	const replacement = rpc('sync');
	await settle();
	finishes[0]();
	await settle();
	expect(finishes).toHaveLength(2);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(2);
	finishes[1]();
	expect((await replacement).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(3);
	expect(_smoothTopics.get(topic).owned).toBe(true);
});

it('fences a v1 owner on a clock fence, releases its epoch and late unused grant, and reacquires a higher epoch', async () => {
	const coordinator = platform.smooth;
	const wire = '__smooth:' + topic;
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	const record = _smoothTopics.get(topic);
	let resolveAcquire;
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
	const stale = rpc('sync');
	await settle();
	expect(resolveAcquire).toBeTypeOf('function');
	platform.clockFence = { fenced: () => true };
	fire();
	await settle();
	expect(record.owned).toBe(false);
	expect(coordinator.releaseOwner.mock.calls).toEqual([[wire, '1']]);
	platform.clockFence = { fenced: () => false };
	resolveAcquire({ epoch: '2', leaseMs: 100 });
	expect((await answerSync(stale, '2')).ok).toBe(true);
	expect(record.owned).toBe(false);
	expect(coordinator.releaseOwner.mock.calls).toEqual([[wire, '1'], [wire, '2']]);
	grant = { epoch: '3', leaseMs: 100 };
	expect((await rpc('sync')).ok).toBe(true);
	expect(record.owned).toBe(true);
	expect(record.ownerEpoch).toBe('3');
});

it('recovers ownership after the release safety deadline when a pre-v1 releaseOwner never settles', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	coordinator.acquireOwner.mockResolvedValue(true);
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise(() => {}));
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	close(ws, { platform });
	await settle();
	ws = mockWs({ id: 'replacement' });
	const fallback = rpc('sync');
	await settle();
	const syncWait = [...timers].find(([, timer]) => timer.at === mono + 2000);
	expect(syncWait).toBeDefined();
	timers.delete(syncWait[0]);
	mono = syncWait[1].at;
	syncWait[1].fn();
	expect((await answerSync(fallback)).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(1);
	expect(_smoothTopics.get(topic).owned).toBe(false);
	const releaseDeadline = [...timers].find(([, timer]) => timer.at === 30000);
	expect(releaseDeadline).toBeDefined();
	timers.delete(releaseDeadline[0]);
	mono = releaseDeadline[1].at;
	releaseDeadline[1].fn();
	await settle();
	expect((await rpc('sync')).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(2);
	expect(_smoothTopics.get(topic).owned).toBe(true);
});

it('clears unsettled release fences on _resetSmooth for a reused coordinator', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	coordinator.acquireOwner.mockResolvedValue(true);
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise(() => {}));
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	close(ws, { platform });
	await settle();
	expect(timers.size).toBe(1);
	_resetSmooth();
	expect(timers.size).toBe(0);
	ws = mockWs({ id: 'fresh' });
	expect((await rpc('sync')).ok).toBe(true);
	expect(coordinator.acquireOwner).toHaveBeenCalledTimes(2);
	expect(_smoothTopics.get(topic).owned).toBe(true);
});

it('contains a late rejection after the release safety deadline and cancels chained legacy releases on _resetSmooth', async () => {
	const coordinator = platform.smooth;
	delete coordinator.ownershipVersion;
	coordinator.acquireOwner.mockResolvedValue(true);
	let rejectRelease;
	coordinator.releaseOwner.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRelease = reject; }));
	declare();
	expect((await rpc('sync')).ok).toBe(true);
	close(ws, { platform });
	await settle();
	const releaseDeadline = [...timers].find(([, timer]) => timer.at === 30000);
	expect(releaseDeadline).toBeDefined();
	timers.delete(releaseDeadline[0]);
	mono = releaseDeadline[1].at;
	releaseDeadline[1].fn();
	await settle();
	const unhandled = vi.fn();
	process.on('unhandledRejection', unhandled);
	try {
		rejectRelease(new Error('late coordinator timeout'));
		await settle();
		await settle();
		expect(unhandled).not.toHaveBeenCalled();
	} finally {
		process.off('unhandledRejection', unhandled);
	}

	// Chained legacy release: _resetSmooth cancels the queued second releaseOwner call and leaves no timers.
	const finishes = [];
	coordinator.releaseOwner.mockImplementation(() => new Promise(resolve => finishes.push(resolve)));
	ws = mockWs({ id: 'chained' });
	expect((await rpc('sync')).ok).toBe(true);
	let resolveAcquire;
	coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
	const stale = rpc('sync');
	await settle();
	platform.clockFence = { fenced: () => true };
	fire();
	await settle();
	expect(finishes).toHaveLength(1);
	platform.clockFence = { fenced: () => false };
	resolveAcquire(true);
	await answerSync(stale);
	const releaseCallsBeforeReset = coordinator.releaseOwner.mock.calls.length;
	_resetSmooth();
	await settle();
	expect(timers.size).toBe(0);
	expect(coordinator.releaseOwner).toHaveBeenCalledTimes(releaseCallsBeforeReset);
});

it('fences a stalled owner before draining queued commands or accepting relays', async () => {
	declare(); expect((await rpc('sync')).ok).toBe(true);
	await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]);
	mono = 101;
	handlers.onCommand('__smooth:' + topic, 'remote', 'edge', [{ id: 1, cmd: { dx: 5 } }]);
	handlers.onSync('__smooth:' + topic, 'remote', 'edge', 'sync');
	fire(101);
	expect(applied).toBe(0);
	expect(platform.smooth.sendSyncReply).not.toHaveBeenCalled();
	expect(frames()).toEqual([]);
	expect(platform.smooth.relayBroadcast).not.toHaveBeenCalled();
});

it('checks the lease again after application work and before local updates, acks, and events', async () => {
	declare({ snapshot: true }); await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]);
	work = 101; fire();
	expect(applied).toBe(1);
	expect(frames()).toEqual([]);
	expect(platform.sent.filter(message => message.event === 'ack')).toEqual([]);
	expect(platform.smooth.relayBroadcast).not.toHaveBeenCalled();
	expect(platform.smooth.writeSnapshot).not.toHaveBeenCalled();
});

it.each([false, true])('never reopens an older epoch when owner identities alternate (cells=%s)', async cells => {
	grant = null;
	declare(cells ? { interest: { radius: 100, cell: 100, cells: true, position: state => state } } : {});
	const sync = rpc('sync');
	while (!platform.smooth.requestSync.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
	const [wire, , , corr] = platform.smooth.requestSync.mock.calls[0];
	handlers.onSyncReply(wire, corr, { ack: 0, states: [] }, '9'); await sync;
	const channel = cells ? '__smoothcell:' + topic + '#0,0' : wire;
	handlers.onBroadcast(channel, 'update', { key: 'other', data: { x: 10, y: 0 } }, undefined, 0, 'new', '10');
	handlers.onBroadcast(wire, 'event', { type: 'stale', key: 'other', data: {}, id: 1 }, undefined, 200, 'old', '9');
	handlers.onBroadcast(channel, 'update', { key: 'other', data: { x: 11, y: 0 } }, undefined, 1, 'new', '10');
	handlers.onBroadcast(channel, 'update', { key: 'other', data: { x: 2, y: 0 } }, undefined, 201, 'old', '9');
	expect(platform.published.filter(message => message.event === 'update').map(message => message.data.data.x)).toEqual([10, 11]);
	expect(platform.published.filter(message => message.event === 'event')).toEqual([]);
});

it.each([
	['an unknown ownership version', (smooth) => { smooth.ownershipVersion = 2; }],
	['a missing lease method', (smooth) => { delete smooth.releaseOwner; }],
	['a pre-v1 coordinator without lease methods', (smooth) => { delete smooth.ownershipVersion; delete smooth.renewOwner; }]
])('fails closed on %s', async (_name, change) => {
	change(platform.smooth); declare();
	const result = await rpc('sync');
	expect(result.ok).toBe(false);
	expect(platform.smooth.acquireOwner).not.toHaveBeenCalled();
});

describe('a coordinator without ownershipVersion', () => {
	let owner, renew, warn;
	beforeEach(() => {
		owner = true; renew = async () => true;
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		delete platform.smooth.ownershipVersion;
		platform.smooth.acquireOwner = vi.fn(async () => owner);
		platform.smooth.renewOwner = vi.fn(async () => renew());
	});
	afterEach(() => { vi.restoreAllMocks(); });
	const wire = () => '__smooth:' + topic;
	const relayedSeqs = () => platform.smooth.relayBroadcast.mock.calls.map(call => call[4]);
	const others = () => platform.published.filter(message => message.topic === wire() && message.event === 'update' && message.data.key === 'other').map(message => message.data.data.x);
	const printed = (spy, text) => spy.mock.calls.filter(([message]) => String(message).includes(text)).length;

	it('warns once for each coordinator object', async () => {
		declare(); await rpc('sync'); await rpc('sync');
		expect(printed(warn, 'pre-v1 boolean ownership path')).toBe(1);
		platform.smooth = { ...platform.smooth };
		expect((await rpc('sync')).ok).toBe(true);
		expect(printed(warn, 'pre-v1 boolean ownership path')).toBe(2);
	});

	it('does not warn for a coordinator that declares ownershipVersion 1', async () => {
		platform.smooth.ownershipVersion = 1;
		platform.smooth.acquireOwner = vi.fn(async () => grant);
		platform.smooth.renewOwner = vi.fn(async () => grant);
		declare(); expect((await rpc('sync')).ok).toBe(true);
		expect(printed(warn, 'pre-v1 boolean ownership path')).toBe(0);
	});

	it('continues its relay sequence across its own tenures and a recreated record', async () => {
		declare(); await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const first = relayedSeqs().length;
		expect(first).toBeGreaterThan(0);
		renew = async () => false;
		mono += 3000; fire(mono); await settle(); await settle();
		expect(_smoothTopics.get(topic).owned).toBe(false);
		renew = async () => true;
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 2, cmd: { dx: 2 } }]]); fire();
		const second = relayedSeqs().length;
		expect(second).toBeGreaterThan(first);
		close(ws, { platform }); await settle();
		expect(_smoothTopics.has(topic)).toBe(false);
		ws = mockWs({ id: 'player' });
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const seqs = relayedSeqs();
		expect(seqs.length).toBeGreaterThan(second);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
	});

	it('continues its relay sequence across a hot reload', async () => {
		declare(); await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const before = relayedSeqs().length;
		expect(before).toBeGreaterThan(0);
		_prepareHmr();
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 2, cmd: { dx: 2 } }]]); fire();
		const seqs = relayedSeqs();
		expect(seqs.length).toBeGreaterThan(before);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
	});

	it('continues its relay sequence when a failed reload restores its records', async () => {
		declare(); await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const first = relayedSeqs().length;
		const snapshot = _prepareHmr();
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 2, cmd: { dx: 2 } }]]); fire();
		const before = relayedSeqs().length;
		expect(before).toBeGreaterThan(first);
		_restoreHmr(snapshot);
		await settle();
		expect(_smoothTopics.get(topic).owned).toBe(true);
		await rpc('command', [[{ id: 3, cmd: { dx: 2 } }]]); fire();
		const seqs = relayedSeqs();
		expect(seqs.length).toBeGreaterThan(before);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
	});

	it('leaves its receive watermark alone while it owns the topic', async () => {
		declare(); await rpc('sync');
		const rec = _smoothTopics.get(topic);
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 9, y: 0 } }, undefined, 9, 'next');
		renew = async () => false;
		fire(); await settle(); await settle();
		expect(rec.owned).toBe(false);
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 3, y: 0 } }, undefined, 3, 'next');
		expect(others()).toEqual([3]);
	});

	it('keeps its tenure and drops a relay that arrives while the new tenure loads its snapshot', async () => {
		let release;
		platform.smooth.readSnapshot = vi.fn(() => new Promise(resolve => { release = resolve; }));
		declare({ snapshot: true });
		const sync = rpc('sync');
		for (let i = 0; i < 50 && !release; i++) await settle();
		expect(release).toBeTypeOf('function');
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 5, y: 0 } }, undefined, 7, 'stale');
		release([]);
		expect((await sync).ok).toBe(true);
		expect(others()).toEqual([]);
		const rec = _smoothTopics.get(topic);
		const epoch = rec.ownerEpoch;
		expect(rec.owned).toBe(true);
		expect((await rpc('sync')).ok).toBe(true);
		expect(rec.owned).toBe(true);
		expect(rec.ownerEpoch).toBe(epoch);
		expect(platform.smooth.requestSync).not.toHaveBeenCalled();
		// Once the tenure ends, relays from the next owner are delivered again.
		renew = async () => false;
		fire(); await settle(); await settle();
		expect(rec.owned).toBe(false);
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 6, y: 0 } }, undefined, 0, 'next');
		expect(others()).toEqual([6]);
	});

	it('ends a tenure on a refused answer and prints once per lease method', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		declare(); await rpc('sync');
		const rec = _smoothTopics.get(topic);
		expect(rec.owned).toBe(true);
		owner = null;
		for (let i = 0; i < 2; i++) {
			const result = await rpc('sync');
			expect(result.ok).toBe(false);
			expect(result.code).toBe('INTERNAL_ERROR');
			expect(rec.owned).toBe(false);
		}
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(3);
		expect(printed(error, 'acquireOwner resolved null')).toBe(1);
		owner = true;
		expect((await rpc('sync')).ok).toBe(true);
		expect(rec.owned).toBe(true);
		renew = async () => ({ epoch: rec.ownerEpoch, leaseMs: 100 });
		fire(); await settle(); await settle();
		expect(rec.owned).toBe(false);
		expect(printed(error, 'renewOwner resolved object')).toBe(1);
		expect(printed(error, 'acquireOwner resolved null')).toBe(1);
	});

	it('ignores a replaced owner\'s late broadcast and keeps its tenure on the next sync', async () => {
		declare(); await rpc('sync');
		const rec = _smoothTopics.get(topic);
		const epoch = rec.ownerEpoch;
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 5, y: 0 } }, undefined, 7, 'stale');
		expect((await rpc('sync')).ok).toBe(true);
		expect(rec.owned).toBe(true);
		expect(rec.ownerEpoch).toBe(epoch);
		expect(platform.smooth.requestSync).not.toHaveBeenCalled();
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		expect(applied).toBe(1);
	});

	it.each([
		['an object', { epoch: '1', leaseMs: 100 }, 'object'], ['null', null, 'null'], ['a number', 1, 'number'], ['undefined', undefined, 'undefined']
	])('fails closed when acquireOwner resolves %s, printing the stable error once', async (_name, answer, type) => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		platform.smooth.acquireOwner = vi.fn(async () => answer);
		declare();
		for (let i = 0; i < 2; i++) {
			const result = await rpc('sync');
			expect(result.ok).toBe(false);
			expect(result.code).toBe('INTERNAL_ERROR');
			expect(result.error).toContain('acquireOwner resolved ' + type + ' [REALTIME-ERR-SMOOTH-LEASE-ANSWER]');
		}
		expect(_smoothTopics.get(topic)?.owned ?? false).toBe(false);
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(2);
		expect(platform.smooth.requestSync).not.toHaveBeenCalled();
		expect(printed(error, 'acquireOwner resolved ' + type)).toBe(1);
	});

	it('stops ticking when renewOwner resolves neither true nor false', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		declare(); await rpc('sync');
		const rec = _smoothTopics.get(topic);
		renew = async () => ({ epoch: rec.ownerEpoch, leaseMs: 100 });
		fire(); await settle(); await settle();
		expect(rec.owned).toBe(false);
		expect(printed(error, 'renewOwner resolved object [REALTIME-ERR-SMOOTH-LEASE-ANSWER]')).toBe(1);
	});
	const updates = () => platform.published.filter(message => message.topic === wire() && message.event === 'update').map(message => message.data.data.x);

	it('runs on the pre-v1 boolean path with one warning per coordinator', async () => {
		declare(); expect((await rpc('sync')).ok).toBe(true);
		expect((await rpc('sync')).ok).toBe(true);
		const rec = _smoothTopics.get(topic);
		expect(rec.owned).toBe(true);
		expect(platform.smooth.acquireOwner).toHaveBeenCalledWith(wire());
		expect(warn.mock.calls.filter(([message]) => String(message).includes('pre-v1 boolean ownership path'))).toHaveLength(1);
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		expect(applied).toBe(1);
		expect(platform.smooth.relayBroadcast).toHaveBeenCalled();
	});

	it('keeps the tenure while renewals answer true or throw, and ends it when one answers false', async () => {
		declare(); await rpc('sync');
		const rec = _smoothTopics.get(topic);
		renew = async () => { throw Error('redis blip'); };
		fire(); await settle(); await settle();
		expect(platform.smooth.renewOwner).toHaveBeenCalledWith(wire());
		expect(rec.owned).toBe(true);
		const epoch = rec.ownerEpoch;
		renew = async () => true;
		mono += 3000; fire(mono); await settle(); await settle();
		expect(rec.owned).toBe(true);
		expect(rec.ownerEpoch).toBe(epoch);
		renew = async () => false;
		mono += 3000; fire(mono); await settle(); await settle();
		expect(rec.owned).toBe(false);
	});

	it('starts a new epoch and authority for a new tenure', async () => {
		declare(); await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const rec = _smoothTopics.get(topic);
		const first = rec.ownerEpoch;
		renew = async () => false;
		mono += 3000; fire(mono); await settle(); await settle();
		expect(rec.owned).toBe(false);
		expect((await rpc('sync')).ok).toBe(true);
		expect(rec.owned).toBe(true);
		expect(BigInt(rec.ownerEpoch)).toBeGreaterThan(BigInt(first));
		expect(rec.authority.get('player').state).toEqual({ x: 0, y: 0 });
	});

	it('keeps a working local authority when acquisition rejects, as the pre-v1 path does', async () => {
		platform.smooth.acquireOwner = vi.fn(async () => { throw Error('offline'); });
		declare(); expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]); fire();
		expect(applied).toBe(1);
	});

	it('delivers relays without an epoch and deduplicates them per owner instance', async () => {
		owner = false;
		declare(); await answerSync(rpc('sync'), undefined);
		const rec = _smoothTopics.get(topic);
		expect(rec.owned).toBe(false);
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 1, y: 0 } }, undefined, 0, 'first');
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 9, y: 0 } }, undefined, 0, 'first');
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 2, y: 0 } }, undefined, 1, 'first');
		// A new owner starts its own sequence.
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 3, y: 0 } }, undefined, 0, 'second');
		handlers.onBroadcast(wire(), 'update', { key: 'other', data: { x: 8, y: 0 } }, undefined, 0, 'second');
		expect(updates()).toEqual([1, 2, 3]);
		handlers.onAck(wire(), 'player', { id: 4, state: { x: 4, y: 0 } });
		expect(platform.sent.filter(message => message.event === 'ack').map(message => message.data.id)).toEqual([4]);
	});

	it('delivers cell relays without an epoch, deduplicated per owner instance, and follows the local entity', async () => {
		owner = false;
		declare({ interest: { radius: 100, cell: 100, cells: true, position: state => state } });
		await answerSync(rpc('sync'), undefined);
		const cell = '__smoothcell:' + topic + '#0,0';
		handlers.onBroadcast(cell, 'update', { key: 'other', data: { x: 10, y: 0 } }, undefined, 0, 'first');
		handlers.onBroadcast(cell, 'update', { key: 'other', data: { x: 90, y: 0 } }, undefined, 0, 'first');
		handlers.onBroadcast(cell, 'update', { key: 'other', data: { x: 11, y: 0 } }, undefined, 0, 'second');
		expect(platform.published.filter(message => message.event === 'update').map(message => message.data.data.x)).toEqual([10, 11]);
		handlers.onBroadcast('__smoothcell:' + topic + '#20,0', 'update', { key: 'player', data: { x: 2000, y: 0 } }, undefined, 1, 'second');
		expect(ws.getTopics().some(value => value.endsWith('#20,0'))).toBe(true);
		expect(ws.getTopics().some(value => value.endsWith('#0,0'))).toBe(false);
	});

	it('completes a non-owner sync from a reply without an epoch', async () => {
		owner = false;
		declare();
		const result = await answerSync(rpc('sync'), undefined);
		expect(result.ok).toBe(true);
		expect(platform.smooth.requestSync).toHaveBeenCalledOnce();
	});
});

it('does not promote an acquisition whose lease elapsed while awaiting its reply', async () => {
	platform.smooth.acquireOwner = async () => { mono = 101; return grant; };
	platform.smooth.releaseOwner.mockRejectedValueOnce(Error('coordinator unavailable'));
	declare(); const pending = rpc('sync');
	await answerSync(pending);
	expect(platform.smooth.releaseOwner).toHaveBeenCalledWith('__smooth:' + topic, '1');
	expect(_smoothTopics.get(topic).owned).toBe(false);
	expect(_smoothTopics.get(topic).authority.size).toBe(0);
});

it('does not revive an expired lease from a late successful renewal', async () => {
	let resolve;
	platform.smooth.renewOwner = () => new Promise(done => { resolve = done; });
	declare(); await rpc('sync'); fire(); await settle();
	const rec = _smoothTopics.get(topic);
	mono = 101; resolve({ epoch: '1', leaseMs: 10000 }); await settle();
	expect(rec.owned).toBe(false);
	expect(rec.ownerDeadline).toBe(0);
});

it.each([null, { epoch: '1', leaseMs: 10000 }])('ignores old renewal completion after a newer acquisition (%j)', async result => {
	let resolve;
	platform.smooth.renewOwner = () => new Promise(done => { resolve = done; });
	declare(); await rpc('sync'); fire(); await settle();
	const rec = _smoothTopics.get(topic);
	handlers.onBroadcast('__smooth:' + topic, 'event', { type: 'handoff' }, undefined, 0, 'other', '2');
	grant = { epoch: '3', leaseMs: 10000 };
	expect((await rpc('sync')).ok).toBe(true);
	resolve(result); await settle();
	expect(rec.owned).toBe(true);
	expect(rec.ownerEpoch).toBe('3');
});

it('discards an obsolete snapshot completion after a newer owner frame', async () => {
	let resolve;
	platform.smooth.readSnapshot = () => new Promise(done => { resolve = done; });
	declare({ snapshot: true }); const pending = rpc('sync');
	while (!resolve) await settle();
	handlers.onBroadcast('__smooth:' + topic, 'event', { type: 'handoff' }, undefined, 0, 'other', '2');
	resolve([{ key: 'player', state: { x: 999, y: 0 } }]);
	await answerSync(pending);
	const rec = _smoothTopics.get(topic);
	expect(rec.owned).toBe(false);
	expect(rec.pendingSnapshot).toBe(null);
	expect(rec.authority.size).toBe(0);
});

it.each([false, true])('fences state packing that outlives the lease (cells=%s)', async cells => {
	let slow = false;
	declare({ wire: { state: { pack(state) { if (slow) mono += 101; return state; }, unpack: state => state } },
		...(cells && { interest: { radius: 100, cells: true, position: state => state } }) });
	await rpc('sync'); await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]);
	slow = true; fire();
	expect(platform.published).toEqual([]);
	expect(platform.sent.filter(message => message.event === 'ack')).toEqual([]);
});

it('drops old acks and compares epochs without floating point rounding', async () => {
	grant = null; declare(); await answerSync(rpc('sync'), '9007199254740992');
	const wire = '__smooth:' + topic;
	handlers.onAck(wire, 'player', { id: 2, state: { x: 2 } }, '9007199254740993');
	handlers.onAck(wire, 'player', { id: 1, state: { x: 1 } }, '9007199254740992');
	handlers.onAck(wire, 'player', { id: 3, state: { x: 3 } }, '09007199254740994');
	expect(platform.sent.filter(message => message.event === 'ack').map(message => message.data.id)).toEqual([2]);
});

it('does not run a local authority when acquisition rejects', async () => {
	platform.smooth.acquireOwner = async () => { throw Error('offline'); };
	declare(); await answerSync(rpc('sync'));
	expect(_smoothTopics.get(topic).owned).toBe(false);
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	expect(applied).toBe(0);
	expect(platform.smooth.relayCommand).toHaveBeenCalledOnce();
});

it('forwards a local command and suppresses departure broadcasts after expiry', async () => {
	declare(); await rpc('sync');
	mono = 101;
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	expect(platform.smooth.relayCommand).toHaveBeenCalledOnce();
	expect(_smoothTopics.get(topic).authority.get('player').queue).toEqual([]);
	close(ws, { platform });
	expect(frames()).toEqual([]);
	expect(platform.smooth.relayBroadcast).not.toHaveBeenCalled();
});

it('contains a failed asynchronous lease release while reclaiming the closed topic', async () => {
	declare(); await rpc('sync');
	platform.smooth.releaseOwner = async () => { throw Error('offline'); };
	close(ws, { platform }); await settle();
	expect(_smoothTopics.has(topic)).toBe(false);
});

it('drops both cell indexes on handoff and places remote rejoins from the new snapshot', async () => {
	const wire = '__smooth:' + topic;
	const remote = x => [{ key: 'remote', state: { x, y: 1 } }];
	grant = { epoch: '1', leaseMs: 10000 };
	platform.smooth.readSnapshot.mockResolvedValueOnce(remote(513)).mockResolvedValueOnce(remote(1025));
	declare({ snapshot: true, interest: { cells: true, radius: 100, cell: 256, position: state => state } });
	expect((await rpc('sync')).ok).toBe(true);
	handlers.onSync(wire, 'remote', 'edge', 'join');
	fire(); await settle();
	const rec = _smoothTopics.get(topic);
	const { cells } = rec;
	expect(cells.currentCells.get('remote')).toBe('2,0');
	expect(cells.entityCell.get('remote')).toBe('2,0');
	handlers.onCommand(wire, 'remote', 'edge', [{ id: 1, cmd: { dx: -512 } }]);
	fire(); await settle();
	expect((await rpc('sync')).data.states.map(e => e.key)).toEqual(['player', 'remote']);
	handlers.onLeave(wire, 'remote', 'edge');
	expect(cells.currentCells.entries.has('remote')).toBe(false);
	expect(cells.entityCell.has('remote')).toBe(false);
	handlers.onSync(wire, 'remote', 'edge', 'rejoin');
	fire(); await settle();
	expect(cells.currentCells.get('remote')).toBe('0,0');
	handlers.onBroadcast(wire, 'event', { type: 'handoff' }, undefined, 0, 'other', '2');
	grant = { epoch: '3', leaseMs: 10000 };
	expect((await rpc('sync')).ok).toBe(true);
	expect(cells.currentCells.entries.has('remote')).toBe(false);
	expect(cells.entityCell.has('remote')).toBe(false);
	handlers.onSync(wire, 'remote', 'edge', 'new-owner');
	fire(); await settle();
	expect(cells.currentCells.get('remote')).toBe('4,0');
	expect(cells.entityCell.get('remote')).toBe('4,0');
	expect((await rpc('sync')).data.states.map(e => e.key)).toEqual(['player']);
});

it('borrows only a synchronous read-only drain and preserves retained relay data across ticks', async () => {
	grant = { epoch: '1', leaseMs: 10000 };
	declare();
	await rpc('sync');
	const wire = '__smooth:' + topic;
	handlers.onSync(wire, 'remote', 'edge', 'join');
	const rec = _smoothTopics.get(topic);
	const read = rec.authority.drain.bind(rec.authority);
	const drain = vi.spyOn(rec.authority, 'drain').mockImplementation(options => {
		const view = read(options);
		// Enforce the borrowed contract even on adapters that return fresh arrays.
		return Object.freeze({ ...view, updates: Object.freeze([...view.updates]), acks: Object.freeze([...view.acks]) });
	});
	fire(); await settle();
	for (let id = 1; id <= 2; id++) {
		handlers.onCommand(wire, 'remote', 'edge', [{ id, cmd: { dx: 2 } }]);
		fire(); await settle();
	}
	expect(drain.mock.calls).toEqual([[{ reuse: true }], [{ reuse: true }], [{ reuse: true }]]);
	expect(platform.smooth.relayAck.mock.calls.map(call => call[3].state.x)).toEqual([2, 4]);
	const changes = platform.smooth.relayBroadcast.mock.calls.filter(call => call[1] === 'update' && call[2].key === 'remote');
	expect(changes.map(call => call[2].data.x)).toEqual([0, 2, 4]);
});

it('stamps acknowledgements, snapshots, and releases with the current epoch', async () => {
	grant = { epoch: '9007199254740993', leaseMs: 10000 }; declare({ snapshot: true }); await rpc('sync');
	const wire = '__smooth:' + topic;
	handlers.onSync(wire, 'remote', 'edge', 'join');
	handlers.onCommand(wire, 'remote', 'edge', [{ id: 1, cmd: { dx: 2 } }]);
	fire(); await settle();
	expect(platform.smooth.sendSyncReply.mock.calls[0].at(-1)).toBe(grant.epoch);
	expect(platform.smooth.relayAck.mock.calls[0].at(-1)).toBe(grant.epoch);
	expect(platform.smooth.relayBroadcast.mock.calls.every(call => call.at(-1) === grant.epoch)).toBe(true);
	expect(platform.smooth.writeSnapshot.mock.calls[0].at(-1)).toBe(grant.epoch);
	platform.clockFence = { fenced: () => true };
	await rpc('command', [[{ id: 1, cmd: { dx: 1 } }]]);
	expect(platform.smooth.releaseOwner).toHaveBeenCalledWith(wire, grant.epoch);
});

it('rejects a sync reply superseded before its awaiting continuation runs', async () => {
	grant = null; declare({ interest: { radius: 100, position: state => state } });
	const pending = rpc('sync');
	while (!platform.smooth.requestSync.mock.calls.length) await settle();
	const [wire, , , corr] = platform.smooth.requestSync.mock.calls[0];
	handlers.onSyncReply(wire, corr, { ack: 99, states: [{ key: 'other', state: { x: 999, y: 0 } }] }, '1');
	handlers.onBroadcast(wire, 'event', { type: 'handoff' }, undefined, 0, 'next', '2');
	expect((await pending).ok).toBe(false);
	expect(_smoothTopics.get(topic)?.shadow.has('other') ?? false).toBe(false);
});

it('releases a new cell subscriber when position work consumes the sync lease', async () => {
	let positions = 0;
	declare({ interest: { radius: 100, cells: true, position(state) { if (++positions === 2) mono = 101; return state; } } });
	expect((await rpc('sync')).ok).toBe(false);
	expect(positions).toBe(2);
	expect(_smoothTopics.get(topic)?.registry.has('player') ?? false).toBe(false);
	expect(ws.getTopics()).toEqual([]);
});

it('does not roll a newer cell placement back when an older resync loses its basis', async () => {
	grant = null;
	let positions = 0, armed = false;
	declare({ interest: { radius: 100, cell: 100, cells: true, position(state) {
		if (armed && ++positions === 2) handlers.onAck('__smooth:' + topic, 'player', { id: 2, state: { x: 2000, y: 0 }, t: 100000 }, '2');
		return state;
	} } });
	await answerSync(rpc('sync'), '1');
	handlers.onAck('__smooth:' + topic, 'player', { id: 1, state: { x: 0, y: 0 }, t: 100000 }, '1');
	armed = true;
	const pending = rpc('sync');
	while (platform.smooth.requestSync.mock.calls.length < 2) await settle();
	const [wire, , , corr] = platform.smooth.requestSync.mock.calls[1];
	handlers.onSyncReply(wire, corr, { ack: 1, states: [{ key: 'player', state: { x: 0, y: 0 } }] }, '1');
	expect((await pending).ok).toBe(false);
	expect(_smoothTopics.get(topic).cells.lastPos.get('player')).toEqual({ x: 2000, y: 0 });
	expect(ws.getTopics().some(value => value.endsWith('#20,0'))).toBe(true);
});

it.each(['single', 'parallel', 'sequential'])('checks a sync basis at actual RPC emission (%s)', async mode => {
	let queued = false;
	declare({ wire: { state: { pack(state) {
		if (!queued) { queued = true; queueMicrotask(() => {
			mono = 101;
			handlers.onBroadcast('__smooth:' + topic, 'event', { type: 'handoff' }, undefined, 0, 'next', '2');
		}); }
		return state;
	}, unpack: state => state } } });
	if (mode === 'single') {
		const result = await rpc('sync');
		expect(result.ok).toBe(false);
		expect(result.code).toBe('UNAVAILABLE');
		return;
	}
	handleRpc(ws, new TextEncoder().encode(JSON.stringify({
		batch: [{ rpc: topic + '/sync', id: 'sync-result', args: [] }], sequential: mode === 'sequential'
	})).buffer, platform);
	for (let i = 0; i < 100 && !platform.sent.some(message => message.event === '__batch'); i++) await settle();
	const result = platform.sent.find(message => message.event === '__batch').data.batch[0];
	expect(result.ok).toBe(false);
	expect(result.code).toBe('UNAVAILABLE');
	expect(result.data).toBeUndefined();
});

it.each(['pack', 'position'].flatMap(callback => ['ack', 'update'].map(event => ({ callback, event }))))(
	'keeps cell placement on the latest epoch when $callback reenters $event delivery', async ({ callback, event }) => {
		grant = null;
		let armed = false, injected = false;
		const deliver = (epoch, x) => event === 'ack'
			? handlers.onAck('__smooth:' + topic, 'player', { id: Number(epoch), state: { x, y: 0 }, t: 100000 }, epoch)
			: handlers.onBroadcast('__smoothcell:' + topic + '#' + x / 100 + ',0', 'update', { key: 'player', data: { x, y: 0 } }, undefined, 0, 'owner-' + epoch, epoch);
		const reenter = () => { if (armed && !injected) { injected = true; deliver('2', 2000); } };
		declare({ interest: { radius: 100, cell: 100, cells: true, position(state) { if (callback === 'position') reenter(); return state; } },
			wire: { state: { pack(state) { if (callback === 'pack') reenter(); return state; }, unpack: state => state } } });
		await answerSync(rpc('sync'), '1');
		armed = true; deliver('1', 0);
		expect(injected).toBe(true);
		expect(_smoothTopics.get(topic).lastSeenEpoch).toBe('2');
		expect(_smoothTopics.get(topic).cells.lastPos.get('player')).toEqual({ x: 2000, y: 0 });
		expect(ws.getTopics().some(value => value.endsWith('#20,0'))).toBe(true);
		expect(ws.getTopics().some(value => value.endsWith('#0,0'))).toBe(false);
	}
);

it.each(['pack', 'position'])('preserves newer interest updates that arrive during %s callbacks', async callback => {
	grant = null;
	let armed = false, injected = false;
	const reenter = () => {
		if (!armed || injected) return;
		injected = true;
		handlers.onBroadcast('__smooth:' + topic, 'update', { key: 'other', data: { x: 2, y: 0 } }, undefined, 0, 'new', '2');
	};
	declare({ interest: { radius: 100, position(state) { if (callback === 'position') reenter(); return state; } },
		wire: { state: { pack(state) { if (callback === 'pack') reenter(); return state; }, unpack: state => state } } });
	await answerSync(rpc('sync'), '1');
	armed = true;
	handlers.onBroadcast('__smooth:' + topic, 'update', { key: 'other', data: { x: 1, y: 0 } }, undefined, 0, 'old', '1');
	for (let i = 0; i < 5 && timers.size; i++) fire();
	expect(injected).toBe(true);
	expect(platform.sent.filter(message => message.event === 'update').map(message => message.data.data.x)).toEqual([2]);
});

it('prevents an asynchronous hit from injecting into or emitting from a replacement tenure', async () => {
	let resume, injectResult;
	declare({
		initial: key => ({ x: key === 'player' ? 0 : 50, y: 0 }),
		interest: { radius: 100, position: state => state },
		hitTest: {
			hitbox: { shape: 'circle', radius: 5 },
			shot: { type: 'ray', origin: (_cmd, state) => state, dir: () => 0, maxDist: 100 },
			async onHit(ctx, target) {
				await new Promise(done => { resume = done; });
				injectResult = ctx.applyTo(target.key, { dx: 999 });
				ctx.emitEvent('old-hit', {});
			}
		}
	});
	await rpc('sync');
	handlers.onSync('__smooth:' + topic, 'victim', 'edge', 'join');
	fire(); await settle();
	const pending = rpc('shoot', [{ cmd: {}, rt: 100020 }]);
	for (let i = 0; i < 100 && !resume; i++) await settle();
	expect(resume).toBeTypeOf('function');
	handlers.onBroadcast('__smooth:' + topic, 'event', { type: 'handoff' }, undefined, 0, 'other', '2');
	grant = { epoch: '3', leaseMs: 10000 }; await rpc('sync');
	handlers.onSync('__smooth:' + topic, 'victim', 'edge', 'rejoin');
	resume(); await pending;
	expect(injectResult).toBe(false);
	expect(_smoothTopics.get(topic).authority.get('victim').queue).toEqual([]);
	expect(frames().some(frame => frame.data.type === 'old-hit')).toBe(false);
});

it('revokes custom projectile capabilities across an awaiting ownership change', async () => {
	let resume, accepted;
	declare({ interest: { radius: 100, position: state => state }, hitTest: {
		async resolveShot(ctx) {
			await new Promise(done => { resume = done; });
			accepted = ctx.applyTo(ctx.identity, { dx: 999 });
			ctx.emitEvent('old-projectile', {});
		}
	} });
	await rpc('sync');
	const pending = rpc('shoot', [{ cmd: {}, rt: 100000 }]);
	for (let count = 0; count < 100 && !resume; count++) await settle();
	expect(resume).toBeTypeOf('function');
	handlers.onBroadcast('__smooth:' + topic, 'event', { type: 'handoff' }, undefined, 0, 'other', '2');
	grant = { epoch: '3', leaseMs: 10000 };
	await rpc('sync');
	resume();
	await pending;
	expect(accepted).toBe(false);
	expect(_smoothTopics.get(topic).authority.get('player').queue).toEqual([]);
	expect(frames().some(frame => frame.data.type === 'old-projectile')).toBe(false);
});

it('forgets callback failure holds when a new tenure replaces the authority', async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	declare(); await rpc('sync');
	await rpc('command', [[{ id: 1, cmd: null }]]);
	fire(); // apply reads command.dx and throws; the player's commands are held
	const rec = _smoothTopics.get(topic);
	expect(rec.drainHolds.has('player')).toBe(true);
	mono += 3000; fire(mono); await settle();
	expect(rec.owned).toBe(false);
	grant = { epoch: '2', leaseMs: 100 };
	expect((await rpc('sync')).ok).toBe(true);
	expect(rec.ownerEpoch).toBe('2');
	expect(rec.drainHolds).toBeNull();
	vi.restoreAllMocks();
});

describe('hot reload ownership, sequence floor, and pending sync cleanup', () => {
	const wire = () => '__smooth:' + topic;
	const relayedSeqs = () => platform.smooth.relayBroadcast.mock.calls.map(call => call[4]);

	it('continues the v1 relay sequence floor across a successful reload even when the coordinator returns the same epoch', async () => {
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const before = relayedSeqs().length;
		expect(before).toBeGreaterThan(0);
		_prepareHmr();
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1']]);
		declare();
		// Even if a coordinator returns epoch '1' again, sequence numbers must not restart at 0.
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 2, cmd: { dx: 2 } }]]); fire();
		const seqs = relayedSeqs();
		expect(seqs.length).toBeGreaterThan(before);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
	});

	it('continues the v1 relay sequence floor when a failed reload restores its records after an owned replacement', async () => {
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]); fire();
		const first = relayedSeqs().length;
		const snapshot = _prepareHmr();
		declare();
		grant = { epoch: '2', leaseMs: 100 };
		expect((await rpc('sync')).ok).toBe(true);
		await rpc('command', [[{ id: 2, cmd: { dx: 2 } }]]); fire();
		const before = relayedSeqs().length;
		expect(before).toBeGreaterThan(first);
		grant = { epoch: '3', leaseMs: 100 };
		_restoreHmr(snapshot);
		// Failed-reload record's lease was released on rollback.
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1'], [wire(), '2']]);
		await settle();
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('3');
		await rpc('command', [[{ id: 3, cmd: { dx: 2 } }]]); fire();
		const seqs = relayedSeqs();
		expect(seqs.length).toBeGreaterThan(before);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
	});

	it.each(['v1', 'pre-v1'])('resets an in-flight renewal across _prepareHmr/_restoreHmr and requires positive reacquisition before ticking (%s)', async version => {
		const legacy = version === 'pre-v1';
		if (legacy) {
			delete platform.smooth.ownershipVersion;
			platform.smooth.acquireOwner.mockResolvedValue(true);
			platform.smooth.renewOwner.mockResolvedValue(true);
		}
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		let finishOldRenew;
		platform.smooth.renewOwner.mockImplementationOnce(() => new Promise(resolve => { finishOldRenew = resolve; }));
		fire(); // starts renewal in flight
		await settle();
		expect(record.ownerRenewing).toBe(true);
		expect(finishOldRenew).toBeTypeOf('function');

		const snapshot = _prepareHmr();
		// Old renewal settles while the record is out of the live map.
		finishOldRenew(legacy ? true : { epoch: '1', leaseMs: 100 });
		await settle();

		// Hold the reacquisition grant so we verify the restored record does not tick before positive reacquisition.
		let finishReacquire;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishReacquire = resolve; }));
		_restoreHmr(snapshot);
		expect(record.owned).toBe(false);
		expect(record.ownerRenewing).toBe(false);
		expect(timers.size).toBe(0);
		await settle();
		expect(finishReacquire).toBeTypeOf('function');

		// Grant reacquisition: record resumes ownership and renews on its normal cadence.
		grant = { epoch: '2', leaseMs: 100 };
		finishReacquire(legacy ? true : grant);
		await settle();
		expect(record.owned).toBe(true);
		expect(record.ownerRenewing).toBe(false);
		expect(timers.size).toBe(1);

		const renewsBefore = platform.smooth.renewOwner.mock.calls.length;
		fire();
		await settle();
		expect(platform.smooth.renewOwner.mock.calls.length).toBe(renewsBefore + 1);
		// A later negative renewal demotes cleanly (proving pre-v1 is not stuck unfenced).
		platform.smooth.renewOwner.mockResolvedValueOnce(legacy ? false : null);
		mono += 5000;
		fire(mono);
		await settle();
		expect(record.owned).toBe(false);
	});

	it.each(['v1', 'pre-v1'])('releases an owned failed-reload record when restoring a non-owner (%s)', async version => {
		const legacy = version === 'pre-v1';
		if (legacy) {
			delete platform.smooth.ownershipVersion;
			platform.smooth.acquireOwner.mockResolvedValue(false);
		} else {
			grant = null;
		}
		declare();
		await answerSync(rpc('sync'), '1');
		const nonOwner = _smoothTopics.get(topic);
		expect(nonOwner.owned).toBe(false);

		const snapshot = _prepareHmr();
		// During the failed reload, the replacement acquires ownership.
		declare();
		if (legacy) platform.smooth.acquireOwner.mockResolvedValue(true);
		else grant = { epoch: '2', leaseMs: 100 };
		ws = mockWs({ id: 'replacement' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(true);

		_restoreHmr(snapshot);
		await settle();
		expect(_smoothTopics.get(topic)).toBe(nonOwner);
		expect(nonOwner.owned).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([legacy ? [wire()] : [wire(), '2']]);
		expect(timers.size).toBe(0);
	});

	it('settles a failed-reload record pending sync immediately on _restoreHmr without waiting for the sync timeout', async () => {
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const snapshot = _prepareHmr();

		// During the failed reload, a non-owner sync parks on pendingSync (2000 ms timeout).
		declare();
		grant = null;
		const joiningWs = mockWs({ id: 'joiner' });
		ws = joiningWs;
		const pending = rpc('sync');
		for (let i = 0; i < 50 && !platform.smooth.requestSync.mock.calls.length; i++) await settle();
		expect(platform.smooth.requestSync).toHaveBeenCalledTimes(1);
		expect(timers.size).toBe(1);

		// Rollback drops the failed-reload record and settles its pending sync immediately.
		grant = { epoch: '2', leaseMs: 100 };
		_restoreHmr(snapshot);
		const reply = await pending;
		expect(reply.ok).toBe(false);
		expect(reply.code).toBe('UNAVAILABLE');
		expect(joiningWs.isSubscribed(wire())).toBe(false);
	});

	it.each(['v1', 'pre-v1'])('does not tick or relay unfenced when a restored owner fails positive reacquisition (%s)', async version => {
		const legacy = version === 'pre-v1';
		if (legacy) {
			delete platform.smooth.ownershipVersion;
			platform.smooth.acquireOwner.mockResolvedValue(true);
		}
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		const snapshot = _prepareHmr();
		// Another worker holds the lease by the time the failed reload rolls back.
		if (legacy) platform.smooth.acquireOwner.mockResolvedValue(false);
		else grant = null;
		_restoreHmr(snapshot);
		await settle();
		expect(record.owned).toBe(false);
		expect(timers.size).toBe(0);
		platform.smooth.relayBroadcast.mockClear();
		await rpc('command', [[{ id: 1, cmd: { dx: 2 } }]]);
		expect(platform.smooth.relayBroadcast).not.toHaveBeenCalled();
		expect(platform.smooth.relayCommand).toHaveBeenCalledTimes(1);
	});

	it('rejects a parked pending sync with UNAVAILABLE across a synchronous _prepareHmr/_restoreHmr without committing an empty basis', async () => {
		grant = null;
		declare();
		const joiningWs = mockWs({ id: 'joiner' });
		ws = joiningWs;
		const pending = rpc('sync');
		for (let i = 0; i < 50 && !platform.smooth.requestSync.mock.calls.length; i++) await settle();
		expect(timers.size).toBe(1);

		// Synchronous prepare + restore (same turn as vite:beforeFullReload rollback).
		const snapshot = _prepareHmr();
		_restoreHmr(snapshot);

		const reply = await pending;
		expect(reply.ok).toBe(false);
		expect(reply.code).toBe('UNAVAILABLE');
		expect(joiningWs.isSubscribed(wire())).toBe(false);
		expect(_smoothTopics.has(topic)).toBe(false);
	});

	it('fails a sync awaiting _smoothAcquire immediately when _prepareHmr drops its record without parking a 2s requestSync', async () => {
		let resolveAcquire;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveAcquire = resolve; }));
		declare();
		const openWs = mockWs({ id: 'open-client' });
		ws = openWs;
		const pending = rpc('sync');
		await settle();
		expect(resolveAcquire).toBeTypeOf('function');

		_prepareHmr();
		resolveAcquire({ epoch: '1', leaseMs: 100 });
		const reply = await pending;
		expect(reply.ok).toBe(false);
		expect(reply.code).toBe('UNAVAILABLE');
		expect(platform.smooth.requestSync).not.toHaveBeenCalled();
		expect(timers.size).toBe(0);
		expect(openWs.isSubscribed(wire())).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1']]);
	});

	it('prunes closed sockets on restore and does not strand empty cluster records or leases', async () => {
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const snapshot = _prepareHmr();
		// Socket closes while the record is out of _smoothTopics.
		close(ws, { platform });
		platform.smooth.acquireOwner.mockClear();
		_restoreHmr(snapshot);
		await settle();
		expect(_smoothTopics.has(topic)).toBe(false);
		expect(platform.smooth.acquireOwner).not.toHaveBeenCalled();

		// Also verify a socket closing while restore reacquisition is in flight releases the lease cleanly.
		ws = mockWs({ id: 'live-then-closed' });
		grant = { epoch: '2', leaseMs: 100 };
		expect((await rpc('sync')).ok).toBe(true);
		const snap2 = _prepareHmr();
		let finishAcquire;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishAcquire = resolve; }));
		_restoreHmr(snap2);
		await settle();
		expect(finishAcquire).toBeTypeOf('function');
		close(ws, { platform });
		finishAcquire({ epoch: '3', leaseMs: 100 });
		await settle();
		expect(_smoothTopics.has(topic)).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toContainEqual([wire(), '3']);
	});

	it.each(['fulfill', 'reject'])('ignores an old in-flight renewal that settles after _restoreHmr (%s)', async outcome => {
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		let resolveRenew, rejectRenew;
		platform.smooth.renewOwner.mockImplementationOnce(() => new Promise((res, rej) => { resolveRenew = res; rejectRenew = rej; }));
		fire();
		await settle();
		expect(record.ownerRenewing).toBe(true);

		const snapshot = _prepareHmr();
		grant = { epoch: '2', leaseMs: 100 };
		_restoreHmr(snapshot);
		await settle();
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');

		// Old renewal settles AFTER restore and positive reacquisition: must not demote or wedge the restored owner.
		if (outcome === 'fulfill') resolveRenew(null);
		else rejectRenew(new Error('late renewal failure'));
		await settle();
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');
		expect(record.ownerRenewing).toBe(false);
	});

	it('suppresses relayLeave for a dropped pending sync when a restored live record holds the same identity', async () => {
		grant = null;
		platform.smooth.relayLeave = vi.fn();
		declare();
		ws = mockWs({ id: 'same-user' });
		await answerSync(rpc('sync'), '1');

		// Prepare a reload and park a sync on the failed replacement record for the same identity.
		const snapshot = _prepareHmr();
		declare();
		ws = mockWs({ id: 'same-user' });
		const droppedSync = rpc('sync');
		for (let i = 0; i < 50 && platform.smooth.requestSync.mock.calls.length < 2; i++) await settle();

		// Roll back synchronously: drops the replacement's pending sync and restores the live owner/subscriber record.
		_restoreHmr(snapshot);

		const droppedReply = await droppedSync;
		expect(droppedReply.ok).toBe(false);
		expect(droppedReply.code).toBe('UNAVAILABLE');
		expect(platform.smooth.relayLeave).not.toHaveBeenCalled();

		// By contrast, dropping a pending sync with no live holder for that identity still notifies the owner.
		ws = mockWs({ id: 'other-user' });
		const soloSync = rpc('sync');
		for (let i = 0; i < 50 && platform.smooth.requestSync.mock.calls.length < 3; i++) await settle();
		_prepareHmr();
		const soloReply = await soloSync;
		expect(soloReply.ok).toBe(false);
		expect(soloReply.code).toBe('UNAVAILABLE');
		expect(platform.smooth.relayLeave).toHaveBeenCalledWith(wire(), 'other-user', 'owner');
	});
});

describe('heldEpoch on v1 acquireOwner', () => {
	const wire = () => '__smooth:' + topic;

	function installHeldEpochCoordinator(ttlMs = 100, { ignoreRelease = false } = {}) {
		let nextEpoch = 0;
		/** @type {{ owner: string, epoch: string, expiresAt: number } | null} */
		let active = null;
		platform.smooth.acquireOwner = vi.fn(async (_wireTopic, heldEpoch) => {
			if (active && active.expiresAt > mono) {
				if (active.owner !== 'owner') return null;
				if (heldEpoch != null && heldEpoch === active.epoch) {
					return { epoch: active.epoch, leaseMs: active.expiresAt - mono };
				}
			}
			const epoch = String(++nextEpoch);
			active = { owner: 'owner', epoch, expiresAt: mono + ttlMs };
			return { epoch, leaseMs: ttlMs };
		});
		platform.smooth.renewOwner = vi.fn(async (_wireTopic, epoch) => {
			if (!active || active.expiresAt <= mono || active.owner !== 'owner' || active.epoch !== epoch) return null;
			active.expiresAt = mono + ttlMs;
			return { epoch, leaseMs: ttlMs };
		});
		platform.smooth.releaseOwner = vi.fn((_wireTopic, epoch) => {
			if (!ignoreRelease && active && active.owner === 'owner' && active.epoch === epoch) active = null;
		});
		return {
			getActive: () => active,
			setBackendExpiry: (at) => { if (active) active.expiresAt = at; }
		};
	}

	it('passes null on initial sync and the live epoch on a continuing sync without resetting authority, extending the lease, or triggering immediate renewal', async () => {
		const backend = installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null]]);
		const record = _smoothTopics.get(topic);
		expect(record.ownerEpoch).toBe('1');
		await rpc('command', [[{ id: 1, cmd: { dx: 7 } }]]);
		fire(10);
		await settle();
		expect(record.authority.get('player')?.state).toEqual({ x: 7, y: 0 });
		const deadlineAfterTick = record.ownerDeadline;
		const renewCallsAfterFirstTick = platform.smooth.renewOwner.mock.calls.length;
		expect(backend.getActive()?.expiresAt).toBe(deadlineAfterTick);

		// Second subscriber syncs later while tenure '1' is still valid: sends heldEpoch='1', keeps authority,
		// preserves deadline and renewal cadence, and does not force an immediate renew on the next tick.
		mono = 25;
		ws = mockWs({ id: 'peer' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), '1']]);
		expect(record.ownerEpoch).toBe('1');
		expect(record.authority.get('player')?.state).toEqual({ x: 7, y: 0 });
		expect(backend.getActive()?.expiresAt).toBe(deadlineAfterTick);
		expect(record.ownerDeadline).toBe(deadlineAfterTick);
		fire(30);
		await settle();
		expect(platform.smooth.renewOwner).toHaveBeenCalledTimes(renewCallsAfterFirstTick);
	});

	it('preserves a concurrently renewed tenure when an earlier non-extending continuing acquire settles late', async () => {
		installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.ownerEpoch).toBe('1');
		expect(record.ownerDeadline).toBe(100);

		// Case A: continuing acquire starts at t=60 with remaining leaseMs=40, concurrent renewal extends to t=165,
		// and the earlier acquire reply resolves at t=101 (past started + 40, but before renewed 165).
		let finishAcquire;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishAcquire = resolve; }));
		mono = 60;
		ws = mockWs({ id: 'peer-a' });
		const pendingA = rpc('sync');
		await settle();
		expect(finishAcquire).toBeTypeOf('function');

		// Tick at t=65 renews the lease to 165.
		fire(65);
		await settle();
		expect(record.ownerDeadline).toBe(165);

		// Stale non-extending reply arrives at t=101: must NOT demote, release, or regress deadline.
		mono = 101;
		finishAcquire({ epoch: '1', leaseMs: 40 });
		expect((await pendingA).ok).toBe(true);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('1');
		expect(record.ownerDeadline).toBe(165);
		expect(platform.smooth.releaseOwner).not.toHaveBeenCalled();

		// Case B: reply arrives at t=120 (< 165) with shorter remaining leaseMs=20: must NOT regress deadline backwards.
		let finishAcquireB;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishAcquireB = resolve; }));
		mono = 110;
		ws = mockWs({ id: 'peer-b' });
		const pendingB = rpc('sync');
		await settle();
		mono = 120;
		finishAcquireB({ epoch: '1', leaseMs: 20 });
		expect((await pendingB).ok).toBe(true);
		expect(record.owned).toBe(true);
		expect(record.ownerDeadline).toBe(165);
	});

	it('resets authority and adopts a greater epoch if the coordinator replaces a continuing tenure', async () => {
		installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		await rpc('command', [[{ id: 1, cmd: { dx: 9 } }]]);
		fire(10);
		await settle();
		expect(record.authority.get('player')?.state).toEqual({ x: 9, y: 0 });

		// Coordinator returns a fresh greater epoch despite heldEpoch='1' (e.g. backend evicted/restarted).
		platform.smooth.acquireOwner.mockResolvedValueOnce({ epoch: '2', leaseMs: 100 });
		ws = mockWs({ id: 'peer' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls[1]).toEqual([wire(), '1']);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');
		expect(record.authority.get('player')).toBeUndefined();
		expect(record.authority.get('peer')?.state).toEqual({ x: 0, y: 0 });
	});

	it('demotes and releases when local ownerDeadline elapses mid-acquire on a continuing sync', async () => {
		installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);

		let finishAcquire;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishAcquire = resolve; }));
		mono = 60;
		ws = mockWs({ id: 'peer' });
		const pending = rpc('sync');
		await settle();

		// Local deadline (100) elapses with no renewal before the continuing reply returns.
		mono = 105;
		finishAcquire({ epoch: '1', leaseMs: 40 });
		expect((await answerSync(pending, '2')).ok).toBe(true);
		expect(record.owned).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1']]);
	});

	it('passes null for a kept demoted record and adopts a strictly greater epoch with fresh authority while the backend lease is still live', async () => {
		installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.ownerEpoch).toBe('1');
		await rpc('command', [[{ id: 1, cmd: { dx: 6 } }]]);

		// Simulate a transient renewal failure that demotes locally while the backend lease stays live.
		platform.smooth.renewOwner.mockRejectedValueOnce(new Error('transient timeout'));
		fire(10);
		await settle();
		expect(record.owned).toBe(false);
		expect(record.registry.has('player')).toBe(true);
		expect(record.authority.get('player')?.state).toEqual({ x: 6, y: 0 });

		// Re-syncing passes heldEpoch=null so the coordinator atomically replaces the leftover lease with epoch '2' and fresh state.
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');
		expect(record.authority.get('player')?.state).toEqual({ x: 0, y: 0 });
	});

	it('passes null when the local lease deadline has elapsed and adopts the replacement epoch with fresh authority on the same sync', async () => {
		const backend = installHeldEpochCoordinator(100);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.ownerEpoch).toBe('1');
		expect(record.ownerDeadline).toBe(100);
		await rpc('command', [[{ id: 1, cmd: { dx: 4 } }]]);
		fire(10);
		await settle();
		expect(record.authority.get('player')?.state).toEqual({ x: 4, y: 0 });

		// Backend lease outlives the local deadline (e.g. clock skew or long GC pause).
		backend.setBackendExpiry(500);
		mono = 120;
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');
		expect(record.ownerDeadline).toBe(220);
		expect(record.authority.get('player')?.state).toEqual({ x: 0, y: 0 });
	});

	it('releases held tenure and does not acquire or adopt while clock-fenced at entry or mid-acquire', async () => {
		installHeldEpochCoordinator(100, { ignoreRelease: true });
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.ownerEpoch).toBe('1');

		// Clock fence trips before sync: demotes and releases '1' without calling acquireOwner or minting a new epoch.
		platform.clockFence = { fenced: () => true };
		const fencedSync = rpc('sync');
		await settle();
		expect(record.owned).toBe(false);
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(1);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1']]);
		expect((await answerSync(fencedSync, '1')).ok).toBe(true);

		// Once unfenced, the next sync calls acquireOwner(wire, null) and cleanly adopts epoch '2'.
		platform.clockFence = { fenced: () => false };
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('2');

		// Clock fence trips mid-acquire on a fresh non-owner sync without any tick firing:
		// must NOT adopt, must NOT bump lastSeenEpoch, and must release the unused grant.
		record.owned = false;
		let finishMid;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishMid = resolve; }));
		const midSync = rpc('sync');
		await settle();
		expect(finishMid).toBeTypeOf('function');
		platform.clockFence = { fenced: () => true };
		finishMid({ epoch: '3', leaseMs: 100 });
		await settle();
		expect(record.owned).toBe(false);
		expect(record.lastSeenEpoch).toBe('2');
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1'], [wire(), '3']]);
		expect((await answerSync(midSync, '2')).ok).toBe(true);
	});

	it('demotes and releases exactly once when a clock fence trips mid-acquire on a continuing owner, including on a one-shot fence read', async () => {
		installHeldEpochCoordinator(100, { ignoreRelease: true });
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('1');

		// Case A: continuing acquire resolves same epoch '1' after a one-shot fence trips mid-acquire.
		// Must demote record.owned and call releaseOwner(wire, '1') exactly once (no duplicate release, no split-brain).
		let finishCont;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishCont = resolve; }));
		ws = mockWs({ id: 'peer-cont' });
		const contSync = rpc('sync');
		await settle();
		let calls = 0;
		platform.clockFence = { fenced: () => ++calls === 1 };
		finishCont({ epoch: '1', leaseMs: 100 });
		await settle();
		expect(record.owned).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '1']]);
		expect((await answerSync(contSync, '2')).ok).toBe(true);

		// Case B: re-acquire epoch '3', then continuing acquire resolves a new epoch '4' after fence trips mid-acquire:
		// must demote and release BOTH old '3' and unused '4', each exactly once.
		platform.clockFence = { fenced: () => false };
		platform.smooth.acquireOwner.mockResolvedValueOnce({ epoch: '3', leaseMs: 100 });
		expect((await rpc('sync')).ok).toBe(true);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('3');
		platform.smooth.releaseOwner.mockClear();
		platform.smooth.requestSync.mockClear();

		let finishReplace;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishReplace = resolve; }));
		ws = mockWs({ id: 'peer-replace' });
		const replaceSync = rpc('sync');
		await settle();
		platform.clockFence = { fenced: () => true };
		finishReplace({ epoch: '4', leaseMs: 100 });
		await settle();
		expect(record.owned).toBe(false);
		expect(platform.smooth.releaseOwner.mock.calls).toEqual([[wire(), '3'], [wire(), '4']]);
		expect((await answerSync(replaceSync, '4')).ok).toBe(true);
	});

	it('passes null for a non-owner record even when lastSeenEpoch is set from another owner', async () => {
		grant = null;
		declare();
		const first = rpc('sync');
		expect((await answerSync(first, '5')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		expect(record.owned).toBe(false);
		expect(record.lastSeenEpoch).toBe('5');

		platform.smooth.requestSync.mockClear();
		ws = mockWs({ id: 'peer' });
		const second = rpc('sync');
		expect((await answerSync(second, '5')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
	});

	it('coalesces concurrent syncs onto one acquireOwner call on initial, continuing, and expired-at-entry acquisitions', async () => {
		const backend = installHeldEpochCoordinator(100);
		declare();

		// Initial concurrent syncs: one acquireOwner(wire, null).
		let finishInit;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishInit = resolve; }));
		ws = mockWs({ id: 'p1' });
		const s1 = rpc('sync');
		ws = mockWs({ id: 'p2' });
		const s2 = rpc('sync');
		await settle();
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(1);
		expect(platform.smooth.acquireOwner.mock.calls[0]).toEqual([wire(), null]);
		finishInit({ epoch: '1', leaseMs: 100 });
		expect((await s1).ok).toBe(true);
		expect((await s2).ok).toBe(true);

		// Continuing concurrent syncs: one acquireOwner(wire, '1').
		let finishCont;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishCont = resolve; }));
		ws = mockWs({ id: 'p3' });
		const s3 = rpc('sync');
		ws = mockWs({ id: 'p4' });
		const s4 = rpc('sync');
		await settle();
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(2);
		expect(platform.smooth.acquireOwner.mock.calls[1]).toEqual([wire(), '1']);
		finishCont({ epoch: '1', leaseMs: 100 });
		expect((await s3).ok).toBe(true);
		expect((await s4).ok).toBe(true);

		// Expired-at-entry concurrent syncs: one acquireOwner(wire, null).
		backend.setBackendExpiry(500);
		mono = 120;
		let finishExp;
		platform.smooth.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { finishExp = resolve; }));
		ws = mockWs({ id: 'p5' });
		const s5 = rpc('sync');
		ws = mockWs({ id: 'p6' });
		const s6 = rpc('sync');
		await settle();
		expect(platform.smooth.acquireOwner).toHaveBeenCalledTimes(3);
		expect(platform.smooth.acquireOwner.mock.calls[2]).toEqual([wire(), null]);
		finishExp({ epoch: '2', leaseMs: 100 });
		expect((await s5).ok).toBe(true);
		expect((await s6).ok).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('2');
	});

	it('passes null when a forgotten record is recreated within the backend lease TTL', async () => {
		installHeldEpochCoordinator(100, { ignoreRelease: true });
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('1');

		// Last subscriber leaves and forgets the record, while releaseOwner was lost on the wire.
		close(ws, { platform });
		await settle();
		expect(_smoothTopics.has(topic)).toBe(false);

		// A fresh subscriber recreates the record inside the old lease TTL and receives epoch '2'.
		ws = mockWs({ id: 'returning-player' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('2');
	});

	it('passes null after a hot reload or failed-reload restore and receives a greater epoch', async () => {
		installHeldEpochCoordinator(100, { ignoreRelease: true });
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('1');

		// Successful reload: old record dropped, fresh record syncs with heldEpoch=null and gets epoch '2'.
		const snap1 = _prepareHmr();
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null]]);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('2');

		// Failed-reload restore: restored record reacquires with heldEpoch=null and gets epoch '3'.
		_restoreHmr(snap1);
		await settle();
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire(), null], [wire(), null], [wire(), null]]);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('3');
	});

	it('keeps the single-argument acquireOwner(topic) call on pre-v1 coordinators', async () => {
		delete platform.smooth.ownershipVersion;
		platform.smooth.acquireOwner = vi.fn(async () => true);
		platform.smooth.renewOwner = vi.fn(async () => true);
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		ws = mockWs({ id: 'peer' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(platform.smooth.acquireOwner.mock.calls).toEqual([[wire()], [wire()]]);
	});

	it('stays compatible with a v1 coordinator that ignores heldEpoch', async () => {
		const seen = [];
		platform.smooth.acquireOwner = vi.fn(async function (wireTopic) {
			seen.push(arguments.length);
			return { epoch: '1', leaseMs: 100 };
		});
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		ws = mockWs({ id: 'peer' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('1');
		expect(seen).toEqual([2, 2]);
	});

	it('relays cell-scoped events with remote author exclusion and honors exclusion on the receiving worker', async () => {
		const wireCalls = [];
		platform.publishWire = (t, event, data, codec, options) => {
			wireCalls.push({ topic: t, event, data, options });
			return true;
		};
		// Owner side: remote surrogate emits a non-global cell-scoped event -> relayed on cell topic with author identity excluded.
		declare({
			apply(state, cmd, ctx) {
				if (cmd.fire) ctx.emitEvent('shot', { n: cmd.fire }, cmd.opts);
				return { x: state.x + (cmd.dx || 0), y: state.y };
			},
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await rpc('sync');
		const baseWire = '__smooth:' + topic;
		handlers.onSync(baseWire, 'remote-shooter', 'edge-b', 'corr-1');
		handlers.onCommand(baseWire, 'remote-shooter', 'edge-b', [{ id: 1, cmd: { dx: 300, fire: 7 } }]);
		fire();
		const cellRelays = platform.smooth.relayBroadcast.mock.calls.filter((c) => c[1] === 'event');
		expect(cellRelays).toHaveLength(1);
		expect(cellRelays[0][0]).toBe('__smoothcell:' + topic + '#1,0');
		expect(cellRelays[0][3]).toBe('remote-shooter');

		// Non-owner side: receiving the relayed cell-scoped event excludes the author's local socket.
		_resetSmooth();
		wireCalls.length = 0;
		grant = null;
		declare({
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await answerSync(rpc('sync'), '1');
		handlers.onBroadcast('__smoothcell:' + topic + '#0,0', 'event', { type: 'shot', key: '1:0', data: { n: 7 }, id: 1 }, 'player', 0, 'owner-a', '1');
		const delivered = wireCalls.filter((c) => c.event === 'event');
		expect(delivered).toHaveLength(1);
		expect(delivered[0].topic).toBe('__smoothcell:' + topic + '#0,0');
		expect(delivered[0].options?.excludeWs).toBe(ws);
	});

	it('delivers cell-scoped toAuthor events to remote authors outside the target cell without double-delivering subscribed authors', async () => {
		const wireCalls = [];
		const directSent = [];
		platform.registerWireCodec = () => {};
		platform.publishWire = (t, event, data, codec, options) => {
			wireCalls.push({ topic: t, event, data, options });
			return true;
		};
		platform.sendWire = (targetWs, t, event, data) => {
			directSent.push({ ws: targetWs, topic: t, event, data });
			return 1;
		};

		// Owner side: remote author at (0,0) emits a toAuthor event at distant pos (5000,5000) -> cell 19,19.
		declare({
			apply(state, cmd, ctx) {
				if (cmd.fire) ctx.emitEvent('impact', { tag: 'distant' }, { pos: { x: 5000, y: 5000 }, toAuthor: true });
				return state;
			},
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
		await rpc('sync');
		const baseWire = '__smooth:' + topic;
		handlers.onSync(baseWire, 'remote-author', 'edge-b', 'corr-ta-1');
		handlers.onCommand(baseWire, 'remote-author', 'edge-b', [{ id: 1, cmd: { fire: true } }]);
		fire();
		const relays = platform.smooth.relayBroadcast.mock.calls.filter((c) => c[1] === 'event' || c[1] === '__author-event');
		expect(relays).toHaveLength(2);
		expect(relays[0][0]).toBe('__smoothcell:' + topic + '#19,19');
		expect(relays[0][1]).toBe('event');
		expect(relays[0][3]).toBeUndefined();
		expect(relays[1][0]).toBe('__smoothcell:' + topic + '#19,19');
		expect(relays[1][1]).toBe('__author-event');
		expect(relays[1][3]).toBe('remote-author');

		// Non-owner side: local author is subscribed to cell 0,0 (NOT 19,19) -> direct fallback delivers once.
		_resetSmooth();
		wireCalls.length = 0;
		directSent.length = 0;
		grant = null;
		declare({
			interest: { cells: true, radius: 100, cell: 256, position: (s) => ({ x: s.x, y: s.y }) }
		});
		const syncReq = rpc('sync');
		for (let i = 0; i < 100 && !platform.smooth.requestSync.mock.calls.length; i++) await settle();
		const [syncWire, , , syncCorr] = platform.smooth.requestSync.mock.calls.at(-1);
		handlers.onSyncReply(syncWire, syncCorr, { ack: 0, states: [{ key: 'player', state: { x: 10, y: 10 } }] }, '1');
		await syncReq;
		const evPayload = { type: 'impact', key: '1:0', data: { tag: 'distant' }, id: 1 };
		handlers.onBroadcast('__smoothcell:' + topic + '#19,19', 'event', evPayload, undefined, 0, 'owner-a', '1');
		handlers.onBroadcast('__smoothcell:' + topic + '#19,19', '__author-event', evPayload, 'player', 1, 'owner-a', '1');
		expect(wireCalls.filter((c) => c.event === 'event')).toHaveLength(1);
		expect(directSent.filter((c) => c.event === 'event' && c.ws === ws)).toHaveLength(1);

		// When the author IS subscribed to the event's cell (0,0), __author-event must NOT double-deliver.
		directSent.length = 0;
		handlers.onBroadcast('__smoothcell:' + topic + '#0,0', 'event', evPayload, undefined, 2, 'owner-a', '1');
		handlers.onBroadcast('__smoothcell:' + topic + '#0,0', '__author-event', evPayload, 'player', 3, 'owner-a', '1');
		expect(directSent.filter((c) => c.event === 'event' && c.ws === ws)).toHaveLength(0);
	});
});

it('tracks the relayed view across a same-edge remount without resetting a resync', async () => {
	declare();
	await rpc('sync');
	const wire = '__smooth:' + topic;
	const a = crypto.randomUUID(), b = crypto.randomUUID();
	const command = (view, id) => handlers.onCommand(wire, 'remote', 'edge', [{ id, cmd: { dx: 1 }, __smoothView: view }]);
	handlers.onSync(wire, 'remote', 'edge', 'edge:1:view:' + a);
	command(a, 200);
	fire(); await settle();
	const entity = _smoothTopics.get(topic).authority.get('remote');
	expect(entity.lastAckedId).toBe(200);
	handlers.onSync(wire, 'remote', 'edge', 'edge:2:view:' + a);
	expect(entity.lastAckedId).toBe(200);
	handlers.onSync(wire, 'remote', 'edge', 'edge:3:view:' + b);
	handlers.onSync(wire, 'remote', 'edge', 'edge:1:view:' + a);
	command(a, 201);
	command(b, 1);
	fire(); await settle();
	expect(entity.lastAckedId).toBe(1);
	expect(entity.state.x).toBe(2);
	expect(platform.smooth.relayAck.mock.calls.map(call => call[3].__smoothView)).toEqual([a, b]);
});

it('ignores a delayed acknowledgement from the previous view at the same owner epoch', async () => {
	grant = null;
	declare();
	const wire = '__smooth:' + topic;
	const a = crypto.randomUUID(), b = crypto.randomUUID();
	await answerSync(rpc('sync', [{ __smoothView: a }]));
	platform.smooth.requestSync.mockClear();
	await answerSync(rpc('sync', [{ __smoothView: b }]));
	const ack = { id: 1, state: { x: 1, y: 1 }, t: 1 };
	handlers.onAck(wire, 'player', { ...ack, __smoothView: a }, '2');
	expect(platform.sent.filter(m => m.event === 'ack')).toEqual([]);
	handlers.onAck(wire, 'player', { ...ack, __smoothView: b }, '2');
	expect(platform.sent.filter(m => m.event === 'ack').map(m => m.data)).toEqual([ack]);
});

describe('coordinator recovery and custom subscriber delivery', () => {
	function expireCoordinatorCall() {
		const deadline = [...timers].find(([, timer]) => timer.at === mono + 30000);
		expect(deadline).toBeDefined();
		timers.delete(deadline[0]);
		mono = deadline[1].at;
		deadline[1].fn();
	}

	it('reacquires ownership after a failed dev reload interrupts an in-flight acquisition', async () => {
		const coordinator = platform.smooth;
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		// Demote via failed renewal so record keeps its live subscriber in registry, then start a re-acquisition.
		coordinator.renewOwner.mockResolvedValueOnce(null);
		fire();
		await settle();
		expect(record.owned).toBe(false);

		let resolveFirstAcquire;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveFirstAcquire = resolve; }));
		const pendingSync = rpc('sync');
		await settle();
		expect(resolveFirstAcquire).toBeTypeOf('function');

		// Dev reload starts while acquisition is in flight, then fails and restores AFTER first acquire settles.
		const snap = _prepareHmr();
		resolveFirstAcquire({ epoch: '2', leaseMs: 100 });
		await settle();
		coordinator.acquireOwner.mockResolvedValueOnce({ epoch: '3', leaseMs: 100 });
		_restoreHmr(snap);
		await settle();
		await settle();

		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('3');
		// Settle the interrupted sync if still pending.
		await pendingSync.catch(() => {});
	});

	it('reacquires ownership when _restoreHmr runs before an interrupted in-flight acquire settles', async () => {
		const coordinator = platform.smooth;
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		const record = _smoothTopics.get(topic);
		coordinator.renewOwner.mockResolvedValueOnce(null);
		fire();
		await settle();
		expect(record.owned).toBe(false);

		let resolveFirstAcquire;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveFirstAcquire = resolve; }));
		const pendingSync = rpc('sync');
		await settle();
		expect(resolveFirstAcquire).toBeTypeOf('function');

		// Restore happens BEFORE the interrupted first acquire settles; restore must wait for it and start a fresh acquire.
		const snap = _prepareHmr();
		coordinator.acquireOwner.mockResolvedValueOnce({ epoch: '3', leaseMs: 100 });
		_restoreHmr(snap);
		await settle();
		// The old operation can outlast a normal RPC wait. Restore cannot
		// rely on a new client arriving to retry acquisition.
		const later = mono + 2500;
		while ([...timers.values()].some(timer => timer.at <= later)) {
			fire();
			await settle();
		}
		mono = later;

		resolveFirstAcquire({ epoch: '2', leaseMs: 100 });
		await settle();
		await settle();

		expect(_smoothTopics.get(topic)).toBe(record);
		expect(record.owned).toBe(true);
		expect(record.ownerEpoch).toBe('3');
		expect(coordinator.releaseOwner).toHaveBeenCalledWith('__smooth:' + topic, '2');
		await pendingSync.catch(() => {});
	});

	it('does not release a live reacquired tenure when an earlier timed-out acquireOwner settles late', async () => {
		// Pre-v1: instance-only releaseOwner(topic) must NOT fire if this worker holds a live reacquired tenure.
		const coordinator = platform.smooth;
		delete coordinator.ownershipVersion;
		let lateLegacyResolve;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { lateLegacyResolve = resolve; }));
		declare();
		const hungLegacy = rpc('sync');
		await settle();
		expireCoordinatorCall();
		expect((await answerSync(hungLegacy)).ok).toBe(true);

		// Reacquire a fresh live pre-v1 tenure before the hung acquire resolves.
		coordinator.acquireOwner.mockResolvedValueOnce(true);
		ws = mockWs({ id: 'reacquired-legacy' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(true);
		coordinator.releaseOwner.mockClear();

		// Hung acquire now settles positively -> must NOT release the live tenure.
		lateLegacyResolve(true);
		await settle();
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(coordinator.releaseOwner).not.toHaveBeenCalled();

		// v1: same-epoch late grant must NOT release a live unexpired tenure holding that epoch.
		_prepareHmr();
		coordinator.ownershipVersion = 1;
		coordinator.releaseOwner.mockClear();
		coordinator.requestSync.mockClear();
		let lateV1Resolve;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { lateV1Resolve = resolve; }));
		declare();
		ws = mockWs({ id: 'v1-a' });
		const hungV1 = rpc('sync');
		await settle();
		expireCoordinatorCall();
		expect((await answerSync(hungV1, '1')).ok).toBe(true);

		let resolveNew;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
		ws = mockWs({ id: 'v1-b' });
		const reacquire = rpc('sync');
		await settle();
		coordinator.releaseOwner.mockClear();
		lateV1Resolve({ epoch: '9', leaseMs: 100 });
		await settle();
		resolveNew({ epoch: '9', leaseMs: 100 });
		expect((await reacquire).ok).toBe(true);
		expect(_smoothTopics.get(topic).ownerEpoch).toBe('9');
		expect(_smoothTopics.get(topic).owned).toBe(true);
		expect(coordinator.releaseOwner).not.toHaveBeenCalled();
	});

	it('prevents ownership adoption when a timed-out pre-v1 releaseOwner finishes during snapshot load', async () => {
		const coordinator = platform.smooth;
		delete coordinator.ownershipVersion;
		coordinator.acquireOwner.mockResolvedValue(true);
		let finishLateRelease;
		coordinator.releaseOwner.mockImplementationOnce(() => new Promise(resolve => { finishLateRelease = resolve; }));
		declare({ snapshot: true });
		coordinator.readSnapshot.mockResolvedValueOnce(null);
		expect((await rpc('sync')).ok).toBe(true);
		close(ws, { platform });
		await settle();

		expireCoordinatorCall();
		await settle();

		// Start reacquisition which pauses inside readSnapshot (ownerLoading = true, owned = false).
		let finishSnapshot;
		coordinator.readSnapshot.mockImplementationOnce(() => new Promise(resolve => { finishSnapshot = resolve; }));
		ws = mockWs({ id: 'loading-reacquire' });
		const reacquireSync = rpc('sync');
		await settle();
		expect(finishSnapshot).toBeTypeOf('function');
		const liveRec = _smoothTopics.get(topic);
		expect(liveRec.ownerLoading).toBe(true);
		expect(liveRec.owned).toBe(false);

		// Earlier timed-out pre-v1 release completes during snapshot load -> must invalidate the in-flight adoption.
		finishLateRelease();
		await settle();
		finishSnapshot(null);
		expect((await answerSync(reacquireSync)).ok).toBe(true);
		expect(liveRec.owned).toBe(false);
	});

	it.each([100, 60000])('bounds a hung acquisition and snapshot and releases unused grants (lease %i ms)', async leaseMs => {
		const coordinator = platform.smooth;
		const wireTopic = '__smooth:' + topic;
		let lateResolve;
		coordinator.acquireOwner.mockImplementationOnce(() => new Promise(resolve => { lateResolve = resolve; }));
		declare();
		const hungSync = rpc('sync');
		await settle();

		// Trigger the 30s acquisition safety deadline.
		expireCoordinatorCall();
		expect((await answerSync(hungSync)).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(false);

		// A late positive grant arriving after timeout must be released immediately.
		lateResolve({ epoch: '4', leaseMs: 100 });
		await settle();
		expect(coordinator.releaseOwner).toHaveBeenCalledWith(wireTopic, '4');

		// A missing snapshot must not promote an empty authority, even with lease time left.
		coordinator.requestSync.mockClear();
		coordinator.acquireOwner.mockResolvedValueOnce({ epoch: '5', leaseMs });
		coordinator.readSnapshot.mockImplementationOnce(() => new Promise(() => {}));
		_prepareHmr();
		declare({ snapshot: true });
		const snapSync = rpc('sync');
		await settle();
		expireCoordinatorCall();
		expect((await answerSync(snapSync, '6')).ok).toBe(true);
		expect(coordinator.releaseOwner).toHaveBeenCalledWith(wireTopic, '5');
	});

	it('demotes a newly reacquired pre-v1 tenure if the earlier timed-out releaseOwner completes late', async () => {
		const coordinator = platform.smooth;
		delete coordinator.ownershipVersion;
		coordinator.acquireOwner.mockResolvedValue(true);
		let finishLateRelease;
		coordinator.releaseOwner.mockImplementationOnce(() => new Promise(resolve => { finishLateRelease = resolve; }));
		declare();
		expect((await rpc('sync')).ok).toBe(true);
		close(ws, { platform });
		await settle();

		// Advance past the 30s release safety deadline so a replacement sync reacquires ownership.
		expireCoordinatorCall();
		await settle();

		ws = mockWs({ id: 'reacquired' });
		expect((await rpc('sync')).ok).toBe(true);
		expect(_smoothTopics.get(topic).owned).toBe(true);

		// Late instance-only release now completes on the coordinator -> must demote the live record immediately.
		finishLateRelease();
		await settle();
		expect(_smoothTopics.get(topic).owned).toBe(false);
	});

	it('delivers non-forEachSubscriber broadcasts to all tabs sharing an identity', async () => {
		const coordinator = platform.smooth;
		// Wire-capable platform without forEachSubscriber enters the per-socket fallback in _smoothPublishExcluding.
		delete platform.forEachSubscriber;
		platform.publishWire = vi.fn();
		delete platform.sendWire;
		coordinator.acquireOwner.mockResolvedValue(null);
		declare();

		const tab1 = mockWs({ id: 'same-user' });
		const tab2 = mockWs({ id: 'same-user' });
		const joinTab = async (sock) => {
			coordinator.requestSync.mockClear();
			ws = sock;
			const p = rpc('sync');
			return answerSync(p, '2');
		};
		expect((await joinTab(tab1)).ok).toBe(true);
		expect((await joinTab(tab2)).ok).toBe(true);
		// Two concurrent joining tabs for another identity produce a multi-socket exclude set,
		// exercising _smoothPublishExcluding while tab1 and tab2 share the 'same-user' identity.
		coordinator.requestSync.mockClear();
		const tab3a = mockWs({ id: 'other-user' });
		ws = tab3a;
		const tab3aJoin = rpc('sync');
		await settle();
		const tab3aCorr = coordinator.requestSync.mock.calls.at(-1)[3];
		const tab3b = mockWs({ id: 'other-user' });
		ws = tab3b;
		const tab3bJoin = rpc('sync');
		await settle();
		const tab3bCorr = coordinator.requestSync.mock.calls.at(-1)[3];

		platform.sent.length = 0;
		const wireTopic = '__smooth:' + topic;
		handlers.onBroadcast(wireTopic, 'update', { key: 'other-user', data: { x: 9 } }, 'other-user', 1, 'remote-owner', '2');
		const recipients = platform.sent.filter(f => f.topic === wireTopic && f.event === 'update').map(f => f.ws);
		expect(recipients).toContain(tab1);
		expect(recipients).toContain(tab2);
		expect(recipients).not.toContain(tab3a);
		expect(recipients).not.toContain(tab3b);

		handlers.onSyncReply(wireTopic, tab3aCorr, { ack: 0, states: [] }, '2');
		handlers.onSyncReply(wireTopic, tab3bCorr, { ack: 0, states: [] }, '2');
		expect((await tab3aJoin).ok).toBe(true);
		expect((await tab3bJoin).ok).toBe(true);
		close(tab1, { platform });
		expect(_smoothTopics.get(topic).closeMembers.has(tab1)).toBe(false);
		close(tab2, { platform });
		close(tab3a, { platform });
		close(tab3b, { platform });
	});
});
