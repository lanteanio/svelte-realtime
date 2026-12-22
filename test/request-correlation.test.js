import { describe, expect, it, vi } from 'vitest';
import { __register, handleRpc, live, LiveError } from '../src/server.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';
import { createTestContext } from '../src/testing.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import { _buildCtx } from '../src/server/ctx.js';

describe('per-operation request correlation', () => {
	it.each(['freeze', 'setter'])('owns both ids after a late platform change (%s)', (change) => {
		const platform = { requestId: 'original', connectionId: 'socket' };
		const first = _buildCtx(null, {}, platform, {}, null, undefined, 'first');
		const writes = [];
		if (change === 'freeze') Object.freeze(platform);
		else {
			for (const name of ['requestId', 'connectionId']) {
				const value = platform[name];
				Object.defineProperty(platform, name, { get: () => value, set: v => writes.push(v) });
			}
		}
		const second = _buildCtx(null, {}, platform, {}, null, undefined, 'second');
		expect(writes).toEqual([]);
		expect(Object.keys(second.platform)).toEqual(['requestId', 'connectionId']);
		expect(first.platform.requestId).toBe('first');
		expect(second.platform.requestId).toBe('second');
		expect(second.platform.connectionId).toBe('socket');
		expect(platform.requestId).toBe('original');
	});

	it('shadows frozen platform IDs without copying live state or leaking operation mutations', () => {
		let count = 1;
		const send = () => {};
		const platform = Object.freeze({ requestId: 'socket', connectionId: 'socket', send, get count() { return count; } });
		const helpers = { publish() {}, batch() {} };
		const first = _buildCtx({}, {}, platform, helpers, null, undefined, 'a');
		const second = _buildCtx({}, {}, platform, helpers, null, undefined, 'b');
		expect(Object.getPrototypeOf(first.platform)).toBe(platform);
		expect(first.platform).not.toBe(second.platform);
		expect(Object.keys(first.platform)).toEqual(['requestId', 'connectionId']);
		expect(first.platform.requestId).toBe('a');
		expect(second.platform.requestId).toBe('b');
		expect(first.platform.send).toBe(send);
		count = 2;
		expect(first.platform.count).toBe(2);
		first.platform.requestId = 'changed';
		expect(first.requestId).toBe('a');
		expect(second.platform.requestId).toBe('b');
		expect(platform.requestId).toBe('socket');
	});

	it('keeps a reused client id isolated by connection identity', async () => {
		const seen = [];
		__register('correlation/reused', (ctx) => { seen.push([ctx.connectionId, ctx.requestId]); });
		const first = Object.assign(mockPlatform(), { requestId: 'socket-a' });
		const second = Object.assign(mockPlatform(), { requestId: 'socket-b' });
		for (const platform of [first, second]) {
			handleRpc(mockWs(), toArrayBuffer({ rpc: 'correlation/reused', id: 'chosen', args: [] }), platform);
		}
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen.sort((a, b) => a[0].localeCompare(b[0]))).toEqual([['socket-a', 'chosen'], ['socket-b', 'chosen']]);
	});

	it('mirrors the operation-scoped platform in createTestContext', () => {
		const platform = { requestId: 'connection-test', send() {} };
		const ctx = createTestContext({
			ws: {},
			platform,
			connectionId: 'connection-test',
			requestId: 'operation-test'
		});

		expect(ctx.connectionId).toBe('connection-test');
		expect(ctx.requestId).toBe('operation-test');
		expect(ctx.platform.connectionId).toBe('connection-test');
		expect(ctx.platform.requestId).toBe('operation-test');
		expect(Object.getPrototypeOf(ctx.platform)).toBe(platform);
	});

	it('separates concurrent RPC ids while preserving one connection id', async () => {
		const platform = mockPlatform();
		platform.requestId = 'connection-42';
		const ws = mockWs({ id: 'user-1' });
		const seen = [];
		let release;
		let markBothStarted;
		const gate = new Promise((resolve) => { release = resolve; });
		const bothStarted = new Promise((resolve) => { markBothStarted = resolve; });

		__register('correlation/overlap', async (ctx) => {
			seen.push({
				connectionId: ctx.connectionId,
				requestId: ctx.requestId,
				platformConnectionId: ctx.platform.connectionId,
				platformRequestId: ctx.platform.requestId,
				inheritsSend: ctx.platform.send === platform.send
			});
			if (seen.length === 2) markBothStarted();
			await gate;
			return ctx.requestId;
		});

		handleRpc(ws, toArrayBuffer({ rpc: 'correlation/overlap', id: 'rpc-a', args: [] }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'correlation/overlap', id: 'rpc-b', args: [] }), platform);
		await bothStarted;

		expect(seen.sort((a, b) => a.requestId.localeCompare(b.requestId))).toEqual([
			{ connectionId: 'connection-42', requestId: 'rpc-a', platformConnectionId: 'connection-42', platformRequestId: 'rpc-a', inheritsSend: true },
			{ connectionId: 'connection-42', requestId: 'rpc-b', platformConnectionId: 'connection-42', platformRequestId: 'rpc-b', inheritsSend: true }
		]);
		release();
		await vi.waitFor(() => expect(platform.sent).toHaveLength(2));
	});

	it('echoes the operation id on a LiveError response', async () => {
		const platform = mockPlatform();
		platform.requestId = 'connection-errors';
		const ws = mockWs();
		__register('correlation/fail', () => {
			throw new LiveError('EXPECTED', 'Nope');
		});

		handleRpc(ws, toArrayBuffer({ rpc: 'correlation/fail', id: 'rpc-failed', args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(platform.sent[0].data).toEqual({
			id: 'rpc-failed',
			ok: false,
			code: 'EXPECTED',
			error: 'Nope',
			requestId: 'rpc-failed'
		});
	});

	it('replaces a malformed envelope id and echoes the same safe id on failure', async () => {
		const platform = mockPlatform();
		const ws = mockWs();
		let handlerRequestId;
		__register('correlation/bounded', (ctx) => {
			handlerRequestId = ctx.requestId;
			throw new LiveError('EXPECTED', 'Nope');
		});

		const malformedId = 'bad id';
		handleRpc(ws, toArrayBuffer({ rpc: 'correlation/bounded', id: malformedId, args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(handlerRequestId).toMatch(/^[!-~]{1,128}$/);
		expect(handlerRequestId).not.toBe(malformedId);
		expect(platform.sent[0].data.requestId).toBe(handlerRequestId);
	});

	it('refuses an over-long envelope id with a safe requestId and bounded reply event', async () => {
		const platform = mockPlatform();
		const ws = mockWs();
		let called = false;
		__register('correlation/overlong', () => {
			called = true;
			return 'ok';
		});

		const oversizedId = 'x'.repeat(129);
		handleRpc(ws, toArrayBuffer({ rpc: 'correlation/overlong', id: oversizedId, args: [] }), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(called).toBe(false);
		expect(platform.sent[0].event).toBe('');
		expect(platform.sent[0].data).toMatchObject({ id: '', ok: false, code: 'INVALID_REQUEST' });
		expect(platform.sent[0].data.requestId).toMatch(/^[!-~]{1,128}$/);
		expect(platform.sent[0].data.requestId).not.toBe(oversizedId);
	});

	it('echoes each failed batch operation id independently', async () => {
		const platform = mockPlatform();
		const ws = mockWs();
		__register('correlation/batch-fail', () => { throw new LiveError('EXPECTED', 'Nope'); });

		handleRpc(ws, toArrayBuffer({
			batch: [
				{ rpc: 'correlation/batch-fail', id: 'batch-a', args: [] },
				{ rpc: 'correlation/batch-fail', id: 'batch-b', args: [] }
			]
		}), platform);
		await vi.waitFor(() => expect(platform.sent).toHaveLength(1));

		expect(platform.sent[0].data.batch.map((item) => item.requestId)).toEqual(['batch-a', 'batch-b']);
	});

	it('gives every call without an id its own one from a single UUID', async () => {
		const platform = mockPlatform();
		const ws = mockWs();
		const seen = [];
		__register('correlation/volatile', live.volatile((ctx) => { seen.push([ctx.requestId, ctx.platform.requestId]); }));
		const uuid = vi.fn(() => 'aaaaaaaa-0000-4000-8000-00000000000' + uuid.mock.calls.length);
		const run = async () => {
			seen.length = 0;
			setRuntimeEnv({ rng: { uuid } });
			for (let i = 0; i < 3; i++) handleRpc(ws, toArrayBuffer({ rpc: 'correlation/volatile', args: [] }), platform);
			await vi.waitFor(() => expect(seen).toHaveLength(3));
			return seen.map(([requestId]) => requestId);
		};
		try {
			const first = await run();
			expect(uuid).toHaveBeenCalledTimes(1);
			expect(first).toEqual([1, 2, 3].map(n => 'aaaaaaaa-0000-4000-8000-000000000001-' + n));
			for (const [requestId, platformRequestId] of seen) expect(platformRequestId).toBe(requestId);

			// Another environment is another run, for example of a simulation.
			expect(await run()).toEqual([1, 2, 3].map(n => 'aaaaaaaa-0000-4000-8000-000000000002-' + n));

			// The id alone does not make a call one-way.
			handleRpc(ws, toArrayBuffer({ rpc: 'correlation/volatile', id: first[0], args: [] }), platform);
			await vi.waitFor(() => expect(platform.sent).toHaveLength(1));
			expect(platform.sent[0]).toMatchObject({ event: first[0], data: { ok: true } });
		} finally {
			resetRuntimeEnv();
		}
	});
});
