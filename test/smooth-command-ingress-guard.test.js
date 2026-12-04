import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

describe('binary smooth command ingress security and diagnostics', () => {
	let api, lifecycle, runtime, events, unsink, ingressRoute, serial = 0;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		lifecycle = await import('../src/server/lifecycle.js');
		runtime = await import('../src/shared/runtime.js');
		events = [];
		unsink = api.setOperationalEventSink((record) => { events.push(record); });
		ingressRoute = null;
		api._setSmoothRuntime({
			SMOOTH_TOPIC_PREFIX: '__smooth:',
			SMOOTH_COMMAND_CAPABILITY: 'smooth.command:1',
			decodeSmoothCommandBatch: (x) => x,
			registerIngress(_cap, spec) { ingressRoute = spec.route; },
			createSmoothWireCodec: () => ({ encode: (v) => v, decode: (v) => v }),
			createSmoothAuthority: ({ initial, apply }) => {
				const map = new Map();
				return {
					get size() { return map.size; },
					get: (k) => map.get(k),
					ensure: (k, ws, init) => {
						let e = map.get(k);
						if (!e) { e = { ws, state: structuredClone(init ?? initial), lastAckedId: 0 }; map.set(k, e); }
						else if (e.ws !== ws) { e.ws = ws; e.lastAckedId = 0; }
						return { state: e.state, lastAckedId: e.lastAckedId };
					},
					catalog: () => [...map.entries()].map(([key, e]) => ({ key, state: e.state })),
					remove: (k) => map.delete(k),
					removeWs: (ws) => {
						const out = [];
						for (const [k, e] of map) if (e.ws === ws) { map.delete(k); out.push(k); }
						return out;
					},
					enqueue: (k, batch) => {
						const rec = map.get(k);
						if (!rec) return false;
						for (const item of batch) rec.state = apply(rec.state, item.cmd);
						return false;
					},
					drain: () => ({ updates: [], acks: [], events: [], idle: true })
				};
			}
		});
	});

	afterEach(() => {
		unsink?.();
		api._resetSmooth();
		api._setSmoothRuntime(null);
		lifecycle._resetLifecycle();
		runtime.resetRuntimeEnv();
		delete globalThis.__uws_dev_platform;
		vi.restoreAllMocks();
	});

	const refusals = (reason) => events.filter((e) => e.event === 'smooth.command.frame-refused' && (!reason || e.attributes.reason === reason));

	function registerSmooth({ dynamic = true } = {}) {
		const id = 'sm' + ++serial;
		const applied = [];
		const exp = api.live.smooth({
			topic: dynamic ? (ctx, room) => `${id}:${room}` : `${id}:static`,
			...(dynamic ? { topicArgs: 1 } : {}),
			tickMs: 50,
			initial: { x: 0 },
			apply: (state, cmd) => { applied.push(cmd); return { x: state.x + (cmd.dx || 0) }; }
		});
		const syncPath = `${id}/shape/__smooth/sync`;
		const cmdPath = `${id}/shape/__smooth/command`;
		api.__register(syncPath, exp.__smoothSync, id);
		api.__register(cmdPath, exp.__smoothCommand, id);
		return { id, applied, syncPath, cmdPath };
	}

	async function sendJsonRpc(ws, platform, path, args = [], hook = api.message) {
		const id = 'r' + ++serial;
		hook(ws, { data: toArrayBuffer({ rpc: path, id, args }), platform });
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === id)).toBeDefined());
		return platform.sent.find((f) => f.event === id).data;
	}

	it('keeps the fixed message policy for binary commands alongside unrelated JSON work', async () => {
		const configuredCalls = [];
		const otherCalls = [];
		const hook = api.createMessage({ beforeExecute: (_ws, path) => { configuredCalls.push(path); } });
		const other = api.createMessage({ beforeExecute: (_ws, path) => { otherCalls.push(path); } });
		const hooks = api.realtime({ message: hook });
		const shape = registerSmooth();
		api.__register('status/check', api.live(() => 'ok'));
		const platform = mockPlatform();
		const ws = mockWs({ id: 'alice' });
		hooks.open(ws, { platform });
		expect(await sendJsonRpc(ws, platform, 'status/check', [], other)).toMatchObject({ ok: true, data: 'ok' });
		expect(await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], hooks.message)).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 1 } }], platform);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 1 }]));
		expect(configuredCalls).toEqual([shape.syncPath, shape.cmdPath]);
		expect(otherCalls).toEqual(['status/check']);
	});

	it('keeps a standalone createMessage hook on JSON until the server declares it at open', async () => {
		const shape = registerSmooth();
		const hook = api.createMessage({ beforeExecute() {} });
		const platform = mockPlatform();
		const legacy = mockWs({ id: 'legacy' });
		api.realtime().open(legacy, { platform });
		const legacyReply = await sendJsonRpc(legacy, platform, shape.syncPath, ['r1'], hook);
		expect(legacyReply.ok).toBe(true);
		expect(legacyReply.data).not.toHaveProperty('commandIngress');

		const configured = mockWs({ id: 'configured' });
		const hooks = api.realtime({ message: hook });
		hooks.open(configured, { platform });
		expect(await sendJsonRpc(configured, platform, shape.syncPath, ['r1'], hooks.message)).toMatchObject({ ok: true, data: { commandIngress: 1 } });
	});

	it('retires old binary policy after hook reload and binds the replacement on reconnect', async () => {
		const oldSeen = [];
		const newSeen = [];
		const old = api.realtime({ message: api.createMessage({ beforeExecute: (_ws, path) => { oldSeen.push(path); } }) });
		const replacement = api.realtime({ message: api.createMessage({ beforeExecute: (_ws, path) => { newSeen.push(path); } }) });
		const shape = registerSmooth();
		const first = mockPlatform();
		first.processId = 'running-dev-server';
		globalThis.__uws_dev_platform = first;
		const oldSocket = mockWs({ id: 'alice' });
		old.open(oldSocket, { platform: first });
		expect(await sendJsonRpc(oldSocket, first, shape.syncPath, ['r1'], old.message)).toMatchObject({ ok: true, data: { commandIngress: 1 } });

		const next = mockPlatform();
		next.processId = first.processId;
		globalThis.__uws_dev_platform = next;
		ingressRoute(oldSocket, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 1 } }], first);
		expect(refusals('connection')).toHaveLength(1);
		expect(oldSeen).toEqual([shape.syncPath]);

		const fresh = mockWs({ id: 'alice' });
		replacement.open(fresh, { platform: next });
		expect(await sendJsonRpc(fresh, next, shape.syncPath, ['r1'], replacement.message)).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		ingressRoute(fresh, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 2 } }], next);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 2 }]));
		expect(newSeen).toEqual([shape.syncPath, shape.cmdPath]);
	});

	it('validates bind target room length against handler topic arity for dynamic and static smooth exports', async () => {
		const dyn = registerSmooth({ dynamic: true });
		const stat = registerSmooth({ dynamic: false });
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		api.realtime({ message: api.message }).open(ws, { platform });
		expect(await sendJsonRpc(ws, platform, dyn.syncPath, ['r1'])).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		expect(await sendJsonRpc(ws, platform, stat.syncPath, [])).toMatchObject({ ok: true });

		// Dynamic (arity 1): extra room arg attempting to spoof batch is refused with 'target'.
		ingressRoute(ws, { path: dyn.cmdPath, room: ['r1', [{ id: 1, cmd: { dx: 999 } }]] }, [], platform);
		// Dynamic (arity 1): missing or empty room is refused with 'target'.
		ingressRoute(ws, { path: dyn.cmdPath }, [{ id: 2, cmd: { dx: 888 } }], platform);
		ingressRoute(ws, { path: dyn.cmdPath, room: [] }, [{ id: 3, cmd: { dx: 777 } }], platform);
		// Static (arity 0): extra room arg is refused with 'target'.
		ingressRoute(ws, { path: stat.cmdPath, room: ['r1'] }, [{ id: 4, cmd: { dx: 666 } }], platform);
		await new Promise((r) => setTimeout(r, 20));
		expect(dyn.applied).toEqual([]);
		expect(stat.applied).toEqual([]);
		expect(refusals('target')).toHaveLength(1);

		// Valid arity works for both: room: ['r1'] for dynamic, room: [] and omitted room for static.
		ingressRoute(ws, { path: dyn.cmdPath, room: ['r1'] }, [{ id: 5, cmd: { dx: 11 } }], platform);
		ingressRoute(ws, { path: stat.cmdPath, room: [] }, [{ id: 6, cmd: { dx: 22 } }], platform);
		ingressRoute(ws, { path: stat.cmdPath }, [{ id: 7, cmd: { dx: 33 } }], platform);
		await vi.waitFor(() => expect(dyn.applied).toEqual([{ dx: 11 }]));
		await vi.waitFor(() => expect(stat.applied).toEqual([{ dx: 22 }, { dx: 33 }]));
	});

	it('rate-limits and counts smooth.command.frame-refused per reason', async () => {
		let shift = 0;
		runtime.setRuntimeEnv({ clock: { monotonic: () => performance.now() + shift } });
		api.__register('probe/plain', api.live(() => 'ok'), 'probe');
		const shape = registerSmooth({ dynamic: true });
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// 1 'connection' refusal
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [], platform);
		expect(refusals('connection')).toHaveLength(1);
		expect(refusals('connection')[0].attributes.refused).toBe(1);

		// Open the fixed lane before testing refusal accounting.
		api.realtime({ message: api.message }).open(ws, { platform });
		expect(await sendJsonRpc(ws, platform, shape.syncPath, ['r1'])).toMatchObject({ ok: true });
		for (let i = 0; i < 100; i++) ingressRoute(ws, { path: 'probe/plain', room: [] }, [], platform);
		for (let i = 0; i < 50; i++) ingressRoute(ws, { path: shape.cmdPath, room: ['r1', 'extra'] }, [], platform);
		await vi.waitFor(() => expect(refusals('handler')).toHaveLength(1));
		await vi.waitFor(() => expect(refusals('target')).toHaveLength(1));
		expect(refusals('handler')[0].attributes.refused).toBe(1);
		expect(refusals('target')[0].attributes.refused).toBe(1);

		// Advance past 60s and emit one more of each reason: exact accumulated counts reported per reason.
		shift += 61000;
		ingressRoute(ws, { path: 'probe/plain', room: [] }, [], platform);
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1', 'extra'] }, [], platform);
		await vi.waitFor(() => expect(refusals('handler')).toHaveLength(2));
		await vi.waitFor(() => expect(refusals('target')).toHaveLength(2));
		expect(refusals('handler')[1].attributes.refused).toBe(100);
		expect(refusals('target')[1].attributes.refused).toBe(50);
	});

	it('invalidates lanes on dev hooks reload even when createMessage({ platform }) returns a plain wrapper without prototype or processId', async () => {
		const oldSeen = [];
		const shape = registerSmooth({ dynamic: true });
		const stripTransform = (p) => ({
			send: (...a) => p.send(...a),
			publish: (...a) => p.publish(...a),
			subscribe: (...a) => p.subscribe(...a),
			unsubscribe: (...a) => p.unsubscribe(...a),
			authorizeWireSubscribe: () => 'strict'
		});
		const oldHook = api.createMessage({
			platform: stripTransform,
			beforeExecute(_ws, path) { oldSeen.push(path); }
		});

		const base1 = mockPlatform();
		base1.processId = 'dev-strip-1';
		globalThis.__uws_dev_platform = base1;
		const p1 = Object.create(base1);

		const ws = mockWs({ id: 'u1' });
		api.realtime({ message: oldHook }).open(ws, { platform: p1 });
		oldHook(ws, { data: toArrayBuffer({ rpc: shape.syncPath, id: 'st1', args: ['r1'] }), platform: p1 });
		await vi.waitFor(() => expect(base1.sent.find((f) => f.event === 'st1')).toBeDefined());
		expect(oldSeen).toEqual([shape.syncPath]);

		// Reload without init: __uws_dev_platform swaps to base2.
		const base2 = mockPlatform();
		base2.processId = 'dev-strip-1';
		globalThis.__uws_dev_platform = base2;
		const p2 = Object.create(base2);

		// Binary frame on p2 must be refused with 'connection', never invoking oldHook's beforeExecute.
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 777 } }], p2);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([]);
		expect(oldSeen).toEqual([shape.syncPath]);
		expect(refusals('connection')).toHaveLength(1);
	});

	it('does not throw in dev mode when platform is null, undefined, or a throwing proxy', async () => {
		const shape = registerSmooth({ dynamic: true });
		const base = mockPlatform();
		base.processId = 'dev-null-1';
		globalThis.__uws_dev_platform = base;

		const ws = mockWs({ id: 'u1' });
		const undefHook = api.createMessage({ platform: () => undefined });
		expect(() => undefHook(ws, { data: toArrayBuffer({ rpc: shape.syncPath, id: 'n1', args: ['r1'] }), platform: base })).not.toThrow();
		expect(() => undefHook(ws, { data: toArrayBuffer({ rpc: shape.syncPath, id: 'n2', args: ['r1'] }), platform: base })).not.toThrow();
		expect(() => ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 1 } }], base)).not.toThrow();

		const throwingProxy = new Proxy({}, {
			getPrototypeOf() { throw new Error('trap boom'); },
			get(_t, prop) { if (prop === 'processId') throw new Error('prop boom'); return undefined; }
		});
		api.realtime({ authorizeWireSubscribe: false });
		const ws2 = mockWs({ id: 'u2' });
		expect(() => api.handleRpc(ws2, toArrayBuffer({ rpc: shape.syncPath, id: 'n3', args: ['r1'] }), null)).not.toThrow();
		expect(() => api.handleRpc(ws2, toArrayBuffer({ rpc: shape.syncPath, id: 'n4', args: ['r1'] }), throwingProxy)).not.toThrow();
		expect(() => ingressRoute(ws2, { path: shape.cmdPath, room: ['r1'] }, [{ id: 2, cmd: { dx: 2 } }], throwingProxy)).not.toThrow();
		api.realtime({ authorizeWireSubscribe: true });
	});

	it('rejects invalid room arity before guard and beforeExecute, and accepts omitted room for 0-arg topic functions', async () => {
		const guardCalls = [];
		const beforeCalls = [];
		const hook = api.createMessage({ beforeExecute(_ws, path) { beforeCalls.push(path); } });
		const shape = registerSmooth({ dynamic: true });
		api.__registerGuard(shape.id, () => { guardCalls.push('guard'); });

		const zeroApplied = [];
		const zeroFn = api.live.smooth({
			topic: (ctx) => `zero:${ctx.user.id}`,
			topicArgs: 0,
			tickMs: 50,
			initial: { x: 0 },
			apply: (state, cmd) => { zeroApplied.push(cmd); return { x: state.x + (cmd.dx || 0) }; }
		});
		api.__register('z0/shape/__smooth/sync', zeroFn.__smoothSync, 'z0');
		api.__register('z0/shape/__smooth/command', zeroFn.__smoothCommand, 'z0');

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });
		api.realtime({ message: hook }).open(ws, { platform });
		expect(await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], hook)).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		expect(await sendJsonRpc(ws, platform, 'z0/shape/__smooth/sync', [], hook)).toMatchObject({ ok: true });
		guardCalls.length = 0;
		beforeCalls.length = 0;

		// Invalid arity must be refused before module guard or beforeExecute runs.
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1', 'extra'] }, [{ id: 1, cmd: { dx: 50 } }], platform);
		ingressRoute(ws, { path: shape.cmdPath }, [{ id: 2, cmd: { dx: 60 } }], platform);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([]);
		expect(guardCalls).toEqual([]);
		expect(beforeCalls).toEqual([]);
		expect(refusals('target')).toHaveLength(1);

		// 0-arg dynamic topic function (topicArgs: 0) accepts omitted room and empty array.
		ingressRoute(ws, { path: 'z0/shape/__smooth/command' }, [{ id: 3, cmd: { dx: 7 } }], platform);
		ingressRoute(ws, { path: 'z0/shape/__smooth/command', room: [] }, [{ id: 4, cmd: { dx: 8 } }], platform);
		await vi.waitFor(() => expect(zeroApplied).toEqual([{ dx: 7 }, { dx: 8 }]));
	});
});
