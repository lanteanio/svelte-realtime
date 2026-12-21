import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const enc = new TextEncoder();

function encodeBinaryRpc(rpc, id, payload = new Uint8Array([1, 2, 3]), args) {
	const header = enc.encode(JSON.stringify({ rpc, id, ...(args ? { args } : {}) }));
	const out = new Uint8Array(3 + header.length + payload.length);
	out[0] = 0x00;
	out[1] = (header.length >> 8) & 0xff;
	out[2] = header.length & 0xff;
	out.set(header, 3);
	out.set(payload, 3 + header.length);
	return out;
}

describe('RPC correlation id length cap over a real socket', () => {
	let api, server, sockets;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		sockets = [];
		const hooks = api.realtime({});
		server = await createTestServer({
			maxPayloadLength: 1024 * 1024,
			handler: {
				...hooks,
				upgrade() { return { id: 'u1' }; }
			}
		});
	});

	afterEach(async () => {
		for (const ws of sockets) {
			try { ws.close(); } catch {}
		}
		sockets = [];
		await server?.close();
		server = null;
		vi.restoreAllMocks();
	});

	async function openClient() {
		const ws = new WebSocket(server.wsUrl);
		ws.binaryType = 'arraybuffer';
		sockets.push(ws);
		const rawFrames = [];
		const rpcFrames = [];
		ws.addEventListener('message', (event) => {
			if (typeof event.data !== 'string') return;
			rawFrames.push(event.data);
			const parsed = JSON.parse(event.data);
			const list = parsed.type === 'batch' && Array.isArray(parsed.events) ? parsed.events : [parsed];
			for (const item of list) {
				if (item.topic === '__rpc') rpcFrames.push({ raw: event.data, frame: item });
			}
		});
		await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.OPEN));
		return { ws, rawFrames, rpcFrames };
	}

	it('accepts a 128-unit id and refuses 129-unit and 16 KB ids across JSON and empty-path RPCs without echoing them', async () => {
		const calls = [];
		api.__register('idcap/echo', api.live((ctx, value) => {
			calls.push({ value, requestId: ctx.requestId });
			return value;
		}));

		const { ws, rpcFrames } = await openClient();

		// Positive boundary: exactly 128 UTF-16 code units succeeds and echoes the id.
		const id128 = 'a'.repeat(128);
		ws.send(JSON.stringify({ rpc: 'idcap/echo', id: id128, args: ['at-limit'] }));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(1));
		expect(rpcFrames[0].frame.event).toBe(id128);
		expect(rpcFrames[0].frame.data).toMatchObject({ id: id128, ok: true, data: 'at-limit' });
		expect(calls).toEqual([{ value: 'at-limit', requestId: id128 }]);

		// Negative boundary: 129 units is refused without running the handler and never echoed.
		const id129 = 'b'.repeat(129);
		ws.send(JSON.stringify({ rpc: 'idcap/echo', id: id129, args: ['over-by-one'] }));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(2));
		expect(rpcFrames[1].frame.event).toBe('');
		expect(rpcFrames[1].frame.event.length).toBeLessThanOrEqual(128);
		expect(rpcFrames[1].raw.length).toBeLessThan(512);
		expect(rpcFrames[1].raw).not.toContain(id129);
		expect(rpcFrames[1].frame.data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });
		expect(rpcFrames[1].frame.data.requestId).toMatch(/^[!-~]{1,128}$/);

		// Large 16 KB id is refused with a small bounded reply and never echoed.
		const id16k = 'c'.repeat(16384);
		ws.send(JSON.stringify({ rpc: 'idcap/echo', id: id16k, args: ['huge'] }));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(3));
		expect(rpcFrames[2].frame.event).toBe('');
		expect(rpcFrames[2].raw.length).toBeLessThan(512);
		expect(rpcFrames[2].raw).not.toContain(id16k);
		expect(rpcFrames[2].frame.data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });

		// Empty rpc path combined with an over-long id also never echoes the id.
		const emptyPathLongId = 'd'.repeat(200);
		ws.send(JSON.stringify({ rpc: '', id: emptyPathLongId, args: [] }));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(4));
		expect(rpcFrames[3].frame.event).toBe('');
		expect(rpcFrames[3].raw.length).toBeLessThan(512);
		expect(rpcFrames[3].raw).not.toContain(emptyPathLongId);
		expect(rpcFrames[3].frame.data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });

		// Handler ran only for the valid 128-unit call.
		expect(calls).toHaveLength(1);

		// Connection stays usable for subsequent valid calls.
		ws.send(JSON.stringify({ rpc: 'idcap/echo', id: 'after', args: ['healthy'] }));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(5));
		expect(rpcFrames[4].frame.event).toBe('after');
		expect(rpcFrames[4].frame.data).toMatchObject({ id: 'after', ok: true, data: 'healthy' });
	});

	it('enforces the 128-unit id bound on binary RPC frames over a real socket', async () => {
		const calls = [];
		api.__register('idcap/bin', api.live.binary((ctx, buf, tag) => {
			calls.push({ bytes: buf.byteLength, tag, requestId: ctx.requestId });
			return { bytes: buf.byteLength, tag };
		}));

		const { ws, rpcFrames } = await openClient();

		const id128 = 'p'.repeat(128);
		ws.send(encodeBinaryRpc('idcap/bin', id128, new Uint8Array([9, 8, 7]), ['exact']));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(1));
		expect(rpcFrames[0].frame.event).toBe(id128);
		expect(rpcFrames[0].frame.data).toMatchObject({ ok: true, data: { bytes: 3, tag: 'exact' } });

		const id129 = 'q'.repeat(129);
		ws.send(encodeBinaryRpc('idcap/bin', id129, new Uint8Array([1, 2]), ['too-long']));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(2));
		expect(rpcFrames[1].frame.event).toBe('');
		expect(rpcFrames[1].raw.length).toBeLessThan(512);
		expect(rpcFrames[1].raw).not.toContain(id129);
		expect(rpcFrames[1].frame.data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });

		const id16k = 'r'.repeat(16384);
		ws.send(encodeBinaryRpc('idcap/bin', id16k, new Uint8Array([1]), ['huge']));
		await vi.waitFor(() => expect(rpcFrames).toHaveLength(3));
		expect(rpcFrames[2].frame.event).toBe('');
		expect(rpcFrames[2].raw.length).toBeLessThan(512);
		expect(rpcFrames[2].raw).not.toContain(id16k);
		expect(rpcFrames[2].frame.data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });

		expect(calls).toEqual([{ bytes: 3, tag: 'exact', requestId: id128 }]);
	});

	it.each([false, true])('refuses over-long ids inside a batch (sequential=%s) without running handlers or emitting attach frames', async (sequential) => {
		const rpcCalls = [];
		const streamCalls = [];
		api.__register('idcap/batch-echo', api.live((_ctx, v) => { rpcCalls.push(v); return v; }));
		api.__register('idcap/batch-stream', api.live.stream('idcap:items', () => {
			streamCalls.push('loaded');
			return ['item-1'];
		}));

		const { ws, rpcFrames } = await openClient();

		const okId = 'm'.repeat(128);
		const longRpcId = 'n'.repeat(129);
		const longAttachId = 's'.repeat(256);
		ws.send(JSON.stringify({
			batch: [
				{ rpc: 'idcap/batch-echo', id: okId, args: ['ok'] },
				{ rpc: 'idcap/batch-echo', id: longRpcId, args: ['blocked'] },
				{ rpc: 'idcap/batch-stream', id: longAttachId, args: [], stream: true, attach: true }
			],
			sequential
		}));

		await vi.waitFor(() => expect(rpcFrames.some((entry) => entry.frame.event === '__batch')).toBe(true));

		// No attach frame or other reply event may exceed 128 units or carry either over-long id.
		expect(rpcFrames).toHaveLength(1);
		const { raw, frame } = rpcFrames[0];
		expect(frame.event).toBe('__batch');
		expect(raw).not.toContain(longRpcId);
		expect(raw).not.toContain(longAttachId);
		expect(frame.data.batch).toHaveLength(3);
		expect(frame.data.batch[0]).toMatchObject({ id: okId, ok: true, data: 'ok' });
		expect(frame.data.batch[1]).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });
		expect(frame.data.batch[1].requestId).toMatch(/^[!-~]{1,128}$/);
		expect(frame.data.batch[2]).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });
		expect(frame.data.batch[2].requestId).toMatch(/^[!-~]{1,128}$/);
		expect(rpcCalls).toEqual(['ok']);
		expect(streamCalls).toEqual([]);
	});
});

describe('RPC correlation id length cap edge paths', () => {
	let api, lifecycle, state, counters;

	beforeEach(async () => {
		vi.resetModules();
		api = await import('../src/server.js');
		lifecycle = await import('../src/server/lifecycle.js');
		({ state } = await import('../src/server/state.js'));
		counters = new Map();
		api.live.metrics({
			counter({ name }) { const rows = []; counters.set(name, rows); return { inc(labels) { rows.push(labels); } }; },
			histogram() { return { observe() {} }; },
			gauge() { return { inc() {}, dec() {} }; }
		});
	});

	afterEach(() => {
		lifecycle._resetLifecycle();
		state.serverProtocolVersion = null;
		state.serverProtocolPolicy = null;
		vi.restoreAllMocks();
	});

	it('never echoes an over-long id during shutdown drain or protocol mismatch', async () => {
		const oversizedId = 'z'.repeat(129);
		const platform = mockPlatform();

		state.serverProtocolVersion = 3;
		state.serverProtocolPolicy = { current: 3, minimum: 2, onMismatch: 'reject' };
		expect(api.handleRpc(mockWs({ id: 'u1' }), toArrayBuffer({ rpc: 'idcap/any', id: oversizedId }), platform)).toBe(true);
		const rpcSentAfterProtocol = platform.sent.filter((row) => row.topic === '__rpc');
		expect(rpcSentAfterProtocol).toHaveLength(1);
		expect(rpcSentAfterProtocol[0].event).toBe('');
		expect(rpcSentAfterProtocol[0].data).toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' });
		expect(JSON.stringify(platform.sent)).not.toContain(oversizedId);

		state.serverProtocolVersion = null;
		state.serverProtocolPolicy = null;
		await lifecycle._runShutdown({ platform });
		expect(api.handleRpc(mockWs({ id: 'u1' }), toArrayBuffer({ rpc: 'idcap/any', id: oversizedId }), platform)).toBe(true);
		const rpcSentAfterShutdown = platform.sent.filter((row) => row.topic === '__rpc');
		expect(rpcSentAfterShutdown).toHaveLength(2);
		expect(rpcSentAfterShutdown[1].event).toBe('');
		expect(rpcSentAfterShutdown[1].data).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
		expect(JSON.stringify(platform.sent)).not.toContain(oversizedId);
	});

	it('records invalid-id refusals under the bounded __invalid__ metric label', () => {
		const platform = mockPlatform();
		const oversizedId = 'k'.repeat(200);
		expect(api.handleRpc(mockWs({ id: 'u1' }), toArrayBuffer({ rpc: 'idcap/any', id: oversizedId }), platform)).toBe(true);
		expect(platform.sent).toHaveLength(1);
		expect(platform.sent[0].event).toBe('');
		expect(platform.sent[0].data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });
		expect(counters.get('svelte_realtime_rpc_total')).toEqual([{ path: '__invalid__', status: 'error' }]);
		expect(counters.get('svelte_realtime_rpc_errors_total')).toEqual([{ path: '__invalid__', code: 'INVALID_REQUEST' }]);
	});
});
