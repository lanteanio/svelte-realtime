// Real-adapter verification that live.rateLimits() applies consistently across
// JSON RPC, 0x00 binary RPC, and 0x01 upload starts (once per upload, not per
// chunk), while respecting exempt paths, per-path overrides, per-handler
// live.rateLimit() chains, and tenant isolation.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _resetRateLimits } from '../src/server/rate-limit.js';
import { _resetTenantResolver } from '../src/server/tenant.js';

let server;
let users = [];
const sockets = [];
let seq = 0;

const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what = 'condition') {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

function encodeBinaryRpcFrame(rpc, id, payloadBytes, args) {
	const header = enc.encode(JSON.stringify({ rpc, id, ...(args ? { args } : {}) }));
	const out = new Uint8Array(3 + header.length + payloadBytes.length);
	out[0] = 0x00;
	out[1] = (header.length >> 8) & 0xff;
	out[2] = header.length & 0xff;
	out.set(header, 3);
	out.set(payloadBytes, 3 + header.length);
	return out;
}

function encodeUploadChunkFrame(streamId, chunkSeq, payloadBytes, { rpc, path, args, isLast = false } = {}) {
	const header = chunkSeq === 0
		? enc.encode(JSON.stringify(path !== undefined ? { path, args: args || [] } : { rpc, args: args || [] }))
		: null;
	const start = header ? 12 + header.length : 10;
	const out = new Uint8Array(start + payloadBytes.length);
	const view = new DataView(out.buffer);
	out[0] = 0x01;
	out[1] = (header ? 1 : 0) | (isLast ? 2 : 0);
	view.setUint32(2, streamId);
	view.setUint32(6, chunkSeq);
	if (header) {
		view.setUint16(10, header.length);
		out.set(header, 12);
	}
	out.set(payloadBytes, start);
	return out;
}

async function startServer(tenantFn) {
	const hooks = realtime(tenantFn ? { tenant: tenantFn } : {});
	server = await createTestServer({
		handler: {
			...hooks,
			upgrade() { return users.shift() ?? {}; }
		}
	});
}

async function connect(user) {
	users.push(user);
	const ws = new WebSocket(server.wsUrl);
	ws.binaryType = 'arraybuffer';
	const rpcReplies = new Map();
	const uploadReplies = new Map();
	const uploadFrames = new Map();
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		const list = frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame];
		for (const item of list) {
			if (item.topic === '__rpc' && rpcReplies.has(item.event)) {
				const p = rpcReplies.get(item.event);
				rpcReplies.delete(item.event);
				clearTimeout(p.timer);
				p.resolve(item.data);
			}
			if (item.topic === '__upload') {
				let seen = uploadFrames.get(item.event);
				if (!seen) { seen = []; uploadFrames.set(item.event, seen); }
				seen.push(item.data);
				if (uploadReplies.has(item.event) && item.data && 'ok' in item.data) {
					const p = uploadReplies.get(item.event);
					uploadReplies.delete(item.event);
					clearTimeout(p.timer);
					p.resolve(item.data);
				}
			}
		}
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return {
		jsonRpc(rpc, args = []) {
			const id = 'j-' + (++seq);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { rpcReplies.delete(id); reject(new Error('JSON RPC timeout')); }, 4000);
				rpcReplies.set(id, { resolve, timer });
				ws.send(JSON.stringify({ rpc, id, args }));
			});
		},
		binaryRpc(rpc, payloadBytes, args) {
			const id = 'b-' + (++seq);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { rpcReplies.delete(id); reject(new Error('Binary RPC timeout')); }, 4000);
				rpcReplies.set(id, { resolve, timer });
				ws.send(encodeBinaryRpcFrame(rpc, id, payloadBytes, args));
			});
		},
		upload(rpc, chunks, args = []) {
			const streamId = ++seq;
			const key = streamId.toString(16).padStart(8, '0');
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => { uploadReplies.delete(key); reject(new Error('Upload timeout')); }, 4000);
				uploadReplies.set(key, { resolve, timer });
				for (let i = 0; i < chunks.length; i++) {
					ws.send(encodeUploadChunkFrame(streamId, i, chunks[i], {
						rpc: i === 0 ? rpc : undefined,
						args: i === 0 ? args : undefined,
						isLast: i === chunks.length - 1
					}));
				}
			});
		},
		async creditUpload(path, chunks, args = [], stall = false) {
			const streamId = ++seq;
			const key = streamId.toString(16).padStart(8, '0');
			const replyPromise = new Promise((resolve, reject) => {
				const timer = setTimeout(() => { uploadReplies.delete(key); reject(new Error('Credit upload timeout')); }, 4000);
				uploadReplies.set(key, { resolve, timer });
			});
			ws.send(encodeUploadChunkFrame(streamId, 0, chunks[0], {
				path,
				args,
				isLast: chunks.length === 1 && !stall
			}));
			if (chunks.length > 1) {
				await until(() => (uploadFrames.get(key) || []).some((f) => f.flow === 1 || 'ok' in f), 'credit grant or settlement');
				const framesSoFar = uploadFrames.get(key) || [];
				if (!framesSoFar.some((f) => 'ok' in f)) {
					for (let i = 1; i < chunks.length; i++) {
						ws.send(encodeUploadChunkFrame(streamId, i, chunks[i], {
							isLast: i === chunks.length - 1
						}));
					}
				}
			}
			const reply = await replyPromise;
			return { reply, frames: [...(uploadFrames.get(key) || [])] };
		}
	};
}

beforeEach(() => {
	_resetLifecycle();
	_resetRateLimits();
	_resetTenantResolver();
	_prepareHmr();
	users = [];
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
	await server?.close();
	server = undefined;
	_resetRateLimits();
	_resetTenantResolver();
	_prepareHmr();
});

it('aborts an idle sender and admits the next upload on the same connection', async () => {
	let signal;
	__register('files/upload', live.upload(async ctx => {
		signal = ctx.abortSignal;
		let total = 0;
		for await (const chunk of ctx.stream) total += chunk.byteLength;
		return total;
	}, { chunkTimeoutMs: 150, maxConcurrentPerSession: 1 }));
	await startServer();
	const client = await connect({ id: 'sender' });
	const data = [new Uint8Array(5)];
	const stalled = await client.creditUpload('files/upload', data, [], true);
	expect(stalled.reply).toMatchObject({ ok: false, code: 'TIMEOUT', error: expect.stringContaining('chunkTimeoutMs') });
	expect(signal.aborted).toBe(true);
	expect((await client.creditUpload('files/upload', data)).reply).toMatchObject({ ok: true, data: 5 });
});

describe('live.rateLimits across JSON RPC, 0x00 binary RPC, and 0x01 upload frames', () => {
	it('enforces the registry default once per call on JSON, binary RPC, and multi-chunk upload starts', async () => {
		let jsonRuns = 0;
		let binRuns = 0;
		let uploadRuns = 0;

		__register('rl/json', live(async () => ++jsonRuns));
		__register('rl/bin', live.binary(async (_ctx, buf) => { binRuns++; return buf.byteLength; }));
		__register('rl/up', live.upload(async (ctx) => {
			uploadRuns++;
			let total = 0;
			for await (const chunk of ctx.stream) total += chunk.byteLength;
			return total;
		}));

		live.rateLimits({ default: { points: 2, window: 60_000 } });
		await startServer();
		const client = await connect({ id: 'u1' });

		// JSON RPC: 2 allowed, 3rd limited.
		expect(await client.jsonRpc('rl/json')).toMatchObject({ ok: true, data: 1 });
		expect(await client.jsonRpc('rl/json')).toMatchObject({ ok: true, data: 2 });
		const json3 = await client.jsonRpc('rl/json');
		expect(json3).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(typeof json3.retryAfter).toBe('number');
		expect(jsonRuns).toBe(2);

		// 0x00 binary RPC: 2 allowed, 3rd limited before handler runs.
		expect(await client.binaryRpc('rl/bin', new Uint8Array([1, 2, 3]))).toMatchObject({ ok: true, data: 3 });
		expect(await client.binaryRpc('rl/bin', new Uint8Array([4, 5]))).toMatchObject({ ok: true, data: 2 });
		const bin3 = await client.binaryRpc('rl/bin', new Uint8Array([6]));
		expect(bin3).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(typeof bin3.retryAfter).toBe('number');
		expect(binRuns).toBe(2);

		// 0x01 upload: 2 multi-chunk uploads allowed (1 point per upload, not per chunk), 3rd limited before handler runs.
		expect(await client.upload('rl/up', [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]))
			.toMatchObject({ ok: true, data: 5 });
		expect(await client.upload('rl/up', [new Uint8Array([6]), new Uint8Array([7]), new Uint8Array([8])]))
			.toMatchObject({ ok: true, data: 3 });
		const up3 = await client.upload('rl/up', [new Uint8Array([9])]);
		expect(up3).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(typeof up3.retryAfter).toBe('number');
		expect(uploadRuns).toBe(2);
	});

	it('respects overrides, exempt, per-handler live.rateLimit chains (charged once), and tenant isolation', async () => {
		let perBinRuns = 0;
		let perUpRuns = 0;
		let exemptBinRuns = 0;

		__register('rl/bin-own', live.binary(live.rateLimit({ points: 3, window: 60_000 }, async (_ctx, buf) => {
			perBinRuns++;
			return buf.byteLength;
		})));
		__register('rl/up-own', live.upload(live.rateLimit({ points: 3, window: 60_000 }, async (ctx) => {
			perUpRuns++;
			for await (const _chunk of ctx.stream) { /* drain */ }
			return perUpRuns;
		})));
		__register('rl/bin-exempt', live.binary(async (_ctx, buf) => { exemptBinRuns++; return buf.byteLength; }));
		__register('rl/up-override', live.upload(async (ctx) => {
			for await (const _chunk of ctx.stream) { /* drain */ }
			return 'ok';
		}));

		// Registry default is strict (1 point), while per-handler limiters allow 3.
		live.rateLimits({
			default: { points: 1, window: 60_000 },
			overrides: { 'rl/up-override': { points: 2, window: 60_000 } },
			exempt: ['rl/bin-exempt']
		});
		await startServer((u) => u?.tid ?? null);

		const acme = await connect({ id: 'same-user', tid: 'acme' });
		const globex = await connect({ id: 'same-user', tid: 'globex' });

		// Per-handler live.rateLimit wins over stricter registry default and charges once (3 allowed, 4th denied).
		for (let i = 0; i < 3; i++) {
			expect(await acme.binaryRpc('rl/bin-own', new Uint8Array([i]))).toMatchObject({ ok: true, data: 1 });
			expect(await acme.upload('rl/up-own', [new Uint8Array([i])])).toMatchObject({ ok: true });
		}
		expect(await acme.binaryRpc('rl/bin-own', new Uint8Array([9]))).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(await acme.upload('rl/up-own', [new Uint8Array([9])])).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(perBinRuns).toBe(3);
		expect(perUpRuns).toBe(3);

		// Exempt binary path is never limited.
		for (let i = 0; i < 4; i++) {
			expect(await acme.binaryRpc('rl/bin-exempt', new Uint8Array([1]))).toMatchObject({ ok: true });
		}
		expect(exemptBinRuns).toBe(4);

		// Override on upload allows 2 per tenant; exhausting acme does not exhaust globex for the same user id.
		expect(await acme.upload('rl/up-override', [new Uint8Array([1])])).toMatchObject({ ok: true });
		expect(await acme.upload('rl/up-override', [new Uint8Array([1])])).toMatchObject({ ok: true });
		expect(await acme.upload('rl/up-override', [new Uint8Array([1])])).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(await globex.upload('rl/up-override', [new Uint8Array([1])])).toMatchObject({ ok: true });
	});

	it('rejects a rate-limited credit-mode multi-chunk upload before granting flow credit', async () => {
		let runs = 0;
		__register('rl/up-credit', live.upload(async (ctx) => {
			runs++;
			let total = 0;
			for await (const chunk of ctx.stream) total += chunk.byteLength;
			return total;
		}));

		live.rateLimits({ default: { points: 1, window: 60_000 } });
		await startServer();
		const client = await connect({ id: 'credit-u1' });

		const first = await client.creditUpload('rl/up-credit', [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]);
		expect(first.reply).toMatchObject({ ok: true, data: 5 });
		expect(first.frames.some((f) => f.flow === 1 && typeof f.creditEnd === 'number')).toBe(true);

		const second = await client.creditUpload('rl/up-credit', [new Uint8Array([6, 7]), new Uint8Array([8, 9])]);
		expect(second.reply).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(typeof second.reply.retryAfter).toBe('number');
		expect(second.frames.some((f) => f.flow === 1 || 'creditEnd' in f)).toBe(false);
		expect(second.frames).toHaveLength(1);
		expect(runs).toBe(1);
	});

	it('shares one registry bucket when JSON and binary calls target the same path', async () => {
		let runs = 0;
		__register('rl/shared', live.binary(async (_ctx, buf) => {
			runs++;
			return buf ? buf.byteLength : 0;
		}));

		live.rateLimits({ default: { points: 2, window: 60_000 } });
		await startServer();
		const client = await connect({ id: 'shared-u1' });

		// First call via 0x00 binary frame consumes point 1.
		expect(await client.binaryRpc('rl/shared', new Uint8Array([1, 2]))).toMatchObject({ ok: true, data: 2 });
		// Second call via JSON RPC to the same path consumes point 2 although it is refused: a binary handler reads a payload that JSON does not carry.
		const second = await client.jsonRpc('rl/shared');
		expect(second.ok).toBe(false);
		expect(second.code).not.toBe('RATE_LIMITED');
		// Third call via binary frame hits the exhausted shared path bucket.
		const third = await client.binaryRpc('rl/shared', new Uint8Array([3]));
		expect(third).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		expect(runs).toBe(1);
	});
});
