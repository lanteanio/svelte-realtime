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

function encodeBinaryRpc(rpc, id, payloadBytes) {
	const header = new TextEncoder().encode(JSON.stringify({ rpc, id }));
	const out = new Uint8Array(3 + header.length + payloadBytes.length);
	out[0] = 0x00;
	out[1] = (header.length >> 8) & 0xff;
	out[2] = header.length & 0xff;
	out.set(header, 3);
	out.set(payloadBytes, 3 + header.length);
	return out.buffer;
}

function encodeUploadStart(streamId, rpc, payloadBytes) {
	const header = new TextEncoder().encode(JSON.stringify({ rpc, args: [] }));
	const out = new Uint8Array(12 + header.length + payloadBytes.length);
	const view = new DataView(out.buffer);
	out[0] = 0x01;
	out[1] = 1 | 2;
	view.setUint32(2, streamId);
	view.setUint32(6, 0);
	view.setUint16(10, header.length);
	out.set(header, 12);
	out.set(payloadBytes, 12 + header.length);
	return out.buffer;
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
				await expect.poll(
					() => !paths().includes('extra/read') && paths().includes('count/counter') && !runtime._isHmrReloading(),
					{ timeout: 10000 }
				).toBe(true);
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

it('unblocks with UNAVAILABLE across all dispatch surfaces when a reload stalls after populating the registry, and bails out alarm and cron ticks', async () => {
	const runtime = await import('../src/server.js');
	const { state } = await import('../src/server/state.js');
	const { _pollAlarms } = await import('../src/server/alarm.js');
	const platform = mockPlatform();
	const ws = mockWs({ id: 'member-2' });
	const errorMetrics = [];
	const metricsRegistry = {
		counter: ({ name }) => ({ inc: (labels) => { if (name === 'svelte_realtime_rpc_errors_total') errorMetrics.push(labels); } }),
		histogram: () => ({ observe() {} }),
		gauge: () => ({ inc() {}, dec() {}, set() {} })
	};

	const snap = runtime._prepareHmr();
	try {
		runtime.live.metrics(metricsRegistry);
		let ranHandler = 0;
		let ranBinary = 0;
		let ranUpload = 0;
		runtime.__register('stall/read', runtime.live(() => { ranHandler++; return 'ok'; }));
		runtime.__register('stall/bin', runtime.live.binary((_ctx, bytes) => { ranBinary++; return bytes.byteLength; }));
		runtime.__register('stall/up', runtime.live.upload(async (_ctx, stream) => {
			ranUpload++;
			for await (const _chunk of stream) { /* drain */ }
			return 'uploaded';
		}));

		// Baseline: registered handlers work and unknown upload records NOT_FOUND.
		const baseRes = await sendRpc(runtime, ws, platform, { rpc: 'stall/read', id: 'base-1', args: [] });
		expect(baseRes).toMatchObject({ ok: true, data: 'ok' });

		errorMetrics.length = 0;
		const beforeUnknownUp = platform.sent.length;
		runtime.handleRpc(ws, encodeUploadStart(10, 'stall/missing', new Uint8Array([1])), platform);
		await expect.poll(() => platform.sent.slice(beforeUnknownUp).find(m => m.topic === '__upload'), { timeout: 5000 }).toBeDefined();
		expect(errorMetrics.some(m => m?.code === 'NOT_FOUND')).toBe(true);

		// Simulate a reload that has ALREADY populated registry (as happens after REGISTRY_PUBLIC_ID
		// completes while the changed live file stalls past the hold bound).
		const finishStalled = runtime._beginHmrReload(30);
		const cronLeader = vi.fn(() => true);
		const alarmDue = vi.fn(async () => []);
		runtime.configureCron({ leader: cronLeader });
		runtime.configureAlarm({
			store: {
				nextGeneration: async () => 1,
				get: async () => null,
				set: async () => {},
				delete: async () => {},
				due: alarmDue,
				claim: async () => false,
				complete: async () => {},
				fail: async () => {},
				getExecution: async () => null,
				executions: async () => [],
				requeue: async () => false
			}
		});
		try {
			errorMetrics.length = 0;
			const callsBefore = ranHandler + ranBinary + ranUpload;

			// Single JSON RPC against a POPULATED registry entry: must return UNAVAILABLE, never run handler.
			const single = await sendRpc(runtime, ws, platform, { rpc: 'stall/read', id: 'st-single', args: [] });
			expect(single).toMatchObject({ ok: false, code: 'UNAVAILABLE' });

			// Batch RPC: every item returns UNAVAILABLE.
			const beforeBatch = platform.sent.length;
			runtime.handleRpc(ws, encodeRpc({ batch: [{ rpc: 'stall/read', id: 'st-b1', args: [] }] }), platform);
			await expect.poll(() => platform.sent.slice(beforeBatch).find(m => m.event === '__batch'), { timeout: 5000 }).toBeDefined();
			const batchReply = platform.sent.slice(beforeBatch).find(m => m.event === '__batch').data;
			expect(batchReply.batch[0]).toMatchObject({ id: 'st-b1', ok: false, code: 'UNAVAILABLE' });

			// Direct .load() (__directCall) against a POPULATED entry (same call shape as top-level self-call):
			// unblocks with UNAVAILABLE instead of deadlocking.
			await expect(runtime.__directCall('stall/read', [], platform, { user: { id: 'member-2' } }))
				.rejects.toMatchObject({ code: 'UNAVAILABLE' });

			// Binary RPC (0x00) against a POPULATED entry: returns UNAVAILABLE.
			const beforeBin = platform.sent.length;
			runtime.handleRpc(ws, encodeBinaryRpc('stall/bin', 'st-bin', new Uint8Array([1, 2, 3])), platform);
			await expect.poll(() => platform.sent.slice(beforeBin).find(m => m.event === 'st-bin'), { timeout: 5000 }).toBeDefined();
			expect(platform.sent.slice(beforeBin).find(m => m.event === 'st-bin').data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });

			// Streaming upload (0x01) against a POPULATED entry: fails UNAVAILABLE AND records UNAVAILABLE metric (not NOT_FOUND).
			errorMetrics.length = 0;
			const beforeUp = platform.sent.length;
			runtime.handleRpc(ws, encodeUploadStart(11, 'stall/up', new Uint8Array([4, 5])), platform);
			await expect.poll(() => platform.sent.slice(beforeUp).find(m => m.topic === '__upload'), { timeout: 5000 }).toBeDefined();
			const upReply = platform.sent.slice(beforeUp).find(m => m.topic === '__upload').data;
			expect(upReply).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			expect(errorMetrics.some(m => m?.code === 'UNAVAILABLE')).toBe(true);
			expect(errorMetrics.some(m => m?.code === 'NOT_FOUND')).toBe(false);

			// Cron tick bails out after the timed-out reload hold without calling cronLeader.
			await runtime._tickCron();
			expect(cronLeader).not.toHaveBeenCalled();

			// Alarm poll bails out after the timed-out reload hold without querying store.due().
			await _pollAlarms();
			expect(alarmDue).not.toHaveBeenCalled();
			expect(ranHandler + ranBinary + ranUpload).toBe(callsBefore);
		} finally {
			finishStalled();
		}

		// Once the reload settles, normal handler execution resumes immediately.
		const resumed = await sendRpc(runtime, ws, platform, { rpc: 'stall/read', id: 'resumed-1', args: [] });
		expect(resumed).toMatchObject({ ok: true, data: 'ok' });
		expect(ranHandler).toBe(2);
	} finally {
		runtime.configureCron(null);
		runtime._resetAlarms();
		state.metricsInstruments = null;
		runtime._restoreHmr(snap);
	}
}, 20000);
