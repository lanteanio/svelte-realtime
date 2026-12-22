import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import 'svelte-adapter-uws/vite';
import {
	onShutdown,
	_onPlatformShutdown,
	_runShutdown,
	_runDispose,
	_resetLifecycle,
	_isShuttingDown,
	_activateLifecyclePlatform,
	_closeDevEvaluations,
	_enterInFlight,
	_exitInFlight,
	inFlightCount
} from '../src/server/lifecycle.js';
import { __register, __registerCron, __directCall, handleRpc, createMessage, _clearCron, _resetAlarms, configureAlarm, realtime, live } from '../src/server.js';
import { state } from '../src/server/state.js';
import { _ensureCronInterval, _cronTimerActive } from '../src/server/cron-engine.js';
import { _handleUploadChunkFrame } from '../src/server/upload.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockContractPlatform as mockPlatform } from './helpers/mock-platform.js';
import { memoryAlarmStore } from './helpers/alarm-store.js';
import { toArrayBuffer } from './helpers/encode.js';

// RPC responses are written on the dispatch microtask; a macrotask flush is the
// simplest deterministic "let the in-flight handler settle" the tests can use.
const flush = () => new Promise((r) => setTimeout(r, 0));

// Exercise the installed adapter's actual async evaluation scopes and owner
// identities. Vite attaches the token to the platform only at activation.
const dev = globalThis[Symbol.for('svelte-adapter-uws.dev-lifecycle-context')];

function platformFor(owner) {
	const platform = mockPlatform();
	platform.processId = 'hooks-dev';
	Object.defineProperty(platform, dev.ownerSymbol, { get: () => owner });
	vi.stubGlobal('__uws_dev_platform', platform);
	return platform;
}

function callRpc(ws, platform, rpc, id, args) {
	return handleRpc(ws, toArrayBuffer({ rpc, id, args: args || [] }), platform);
}

// Build a chunk-0 upload frame: byte0 = _UPLOAD_FRAME_CHUNK (0x01), byte1 flags
// (HAS_ARGS | IS_LAST = 0x03), streamId @2 (u32 BE), seq @6 (u32 BE) = 0,
// argsLen @10 (u16 BE), the args JSON, then the (empty here) payload.
function uploadChunk0Frame(streamId, argsObj) {
	const argsJson = new TextEncoder().encode(JSON.stringify(argsObj));
	const buf = new ArrayBuffer(12 + argsJson.length);
	const view = new DataView(buf);
	view.setUint8(0, 0x01);
	view.setUint8(1, 0x03);
	view.setUint32(2, streamId, false);
	view.setUint32(6, 0, false);
	view.setUint16(10, argsJson.length, false);
	new Uint8Array(buf).set(argsJson, 12);
	return buf;
}

describe('graceful shutdown - onShutdown + in-flight drain + reject-new', () => {
	afterEach(() => {
		_resetLifecycle();
		_clearCron();
		_resetAlarms();
		configureAlarm(null);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it('keeps resources registered before borrowing shared hooks through failed and superseded edits', async () => {
		const calls = [];
		const register = label => onShutdown(() => calls.push(label));
		const first = dev.createOwner();
		const previous = platformFor(first);
		const hooks = dev.run(first, () => {
			register('first');
			const shared = realtime();
			realtime();
			register('same module');
			return shared;
		});
		hooks.init({ platform: previous });
		await expect(dev.run(dev.createOwner(), async () => {
			await Promise.resolve();
			onShutdown(() => calls.push('failed'), { drainMs: 5000 });
			throw new Error('module load failed');
		})).rejects.toThrow('module load failed');
		const superseded = dev.createOwner();
		dev.run(superseded, () => register('superseded'));
		const winner = dev.createOwner();
		const off = dev.run(winner, () => {
			onShutdown(() => calls.push('winner'), { drainMs: 0 });
			return register('removed');
		});
		off();
		await hooks.shutdown({ platform: previous });
		expect(calls).toEqual(['first', 'same module']);
		const current = platformFor(winner);
		hooks.init({ platform: current });
		expect(_isShuttingDown()).toBe(false);
		// The superseded module finishes evaluating after the winner starts.
		dev.run(superseded, () => register('late registration'));
		_enterInFlight();
		const retired = hooks.shutdown({ platform: current });
		_exitInFlight();
		expect(hooks.shutdown({ platform: current })).toBe(retired);
		expect((await retired).timedOut).toBe(true);
		expect(calls).toEqual(['first', 'same module', 'failed', 'superseded', 'winner', 'late registration']);
	});

	it('runs late owner cleanup without draining or stopping its replacement', async () => {
		const first = dev.createOwner();
		const previous = platformFor(first);
		const release = vi.fn();
		const old = dev.run(first, () => {
			onShutdown(release);
			return realtime();
		});
		const next = dev.createOwner();
		const current = platformFor(next);
		const keep = vi.fn();
		const hooks = dev.run(next, () => {
			onShutdown(keep);
			return realtime();
		});
		hooks.init({ platform: current });
		old.init({ platform: previous });
		const cleanup = old.shutdown({ platform: previous });
		expect(old.shutdown({ platform: previous })).toBe(cleanup);
		await cleanup;
		expect(release.mock.calls.map(([ctx]) => ctx.platform)).toEqual([previous]);
		expect(keep).not.toHaveBeenCalled();
		expect(_isShuttingDown()).toBe(false);
		await hooks.shutdown({ platform: current });
		expect(keep.mock.calls.map(([ctx]) => ctx.platform)).toEqual([current]);
	});

	it('does not split one process drain across multiple realtime() calls outside Vite', async () => {
		const hooks = realtime();
		realtime();
		const release = vi.fn();
		onShutdown(release);
		await hooks.shutdown({ platform: mockPlatform() });
		expect(release).toHaveBeenCalledTimes(1);
	});

	it('drains cold-load cron and resources when evaluation failed before any hooks could start', async () => {
		const platform = platformFor(null);
		const release = vi.fn();
		dev.run(dev.createOwner(), () => onShutdown(release));
		_ensureCronInterval();
		await _closeDevEvaluations('other-server');
		expect(_cronTimerActive()).toBe(true);
		expect(release).not.toHaveBeenCalled();
		await _closeDevEvaluations(platform.processId);
		expect(_cronTimerActive()).toBe(false);
		expect(release).toHaveBeenCalledTimes(1);
		const replacement = platformFor(dev.createOwner());
		realtime().init({ platform: replacement });
		expect(_isShuttingDown()).toBe(false);
	});

	it('adopts the runner reload before shutdown and releases a failed final edit on Vite close', async () => {
		const { createServer } = await import('vite');
		const { default: plugin } = await import('../src/vite.js');
		const first = dev.createOwner();
		const previous = platformFor(first);
		const hooks = realtime();
		const priorCleanup = vi.fn();
		const liveCleanup = vi.fn();
		const skippedCleanup = vi.fn();
		const root = await mkdtemp(join(tmpdir(), 'shutdown-vite-'));
		let server, platform;
		try {
			// Kit 3's runner evaluates the handler itself on a full reload. The
			// adapter imports the cached namespace only after that evaluation.
			const entry = '/hooks.ws.js';
			await writeFile(join(root, entry), 'globalThis.registerHooksCleanup(); export const marker = {};');
			vi.stubGlobal('registerHooksCleanup', () => onShutdown(priorCleanup));
			server = await createServer({
				root, configFile: false, logLevel: 'silent',
				plugins: [
					{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } },
					plugin({ devtools: false, offline: false })
				],
				server: { host: '127.0.0.1', port: 0, watch: null },
				optimizeDeps: { noDiscovery: true }
			});
			await server.listen();
			const runner = server.environments.ssr.runner;
			await dev.run(first, () => runner.import(entry));
			hooks.init({ platform: previous });
			runner.evaluatedModules.clear();
			vi.stubGlobal('registerHooksCleanup', () => onShutdown(liveCleanup));
			const replacement = await runner.import(entry);
			const active = dev.createOwner();
			expect(await dev.run(active, () => runner.import(entry))).toBe(replacement);
			await hooks.shutdown({ platform: previous });
			expect(priorCleanup).toHaveBeenCalledTimes(1);
			expect(liveCleanup).not.toHaveBeenCalled();
			platform = platformFor(active);
			hooks.init({ platform });
			dev.run(dev.createOwner(), () => onShutdown(skippedCleanup));
			// A build plugin in the same process does not own this dev server.
			await plugin().closeBundle();
			expect(skippedCleanup).not.toHaveBeenCalled();
		} finally {
			await server?.close();
			await rm(root, { force: true, recursive: true });
		}
		expect(skippedCleanup).toHaveBeenCalledTimes(1);
		expect(liveCleanup).not.toHaveBeenCalled();
		expect(_isShuttingDown()).toBe(false);
		await hooks.shutdown({ platform });
		expect(liveCleanup).toHaveBeenCalledTimes(1);
		expect(skippedCleanup).toHaveBeenCalledTimes(1);
	});

	it('adopts SSR runner reloads, serves live RPCs across edits, and clears a failed final edit with WS selected', async () => {
		const { createServer } = await import('vite');
		const { EventEmitter } = await import('node:events');
		const { createRequire } = await import('node:module');
		const { fileURLToPath } = await import('node:url');
		const { default: plugin } = await import('../src/vite.js');
		const packageRoot = fileURLToPath(new URL('../', import.meta.url));
		const serverEntry = join(packageRoot, 'src/server.js');
		const req = createRequire(import.meta.url);
		const wsShimPlugin = {
			name: 'svelte-adapter-ws',
			enforce: 'pre',
			resolveId(id) {
				if (id.startsWith('svelte-adapter-ws/')) {
					return req.resolve('svelte-adapter-uws/' + id.slice('svelte-adapter-ws/'.length));
				}
			}
		};
		const root = await mkdtemp(join(tmpdir(), 'shutdown-vite-ws-runner-'));
		const first = dev.createOwner();
		const previous = platformFor(first);
		const priorCleanup = vi.fn();
		const adoptedCleanup = vi.fn();
		const liveCleanup = vi.fn();
		const leakedTimers = [];
		const clearedTimers = [];
		const emitter = new EventEmitter();
		const otherCleanup = vi.fn();
		const ws = mockWs({ id: 'u-runner' });
		const rootOther = await mkdtemp(join(tmpdir(), 'shutdown-vite-ws-runner-b-'));
		let server, serverOther, platform, otherPlatform, activeHooks, otherHooks;
		try {
			const entry = '/hooks.ws.js';
			const writeHooks = (mode, version) => writeFile(join(root, entry), `
				import { __register, live, onShutdown, realtime } from 'svelte-realtime/server';
				export const ssrOnShutdown = onShutdown;
				export const hooks = realtime();
				const state = globalThis.__ssrLifecycleState;
				if (${JSON.stringify(mode)} === 'ok') {
					__register('ws-hot/ping', live((_ctx, n) => ${JSON.stringify(version)} + ':' + n));
					onShutdown(state.cleanups[${JSON.stringify(version)}]);
				} else {
					const timer = setInterval(() => {}, 1000);
					const onTick = () => {};
					state.emitter.on('tick', onTick);
					state.leakedTimers.push(timer);
					onShutdown(() => {
						clearInterval(timer);
						state.emitter.off('tick', onTick);
						state.clearedTimers.push(timer);
					});
					throw new Error('broken final edit');
				}
			`);
			await writeFile(join(rootOther, entry), `
				import { __register, live, onShutdown, realtime } from 'svelte-realtime/server';
				export const ssrOnShutdown = onShutdown;
				export const hooks = realtime();
				__register('ws-hot/ping', live((_ctx, n) => 'other:' + n));
				onShutdown(globalThis.__ssrLifecycleState.cleanups.other);
			`);
			vi.stubGlobal('__ssrLifecycleState', {
				cleanups: { v1: priorCleanup, v2: adoptedCleanup, v3: liveCleanup, other: otherCleanup },
				emitter,
				leakedTimers,
				clearedTimers
			});
			await writeHooks('ok', 'v1');
			server = await createServer({
				root, configFile: false, logLevel: 'silent',
				resolve: { alias: [{ find: 'svelte-realtime/server', replacement: serverEntry }] },
				plugins: [
					{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {}, adapter: { name: 'adapter-ws' } } } },
					wsShimPlugin,
					plugin({ devtools: false, offline: false })
				],
				server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, packageRoot] } },
				optimizeDeps: { noDiscovery: true }
			});
			await server.listen();
			// Verify WS default SSR resolution (noExternal svelte-realtime, not externalized).
			expect(server.config.ssr.noExternal).toContain('svelte-realtime');
			expect(Array.isArray(server.config.ssr.external) && server.config.ssr.external.includes('svelte-realtime/server')).toBe(false);

			const runner = server.environments.ssr.runner;
			const graph = server.environments.ssr.moduleGraph;
			const invalidateEntry = () => {
				for (const mod of graph.getModulesByFile(join(root, entry).replaceAll('\\', '/')) || []) {
					graph.invalidateModule(mod);
				}
			};
			const sendRpc = async (hooksObj, plat, id, arg) => {
				hooksObj.message(ws, { data: toArrayBuffer({ rpc: 'ws-hot/ping', id, args: [arg] }), isBinary: false, platform: plat });
				await flush();
				return plat.sent.find((m) => m.event === id)?.data;
			};

			// Edit 1: initial load + live RPC.
			const initialMod = await dev.run(first, () => runner.import(entry));
			expect(initialMod.ssrOnShutdown).not.toBe(onShutdown);
			initialMod.hooks.init({ platform: previous });
			expect(await sendRpc(initialMod.hooks, previous, 'r1', 1)).toMatchObject({ ok: true, data: 'v1:1' });

			// Separate active runner server B in the same process.
			const otherOwner = dev.createOwner();
			otherPlatform = platformFor(otherOwner);
			otherPlatform.processId = 'hooks-dev-runner-b';
			serverOther = await createServer({
				root: rootOther, configFile: false, logLevel: 'silent',
				resolve: { alias: [{ find: 'svelte-realtime/server', replacement: serverEntry }] },
				plugins: [
					{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {}, adapter: { name: 'adapter-ws' } } } },
					{ ...wsShimPlugin },
					plugin({ devtools: false, offline: false })
				],
				server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [rootOther, packageRoot] } },
				optimizeDeps: { noDiscovery: true }
			});
			await serverOther.listen();
			const otherMod = await dev.run(otherOwner, () => serverOther.environments.ssr.runner.import(entry));
			expect(otherMod.ssrOnShutdown).not.toBe(initialMod.ssrOnShutdown);
			otherHooks = otherMod.hooks;
			otherHooks.init({ platform: otherPlatform });
			expect(await sendRpc(otherHooks, otherPlatform, 'ob1', 1)).toMatchObject({ ok: true, data: 'other:1' });

			// Switch back to server A's platform for server A's edits.
			globalThis.__uws_dev_platform = previous;

			// Edit 2: direct edit replacement + live RPC.
			await writeHooks('ok', 'v2');
			invalidateEntry();
			const evalV1 = runner.evaluatedModules.getModuleByUrl(entry);
			if (evalV1) runner.evaluatedModules.invalidateModule(evalV1);
			const second = dev.createOwner();
			const secondMod = await dev.run(second, () => runner.import(entry));
			await initialMod.hooks.shutdown({ platform: previous });
			expect(priorCleanup).toHaveBeenCalledTimes(1);
			expect(adoptedCleanup).not.toHaveBeenCalled();

			const secondPlatform = platformFor(second);
			secondMod.hooks.init({ platform: secondPlatform });
			expect(await sendRpc(secondMod.hooks, secondPlatform, 'r2', 2)).toMatchObject({ ok: true, data: 'v2:2' });

			// Edit 3: runner full reload (evaluated outside adapter scope, then adopted
			// as the active live instance) + live RPC.
			await writeHooks('ok', 'v3');
			invalidateEntry();
			runner.evaluatedModules.clear();
			const replacement = await runner.import(entry);
			const third = dev.createOwner();
			expect(await dev.run(third, () => runner.import(entry))).toBe(replacement);
			await secondMod.hooks.shutdown({ platform: secondPlatform });
			expect(adoptedCleanup).toHaveBeenCalledTimes(1);
			expect(liveCleanup).not.toHaveBeenCalled();

			platform = platformFor(third);
			activeHooks = replacement.hooks;
			activeHooks.init({ platform });
			expect(await sendRpc(activeHooks, platform, 'r3', 3)).toMatchObject({ ok: true, data: 'v3:3' });

			// Edit 4: final failing edit creates a real timer + listener before throwing.
			await writeHooks('fail', 'v4');
			invalidateEntry();
			const evalV3 = runner.evaluatedModules.getModuleByUrl(entry);
			if (evalV3) runner.evaluatedModules.invalidateModule(evalV3);
			await expect(dev.run(dev.createOwner(), () => runner.import(entry))).rejects.toThrow(/broken final edit/);
			expect(leakedTimers).toHaveLength(1);
			expect(clearedTimers).toHaveLength(0);
			expect(emitter.listenerCount('tick')).toBe(1);

			// Close server A; server B stays active and untouched.
			const httpServer = server.httpServer;
			await server.close();
			server = null;
			expect(httpServer.listening).toBe(false);
			expect(clearedTimers).toEqual(leakedTimers);
			expect(emitter.listenerCount('tick')).toBe(0);
			expect(liveCleanup).not.toHaveBeenCalled();
			expect(otherCleanup).not.toHaveBeenCalled();
			// Drained runtimes can be collected. Only the live ones of A and B are held.
			expect([...globalThis[Symbol.for('svelte-realtime.dev-lifecycles')].values()].filter(Boolean)).toHaveLength(2);

			// Server B still serves live RPCs cleanly after server A closed.
			globalThis.__uws_dev_platform = otherPlatform;
			expect(await sendRpc(otherHooks, otherPlatform, 'ob2', 2)).toMatchObject({ ok: true, data: 'other:2' });
			await serverOther.close();
			serverOther = null;
			await otherHooks.shutdown({ platform: otherPlatform });
			expect(otherCleanup).toHaveBeenCalledTimes(1);
		} finally {
			await server?.close();
			await serverOther?.close();
			for (const t of leakedTimers) clearInterval(t);
			emitter.removeAllListeners();
			await rm(root, { force: true, recursive: true });
			await rm(rootOther, { force: true, recursive: true });
		}
		globalThis.__uws_dev_platform = platform;
		await activeHooks.shutdown({ platform });
		expect(liveCleanup).toHaveBeenCalledTimes(1);
	}, 20000);

	it('clears a failed final hook edit on ssrLoadModule with WS selected without creating a runner, serves live RPCs, and isolates separate servers', async () => {
		const { createServer } = await import('vite');
		const { EventEmitter } = await import('node:events');
		const { createRequire } = await import('node:module');
		const { fileURLToPath } = await import('node:url');
		const { default: plugin } = await import('../src/vite.js');
		const packageRoot = fileURLToPath(new URL('../', import.meta.url));
		const serverEntry = join(packageRoot, 'src/server.js');
		const req = createRequire(import.meta.url);
		const makeWsShim = () => ({
			name: 'svelte-adapter-ws',
			enforce: 'pre',
			resolveId(id) {
				if (id.startsWith('svelte-adapter-ws/')) {
					return req.resolve('svelte-adapter-uws/' + id.slice('svelte-adapter-ws/'.length));
				}
			}
		});
		const rootA = await mkdtemp(join(tmpdir(), 'shutdown-vite-ws-a-'));
		const rootB = await mkdtemp(join(tmpdir(), 'shutdown-vite-ws-b-'));
		const clearedA = [];
		const clearedB = [];
		const timers = [];
		const emitterA = new EventEmitter();
		const emitterB = new EventEmitter();
		const ws = mockWs({ id: 'u-legacy' });
		let serverA, serverB, modB, platformB;
		try {
			const makeHooksFile = (rootDir, tag, version, shouldThrow) => writeFile(join(rootDir, 'hooks.ws.js'), `
				import { __register, live, onShutdown, realtime } from 'svelte-realtime/server';
				export const ssrOnShutdown = onShutdown;
				export const hooks = realtime();
				const st = globalThis.__ssrLifecycleIso;
				if (!${JSON.stringify(shouldThrow)}) {
					__register('ws-hot/echo', live((_ctx, v) => ${JSON.stringify(version)} + ':' + v));
				}
				const t = setInterval(() => {}, 1000);
				const onTick = () => {};
				st[${JSON.stringify(tag === 'clearedA' ? 'emitterA' : 'emitterB')}].on('tick', onTick);
				st.timers.push(t);
				onShutdown(() => {
					clearInterval(t);
					st[${JSON.stringify(tag === 'clearedA' ? 'emitterA' : 'emitterB')}].off('tick', onTick);
					st[${JSON.stringify(tag)}].push(t);
				});
				${shouldThrow ? "throw new Error('final edit failed');" : ''}
			`);
			vi.stubGlobal('__ssrLifecycleIso', { clearedA, clearedB, timers, emitterA, emitterB });
			const makeWsServer = (rootDir) => createServer({
				root: rootDir, configFile: false, logLevel: 'silent',
				resolve: { alias: [{ find: 'svelte-realtime/server', replacement: serverEntry }] },
				plugins: [makeWsShim(), plugin({ devtools: false, offline: false })],
				server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [rootDir, packageRoot] } },
				optimizeDeps: { noDiscovery: true }
			});
			const invalidate = (srv, rootDir) => {
				const graph = srv.environments?.ssr?.moduleGraph ?? srv.moduleGraph;
				for (const mod of graph.getModulesByFile(join(rootDir, 'hooks.ws.js').replaceAll('\\', '/')) || []) {
					graph.invalidateModule(mod);
				}
			};
			const sendRpc = async (hooksObj, plat, id, arg) => {
				hooksObj.message(ws, { data: toArrayBuffer({ rpc: 'ws-hot/echo', id, args: [arg] }), isBinary: false, platform: plat });
				await flush();
				return plat.sent.find((m) => m.event === id)?.data;
			};

			// Server A: edit 1 -> edit 2 -> live RPCs -> failed final edit 3 via ssrLoadModule.
			const ownerA1 = dev.createOwner();
			const platformA1 = platformFor(ownerA1);
			platformA1.processId = 'hooks-dev-a';
			await makeHooksFile(rootA, 'clearedA', 'a1', false);
			serverA = await makeWsServer(rootA);
			await serverA.listen();
			expect(serverA.config.ssr.noExternal).toContain('svelte-realtime');
			const modA1 = await dev.run(ownerA1, () => serverA.ssrLoadModule('/hooks.ws.js'));
			expect(modA1.ssrOnShutdown).not.toBe(onShutdown);
			modA1.hooks.init({ platform: platformA1 });
			expect(await sendRpc(modA1.hooks, platformA1, 'a1', 'ok')).toMatchObject({ ok: true, data: 'a1:ok' });

			await makeHooksFile(rootA, 'clearedA', 'a2', false);
			invalidate(serverA, rootA);
			const ownerA2 = dev.createOwner();
			const modA2 = await dev.run(ownerA2, () => serverA.ssrLoadModule('/hooks.ws.js'));
			await modA1.hooks.shutdown({ platform: platformA1 });
			expect(clearedA).toHaveLength(1);
			const platformA2 = platformFor(ownerA2);
			platformA2.processId = 'hooks-dev-a';
			modA2.hooks.init({ platform: platformA2 });
			expect(await sendRpc(modA2.hooks, platformA2, 'a2', 'ok')).toMatchObject({ ok: true, data: 'a2:ok' });

			// Final failing edit on Server A, followed by a graph-wide invalidateAll +
			// full-reload, which drops Vite's own reference to the evaluated modules.
			await makeHooksFile(rootA, 'clearedA', 'a3', true);
			invalidate(serverA, rootA);
			await expect(dev.run(dev.createOwner(), () => serverA.ssrLoadModule('/hooks.ws.js'))).rejects.toThrow(/final edit failed/);
			expect(emitterA.listenerCount('tick')).toBe(2); // a2 live + a3 failed
			serverA.environments?.ssr?.moduleGraph?.invalidateAll();
			serverA.environments?.ssr?.hot?.send({ type: 'full-reload', path: '*' });

			// Server B: separate Vite server with its own processId and active evaluation.
			const ownerB = dev.createOwner();
			platformB = platformFor(ownerB);
			platformB.processId = 'hooks-dev-b';
			await makeHooksFile(rootB, 'clearedB', 'b1', false);
			serverB = await makeWsServer(rootB);
			await serverB.listen();
			modB = await dev.run(ownerB, () => serverB.ssrLoadModule('/hooks.ws.js'));
			expect(modB.ssrOnShutdown).not.toBe(onShutdown);
			expect(modB.ssrOnShutdown).not.toBe(modA1.ssrOnShutdown);
			modB.hooks.init({ platform: platformB });
			expect(await sendRpc(modB.hooks, platformB, 'b1', 'ok')).toMatchObject({ ok: true, data: 'b1:ok' });

			// Close Server A while Server B is the newest: cleans up only Server A's
			// failed final edit (a3), leaves a2 live cleanup for adapter shutdown, does
			// not create a runner, and does not touch Server B.
			const httpA = serverA.httpServer;
			const ssrEnvA = serverA.environments?.ssr;
			await serverA.close();
			serverA = null;
			expect(ssrEnvA?._runner).toBeUndefined();
			expect(httpA.listening).toBe(false);
			expect(clearedA).toHaveLength(2); // a1 + failed a3
			expect(emitterA.listenerCount('tick')).toBe(1); // only a2 live remains
			expect(clearedB).toHaveLength(0);
			expect(emitterB.listenerCount('tick')).toBe(1);

			// Adapter shuts down Server A's live hooks -> zero timers/listeners left for A.
			await modA2.hooks.shutdown({ platform: platformA2 });
			expect(clearedA).toHaveLength(3);
			expect(emitterA.listenerCount('tick')).toBe(0);

			// Server B continues serving live RPCs cleanly after Server A closed.
			globalThis.__uws_dev_platform = platformB;
			expect(await sendRpc(modB.hooks, platformB, 'b2', 'still-live')).toMatchObject({ ok: true, data: 'b1:still-live' });
			const httpB = serverB.httpServer;
			await serverB.close();
			serverB = null;
			expect(httpB.listening).toBe(false);
			expect(clearedB).toHaveLength(0);
			await modB.hooks.shutdown({ platform: platformB });
			expect(clearedB).toHaveLength(1);
			expect(emitterB.listenerCount('tick')).toBe(0);
		} finally {
			await serverA?.close();
			await serverB?.close();
			for (const t of timers) clearInterval(t);
			emitterA.removeAllListeners();
			emitterB.removeAllListeners();
			await rm(rootA, { force: true, recursive: true });
			await rm(rootB, { force: true, recursive: true });
		}
	}, 20000);

	it('preserves SSR lifecycle cleanup across server.restart() with a reused plugin instance', async () => {
		const { createServer } = await import('vite');
		const { createRequire } = await import('node:module');
		const { fileURLToPath } = await import('node:url');
		const { default: plugin } = await import('../src/vite.js');
		const packageRoot = fileURLToPath(new URL('../', import.meta.url));
		const serverEntry = join(packageRoot, 'src/server.js');
		const req = createRequire(import.meta.url);
		const sharedPlugin = plugin({ devtools: false, offline: false });
		const wsShim = {
			name: 'svelte-adapter-ws',
			enforce: 'pre',
			resolveId(id) {
				if (id.startsWith('svelte-adapter-ws/')) {
					return req.resolve('svelte-adapter-uws/' + id.slice('svelte-adapter-ws/'.length));
				}
			}
		};
		const root = await mkdtemp(join(tmpdir(), 'shutdown-vite-ws-restart-'));
		const cleared = [];
		const timers = [];
		let server;
		try {
			await writeFile(join(root, 'hooks.ws.js'), `
				import { onShutdown } from 'svelte-realtime/server';
				const t = setInterval(() => {}, 1000);
				globalThis.__ssrRestartState.timers.push(t);
				onShutdown(() => {
					clearInterval(t);
					globalThis.__ssrRestartState.cleared.push(t);
				});
				throw new Error('restart final fail');
			`);
			vi.stubGlobal('__ssrRestartState', { cleared, timers });
			const p1 = platformFor(null);
			p1.processId = 'hooks-restart-1';
			server = await createServer({
				root, configFile: false, logLevel: 'silent',
				resolve: { alias: [{ find: 'svelte-realtime/server', replacement: serverEntry }] },
				plugins: [wsShim, sharedPlugin],
				server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, packageRoot] } },
				optimizeDeps: { noDiscovery: true }
			});
			await server.listen();
			await expect(dev.run(dev.createOwner(), () => server.ssrLoadModule('/hooks.ws.js'))).rejects.toThrow(/restart final fail/);
			expect(cleared).toHaveLength(0);

			// Restart the dev server reusing the exact same plugin instance: old server
			// must clean up its failed timer on close without breaking the restarted server.
			await server.restart();
			expect(cleared).toHaveLength(1);

			// Now fail a final edit on the restarted server and close it.
			const p2 = platformFor(null);
			p2.processId = 'hooks-restart-1';
			await expect(dev.run(dev.createOwner(), () => server.ssrLoadModule('/hooks.ws.js'))).rejects.toThrow(/restart final fail/);
			expect(cleared).toHaveLength(1);
			await server.close();
			server = null;
			expect(cleared).toHaveLength(2);
		} finally {
			await server?.close();
			for (const t of timers) clearInterval(t);
			await rm(root, { force: true, recursive: true });
		}
	}, 20000);

	it('onShutdown validates its arguments', () => {
		expect(() => onShutdown(123)).toThrow(/handler must be a function/);
		expect(() => onShutdown(() => {}, null)).toThrow(/options must be an object/);
		expect(() => onShutdown(() => {}, { drainMs: -1 })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {}, { drainMs: 'soon' })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {}, { drainMs: Infinity })).toThrow(/non-negative/);
		expect(() => onShutdown(() => {})).not.toThrow();
		expect(() => onShutdown(() => {}, {})).not.toThrow();
	});

	it('runs registered handlers in order with the { platform } ctx', async () => {
		const platform = mockPlatform();
		const order = [];
		onShutdown((ctx) => { order.push(['a', ctx.platform]); });
		onShutdown(async (ctx) => { order.push(['b', ctx.platform]); });
		await _runShutdown({ platform });
		expect(order).toEqual([['a', platform], ['b', platform]]);
	});

	it('is idempotent - a second shutdown does not re-run handlers', async () => {
		let runs = 0;
		onShutdown(() => { runs++; });
		const p1 = _runShutdown({ platform: mockPlatform() });
		const p2 = _runShutdown({ platform: mockPlatform() });
		expect(p1).toBe(p2); // latched promise
		await p1;
		await _runShutdown({ platform: mockPlatform() });
		expect(runs).toBe(1);
	});

	it('a fresh development platform reopens the gate, prunes retired teardowns, and keeps completed drains tied to their owner', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const teardownPrev = vi.fn();
		const teardownCurr = vi.fn();
		onShutdown(teardownPrev);
		hooks.init({ platform: previous });
		const oldDrain = hooks.shutdown({ platform: previous });
		await oldDrain;
		hooks.init({ platform: previous });
		expect(_isShuttingDown()).toBe(true);
		hooks.init({ platform: current });
		onShutdown(teardownCurr);
		expect(_isShuttingDown()).toBe(false);
		hooks.init({ platform: previous });
		expect(state.cronPlatform).toBe(current);
		expect(hooks.shutdown({ platform: previous })).toBe(oldDrain);
		expect(_isShuttingDown()).toBe(false);
		const newDrain = hooks.shutdown({ platform: current });
		expect(newDrain).not.toBe(oldDrain);
		await newDrain;
		expect(teardownPrev.mock.calls.map(([ctx]) => ctx.platform)).toEqual([previous]);
		expect(teardownCurr.mock.calls.map(([ctx]) => ctx.platform)).toEqual([current]);
	});

	it('a pending development drain leaves replacement teardown handlers for their own shutdown', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const oldHandler = vi.fn();
		const releasedHandler = vi.fn();
		const newHandler = vi.fn();
		hooks.init({ platform: previous });
		onShutdown(oldHandler);
		const off = onShutdown(releasedHandler);
		_enterInFlight();
		const retiring = hooks.shutdown({ platform: previous });
		hooks.init({ platform: current });
		onShutdown(newHandler);
		off();
		_exitInFlight();
		await retiring;
		expect(oldHandler).toHaveBeenCalledTimes(1);
		expect(releasedHandler).not.toHaveBeenCalled();
		expect(newHandler).not.toHaveBeenCalled();
		await hooks.shutdown({ platform: current });
		expect(newHandler.mock.calls.map(([ctx]) => ctx.platform)).toEqual([current]);
	});

	it('cleanup of a failed development init leaves the serving instance active', async () => {
		const priorPolicy = state.authorizeWireSubscribe;
		const hooks = realtime({ authorizeWireSubscribe: true });
		const current = mockPlatform();
		const failed = mockPlatform();
		failed.authorizeWireSubscribe = () => { throw new Error('retired'); };
		const teardown = vi.fn();
		onShutdown(teardown);
		try {
			hooks.init({ platform: current });
			expect(() => hooks.init({ platform: failed })).toThrow();
			const cleanup = hooks.shutdown({ platform: failed });
			expect(hooks.shutdown({ platform: failed })).toBe(cleanup);
			await cleanup;
			expect(_isShuttingDown()).toBe(false);
			expect(state.cronPlatform).toBe(current);
			expect(teardown).not.toHaveBeenCalled();
		} finally { realtime({ authorizeWireSubscribe: priorPolicy }); }
	});

	it('an old development platform finishing cleanup late cannot stop its successor', async () => {
		const hooks = realtime();
		const previous = mockPlatform();
		const current = mockPlatform();
		const teardown = vi.fn();
		onShutdown(teardown);
		hooks.init({ platform: previous });
		hooks.init({ platform: current });
		_enterInFlight();
		try {
			const drain = await hooks.shutdown({ platform: previous });
			expect(drain.remaining).toBe(1);
			expect(_isShuttingDown()).toBe(false);
			expect(inFlightCount()).toBe(1);
			expect(teardown).not.toHaveBeenCalled();
		} finally { _exitInFlight(); }
	});

	it.each(['RPC', 'SSR'])('accepts a replacement Vite platform on its first %s without an init export', async kind => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'same-dev-server';
		const oldRequest = Object.create(previous);
		const newRequest = Object.create(current);
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		__register('shutdown-test/handoff', live((_ctx, name) => name));
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', current);
		await expect(__directCall('shutdown-test/handoff', ['old'], oldRequest))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		if (kind === 'SSR') {
			await expect(__directCall('shutdown-test/handoff', ['current'], newRequest)).resolves.toBe('current');
		} else {
			callRpc(mockWs({}), newRequest, 'shutdown-test/handoff', 'current', ['current']);
			await flush();
			expect(current.sent.find(message => message.event === 'current')?.data)
				.toMatchObject({ ok: true, data: 'current' });
		}
		await expect(__directCall('shutdown-test/handoff', ['old'], oldRequest))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		expect(_isShuttingDown()).toBe(false);
	});

	it('runs shutdown for a new Vite platform that served no requests and exported no init', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		vi.stubGlobal('__uws_dev_platform', previous);
		const { shutdown } = realtime();
		const teardown1 = vi.fn();
		onShutdown(teardown1);
		const first = shutdown({ platform: previous });
		await first;
		vi.stubGlobal('__uws_dev_platform', current);
		const teardown2 = vi.fn();
		onShutdown(teardown2);
		const second = shutdown({ platform: current });
		expect(second).not.toBe(first);
		await second;
		expect(teardown1.mock.calls.map(([ctx]) => ctx.platform)).toEqual([previous]);
		expect(teardown2.mock.calls.map(([ctx]) => ctx.platform)).toEqual([current]);
	});

	it('keeps a late user initializer from reclaiming the current opt-out Vite platform', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		const priorPolicy = state.authorizeWireSubscribe;
		previous.processId = current.processId = 'same-dev-server';
		try {
			vi.stubGlobal('__uws_dev_platform', previous);
			const oldHooks = realtime({ authorizeWireSubscribe: false });
			vi.stubGlobal('__uws_dev_platform', current);
			const hooks = realtime({ authorizeWireSubscribe: false });
			hooks.init({ platform: current });
			oldHooks.init({ platform: previous });
			expect(state.cronPlatform).toBe(current);
			await oldHooks.shutdown({ platform: previous });
			expect(_isShuttingDown()).toBe(false);
			hooks.shutdown({ platform: current });
			expect(_isShuttingDown()).toBe(true);
		} finally { realtime({ authorizeWireSubscribe: priorPolicy }); }
	});

	it('reopens without init across a Vite server restart that mints a new processId while keeping the retired platform closed', async () => {
		const previous = mockPlatform();
		const restarted = mockPlatform();
		previous.processId = 'vite-server-1';
		restarted.processId = 'vite-server-2';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		__register('shutdown-test/restart-handoff', live((_ctx, v) => v));
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', restarted);
		await expect(__directCall('shutdown-test/restart-handoff', ['old'], Object.create(previous)))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		await expect(__directCall('shutdown-test/restart-handoff', ['fresh'], Object.create(restarted)))
			.resolves.toBe('fresh');
		expect(_isShuttingDown()).toBe(false);
		await expect(__directCall('shutdown-test/restart-handoff', ['old-again'], Object.create(previous)))
			.rejects.toMatchObject({ code: 'UNAVAILABLE' });
	});

	it('treats transformed platforms (bus wrappers) and nested Object.create request platforms as live in dev', async () => {
		const liveBase = mockPlatform();
		liveBase.processId = 'dev-proc-1';
		vi.stubGlobal('__uws_dev_platform', liveBase);
		_activateLifecyclePlatform(liveBase);

		const directChild = Object.create(liveBase);
		const nestedChild = Object.create(directChild);
		const wrapped = {
			processId: liveBase.processId,
			publish: (...args) => liveBase.publish(...args),
			send: (...args) => liveBase.send(...args),
			authorizeWireSubscribe: () => 'strict'
		};
		const otherServer = { processId: 'other-dev-proc' };

		expect(_isShuttingDown(liveBase)).toBe(false);
		expect(_isShuttingDown(directChild)).toBe(false);
		expect(_isShuttingDown(nestedChild)).toBe(false);
		expect(_isShuttingDown(wrapped)).toBe(false);
		expect(_isShuttingDown(otherServer)).toBe(false);

		__register('shutdown-test/transformed', live((_ctx, v) => v));
		__register('shutdown-test/transformed-up', live.upload(async () => ({ ok: true })));

		// Transformed wrapper via createMessage({ platform }) and nested Object.create serve RPCs and uploads.
		const wrapFn = (p) => ({
			processId: p.processId,
			publish: (...args) => p.publish(...args),
			send: (...args) => p.send(...args),
			authorizeWireSubscribe: () => 'strict'
		});
		const msgHook = createMessage({ platform: wrapFn });
		const ws = mockWs({ id: 'u1' });
		msgHook(ws, { data: toArrayBuffer({ rpc: 'shutdown-test/transformed', id: 'w1', args: ['via-wrap'] }), isBinary: false, platform: directChild });
		callRpc(ws, nestedChild, 'shutdown-test/transformed', 'n1', ['via-nested']);
		_handleUploadChunkFrame(ws, uploadChunk0Frame(10, { rpc: 'shutdown-test/transformed-up', args: [] }), wrapped, {});
		_handleUploadChunkFrame(ws, uploadChunk0Frame(11, { rpc: 'shutdown-test/transformed-up', args: [] }), nestedChild, {});
		await flush();
		await flush();
		expect(liveBase.sent.find((f) => f.event === 'w1')?.data).toMatchObject({ ok: true, data: 'via-wrap' });
		expect(liveBase.sent.find((f) => f.event === 'n1')?.data).toMatchObject({ ok: true, data: 'via-nested' });
		expect(liveBase.sent.filter((f) => f.topic === '__upload').every((f) => f.data.ok === true)).toBe(true);

		// After a dev reload retires liveBase, reopen the gate via a wrapped replacement FIRST,
		// then verify wrapped requests and uploads derived from liveBase are STILL rejected
		// (exercises _linkLifecyclePlatform while _isShuttingDown() is false).
		const hooks = realtime();
		await hooks.shutdown({ platform: liveBase });
		const replacement = mockPlatform();
		replacement.processId = 'dev-proc-1';
		vi.stubGlobal('__uws_dev_platform', replacement);
		liveBase.sent.length = 0;

		msgHook(ws, { data: toArrayBuffer({ rpc: 'shutdown-test/transformed', id: 'new-wrap', args: ['fresh'] }), isBinary: false, platform: Object.create(replacement) });
		await flush();
		expect(replacement.sent.find((f) => f.event === 'new-wrap')?.data).toMatchObject({ ok: true, data: 'fresh' });
		expect(_isShuttingDown()).toBe(false);

		msgHook(ws, { data: toArrayBuffer({ rpc: 'shutdown-test/transformed', id: 'old-wrap-after', args: ['stale'] }), isBinary: false, platform: Object.create(liveBase) });
		msgHook(ws, { data: uploadChunk0Frame(12, { rpc: 'shutdown-test/transformed-up', args: [] }), isBinary: true, platform: Object.create(liveBase) });
		await flush();
		await flush();
		expect(liveBase.sent.find((f) => f.event === 'old-wrap-after')?.data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(liveBase.sent.find((f) => f.topic === '__upload' && f.event === '0000000c')?.data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
	});

	it('prunes retired module teardown handlers across repeated dev reloads in Vite load-before-retire order', async () => {
		const runs = [];
		const p0 = mockPlatform();
		const p1 = mockPlatform();
		const p2 = mockPlatform();

		// Boot (reload 0).
		vi.stubGlobal('__uws_dev_platform', p0);
		const hooks0 = realtime();
		onShutdown(({ platform }) => { runs.push(['h0', platform]); });
		hooks0.init({ platform: p0 });

		// Reload 1 in real Vite order: load module 1 (realtime + onShutdown) BEFORE retiring instance 0.
		const hooks1 = realtime();
		onShutdown(({ platform }) => { runs.push(['h1', platform]); });
		const drain0 = hooks0.shutdown({ platform: p0 });
		await drain0;
		vi.stubGlobal('__uws_dev_platform', p1);
		// Repeated shutdown for p0 right after replacePlatform (before p1 activates) returns drain0.
		expect(hooks0.shutdown({ platform: p0 })).toBe(drain0);
		hooks1.init({ platform: p1 });

		// Reload 2 in real Vite order: load module 2 BEFORE retiring instance 1.
		const hooks2 = realtime();
		onShutdown(({ platform }) => { runs.push(['h2', platform]); });
		const drain1 = hooks1.shutdown({ platform: p1 });
		await drain1;
		vi.stubGlobal('__uws_dev_platform', p2);
		expect(hooks1.shutdown({ platform: p1 })).toBe(drain1);
		hooks2.init({ platform: p2 });

		await hooks2.shutdown({ platform: p2 });
		expect(runs).toEqual([['h0', p0], ['h1', p1], ['h2', p2]]);
	});

	it('overlapping dev shutdowns neither double-run retired handlers nor leak retired drainMs budgets', async () => {
		let releaseH0;
		const h0Entered = new Promise((resolve) => {
			onShutdown(async ({ platform }) => {
				h0Calls.push(platform);
				resolve();
				await new Promise((done) => { releaseH0 = done; });
			}, { drainMs: 5000 });
		});
		const h0Calls = [];
		const h1Calls = [];
		const p0 = mockPlatform();
		const p1 = mockPlatform();

		vi.stubGlobal('__uws_dev_platform', p0);
		const hooks0 = realtime();
		hooks0.init({ platform: p0 });

		const hooks1 = realtime();
		onShutdown(({ platform }) => { h1Calls.push(platform); }, { drainMs: 10 });

		const s0 = hooks0.shutdown({ platform: p0 });
		await h0Entered;

		// While h0 is still awaiting, p1 activates and then shuts down with an active in-flight unit.
		vi.stubGlobal('__uws_dev_platform', p1);
		hooks1.init({ platform: p1 });
		_enterInFlight();
		try {
			const s1 = await hooks1.shutdown({ platform: p1 });
			// If h0's 5000ms drainMs had leaked into s1, this would have timed out waiting 5s.
			expect(s1.timedOut).toBe(true);
			expect(s1.elapsedMs).toBeLessThan(1000);
		} finally {
			_exitInFlight();
		}
		releaseH0();
		await s0;
		expect(h0Calls).toEqual([p0]);
		expect(h1Calls).toEqual([p1]);
	});

	it('keeps a timed-out reload-1 opt-out init from reclaiming a live reload-2 Vite platform', async () => {
		const a0 = mockPlatform();
		const a1 = mockPlatform();
		const a2 = mockPlatform();
		const priorPolicy = state.authorizeWireSubscribe;
		const runs = [];
		try {
			// Reload 0 boots on a0.
			vi.stubGlobal('__uws_dev_platform', a0);
			const h0 = realtime({ authorizeWireSubscribe: false });
			onShutdown(({ platform }) => runs.push(['h0', platform]));
			h0.init({ platform: a0 });

			// Reload 1 loads BEFORE h0 retires (real Vite order), then h0 retires and replacePlatform installs a1.
			const h1 = realtime({ authorizeWireSubscribe: false });
			onShutdown(({ platform }) => runs.push(['h1', platform]));
			await h0.shutdown({ platform: a0 });
			vi.stubGlobal('__uws_dev_platform', a1);

			// User async init on a1 stalls and times out -> resetPlatform installs a2; reload 2 loads and activates a2.
			vi.stubGlobal('__uws_dev_platform', a2);
			const h2 = realtime({ authorizeWireSubscribe: false });
			onShutdown(({ platform }) => runs.push(['h2', platform]));
			h2.init({ platform: a2 });

			// Timed-out reload-1 init finally settles and runs its cleanup shutdown.
			h1.init({ platform: a1 });
			expect(state.cronPlatform).toBe(a2);
			await h1.shutdown({ platform: a1 });
			expect(_isShuttingDown()).toBe(false);
			expect(state.cronPlatform).toBe(a2);

			await h2.shutdown({ platform: a2 });
			expect(runs).toEqual([['h0', a0], ['h1', a1], ['h2', a2]]);
		} finally {
			realtime({ authorizeWireSubscribe: priorPolicy });
		}
	});

	it('allows live globalThis.__uws_dev_platform init even when another realtime() call bumped the generation', async () => {
		const p0 = mockPlatform();
		const p1 = mockPlatform();
		vi.stubGlobal('__uws_dev_platform', p0);
		const main0 = realtime();
		main0.init({ platform: p0 });
		await main0.shutdown({ platform: p0 });

		// Reload 1: main1 gets gen N, a second realtime() call (or cached room.hooks reuse) bumps gen to N+1.
		const main1 = realtime();
		realtime({ admin: { requires: () => true } });
		vi.stubGlobal('__uws_dev_platform', p1);
		main1.init({ platform: p1 });
		expect(_isShuttingDown()).toBe(false);
		expect(_isShuttingDown(p1)).toBe(false);
		expect(state.cronPlatform).toBe(p1);

		// Also verify cached hooks from an earlier generation still initialize the current live Vite platform.
		const p2 = mockPlatform();
		await main1.shutdown({ platform: p1 });
		vi.stubGlobal('__uws_dev_platform', p2);
		main0.init({ platform: p2 });
		expect(_isShuttingDown()).toBe(false);
		expect(_isShuttingDown(p2)).toBe(false);
		expect(state.cronPlatform).toBe(p2);
	});

	it('rejects a timed-out reload-1 init that settles after resetPlatform even before reload 2 loads', async () => {
		const a0 = mockPlatform();
		const a1 = mockPlatform();
		const a2 = mockPlatform();
		a0.processId = a1.processId = a2.processId = 'same-dev-server';
		const priorPolicy = state.authorizeWireSubscribe;
		try {
			vi.stubGlobal('__uws_dev_platform', a0);
			const h0 = realtime({ authorizeWireSubscribe: false });
			h0.init({ platform: a0 });
			const h1 = realtime({ authorizeWireSubscribe: false });
			await h0.shutdown({ platform: a0 });
			vi.stubGlobal('__uws_dev_platform', a1);
			// Timeout rotates globalThis.__uws_dev_platform to a2 before reload 2 has even loaded.
			vi.stubGlobal('__uws_dev_platform', a2);
			h1.init({ platform: a1 });
			expect(state.cronPlatform).not.toBe(a1);
			expect(_isShuttingDown()).toBe(true);
		} finally {
			realtime({ authorizeWireSubscribe: priorPolicy });
		}
	});

	it('repeated shutdown on a retired platform preserves active handlers when init is omitted and hooks are reused', async () => {
		const p0 = mockPlatform();
		const p1 = mockPlatform();
		const runs = [];
		vi.stubGlobal('__uws_dev_platform', p0);
		const sharedHooks = realtime();
		onShutdown(({ platform }) => runs.push(['h0', platform]));
		__register('shutdown-test/shared-no-init', live(() => 'ok'));
		await sharedHooks.shutdown({ platform: p0 });

		// Activate p1 via request without init, register h1, then receive a late/repeated shutdown(p0).
		vi.stubGlobal('__uws_dev_platform', p1);
		await expect(__directCall('shutdown-test/shared-no-init', [], Object.create(p1))).resolves.toBe('ok');
		onShutdown(({ platform }) => runs.push(['h1', platform]));
		await sharedHooks.shutdown({ platform: p0 });
		expect(_isShuttingDown()).toBe(false);

		await sharedHooks.shutdown({ platform: p1 });
		expect(runs).toEqual([['h0', p0], ['h1', p1]]);
	});

	it('rearms in-memory alarms that came due while the dev shutdown gate was up', async () => {
		vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
		try {
			const previous = mockPlatform();
			const current = mockPlatform();
			vi.stubGlobal('__uws_dev_platform', previous);
			const hooks = realtime();
			hooks.init({ platform: previous });

			const fired = [];
			const ws = mockWs({ id: 'u1' });
			const stream = live.stream('alarm-dev-room', async (ctx) => {
				await ctx.setAlarm(Date.now() + 30);
				return { ok: true };
			}, {
				alarm: {
					onAlarm: async (ctx) => {
						fired.push(ctx.platform);
						ctx.publish('rung', true);
					}
				}
			});
			__register('shutdown-test/alarm-room', stream);
			handleRpc(ws, toArrayBuffer({ rpc: 'shutdown-test/alarm-room', id: 'arm1', args: [], stream: true }), previous);
			await vi.advanceTimersByTimeAsync(5);
			expect(previous.sent.find((f) => f.event === 'arm1')?.data).toMatchObject({ ok: true });

			// Raise shutdown gate and hold drain open past the 30ms alarm deadline.
			_enterInFlight();
			const draining = hooks.shutdown({ platform: previous });
			await vi.advanceTimersByTimeAsync(50);
			expect(fired).toEqual([]);
			_exitInFlight();
			await vi.advanceTimersByTimeAsync(30);
			await draining;
			expect(fired).toEqual([]);

			// Replacement Vite platform opens: the overdue in-memory alarm must rearm and fire on current.
			vi.stubGlobal('__uws_dev_platform', current);
			hooks.init({ platform: current });
			await vi.advanceTimersByTimeAsync(10);
			expect(fired).toEqual([current]);
			expect(current.published.some((p) => p.topic === 'alarm-dev-room' && p.event === 'rung')).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([['between two loads', 500], ['while a load runs', 1000]])('goes on watching silent topics after a dev reload %s', async (_name, stopAfter) => {
		vi.useFakeTimers();
		try {
			const [previous, current] = [mockPlatform(), mockPlatform()];
			vi.stubGlobal('__uws_dev_platform', previous);
			const hooks = realtime();
			hooks.init({ platform: previous });
			let loads = 0;
			const running = Promise.withResolvers();
			__register('shutdown-test/stale', live.stream('stale-dev', async () => {
				if (++loads === 1) return {};
				if (loads === 2) await running.promise;
				throw new Error('database away');
			}, { staleAfterMs: 1000, onError() {} }));
			const ws = mockWs({ id: 'u1' });
			handleRpc(ws, toArrayBuffer({ rpc: 'shutdown-test/stale', id: 's1', args: [], stream: true }), previous);
			await vi.advanceTimersByTimeAsync(stopAfter);
			const before = loads;
			expect(before).toBe(stopAfter / 500);

			const stopped = hooks.shutdown({ platform: previous });
			await vi.advanceTimersByTimeAsync(2000);
			running.resolve();
			await vi.advanceTimersByTimeAsync(500);
			await stopped;
			expect(loads).toBe(before);

			vi.stubGlobal('__uws_dev_platform', current);
			hooks.init({ platform: current });
			await vi.advanceTimersByTimeAsync(3000);
			expect(loads).toBe(before + 3);
			hooks.close(ws, { platform: current });
		} finally {
			vi.useRealTimers();
		}
	});

	it('stops the durable alarm recovery poll during dev shutdown and resumes it on the replacement platform', async () => {
		vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
		try {
			const store = memoryAlarmStore();
			const dueSpy = vi.spyOn(store, 'due');
			const fired = [];
			__register('shutdown-test/durable-alarm', live.stream('durable-dev-room', () => ({}), {
				alarm: {
					onAlarm: (ctx) => { fired.push(ctx.platform); }
				}
			}));
			const previous = mockPlatform();
			const current = mockPlatform();
			vi.stubGlobal('__uws_dev_platform', previous);
			const hooks = realtime();
			hooks.init({ platform: previous });
			configureAlarm({ store, pollMs: 50 });

			await hooks.shutdown({ platform: previous });
			const dueCallsAtShutdown = dueSpy.mock.calls.length;
			store.seed('durable-dev-room', Date.now() - 10, { path: 'shutdown-test/durable-alarm', tenantId: null });
			// Poll must stay stopped while shut down.
			await vi.advanceTimersByTimeAsync(200);
			expect(dueSpy.mock.calls.length).toBe(dueCallsAtShutdown);
			expect(fired).toEqual([]);

			// Replacement Vite platform opens: recovery poll resumes and fires the overdue durable row on current.
			vi.stubGlobal('__uws_dev_platform', current);
			hooks.init({ platform: current });
			await vi.advanceTimersByTimeAsync(60);
			expect(dueSpy.mock.calls.length).toBeGreaterThan(dueCallsAtShutdown);
			expect(fired).toEqual([current]);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, false])('rearms registered cron jobs on a Vite replacement (init %s)', async withInit => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'cron-dev-server';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		__registerCron('shutdown-test/cron', live.cron('* * * * *', 'shutdown-cron', () => 1));
		if (withInit) hooks.init({ platform: previous });
		else {
			__register('shutdown-test/ready', live(() => 'ready'));
			await __directCall('shutdown-test/ready', [], Object.create(previous));
		}
		expect(_cronTimerActive()).toBe(true);
		await hooks.shutdown({ platform: previous });
		expect(_cronTimerActive()).toBe(false);
		vi.stubGlobal('__uws_dev_platform', current);
		if (withInit) hooks.init({ platform: current });
		else await __directCall('shutdown-test/ready', [], Object.create(current));
		expect(_cronTimerActive()).toBe(true);
		expect(state.cronPlatform).toBe(current);
		await hooks.shutdown({ platform: current });
		expect(_cronTimerActive()).toBe(false);
	});

	it('publishes a newly registered cron on a no-init replacement after an empty handover', async () => {
		const previous = mockPlatform();
		const current = mockPlatform();
		previous.processId = current.processId = 'late-cron-worker';
		vi.stubGlobal('__uws_dev_platform', previous);
		const hooks = realtime();
		hooks.init({ platform: previous });
		await hooks.shutdown({ platform: previous });
		vi.stubGlobal('__uws_dev_platform', current);
		__register('shutdown-test/late-ready', live(() => 'ready'));
		await __directCall('shutdown-test/late-ready', [], Object.create(current));
		expect(_cronTimerActive()).toBe(false);

		vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
		try {
			__registerCron('shutdown-test/late', live.cron('* * * * * *', 'shutdown-late', () => 42));
			await vi.advanceTimersByTimeAsync(1000);
			expect(current.published).toEqual([expect.objectContaining({ topic: 'shutdown-late', event: 'set', data: 42 })]);
			expect(previous.published).toEqual([]);
		} finally {
			_clearCron();
			vi.useRealTimers();
		}
	});

	it('a throwing handler is contained and does not abort the rest', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		let secondRan = false;
		onShutdown(() => { throw new Error('boom'); });
		onShutdown(() => { secondRan = true; });
		await expect(_runShutdown({ platform: mockPlatform() })).resolves.toMatchObject({ drained: true, timedOut: false, remaining: 0 });
		expect(secondRan).toBe(true);
		expect(errSpy).toHaveBeenCalled();
	});

	it('an unregistered handler does not run', async () => {
		let ran = false;
		const off = onShutdown(() => { ran = true; });
		off();
		await _runShutdown({ platform: mockPlatform() });
		expect(ran).toBe(false);
	});

	it('rejects NEW rpc calls with UNAVAILABLE once shutdown has begun', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		__register('shutdown-test/echo', async (ctx, x) => x);

		// Before shutdown: normal success.
		expect(callRpc(ws, platform, 'shutdown-test/echo', 'r1', ['hi'])).toBe(true);
		await flush();
		const before = platform.sent.find((m) => m.event === 'r1');
		expect(before.data.ok).toBe(true);
		expect(before.data.data).toBe('hi');

		await _runShutdown({ platform });
		expect(_isShuttingDown()).toBe(true);

		// After shutdown: the funnel rejects before resolving the handler.
		callRpc(ws, platform, 'shutdown-test/echo', 'r2', ['hi']);
		await flush();
		const after = platform.sent.find((m) => m.event === 'r2');
		expect(after.data.ok).toBe(false);
		expect(after.data.code).toBe('UNAVAILABLE');

		callRpc(ws, platform, '', 'empty-json', []);
		const header = new TextEncoder().encode(JSON.stringify({ rpc: '', id: 'empty-binary' }));
		const binary = new Uint8Array(3 + header.length);
		new DataView(binary.buffer).setUint16(1, header.length);
		binary.set(header, 3);
		handleRpc(ws, binary.buffer, platform);
		for (const event of ['empty-json', 'empty-binary']) {
			expect(platform.sent.find(m => m.event === event)?.data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		}
	});

	it('waits for an in-flight unit to settle before resolving', async () => {
		const platform = mockPlatform();
		_enterInFlight(); // simulate an RPC mid-handler
		expect(inFlightCount()).toBe(1);

		let resolved = false;
		const p = _runShutdown({ platform }).then(() => { resolved = true; });

		// Default budget is 5s, so while the unit is in-flight the drain must wait.
		await new Promise((r) => setTimeout(r, 60));
		expect(resolved).toBe(false);
		expect(inFlightCount()).toBe(1);

		_exitInFlight(); // the in-flight unit settles
		await p;
		expect(resolved).toBe(true);
	});

	it('caps the drain at drainMs even when work never settles', async () => {
		const platform = mockPlatform();
		let ran = false;
		onShutdown(() => { ran = true; }, { drainMs: 50 });
		_enterInFlight(); // never exits within the budget

		await _runShutdown({ platform }); // must resolve via the 50ms budget, not hang
		expect(ran).toBe(true);
		expect(inFlightCount()).toBe(1); // still in-flight; the budget elapsed
		_exitInFlight();
	});

	it('stops the cron scheduler so no new ticks fire during the drain', async () => {
		_ensureCronInterval();
		expect(_cronTimerActive()).toBe(true);
		await _runShutdown({ platform: mockPlatform() });
		expect(_cronTimerActive()).toBe(false);
	});

	it('realtime() exposes a shutdown hook that drives the drain', async () => {
		const hooks = realtime();
		expect(typeof hooks.shutdown).toBe('function');
		const out = hooks.shutdown({ platform: mockPlatform() });
		expect(out).toBeInstanceOf(Promise);
		await out;
		expect(_isShuttingDown()).toBe(true);
	});

	it('rejects a NEW upload (chunk 0) with UNAVAILABLE once shutdown has begun', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		await _runShutdown({ platform });
		// The gate rejects synchronously via _respondUpload before any handler resolution.
		_handleUploadChunkFrame(ws, uploadChunk0Frame(1, { rpc: 'files/upload', args: [] }), platform, {});
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp).toBeTruthy();
		expect(resp.data.code).toBe('UNAVAILABLE');
	});

	// The upload handler holds the ONLY in-flight increment for its stream;
	// every exit path must give it back, or each upload permanently inflates
	// the count and every later drain burns its full budget.

	it('a completed upload returns the in-flight count to baseline', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		__register('shutdown-test/upload', live.upload(async (ctx) => {
			let bytes = 0;
			for await (const chunk of ctx.stream) bytes += chunk.byteLength;
			return { bytes };
		}));
		expect(inFlightCount()).toBe(0);
		_handleUploadChunkFrame(ws, uploadChunk0Frame(2, { rpc: 'shutdown-test/upload', args: [] }), platform, {});
		await flush();
		await flush();
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp.data.ok).toBe(true);
		expect(inFlightCount()).toBe(0);
	});

	it('an upload that fails early (unknown rpc) returns the in-flight count to baseline', async () => {
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		expect(inFlightCount()).toBe(0);
		_handleUploadChunkFrame(ws, uploadChunk0Frame(3, { rpc: 'shutdown-test/missing', args: [] }), platform, {});
		await flush();
		const resp = platform.sent.find((m) => m.topic === '__upload');
		expect(resp.data.ok).toBe(false);
		expect(inFlightCount()).toBe(0);
	});

	it('supports two-phase shutdown(deferDispose) + dispose() so platform teardown runs after WS close hooks', async () => {
		const platform = mockPlatform();
		const hooks = realtime();
		const order = [];
		const seenCtxs = [];
		_onPlatformShutdown(platform, async () => { order.push('platform-teardown'); });
		onShutdown((ctx) => { seenCtxs.push(ctx); order.push('onShutdown'); });

		// First call: drain in-flight work and raise the shutdown gate without tearing down coordinators/bus.
		const drain = await hooks.shutdown({ platform, deferDispose: true });
		expect(drain).toMatchObject({ drained: true, timedOut: false, remaining: 0 });
		expect(_isShuttingDown()).toBe(true);
		expect(order).toEqual([]);

		// Simulated adapter WS 1001 close hooks + HTTP drain run while bus/coordinators are still alive.
		order.push('ws-close-1001');
		order.push('http-drain');

		// Then dispose: post-drain teardown runs platform teardowns and onShutdown handlers once.
		const disposed = await hooks.dispose({ platform });
		expect(disposed).toEqual(drain);
		expect(order).toEqual(['ws-close-1001', 'http-drain', 'platform-teardown', 'onShutdown']);
		expect(seenCtxs).toHaveLength(1);
		expect('deferDispose' in seenCtxs[0]).toBe(false);

		// Repeated dispose() or shutdown() is idempotent and does not run teardown again.
		expect(await hooks.dispose({ platform })).toEqual(drain);
		expect(await hooks.shutdown({ platform })).toEqual(drain);
		expect(order).toEqual(['ws-close-1001', 'http-drain', 'platform-teardown', 'onShutdown']);
	});

	it('preserves onShutdown handlers across a dev platform rotation between the drain and the teardown', async () => {
		const p1 = mockPlatform();
		const p2 = mockPlatform();
		p1.processId = p2.processId = 'dev-two-phase';
		vi.stubGlobal('__uws_dev_platform', p1);
		const hooks = realtime();
		hooks.init({ platform: p1 });

		const order = [];
		_onPlatformShutdown(p1, async () => { order.push('p1-teardown'); });
		onShutdown((ctx) => { order.push(['p1-handler', ctx.drain.drained]); });

		const drain = await hooks.shutdown({ platform: p1, deferDispose: true });
		expect(order).toEqual([]);

		// Rotate global dev platform before p2 activates or p1 finishes its teardown.
		vi.stubGlobal('__uws_dev_platform', p2);
		const disposed = await hooks.dispose({ platform: p1 });
		expect(disposed).toEqual(drain);
		expect(order).toEqual(['p1-teardown', ['p1-handler', true]]);

		// Calling shutdown/dispose again on retired p1 is idempotent.
		expect(await hooks.shutdown({ platform: p1, deferDispose: true })).toEqual(drain);
		expect(await hooks.dispose({ platform: p1 })).toEqual(drain);
		expect(order).toEqual(['p1-teardown', ['p1-handler', true]]);
	});

	it('handles retired-platform two-phase drain/dispose and direct dispose() after dev rotation without init', async () => {
		const p1 = mockPlatform();
		const p2 = mockPlatform();
		p1.processId = p2.processId = 'dev-retired-two-phase';
		vi.stubGlobal('__uws_dev_platform', p1);
		const hooks1 = realtime();
		hooks1.init({ platform: p1 });
		const events = [];
		_onPlatformShutdown(p1, async () => { events.push('p1-teardown'); });

		// Activate p2 so p1 becomes retired before p1 shuts down.
		vi.stubGlobal('__uws_dev_platform', p2);
		const hooks2 = realtime();
		hooks2.init({ platform: p2 });

		const retiredDrain = await hooks1.shutdown({ platform: p1, deferDispose: true });
		expect(retiredDrain.drained).toBe(true);
		expect(events).toEqual([]);
		await hooks1.dispose({ platform: p1 });
		expect(events).toEqual(['p1-teardown']);

		// Rotate to p3 without calling init() and invoke dispose() directly on p3.
		const p3 = mockPlatform();
		p3.processId = 'dev-retired-two-phase';
		vi.stubGlobal('__uws_dev_platform', p3);
		_onPlatformShutdown(p3, async () => { events.push('p3-teardown'); });
		onShutdown(() => { events.push('p3-handler'); });
		await hooks2.dispose({ platform: p3 });
		expect(events).toEqual(['p1-teardown', 'p3-teardown', 'p3-handler']);
	});

	it('preserves standalone single-call shutdown() and makes a later dispose() a no-op', async () => {
		const platform = mockPlatform();
		const hooks = realtime();
		let platformCalls = 0;
		let handlerCalls = 0;
		_onPlatformShutdown(platform, async () => { platformCalls++; });
		onShutdown(() => { handlerCalls++; });

		await hooks.shutdown({ platform });
		expect(platformCalls).toBe(1);
		expect(handlerCalls).toBe(1);

		await hooks.dispose({ platform });
		expect(platformCalls).toBe(1);
		expect(handlerCalls).toBe(1);
	});

	it('allows direct dispose() without prior shutdown() to drain and tear down safely', async () => {
		const platform = mockPlatform();
		let tornDown = false;
		onShutdown(() => { tornDown = true; });
		const drain = await _runDispose({ platform });
		expect(drain).toMatchObject({ drained: true, timedOut: false, remaining: 0 });
		expect(_isShuttingDown()).toBe(true);
		expect(tornDown).toBe(true);
	});
});
