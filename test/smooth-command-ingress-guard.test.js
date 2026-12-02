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

	async function sendJsonRpc(ws, platform, path, args = [], opts) {
		const id = 'r' + ++serial;
		api.handleRpc(ws, toArrayBuffer({ rpc: path, id, args }), platform, opts);
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === id)).toBeDefined());
		return platform.sent.find((f) => f.event === id).data;
	}

	it('refuses binary commands with reason options when a connection is served under more than one options object', async () => {
		const adminSeen = [];
		const userSeen = [];
		const adminOpts = {
			beforeExecute(_ws, path) {
				adminSeen.push(path);
				if (path === 'admin/x') throw new api.LiveError('FORBIDDEN', 'admin only');
			}
		};
		const userOpts = {
			beforeExecute(_ws, path) { userSeen.push(path); }
		};
		api.__register('admin/x', api.live(() => 'secret'), 'admin');
		const shape = registerSmooth({ dynamic: true });
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// Connection sees userOpts on sync, then adminOpts on admin/x (even though refused).
		expect(await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		expect(await sendJsonRpc(ws, platform, 'admin/x', [], adminOpts)).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		// Binary command must be refused with reason 'options' and run nothing.
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 99 } }], platform);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([]);
		expect(adminSeen).toEqual(['admin/x']);
		expect(userSeen).toEqual([shape.syncPath]);
		expect(refusals('options')).toHaveLength(1);
		expect(refusals('options')[0].attributes).toMatchObject({ reason: 'options', refused: 1 });

		// A separate connection served under one stable options object still runs binary commands.
		const ws2 = mockWs({ id: 'u2' });
		expect(await sendJsonRpc(ws2, platform, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		ingressRoute(ws2, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 5 } }], platform);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 5 }]));
		expect(userSeen).toEqual([shape.syncPath, shape.syncPath, shape.cmdPath]);
	});

	it('refuses binary commands when a connection is served under two distinct createMessage transforms', async () => {
		const shape = registerSmooth({ dynamic: true });
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });
		const h1 = api.createMessage({ platform: (p) => p });
		const h2 = api.createMessage({ platform: (p) => Object.create(p) });

		h1(ws, { data: toArrayBuffer({ rpc: shape.syncPath, id: 's1', args: ['r1'] }), platform });
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 's1')).toBeDefined());
		h2(ws, { data: toArrayBuffer({ rpc: shape.syncPath, id: 's2', args: ['r1'] }), platform });
		await vi.waitFor(() => expect(platform.sent.find((f) => f.event === 's2')).toBeDefined());

		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 7 } }], platform);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([]);
		expect(refusals('options')).toHaveLength(1);
	});

	it('invalidates recorded lanes on dev hooks reload so binary frames cannot run under stale hook options', async () => {
		const oldSeen = [];
		const newSeen = [];
		const oldOpts = { beforeExecute(_ws, path) { oldSeen.push(path); } };
		const newOpts = { beforeExecute(_ws, path) { newSeen.push(path); } };
		const shape = registerSmooth({ dynamic: true });

		const platform1 = mockPlatform();
		platform1.processId = 'dev-proc-1';
		globalThis.__uws_dev_platform = platform1;
		lifecycle._activateLifecyclePlatform(platform1);

		const ws = mockWs({ id: 'u1' });
		expect(await sendJsonRpc(ws, platform1, shape.syncPath, ['r1'], oldOpts)).toMatchObject({ ok: true });
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 2 } }], platform1);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 2 }]));
		expect(oldSeen).toEqual([shape.syncPath, shape.cmdPath]);

		// Simulate a Vite dev hooks reload installing a replacement platform.
		const platform2 = mockPlatform();
		platform2.processId = 'dev-proc-1';
		globalThis.__uws_dev_platform = platform2;
		lifecycle._activateLifecyclePlatform(platform2);

		// Before any JSON frame goes through the new hook, binary frames are refused ('connection'), never oldOpts.
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 2, cmd: { dx: 100 } }], platform2);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([{ dx: 2 }]);
		expect(oldSeen).toEqual([shape.syncPath, shape.cmdPath]);
		expect(refusals('connection')).toHaveLength(1);

		// Once a JSON frame runs under the new hook, the lane re-establishes cleanly (not 'options' ambiguous).
		expect(await sendJsonRpc(ws, platform2, shape.syncPath, ['r1'], newOpts)).toMatchObject({ ok: true });
		ingressRoute(ws, { path: shape.cmdPath, room: ['r1'] }, [{ id: 3, cmd: { dx: 3 } }], platform2);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 2 }, { dx: 3 }]));
		expect(newSeen).toEqual([shape.syncPath, shape.cmdPath]);
		expect(refusals('options')).toEqual([]);
	});

	it('validates bind target room length against handler topic arity for dynamic and static smooth exports', async () => {
		const dyn = registerSmooth({ dynamic: true });
		const stat = registerSmooth({ dynamic: false });
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		expect(await sendJsonRpc(ws, platform, dyn.syncPath, ['r1'])).toMatchObject({ ok: true });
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

		// Establish lane, then trigger 100 'handler' refusals and 50 'target' refusals in the same minute.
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

	it('handles dev hooks reload without init: allows single-options client, blocks multi-options bypass, and ignores stale platforms', async () => {
		const userSeen = [];
		const adminSeen = [];
		const userOpts = { beforeExecute(_ws, path) { userSeen.push(path); } };
		const adminOpts = {
			beforeExecute(_ws, path) {
				adminSeen.push(path);
				if (path === 'admin/x') throw new api.LiveError('FORBIDDEN', 'admin only');
			}
		};
		api.__register('admin/x', api.live(() => 'secret'), 'admin');
		const shape = registerSmooth({ dynamic: true });

		// First dev hooks instance (never calls init; _devPlatform activates lazily).
		const base1 = mockPlatform();
		base1.processId = 'dev-no-init-1';
		globalThis.__uws_dev_platform = base1;
		const p1 = Object.create(base1);

		const wsSingle = mockWs({ id: 'single' });
		const wsMulti = mockWs({ id: 'multi' });
		expect(await sendJsonRpc(wsSingle, p1, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		expect(await sendJsonRpc(wsMulti, p1, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });

		// Simulate dev hooks reload without init: __uws_dev_platform swaps to base2 (same processId).
		const base2 = mockPlatform();
		base2.processId = 'dev-no-init-1';
		globalThis.__uws_dev_platform = base2;
		const p2 = Object.create(base2);

		// Post-reload JSON sync on p2 must establish a fresh lane at the post-reload epoch so
		// subsequent binary frames succeed under userOpts (no false 'connection' refusal).
		expect(await sendJsonRpc(wsSingle, p2, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		// A late stale JSON frame arriving on retired p1 must be ignored and must not taint wsSingle.
		api.handleRpc(wsSingle, toArrayBuffer({ rpc: 'admin/x', id: 'stale1', args: [] }), p1, adminOpts);
		ingressRoute(wsSingle, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 12 } }], p2);
		await vi.waitFor(() => expect(shape.applied).toEqual([{ dx: 12 }]));
		expect(refusals('connection')).toEqual([]);
		expect(refusals('options')).toEqual([]);

		// Post-reload multi-options sequence on wsMulti must mark ambiguous (not overwrite epoch)
		// and refuse binary frames with 'options'.
		expect(await sendJsonRpc(wsMulti, p2, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		expect(await sendJsonRpc(wsMulti, p2, 'admin/x', [], adminOpts)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		ingressRoute(wsMulti, { path: shape.cmdPath, room: ['r1'] }, [{ id: 2, cmd: { dx: 999 } }], p2);
		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([{ dx: 12 }]);
		expect(refusals('options')).toHaveLength(1);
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

	it('refuses binary commands in reverse and alternating multi-options order', async () => {
		const userOpts = { beforeExecute() {} };
		const adminOpts = {
			beforeExecute(_ws, path) {
				if (path === 'admin/x') throw new api.LiveError('FORBIDDEN', 'admin only');
			}
		};
		api.__register('admin/x', api.live(() => 'secret'), 'admin');
		const shape = registerSmooth({ dynamic: true });
		const platform = mockPlatform();

		// Reverse: adminOpts (refused) -> userOpts -> binary must refuse with 'options'.
		const wsRev = mockWs({ id: 'rev' });
		expect(await sendJsonRpc(wsRev, platform, 'admin/x', [], adminOpts)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await sendJsonRpc(wsRev, platform, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		ingressRoute(wsRev, { path: shape.cmdPath, room: ['r1'] }, [{ id: 1, cmd: { dx: 1 } }], platform);

		// Alternating: userOpts -> adminOpts -> userOpts -> binary must still stay ambiguous.
		const wsAlt = mockWs({ id: 'alt' });
		expect(await sendJsonRpc(wsAlt, platform, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		expect(await sendJsonRpc(wsAlt, platform, 'admin/x', [], adminOpts)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await sendJsonRpc(wsAlt, platform, shape.syncPath, ['r1'], userOpts)).toMatchObject({ ok: true });
		ingressRoute(wsAlt, { path: shape.cmdPath, room: ['r1'] }, [{ id: 2, cmd: { dx: 2 } }], platform);

		await new Promise((r) => setTimeout(r, 20));
		expect(shape.applied).toEqual([]);
		expect(refusals('options')).toHaveLength(1);
	});

	it('rejects invalid room arity before guard and beforeExecute, and accepts omitted room for 0-arg topic functions', async () => {
		const guardCalls = [];
		const beforeCalls = [];
		const opts = { beforeExecute(_ws, path) { beforeCalls.push(path); } };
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
		expect(await sendJsonRpc(ws, platform, shape.syncPath, ['r1'], opts)).toMatchObject({ ok: true });
		expect(await sendJsonRpc(ws, platform, 'z0/shape/__smooth/sync', [], opts)).toMatchObject({ ok: true });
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
