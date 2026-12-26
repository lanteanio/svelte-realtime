// The topic's wire views (`config.wire`): states pack at every client wire
// boundary (tick updates, acknowledgements, the sync roster), commands unpack
// at the RPC entry before anything downstream sees them, and a malformed
// packed command is dropped, never applied. Uses the scripted-runtime harness
// from smooth.test.js.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { live, handleRpc, __register, _setSmoothRuntime, _resetSmooth } from '../src/server.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { _resetTenantResolver } from '../src/server/tenant.js';

const textEncoder = new TextEncoder();
const toArrayBuffer = (obj) => textEncoder.encode(JSON.stringify(obj)).buffer;

let _id = 0;

async function call(ws, platform, path, args) {
	const before = platform.sent.length;
	handleRpc(ws, toArrayBuffer({ rpc: path, id: 'c' + ++_id, args }), platform);
	await vi.advanceTimersByTimeAsync(1);
	return platform.sent[before]?.data;
}

function fakeRuntime() {
	const entities = new Map();
	const calls = { enqueue: [] };
	let drainQueue = [];
	const authority = {
		ensure(key, ws, initial) {
			let e = entities.get(key);
			if (e === undefined) {
				e = { state: initial, ws, lastAckedId: 0 };
				entities.set(key, e);
			}
			return { state: e.state, lastAckedId: e.lastAckedId };
		},
		get(key) {
			return entities.get(key);
		},
		enqueue(key, batch) {
			calls.enqueue.push({ key, batch });
			return true;
		},
		drain() {
			const result = drainQueue.length > 0 ? drainQueue.shift() : { updates: [], acks: [], events: [], idle: true };
			for (const u of (result.updates || [])) {
				const e = entities.get(u.key);
				if (e) e.state = u.state;
			}
			return result;
		},
		remove(key) {
			return entities.delete(key);
		},
		removeWs() {
			return [];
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
		queueDrain(result) {
			drainQueue.push(result);
		},
		mod: {
			SMOOTH_TOPIC_PREFIX: '__smooth:',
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

function wirePlatform() {
	const p = mockPlatform();
	p.wirePublished = [];
	p.wireSent = [];
	p.publishWire = (topic, event, data, codec, options) => {
		p.wirePublished.push({ topic, event, data, options });
		return true;
	};
	p.sendWire = (ws, topic, event, data) => {
		p.wireSent.push({ ws, topic, event, data });
		return 1;
	};
	return p;
}

// The app's wire views: a state {x,y} rides as [x,y]; a command {dx,dy}
// rides as [dx,dy]. Distinct shapes so a value that skipped its codec is
// unmistakable.
const stateWire = {
	pack: (s) => [s.x, s.y],
	unpack: (a) => ({ x: a[0], y: a[1] })
};
const commandWire = {
	pack: (c) => [c.dx || 0, c.dy || 0],
	unpack: (a) => {
		if (!Array.isArray(a) || a.length !== 2) throw new Error('bad command record');
		return { dx: a[0], dy: a[1] };
	}
};

function registerSmooth(moduleName, smoothExport) {
	__register(moduleName + '/shape/__smooth/sync', smoothExport.__smoothSync, moduleName);
	__register(moduleName + '/shape/__smooth/command', smoothExport.__smoothCommand, moduleName);
	__register(moduleName + '/shape/__smooth/center', smoothExport.__smoothCenter, moduleName);
	__register(moduleName + '/shape/__smooth/shoot', smoothExport.__smoothShoot, moduleName);
}

let moduleSeq = 0;

function declareShape(extra = {}) {
	const name = 'wv' + ++moduleSeq;
	const shape = live.smooth({
		topic: (ctx, roomId) => 'shape:' + roomId,
		topicArgs: 1,
		apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
		initial: { x: 0, y: 0 },
		wire: { state: stateWire, command: commandWire },
		...extra
	});
	registerSmooth(name, shape);
	return { name, shape };
}

describe('live.smooth wire config validation', () => {
	const base = { topic: 't', apply: () => ({}), initial: {} };
	it('rejects a non-object wire', () => {
		expect(() => live.smooth({ ...base, wire: 5 })).toThrow('wire');
		expect(() => live.smooth({ ...base, wire: null })).toThrow('wire');
	});
	it('rejects a half codec pair', () => {
		expect(() => live.smooth({ ...base, wire: { state: { pack() {} } } })).toThrow('wire.state');
		expect(() => live.smooth({ ...base, wire: { command: { unpack() {} } } })).toThrow('wire.command');
	});
	it('accepts an empty wire object as off', () => {
		expect(() => live.smooth({ ...base, wire: {} })).not.toThrow();
	});
});

describe('live.smooth wire views', () => {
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

	it('returns the sync roster packed', async () => {
		const { name } = declareShape();
		const ws = mockWs({ id: 'u1' });
		const res = await call(ws, wirePlatform(), name + '/shape/__smooth/sync', ['r1']);
		expect(res.ok).toBe(true);
		expect(res.data.states).toEqual([{ key: 'u1', state: [0, 0] }]);
	});

	it('publishes tick updates and sends acks packed', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 5, y: 2 }, ws, commanded: true }],
			acks: [{ ws, id: 1, state: { x: 5, y: 2 } }],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: [5, 2] }]]);
		await vi.advanceTimersByTimeAsync(20);
		const update = platform.wirePublished.find((f) => f.event === 'update');
		expect(update.data).toEqual({ key: 'u1', data: [5, 2] });
		const ack = platform.wireSent.find((f) => f.event === 'ack');
		expect(ack.data.state).toEqual([5, 2]);
		expect(ack.data.id).toBe(1);
	});

	it('unpacks the command batch before the authority sees it', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: [3, 4] }, { id: 2, cmd: [1, 0] }]]);
		expect(rt.calls.enqueue.length).toBe(1);
		expect(rt.calls.enqueue[0].batch).toEqual([
			{ id: 1, cmd: { dx: 3, dy: 4 } },
			{ id: 2, cmd: { dx: 1, dy: 0 } }
		]);
	});

	it('drops a malformed packed command and applies the rest', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [
			{ id: 1, cmd: 'garbage' },
			{ id: 2, cmd: [2, 2] },
			null,
			{ cmd: [9, 9] }
		]]);
		expect(rt.calls.enqueue.length).toBe(1);
		expect(rt.calls.enqueue[0].batch).toEqual([{ id: 2, cmd: { dx: 2, dy: 2 } }]);
	});

	it('drops an all-malformed batch without touching the authority', async () => {
		const { name } = declareShape({ tickMs: 20 });
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: 'garbage' }]]);
		expect(rt.calls.enqueue.length).toBe(0);
	});

	it('leaves the wire byte-identical without a wire config', async () => {
		const name = 'wvoff' + ++moduleSeq;
		const shape = live.smooth({
			topic: (ctx, roomId) => 'shape:' + roomId,
			topicArgs: 1,
			apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y }),
			initial: { x: 0, y: 0 },
			tickMs: 20
		});
		registerSmooth(name, shape);
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const res = await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		expect(res.data.states).toEqual([{ key: 'u1', state: { x: 0, y: 0 } }]);
		rt.queueDrain({
			updates: [{ key: 'u1', state: { x: 1, y: 0 }, ws, commanded: true }],
			acks: [{ ws, id: 1, state: { x: 1, y: 0 } }],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: { dx: 1 } }]]);
		await vi.advanceTimersByTimeAsync(20);
		const update = platform.wirePublished.find((f) => f.event === 'update');
		expect(update.data).toEqual({ key: 'u1', data: { x: 1, y: 0 } });
		const ack = platform.wireSent.find((f) => f.event === 'ack');
		expect(ack.data.state).toEqual({ x: 1, y: 0 });
	});

	it('reuses a single packed state object per changed entity per tick across updates and acks', async () => {
		let packCalls = 0;
		const { name } = declareShape({
			tickMs: 20,
			wire: {
				state: {
					pack: (s) => { packCalls++; return [s.x, s.y]; },
					unpack: (a) => ({ x: a[0], y: a[1] })
				},
				command: commandWire
			}
		});
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const sharedState = { x: 9, y: 4 };
		rt.queueDrain({
			updates: [{ key: 'u1', state: sharedState, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 1, state: sharedState }],
			idle: true
		});
		await call(ws, platform, name + '/shape/__smooth/sync', ['r1']);
		packCalls = 0;
		await call(ws, platform, name + '/shape/__smooth/command', ['r1', [{ id: 1, cmd: [9, 4] }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(packCalls).toBe(1);
		const update = platform.wirePublished.find((f) => f.event === 'update');
		const ack = platform.wireSent.find((f) => f.event === 'ack');
		expect(update.data.data).toEqual([9, 4]);
		expect(ack.data.state).toBe(update.data.data);
	});

	it('reuses a single packed state object across all culled interest subscribers and the owner ack', async () => {
		let packCalls = 0;
		const { name } = declareShape({
			tickMs: 20,
			interest: { radius: 500, position: (s) => ({ x: s.x, y: s.y }) },
			wire: {
				state: {
					pack: (s) => { packCalls++; return [s.x, s.y]; },
					unpack: (a) => ({ x: a[0], y: a[1] })
				},
				command: commandWire
			}
		});
		const platform = wirePlatform();
		const u1 = mockWs({ id: 'u1' });
		const u2 = mockWs({ id: 'u2' });
		const u3 = mockWs({ id: 'u3' });
		await call(u1, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(u2, platform, name + '/shape/__smooth/sync', ['r1']);
		await call(u3, platform, name + '/shape/__smooth/sync', ['r1']);
		await vi.advanceTimersByTimeAsync(20);
		platform.wireSent.length = 0;
		packCalls = 0;

		const moved = { x: 12, y: 7 };
		rt.queueDrain({
			updates: [{ key: 'u1', state: moved, ws: u1, commanded: true }],
			acks: [{ key: 'u1', ws: u1, id: 2, state: moved }],
			idle: true
		});
		await call(u1, platform, name + '/shape/__smooth/command', ['r1', [{ id: 2, cmd: [12, 7] }]]);
		await vi.advanceTimersByTimeAsync(20);

		expect(packCalls).toBe(1);
		const updates = platform.wireSent.filter((f) => f.event === 'update' && f.data.key === 'u1');
		const ack = platform.wireSent.find((f) => f.event === 'ack');
		expect(updates).toHaveLength(2);
		expect(ack.data.state).toEqual([12, 7]);
		expect(updates[0].data.data).toBe(ack.data.state);
		expect(updates[1].data.data).toBe(ack.data.state);
	});

	it('caches a throwing pack once per tick without duplicate error reports across updates and acks', async () => {
		let packCalls = 0;
		let armed = false;
		const errors = [];
		const { name } = declareShape({
			tickMs: 20,
			wire: {
				state: {
					pack: (s) => { if (!armed) return [s.x, s.y]; packCalls++; throw new Error('pack boom'); },
					unpack: (a) => a
				},
				command: commandWire
			}
		});
		const ws = mockWs({ id: 'u1' });
		const platform = wirePlatform();
		const bad = { x: 1, y: 2 };
		rt.queueDrain({
			updates: [{ key: 'u1', state: bad, ws, commanded: true }],
			acks: [{ key: 'u1', ws, id: 1, state: bad }],
			idle: true
		});
		const { onError } = await import('../src/server.js');
		const { state: serverState } = await import('../src/server/state.js');
		const prevErr = serverState.serverErrorHandler;
		onError((path, err) => errors.push({ path, err }));
		try {
			await call(ws, platform, name + '/shape/__smooth/sync', ['r-throw']);
			armed = true;
			await call(ws, platform, name + '/shape/__smooth/command', ['r-throw', [{ id: 1, cmd: [1, 2] }]]);
			await vi.advanceTimersByTimeAsync(20);
		} finally {
			serverState.serverErrorHandler = prevErr;
		}
		expect(packCalls).toBe(1);
		expect(errors).toHaveLength(1);
		expect(platform.wirePublished.filter((f) => f.event === 'update')).toHaveLength(0);
		expect(platform.wireSent.filter((f) => f.event === 'ack')).toHaveLength(0);
	});

	it('caches falsy packed values (undefined, null, false) and keeps -0 distinct from +0', async () => {
		let falsyIdx = 0;
		for (const falsy of [undefined, null, false]) {
			let packCalls = 0;
			const uid = 'uf' + ++falsyIdx;
			const roomId = 'rf' + falsyIdx;
			const { name } = declareShape({
				tickMs: 20,
				wire: {
					state: {
						pack: () => { packCalls++; return falsy; },
						unpack: (a) => a
					},
					command: commandWire
				}
			});
			const ws = mockWs({ id: uid });
			const platform = wirePlatform();
			const st = { x: 3, y: 4 };
			rt.queueDrain({
				updates: [{ key: uid, state: st, ws, commanded: true }],
				acks: [{ key: uid, ws, id: 1, state: st }],
				idle: true
			});
			await call(ws, platform, name + '/shape/__smooth/sync', [roomId]);
			packCalls = 0;
			await call(ws, platform, name + '/shape/__smooth/command', [roomId, [{ id: 1, cmd: [3, 4] }]]);
			await vi.advanceTimersByTimeAsync(20);
			expect(packCalls).toBe(1);
			expect(platform.wirePublished.find((f) => f.event === 'update').data.data).toBe(falsy);
			expect(platform.wireSent.find((f) => f.event === 'ack').data.state).toBe(falsy);
			// All rooms read the one scripted drain, so end this one before the next. Its
			// ticks follow the real clock, no span of the fake one says when it is at rest.
			_resetSmooth();
			_setSmoothRuntime(rt.mod);
		}

		// -0 and +0 primitive states must not alias in the per-tick pack cache.
		const packedInputs = [];
		const { name: zeroName } = declareShape({
			tickMs: 20,
			wire: {
				state: {
					pack: (s) => { packedInputs.push(s); return Object.is(s, -0) ? 'neg' : 'pos'; },
					unpack: (a) => a
				},
				command: commandWire
			}
		});
		const wsA = mockWs({ id: 'a' });
		const wsB = mockWs({ id: 'b' });
		const platform = wirePlatform();
		rt.queueDrain({
			updates: [
				{ key: 'a', state: 0, ws: wsA, commanded: true },
				{ key: 'b', state: -0, ws: wsB, commanded: true }
			],
			acks: [
				{ key: 'a', ws: wsA, id: 1, state: 0 },
				{ key: 'b', ws: wsB, id: 1, state: -0 }
			],
			idle: true
		});
		await call(wsA, platform, zeroName + '/shape/__smooth/sync', ['r-zero']);
		packedInputs.length = 0;
		await call(wsA, platform, zeroName + '/shape/__smooth/command', ['r-zero', [{ id: 1, cmd: [0, 0] }]]);
		await vi.advanceTimersByTimeAsync(20);
		expect(packedInputs).toHaveLength(2);
		expect(Object.is(packedInputs[0], 0)).toBe(true);
		expect(Object.is(packedInputs[1], -0)).toBe(true);
		expect(platform.wireSent.find((f) => f.ws === wsA && f.event === 'ack').data.state).toBe('pos');
		expect(platform.wireSent.find((f) => f.ws === wsB && f.event === 'ack').data.state).toBe('neg');
	});
});
