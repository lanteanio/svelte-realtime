import { expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer } from 'vite';
import realtime from '../src/vite.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

function encodeRpc(payload) {
	return new TextEncoder().encode(JSON.stringify(payload)).buffer;
}

async function sendRpc(runtime, ws, platform, payload) {
	const before = platform.sent.length;
	runtime.handleRpc(ws, encodeRpc(payload), platform);
	await expect.poll(() => platform.sent.slice(before).find(m => m.data?.id === payload.id), { timeout: 10000 }).toBeDefined();
	return platform.sent.slice(before).find(m => m.data?.id === payload.id).data;
}

it('holds concurrent stream subscribes, RPCs, and direct loads across the HMR registry reload window without returning FORBIDDEN', async () => {
	const root = mkdtempSync(join(tmpdir(), 'realtime-hmr-window-'));
	const source = fileURLToPath(new URL('../src/', import.meta.url));
	const liveDir = join(root, 'src/live');
	mkdirSync(liveDir, { recursive: true });
	const countFile = join(liveDir, 'count.js');
	const extraFile = join(liveDir, 'extra.js');
	const countSource = (version, denied = false) => [
		'// realtime-allow-public',
		"import { live, guard } from 'svelte-realtime/server';",
		denied ? "export const _guard = guard(() => { throw new Error('denied'); });" : '',
		`export const counter = live.stream('hmr:counter', () => ({ version: ${JSON.stringify(version)} }), { merge: 'set' });`,
		`export const read = live(() => ${JSON.stringify(version)});`
	].filter(Boolean).join('\n') + '\n';
	writeFileSync(countFile, countSource('v0'));

	const key = '__realtimeHmrWindow' + randomUUID().replaceAll('-', '');
	let release = () => {};
	function armGate() {
		globalThis[key] = {
			armed: true,
			entered: false,
			promise: new Promise(r => { release = r; })
		};
	}
	globalThis[key] = { armed: false, entered: false, promise: Promise.resolve() };

	let server;
	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
	try {
		const plugin = realtime({ devtools: false, typedImports: false });
		server = await createServer({
			root,
			configFile: false,
			cacheDir: join(root, '.vite'),
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, resolve(source, '..')] } },
			optimizeDeps: { noDiscovery: true },
			resolve: {
				alias: {
					'svelte-realtime/server': join(source, 'server.js'),
					'svelte-realtime/client': join(source, 'client.js')
				}
			},
			plugins: [
				plugin,
				{
					name: 'test-hold-registry-window',
					enforce: 'post',
					transform(code, id) {
						if (id === '\0live:__registry' && globalThis[key].armed) {
							return `globalThis[${JSON.stringify(key)}].entered = true; await globalThis[${JSON.stringify(key)}].promise;\n` + code;
						}
					}
				}
			]
		});
		await server.listen();
		const runtime = await server.ssrLoadModule('svelte-realtime/server');
		const paths = () => runtime.introspect({ handlers: true }).handlers.paths;
		await expect.poll(paths, { timeout: 10000 }).toContain('count/counter');

		const platform = mockPlatform();
		const ws = mockWs({ id: 'member-1' });

		// Baseline before reload.
		const initialSub = await sendRpc(runtime, ws, platform, { rpc: 'count/counter', id: 'init-sub', args: [], stream: true });
		expect(initialSub).toMatchObject({ ok: true, topic: 'hmr:counter', data: { version: 'v0' } });

		// Repeat loop across 8 live-file add/edit/unlink HMR reload windows:
		// every concurrent stream subscribe, plain RPC, and direct load waits for
		// the registry reload instead of receiving FORBIDDEN from an empty registry.
		for (let round = 1; round <= 8; round++) {
			const version = 'v' + round;
			armGate();
			if (round % 2 === 1) {
				writeFileSync(extraFile, `// realtime-allow-public\nimport { live } from 'svelte-realtime/server';\nexport const read = live(() => ${JSON.stringify(version)});\n`);
				server.watcher.emit('add', extraFile);
			} else {
				writeFileSync(countFile, countSource(version));
				server.watcher.emit('change', countFile);
			}
			await expect.poll(() => globalThis[key].entered, { timeout: 10000 }).toBe(true);

			// Registry has been cleared by _prepareHmr() and Vite is paused mid-transform.
			const before = platform.sent.length;
			const subId = 'sub-' + round;
			const rpcId = 'rpc-' + round;
			runtime.handleRpc(ws, encodeRpc({ rpc: 'count/counter', id: subId, args: [], stream: true }), platform);
			runtime.handleRpc(ws, encodeRpc({ rpc: round % 2 === 1 ? 'extra/read' : 'count/read', id: rpcId, args: [] }), platform);
			const directPromise = runtime.__directCall('count/read', [], platform, { user: { id: 'member-1' } });

			// Flush microtasks: nothing should have answered FORBIDDEN while the reload is held.
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(platform.sent.slice(before)).toEqual([]);

			globalThis[key].armed = false;
			release();

			await expect.poll(() => platform.sent.slice(before).find(m => m.data?.id === subId), { timeout: 10000 }).toBeDefined();
			await expect.poll(() => platform.sent.slice(before).find(m => m.data?.id === rpcId), { timeout: 10000 }).toBeDefined();
			const subReply = platform.sent.slice(before).find(m => m.data?.id === subId).data;
			const rpcReply = platform.sent.slice(before).find(m => m.data?.id === rpcId).data;
			expect(subReply.ok).toBe(true);
			expect(subReply.topic).toBe('hmr:counter');
			expect(rpcReply).toMatchObject({ ok: true, data: version });
			expect(await directPromise).toBe(round % 2 === 1 ? 'v' + (round - 1) : version);

			if (round % 2 === 1) {
				unlinkSync(extraFile);
				server.watcher.emit('unlink', extraFile);
				await expect.poll(() => paths().includes('extra/read'), { timeout: 10000 }).toBe(false);
			}
		}

		// Failed reload rollback: concurrent subscribe arriving while broken save reloads
		// waits for _restoreHmr() and succeeds against the restored working handlers.
		armGate();
		writeFileSync(countFile, countSource('broken') + '\nexport const syntaxError = ;\n');
		server.watcher.emit('change', countFile);
		await expect.poll(() => globalThis[key].entered, { timeout: 10000 }).toBe(true);
		const beforeBroken = platform.sent.length;
		runtime.handleRpc(ws, encodeRpc({ rpc: 'count/counter', id: 'broken-sub', args: [], stream: true }), platform);
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(platform.sent.slice(beforeBroken)).toEqual([]);
		globalThis[key].armed = false;
		release();
		await expect.poll(() => platform.sent.slice(beforeBroken).find(m => m.data?.id === 'broken-sub'), { timeout: 10000 }).toBeDefined();
		const restoredReply = platform.sent.slice(beforeBroken).find(m => m.data?.id === 'broken-sub').data;
		expect(restoredReply).toMatchObject({ ok: true, topic: 'hmr:counter', data: { version: 'v8' } });

		// After reload finishes, genuine unknown paths and genuine guard denials still return FORBIDDEN.
		const unknownAuthed = await sendRpc(runtime, ws, platform, { rpc: 'does/notExist', id: 'unknown-1', args: [] });
		expect(unknownAuthed).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		writeFileSync(countFile, countSource('v9', true));
		server.watcher.emit('change', countFile);
		await expect.poll(async () => {
			const reply = await sendRpc(runtime, ws, platform, { rpc: 'count/read', id: 'guard-' + randomUUID(), args: [] });
			return reply.code;
		}, { timeout: 10000 }).toBe('FORBIDDEN');

		// Safety timeout: if a reload stalls past its hold bound, callers unblock with UNAVAILABLE
		// (never FORBIDDEN), and normal routing resumes once the reload finishes.
		const finishStalled = runtime._beginHmrReload(30);
		const snap = runtime._prepareHmr();
		try {
			const stalledReply = await sendRpc(runtime, ws, platform, { rpc: 'count/read', id: 'stalled-1', args: [] });
			expect(stalledReply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			await expect(runtime.__directCall('count/read', [], platform, { user: { id: 'member-1' } }))
				.rejects.toMatchObject({ code: 'UNAVAILABLE' });
		} finally {
			runtime._restoreHmr(snap);
			finishStalled();
		}
		const afterStallUnknown = await sendRpc(runtime, ws, platform, { rpc: 'does/notExist', id: 'unknown-2', args: [] });
		expect(afterStallUnknown).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	} finally {
		globalThis[key].armed = false;
		release();
		errors.mockRestore();
		logs.mockRestore();
		await server?.close();
		delete globalThis[key];
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
