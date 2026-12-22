import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockContractPlatform, mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

describe('binary smooth command ingress security and diagnostics', () => {
	let api, lifecycle, runtime, events, unsink, ingressRoute, bind, v2, serial = 0;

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
			features: { ingressBind: true },
			SMOOTH_COMMAND_CAPABILITY: 'smooth.command:1',
			decodeSmoothCommandBatch: (x) => x,
			SMOOTH_COMMAND_V2_CAP: 'smooth.command:2',
			CMD_OP_ACTION: 4,
			smoothCommandV2IngressCodec: options => options,
			registerIngress(cap, spec) {
				if (cap === 'smooth.command:2') v2 = spec;
				else { ingressRoute = spec.route; bind = spec.bind; }
			},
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

	function registerSmooth({ dynamic = true, ...extra } = {}) {
		const id = 'sm' + ++serial;
		const applied = [];
		const exp = api.live.smooth({
			topic: dynamic ? (ctx, room) => `${id}:${room}` : `${id}:static`,
			...(dynamic ? { topicArgs: 1 } : {}),
			tickMs: 50,
			initial: { x: 0 },
			apply: (state, cmd) => { applied.push(cmd); return { x: state.x + (cmd.dx || 0) }; },
			...extra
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

	async function joined(extra = {}, hook = api.message, moduleGuard) {
		const shape = registerSmooth({ dynamic: false, ...extra });
		if (moduleGuard) api.__registerGuard(shape.id, moduleGuard);
		const ws = mockWs({ id: 'alice' });
		const platform = mockPlatform();
		api.realtime({ message: hook }).open(ws, { platform, message: hook });
		const room = extra.dynamic ? ['board'] : [];
		const reply = await sendJsonRpc(ws, platform, shape.syncPath, room, hook);
		expect(reply).toMatchObject({ ok: true, data: { commandIngress: 1 } });
		const send = (id = 1, cmd = { dx: 1 }) => ingressRoute(ws, { path: shape.cmdPath, room }, [{ id, cmd }], platform);
		return { ...shape, ws, platform, send };
	}

	it('enqueues a joined literal command before returning, including packed commands and a resolved missing dev guard', async () => {
		const order = [];
		const wire = { command: { pack: value => value, unpack(value) {
			if (value === -1) throw Error('bad packet');
			order.push(value);
			return { dx: value };
		} } };
		const emptyGuard = Object.assign(async () => undefined, { __lazy: true });
		const { send, applied } = await joined({ wire }, api.message, emptyGuard);
		send(1, 5);
		send(2, -1);
		send(3, 7);
		expect(order).toEqual([5, 7]);
		expect(applied).toEqual([{ dx: 5 }, { dx: 7 }]);
	});

	it('keeps the newer synchronisation when the first lazy registry load completes last', async () => {
		const ws = mockWs({ id: 'alice' });
		const platform = mockPlatform();
		api.realtime({ message: api.message }).open(ws, { platform, message: api.message });
		const shape = api.live.smooth({ topic: 'lazy-board', initial: {}, apply: state => state });
		const path = 'lazy/shape/__smooth/sync';
		let release;
		api.__register(path, Object.assign(async () => {
			if (!release) await new Promise(resolve => { release = resolve; });
			return shape.__smoothSync;
		}, { __lazy: true }), 'lazy');
		const older = sendJsonRpc(ws, platform, path, [{ __smoothView: crypto.randomUUID() }]);
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		const newer = await sendJsonRpc(ws, platform, path, [{ __smoothView: crypto.randomUUID() }]);
		expect(newer.ok).toBe(true);
		release();
		expect((await older).code).toBe('UNAVAILABLE');
	});

	it('gates every v2 operation by the bound view and the exact operation handler', async () => {
		const ws = mockWs({ id: 'alice' });
		const platform = mockPlatform();
		api.realtime({ message: api.message }).open(ws, { platform, message: api.message });
		const shape = registerSmooth({ dynamic: false });
		const view = crypto.randomUUID();
		const target = { path: shape.cmdPath, room: [], binding: crypto.randomUUID(), view };
		const before = await sendJsonRpc(ws, platform, shape.syncPath, [{ __smoothView: view, commandIngress: 2 }]);
		expect(before.data.commandIngress).toBe(2);
		expect(v2.bind(ws, target, platform)).toBe(true);
		expect(v2.bind(ws, { ...target, binding: '' }, platform)).toBe(false);
		const unrelated = vi.fn();
		api.__register(shape.cmdPath.replace('/command', '/action'), api.live.volatile(unrelated), shape.id);
		api.__register(shape.cmdPath.replace('/command', '/center'), api.live.volatile(unrelated), shape.id);
		const entries = [{ id: 1, input: { dx: 4 } }];
		v2.onBatch(ws, { ...target, view: crypto.randomUUID() }, { entries }, platform);
		v2.onBatch(ws, { ...target, room: ['extra'] }, { entries }, platform);
		v2.onCenter(ws, target, { x: 1, y: 1 }, platform);
		v2.onCenterClear(ws, target, {}, platform);
		v2.onAction(ws, target, { data: 9 }, platform);
		v2.onBatch(ws, target, { entries }, platform);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 4 }]));
		expect(unrelated).not.toHaveBeenCalled();
		expect(refusals('target')).toHaveLength(1);
		expect(refusals('handler')).toHaveLength(1);
		// This fixture's authority deliberately declines the enqueue.
		expect(platform.sent.some(m => m.topic === '__smoothIngress')).toBe(false);
	});

	it('resolves dynamic rooms synchronously with a fresh operation context', async () => {
		const contexts = [];
		const { send, applied } = await joined({ dynamic: true, topic(ctx, room) {
			contexts.push(ctx);
			return 'dynamic:' + room;
		} });
		send(); send(2);
		expect(applied).toHaveLength(2);
		expect(contexts).toHaveLength(3);
		expect(new Set(contexts.map(ctx => ctx.requestId)).size).toBe(3);
		// Calls without an id of their own differ only in the counter.
		expect(contexts[2].requestId.slice(0, 37)).toBe(contexts[1].requestId.slice(0, 37));
		for (const ctx of contexts) {
			expect(ctx.platform.requestId).toBe(ctx.requestId);
			expect(ctx.requestId).toBeTypeOf('string');
			expect(ctx.abortSignal.aborted).toBe(false);
		}
	});

	it('honors middleware installed after sync and resumes after its awaited next call', async () => {
		const { send, applied } = await joined();
		const calls = [];
		api.live.middleware(async (ctx, next) => {
			calls.push(['start', applied.length]);
			await next();
			calls.push(['end', applied.length]);
		});
		send();
		expect(applied).toHaveLength(0);
		await vi.waitFor(() => expect(calls).toEqual([['start', 0], ['end', 1]]));
	});

	it('projects what middleware publishes on a wrapped platform before the wrapper gets it', async () => {
		const seen = [];
		const hook = api.createMessage({ platform: p => Object.assign(Object.create(p), {
			publish(topic, event, data) { seen.push(data); return p.publish(topic, event, data); }
		}) });
		const { send } = await joined({}, hook);
		api.__register('rows/list', api.live.stream('rows', () => [], { transform: ({ id }) => ({ id }) }));
		api.live.middleware(async (ctx, next) => { ctx.platform.publish('rows', 'updated', { id: 1, secret: 'raw' }); await next(); });
		send();
		await vi.waitFor(() => expect(seen).toEqual([{ id: 1 }]));
	});

	it('applies live.rateLimits to a literal room even when enabled after sync', async () => {
		const { send, applied, cmdPath } = await joined();
		api.live.rateLimits({ overrides: { [cmdPath]: { points: 1, window: 60000 } } });
		send(); send(2);
		await new Promise(resolve => setImmediate(resolve));
		expect(applied).toHaveLength(1);
	});

	it('checks the live identity and registration revision again before unpack or enqueue', async () => {
		const unpack = vi.fn(value => value);
		const { send, applied, ws, id } = await joined({ wire: { command: { pack: value => value, unpack } } });
		ws.getUserData().id = 'other';
		send();
		expect(unpack).not.toHaveBeenCalled();
		await new Promise(resolve => setImmediate(resolve));
		expect(applied).toHaveLength(0);
		ws.getUserData().id = 'alice';
		const deny = vi.fn(() => { throw new api.LiveError('FORBIDDEN', 'denied'); });
		api.__registerGuard(id, Object.assign(async () => deny, { __lazy: true }));
		send(2);
		await vi.waitFor(() => expect(deny).toHaveBeenCalledOnce());
		expect(applied).toHaveLength(0);
	});

	it('runs a rejecting lazy module guard even when registration did not change since sync', async () => {
		let deny = false;
		const guard = vi.fn(() => { if (deny) throw new api.LiveError('FORBIDDEN', 'denied'); });
		const { send, applied } = await joined({}, api.message, Object.assign(async () => guard, { __lazy: true }));
		deny = true;
		send();
		await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(2));
		expect(applied).toHaveLength(0);
	});

	it.each([0, 1])('honors occupied RPC admission with maxQueue=%i and releases the permit', async maxQueue => {
		const { configureRpc } = await import('../src/server/rpc-admission.js');
		configureRpc({ perConnectionConcurrent: 1, perConnectionQueue: 1, maxQueue });
		let release, active = false;
		const path = 'blocked/call';
		api.__register(path, api.live(async () => {
			active = true;
			await new Promise(resolve => { release = resolve; });
		}), 'blocked');
		const { send, applied, ws, platform } = await joined();
		const pending = sendJsonRpc(ws, platform, path);
		await vi.waitFor(() => expect(active).toBe(true));
		send();
		await new Promise(resolve => setImmediate(resolve));
		expect(applied).toHaveLength(0);
		release();
		await pending;
		expect(applied).toHaveLength(maxQueue);
		send(2);
		expect(applied).toHaveLength(maxQueue + 1);
	});

	it('keeps the beforeExecute, middleware and guard order, including a rejected guard', async () => {
		const order = [];
		const hook = api.createMessage({
			beforeExecute() { order.push('before'); },
			onError(_path, error) { order.push(error.message); }
		});
		let fail = false;
		const { send, applied } = await joined({ async guard() {
			order.push('shape');
			if (fail) throw Error('rejected');
		} }, hook, () => { order.push('module'); });
		api.live.middleware(async (_ctx, next) => {
			order.push('start');
			try { return await next(); } finally { order.push('end'); }
		});
		order.length = 0;
		fail = true;
		send();
		await vi.waitFor(() => expect(order).toEqual(['start', 'module', 'before', 'shape', 'end']));
		expect(applied).toHaveLength(0);
		fail = false;
		send(2);
		await vi.waitFor(() => expect(applied).toHaveLength(1));
		expect(order).not.toContain('rejected');
	});

	it('keeps delegated command forwarding behind the ordinary dispatcher', async () => {
		const { send, platform, ws, applied } = await joined();
		const calls = [];
		platform.smooth = {
			instanceId: 'edge',
			relayCommand(_topic, key, instance, commands) { calls.push([key, instance, commands]); }
		};
		// A non-owner may forward only for this socket's retained sync.
		const { _smoothTopics } = await import('../src/server/smooth.js');
		const record = [..._smoothTopics.values()][0];
		record.owned = false;
		record.registry.set('alice', ws);
		send();
		expect(calls).toHaveLength(0);
		await vi.waitFor(() => expect(calls).toEqual([['alice', 'edge', [{ id: 1, cmd: { dx: 1 } }]]]));
		expect(applied).toHaveLength(0);
	});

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
		hooks.open(ws, { platform, message: hooks.message });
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
		hooks.open(configured, { platform, message: hooks.message });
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
		old.open(oldSocket, { platform: first, message: old.message });
		expect(await sendJsonRpc(oldSocket, first, shape.syncPath, ['r1'], old.message)).toMatchObject({ ok: true, data: { commandIngress: 1 } });

		const next = mockPlatform();
		next.processId = first.processId;
		globalThis.__uws_dev_platform = next;
		ingressRoute(oldSocket, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 1 } }], first);
		expect(refusals('connection')).toHaveLength(1);
		expect(oldSeen).toEqual([shape.syncPath]);

		const fresh = mockWs({ id: 'alice' });
		replacement.open(fresh, { platform: next, message: replacement.message });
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

		api.realtime({ message: api.message }).open(ws, { platform, message: api.message });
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
		api.realtime({ message: api.message }).open(ws, { platform, message: api.message });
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
		api.realtime({ message: oldHook }).open(ws, { platform: p1, message: oldHook });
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
		expect(shape.applied).toEqual([]);
		expect(refusals('connection')).toHaveLength(1);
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
		api.realtime({ message: hook }).open(ws, { platform, message: hook });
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

	it.each(['missing', 'detached', 'wrapper', 'getter'])('keeps unattested %s open on JSON for both schemas', async kind => {
		const shape = registerSmooth(), rt = api.realtime(), platform = mockPlatform(), ws = mockWs({ id: kind });
		const ctx = { platform };
		if (kind === 'wrapper') Object.setPrototypeOf(ctx, { message: (peer, msg) => rt.message(peer, msg) });
		if (kind === 'getter') Object.defineProperty(ctx, 'message', { get() { throw Error('unavailable'); } });
		if (kind === 'detached') {
			const { open } = rt;
			open(ws, ctx);
		} else rt.open(ws, ctx);
		const view = crypto.randomUUID();
		const offer = { __smoothView: view, commandIngress: 2 };
		const target = { path: shape.cmdPath, room: ['r1'], view, binding: crypto.randomUUID() };
		for (const metadata of [{ __smoothView: view }, offer]) {
			const reply = await sendJsonRpc(ws, platform, shape.syncPath, ['r1', metadata]);
			expect(reply.ok).toBe(true);
			expect(reply.data).not.toHaveProperty('commandIngress');
		}
		expect(bind(ws, target, platform)).toBe(false);
		expect(v2.bind(ws, target, platform)).toBe(false);
		ingressRoute(ws, target, [{ id: 1, cmd: { dx: 1 } }], platform);
		v2.onBatch(ws, target, { entries: [{ id: 2, input: { dx: 2 } }] }, platform);
		expect(refusals('options')).toHaveLength(1);
		await sendJsonRpc(ws, platform, shape.cmdPath, ['r1', [{ id: 3, cmd: { dx: 3 } }], offer]);
		expect(shape.applied).toEqual([{ dx: 3 }]);
	});

	it('honors an attested delivery wrapper and rechecks it before synchronous enqueue', async () => {
		const platform = mockContractPlatform(), ws = mockWs({ id: 'alice' });
		ws.end = vi.fn();
		const shape = registerSmooth();
		const hooks = api.realtime({ authorizeDelivery: () => true });
		hooks.open(ws, { platform, message: hooks.message });
		const reply = await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], hooks.message);
		expect(reply.data.commandIngress).toBe(1);
		const target = { path: shape.cmdPath, room: ['r1'] };
		ingressRoute(ws, target, [{ id: 1, cmd: { dx: 1 } }], platform);
		expect(shape.applied).toEqual([{ dx: 1 }]);
		api.realtime({ authorizeDelivery: () => true }).init({ platform });
		ingressRoute(ws, target, [{ id: 2, cmd: { dx: 2 } }], platform);
		expect(ws.end).toHaveBeenCalledWith(1011, 'Delivery authorization unavailable');
		expect(shape.applied).toEqual([{ dx: 1 }]);
		expect(refusals('connection')).toHaveLength(1);
	});

	it('uses the attested custom hook inside delivery authorization even with a separate open', async () => {
		const paths = [];
		const custom = api.createMessage({ beforeExecute(_ws, path) { paths.push(path); } });
		const rt = api.realtime({ message: custom, authorizeDelivery: () => true });
		const { open } = api.realtime();
		const platform = mockContractPlatform(), ws = mockWs({ id: 'alice' });
		const shape = registerSmooth();
		open(ws, Object.create({ platform, message: rt.message }));
		const reply = await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], rt.message);
		expect(reply.data.commandIngress).toBe(1);
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 4 } }], platform);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 4 }]));
		expect(paths).toEqual([shape.syncPath, shape.cmdPath]);
	});

	it('honors delivery admission before a command when only the message hook wraps delivery', () => {
		const rt = api.realtime({ authorizeDelivery: () => true });
		const platform = mockPlatform(), ws = mockWs({ id: 'alice' });
		const shape = registerSmooth();
		ws.end = vi.fn();
		api.realtime().open(ws, { platform, message: rt.message });
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 4 } }], platform);
		expect(ws.end).toHaveBeenCalledWith(1011, 'Delivery authorization unavailable');
		expect(shape.applied).toEqual([]);
		expect(refusals('connection')).toHaveLength(1);
	});

	it('refuses to bind a socket rejected by strict wire subscription admission', () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'alice' });
		delete platform.authorizeWireSubscribe;
		ws.end = vi.fn();
		const rt = api.realtime({ authorizeWireSubscribe: true });
		rt.open(ws, { platform, message: rt.message });
		expect(ws.end).toHaveBeenCalledWith(1011, expect.any(String));
		expect(bind(ws, { path: registerSmooth().cmdPath, room: ['r1'] }, platform)).toBe(false);
	});
});
